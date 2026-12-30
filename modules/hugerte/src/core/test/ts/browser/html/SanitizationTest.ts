import { context, describe, it } from '@ephox/bedrock-client';
import { PlatformDetection } from '@ephox/sand';
import { assert } from 'chai';

import { DomParserSettings } from 'hugerte/core/api/html/DomParser';
import Schema from 'hugerte/core/api/html/Schema';
import { getSanitizer, MimeType } from 'hugerte/core/html/Sanitization';

describe('browser.hugerte.core.html.SanitizationTest', () => {
  context('Sanitize html', () => {
    const isSafari = PlatformDetection.detect().browser.isSafari();

    const testHtmlSanitizer = (testCase: { input: string; expected: string; mimeType: MimeType; sanitize?: boolean }, settings: DomParserSettings = {}, schema = Schema()) => {
      const sanitizer = getSanitizer({ sanitize: testCase.sanitize ?? true, ...settings }, schema);

      const body = document.createElement('body');
      body.innerHTML = testCase.input;
      sanitizer.sanitizeHtmlElement(body, testCase.mimeType);

      assert.equal(body.innerHTML, testCase.expected);
    };

    it('Sanitize iframe HTML', () => testHtmlSanitizer({
      input: '<iframe src="x"><script>alert(1)</script></iframe><iframe src="javascript:alert(1)"></iframe>',
      // The HTML parser stores <iframe> child text as a raw text node, not as
      // a <script> element, so the sanitizer cannot synthesize a script. With
      // DOMPurify's SAFE_FOR_XML mXSS tripwire active, markup-looking
      // fallback text is dropped and only the iframe shell is kept (see
      // compensateRawTextElement in Sanitization.ts). The javascript: URL on
      // the second iframe is stripped by the URL filter, leaving an empty
      // iframe.
      expected: '<iframe src="x"></iframe><iframe></iframe>',
      mimeType: 'text/html'
    }));

    it('Disabled sanitization of iframe HTML', () => testHtmlSanitizer({
      input: '<iframe src="x"><script>alert(1)</script></iframe><iframe src="javascript:alert(1)"></iframe>',
      // Safari seems to encode the contents of iframes
      expected: isSafari ? '<iframe src="x">&lt;script&gt;alert(1)&lt;/script&gt;</iframe><iframe></iframe>' : '<iframe src="x"><script>alert(1)</script></iframe><iframe></iframe>',
      mimeType: 'text/html',
      sanitize: false
    }));

    // Issue #203: a comment whose data contains \uFEFF (ZWNBSP) followed by
    // markup is an mXSS vector - once downstream code strips the zero-width
    // space, '<!--\uFEFF><iframe ...>' re-parses as an empty comment followed
    // by a live iframe. DOMPurify's comment tripwire strips the whole comment.
    it('#203: strips ZWNBSP comment mXSS', () => testHtmlSanitizer({
      input: '<!--\uFEFF><iframe onload=alert(1)>-></body>-->',
      expected: '',
      mimeType: 'text/html'
    }));

    // Tripwire compensation: markup-bearing comments are legitimate and are
    // preserved (see the comment compensation in Sanitization.ts).
    it('Preserves comments containing markup', () => testHtmlSanitizer({
      input: '<!-- <div class="note">keep me</div> -->',
      expected: '<!-- <div class="note">keep me</div> -->',
      mimeType: 'text/html'
    }));

    it('Preserves conditional comments with markup when allowed', () => testHtmlSanitizer({
      input: '<!--[if IE]><p>ie only</p><![endif]-->',
      expected: '<!--[if IE]><p>ie only</p><![endif]-->',
      mimeType: 'text/html',
      sanitize: true
    }, { allow_conditional_comments: true }));

    it('Preserves allowed script code containing markup-like text', () => {
      const sanitizer = getSanitizer({ sanitize: true, validate: true }, Schema({ extended_valid_elements: 'script[*]' }));
      const body = document.createElement('body');
      body.innerHTML = '<script>if (a<b) alert(1)</script>';
      sanitizer.sanitizeHtmlElement(body, 'text/html');
      assert.equal(body.innerHTML, '<script>if (a<b) alert(1)</script>');
    });

    it('Preserves allowed style code containing markup-like text', () => {
      const sanitizer = getSanitizer({ sanitize: true, validate: true }, Schema({ extended_valid_elements: 'style[*]' }));
      const body = document.createElement('body');
      body.innerHTML = '<style>/* a <div> b */ .x { color: red; }</style>';
      sanitizer.sanitizeHtmlElement(body, 'text/html');
      assert.equal(body.innerHTML, '<style>/* a <div> b */ .x { color: red; }</style>');
    });

    // Inline event-handler content attributes (`onload`, `onbegin`, `onerror`,
    // ...) on non-root elements inside an SVG must always be stripped. The
    // namespace tracker in Namespace.ts reports them as being in SVG scope,
    // and shouldKeepAttribute trusts every attribute in non-HTML scope, so
    // without the c1674fe on* check the hook would approve the attribute and
    // (because the hook mutates DOMPurify's ALLOWED_ATTR) DOMPurify would
    // keep it. The c1674fe check is the load-bearing defense: the namespace
    // tracker fix only affects element-scope resolution, not the per-element
    // attribute allowlist.
    it('CVE-2026-47760: strips event handler on non-root svg child', () => testHtmlSanitizer({
      input: '<svg><rect onload="alert(1)"></rect></svg>',
      expected: '<svg><rect></rect></svg>',
      mimeType: 'text/html'
    }));

    it('CVE-2026-47760: strips onbegin on svg child element', () => testHtmlSanitizer({
      input: '<svg><circle onbegin="alert(1)"></circle></svg>',
      expected: '<svg><circle></circle></svg>',
      mimeType: 'text/html'
    }));

    // Issue #367: tables are disallowed by the schema, but thead still needs to unwrap
    // instead of being removed with its contents (DOMPurify's default FORBID_CONTENTS
    // includes thead while its options replace, not merge, the default list).
    it('#367: keeps thead when tables are allowed', () => testHtmlSanitizer({
      input: '<table><thead><tr><td>Head</td></tr></thead><tbody><tr><td>Body</td></tr></tbody></table>',
      expected: '<table><thead><tr><td>Head</td></tr></thead><tbody><tr><td>Body</td></tr></tbody></table>',
      mimeType: 'text/html'
    }, { validate: true }));

    it('#367: drops contents of disallowed svg and math', () => testHtmlSanitizer({
      input: '<svg onload="alert(1)"><script>alert(1)</script><circle onload="alert(1)"></circle>svg text</svg>' +
        '<math onload="alert(2)"><script>alert(2)</script><mi onload="alert(2)"></mi>math text</math><p>safe</p>',
      expected: '<p>safe</p>',
      mimeType: 'text/html'
    }, { validate: true }, Schema({ valid_elements: 'p,strong/b,em/i,br' })));

    it('does not hoist HTML children with disallowed attributes out of disallowed svg/math', () => testHtmlSanitizer({
      input: '<svg><foreignObject><a href="x" style="position:fixed" target="_blank" download="x">y</a></foreignObject></svg>',
      expected: '',
      mimeType: 'text/html'
    }, { validate: true }, Schema({ valid_elements: 'a[href],p' })));

    it('#367: disallowed raw-text elements still drop their contents', () => testHtmlSanitizer({
      input: '<script>alert(1)</script><style>body { color: red; }</style><p>safe</p>',
      expected: '<p>safe</p>',
      mimeType: 'text/html'
    }, { validate: true }, Schema({ valid_elements: 'p,strong/b,em/i,br' })));

    // The namespace tracker used to pop only one stale scope per call, so a
    // node that was a sibling of an inner SVG which was itself a sibling of
    // an outer SVG was incorrectly reported as being in SVG scope. That let
    // non-event-handler attributes survive sanitization on HTML elements after
    // a poisoned <svg><svg></svg></svg> prefix. Uses extended_valid_elements
    // rather than valid_elements so the setup() path still applies.
    context('namespace tracker confusion (nested SVGs)', () => {
      const testNamespaceConfusion = (testCase: { input: string; expected: string }) => {
        const schema = Schema({ extended_valid_elements: 'svg[*]' });
        const sanitizer = getSanitizer({ sanitize: true, validate: true, sandbox_iframes: false }, schema);
        const body = document.createElement('body');
        body.innerHTML = testCase.input;
        sanitizer.sanitizeHtmlElement(body, 'text/html');
        assert.equal(body.innerHTML, testCase.expected);
      };

      it('strips srcdoc on iframe after <svg><svg></svg></svg> namespace confusion', () => testNamespaceConfusion({
        input: '<svg><svg></svg></svg><iframe srcdoc="<script>alert(1)</script>"></iframe><p>test</p>',
        expected: '<svg><svg></svg></svg><iframe></iframe><p>test</p>'
      }));

      it('strips srcdoc on iframe after triple-nested SVGs', () => testNamespaceConfusion({
        input: '<svg><svg><svg></svg></svg></svg><iframe srcdoc="<script>alert(1)</script>"></iframe>',
        expected: '<svg><svg><svg></svg></svg></svg><iframe></iframe>'
      }));
    });
  });

  context('Santitize non-html', () => {
    const testNamespaceSanitizer = (testCase: { input: string; expected: string; sanitize?: boolean }) => {
      const sanitizer = getSanitizer({ sanitize: testCase.sanitize ?? true }, Schema());

      const body = document.createElement('body');
      body.innerHTML = testCase.input;
      sanitizer.sanitizeNamespaceElement(body);

      assert.equal(body.innerHTML, testCase.expected);
    };

    it('Sanitize SVG', () => testNamespaceSanitizer({
      input: '<svg><script>alert(1)</script><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></svg>',
      expected: '<svg><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></circle></svg>'
    }));

    it('Sanitize SVG with xlink', () => testNamespaceSanitizer({
      input: '<svg><script>alert(1)</script><a xlink:href="url"><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></a></svg>',
      expected: '<svg><a xlink:href="url"><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></circle></a></svg>'
    }));

    it('Sanitize SVG with mixed HTML', () => testNamespaceSanitizer({
      input: '<svg><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"><desc><script>alert(1)</script><p>hello</p></circle></a></svg>',
      expected: '<svg><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"><desc></desc></circle></svg>'
    }));

    it('Sanitize SVG with xlink with script url', () => testNamespaceSanitizer({
      input: '<svg><script>alert(1)</script><a xlink:href="javascript:alert(1)"><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></a></svg>',
      expected: '<svg><a><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></circle></a></svg>'
    }));

    it('Disabled sanitization of SVG', () => testNamespaceSanitizer({
      input: '<svg><script>alert(1)</script><a xlink:href="javascript:alert(1)"><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></a></svg>',
      expected: '<svg><script>alert(1)</script><a xlink:href="javascript:alert(1)"><circle cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red"></circle></a></svg>',
      sanitize: false
    }));
  });

  context('DOMPurify 3.5.x comment compensation', () => {
    const sanitizeBody = (build: (body: HTMLElement) => void): HTMLElement => {
      const sanitizer = getSanitizer({ sanitize: true }, Schema());
      const body = document.createElement('body');
      build(body);
      sanitizer.sanitizeHtmlElement(body, 'text/html');
      return body;
    };

    const testComment = (label: string, data: string, expected: string) => {
      it(label, () => {
        const body = sanitizeBody((body) => {
          body.appendChild(document.createComment(data));
        });
        assert.equal(body.innerHTML, expected);
      });
    };

    testComment('keeps a markup comment', ' <div class="note">keep me</div> ', '<!-- <div class="note">keep me</div> -->');
    testComment('keeps a markup comment containing an emoji', ' <div>\u{1F600}</div> ', '<!-- <div>\u{1F600}</div> -->');
    testComment('drops a markup comment containing a lone surrogate', ' <div>\uD800</div> ', '');
    testComment('drops a comment whose data starts with >', '><img src=x onerror=alert(1)>', '');
    testComment('drops a comment whose data starts with ->', '-><img src=x onerror=alert(1)>', '');
    testComment('drops a comment whose data contains -->', 'a--><img src=x onerror=alert(1)>', '');
    testComment('drops a comment whose data contains --!>', 'a--!>b', '');
    testComment('drops a comment whose data ends with <!-', 'abc<!-', '');
    testComment('drops a comment whose data starts with --> and contains markup', '--><img src=x onerror=alert(1)>', '');
    testComment('keeps an ordinary comment', ' note ', '<!-- note -->');

    it('keeps a p whose text looks like markup when it contains a comment', () => {
      const body = sanitizeBody((body) => {
        body.innerHTML = '<p>Use &lt;div&gt; tags <!-- note --></p>';
      });
      assert.equal(body.innerHTML, '<p>Use &lt;div&gt; tags <!-- note --></p>');
    });

    it('keeps a markup comment in an element whose text looks like markup', () => {
      const body = sanitizeBody((body) => {
        body.innerHTML = '<div>&lt;div&gt;<!-- <b>x</b> --></div>';
      });
      assert.equal(body.innerHTML, '<div>&lt;div&gt;<!-- <b>x</b> --></div>');
    });

    it('drops comments inside raw text and RCDATA elements', () => {
      const body = sanitizeBody((body) => {
        const textarea = document.createElement('textarea');
        textarea.appendChild(document.createComment(' </textarea><img src=x onerror=alert(1)> '));
        body.appendChild(textarea);
      });
      assert.equal(body.innerHTML, '<textarea></textarea>');
    });

    it('keeps a markup comment inside a template content fragment', () => {
      const schema = Schema({ valid_elements: 'template,p,b' });
      const sanitizer = getSanitizer({ sanitize: true }, schema);
      const body = document.createElement('body');
      body.innerHTML = '<template><!-- <b>keep</b> --></template>';
      const template = body.querySelector('template') as HTMLTemplateElement;
      assert.equal(template.innerHTML, '<!-- <b>keep</b> -->');
      sanitizer.sanitizeHtmlElement(body, 'text/html');
      assert.equal(template.innerHTML, '<!-- <b>keep</b> -->');
    });

    it('keeps a markup comment inside an open shadow root', () => {
      const shadows: ShadowRoot[] = [];
      sanitizeBody((body) => {
        const host = document.createElement('div');
        body.appendChild(host);
        const shadow = host.attachShadow({ mode: 'open' });
        shadows.push(shadow);
        shadow.appendChild(document.createComment(' <b>keep</b> '));
      });
      assert.equal(shadows[0].innerHTML, '<!-- <b>keep</b> -->');
    });

    it('is not affected by host-page elements shadowing document methods', () => {
      const img = document.createElement('img');
      img.setAttribute('name', 'createTextNode');
      document.body.appendChild(img);
      try {
        const body = sanitizeBody((body) => {
          body.innerHTML = '<p><!-- <b>x</b> --></p>';
        });
        assert.equal(body.innerHTML, '<p><!-- <b>x</b> --></p>');
      } finally {
        img.remove();
      }
    });

    it('does not throw or loop when a form control shadows DOM properties', () => {
      for (const name of [ 'tagName', 'parentElement', 'replaceChildren', 'contains', 'hasAttribute', 'getAttribute' ]) {
        const body = sanitizeBody((body) => {
          body.innerHTML = `<form><input name="${name}"><!-- <div>x</div> --></form>`;
        });
        assert.isString(body.innerHTML, name);
      }
    });
  });

  context('Trusted Types', () => {
    // Under a trusted-types CSP every extra policy creation is a violation, and HugeRTE never uses the TrustedHTML DOMPurify returns
    const countPolicyCreations = (action: () => void): number => {
      const factory = (window as any).trustedTypes;
      const original = factory.createPolicy;
      let count = 0;
      factory.createPolicy = function (this: unknown, ...args: unknown[]) {
        count++;
        return original.apply(this, args);
      };
      try {
        action();
      } finally {
        factory.createPolicy = original;
      }
      return count;
    };

    const hasTrustedTypes = typeof (window as any).trustedTypes?.createPolicy === 'function';
    const testIfSupported = hasTrustedTypes ? it : it.skip;

    testIfSupported('Sanitizing HTML does not create a Trusted Types policy', () => {
      const count = countPolicyCreations(() => {
        const body = document.createElement('body');
        body.innerHTML = '<p>hello</p>';
        getSanitizer({ sanitize: true }, Schema()).sanitizeHtmlElement(body, 'text/html');
      });
      assert.equal(count, 0);
    });

    testIfSupported('Sanitizing a namespace element does not create a Trusted Types policy', () => {
      const count = countPolicyCreations(() => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        getSanitizer({ sanitize: true }, Schema()).sanitizeNamespaceElement(svg);
      });
      assert.equal(count, 0);
    });
  });
});
