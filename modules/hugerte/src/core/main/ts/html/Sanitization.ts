import { Arr, Fun, Obj, Strings, Type } from '@ephox/katamari';
import { Attribute, NodeTypes, Remove, Replication, SugarElement } from '@ephox/sugar';
import createDompurify, { Config, DOMPurify, UponSanitizeAttributeHookEvent, UponSanitizeElementHookEvent } from 'dompurify';

import { DomParserSettings } from '../api/html/DomParser';
import Schema from '../api/html/Schema';
import Tools from '../api/util/Tools';
import * as URI from '../api/util/URI';
import * as NodeType from '../dom/NodeType';
import * as Namespace from './Namespace';

export type MimeType = 'text/html' | 'application/xhtml+xml';

interface Sanitizer {
  readonly sanitizeHtmlElement: (body: HTMLElement, mimeType: MimeType) => void;
  readonly sanitizeNamespaceElement: (el: Element) => void;
}

// A list of attributes that should be filtered further based on the parser settings
const filteredUrlAttrs = Tools.makeMap('src,href,data,background,action,formaction,poster,xlink:href');
const internalElementAttr = 'data-mce-type';

// ---------------------------------------------------------------------------
// mXSS tripwire compensation
// ---------------------------------------------------------------------------
// The probes below mirror the ones DOMPurify 3.5.x (MPL-2.0 OR Apache-2.0) applies internally
// when SAFE_FOR_XML is enabled (see node_modules/dompurify/dist/purify.cjs.js, the
// ELEMENT_MARKUP_PROBE / COMMENT_UNSAFE constants used by _isMalformedElement,
// _isUnsafeNode and _isUnsafeAttributeValue). SAFE_FOR_XML is set explicitly below so the
// tripwires stay active, and we compensate below for the *legitimate* content the
// tripwires would otherwise strip:
//   1. comments whose data contains markup-like sequences
//   2. allowlisted <script>/<style> code whose text contains "<"
//   3. <iframe> fallback text that looks like markup (shell kept, text dropped)
// Attribute values containing "-->", "] ]" or "</script|style|iframe..." are
// intentionally not compensated - removing them is the desired hardening.

const elementMarkupProbe = /<[/\w!]/g;
const commentMarkupProbe = /<[/\w]/g;
// DOMPurify 3.5.0 widened its comment tripwire (COMMENT_UNSAFE) beyond the narrow markup probe:
// it also condemns comment data with a leading ">" or "->", an embedded "-->" or "--!>", or a
// trailing "<!-". Such data ends the comment early or reopens it on re-parse, so it must never
// be compensated. DOMPurify 3.5.2 also made its IN_PLACE pre-pass actually remove comments
// matching the markup probe before any hook runs, so comment compensation happens before
// purify.sanitize() rather than in the hook (see compensateCommentsBeforeSanitize).
const commentResidualProbe = /^-?>|--!?>|<!-$/;
// Comments inside raw-text/RCDATA elements cannot be compensated: their serialised form is
// read back as raw text, so a compensated comment whose data contains e.g. "</textarea>"
// would close the element on re-parse and turn the rest into live markup.
const rawOrRcdataElements = Tools.makeMap('script,style,iframe,noscript,noembed,noframes,xmp,plaintext,textarea,title');

const probeMatches = (probe: RegExp, value: string): boolean => {
  // The probes carry the /g flag; reset the sticky lastIndex so repeated
  // calls behave like DOMPurify's internal regExpTest wrapper
  probe.lastIndex = 0;
  return probe.test(value);
};

// Re-parse sensitive characters: zero-width spaces, format/control characters
// and unpaired surrogates that content-processing pipelines commonly strip
// from serialized HTML (HugeRTE itself trims \uFEFF caret markers, see
// text/Zwsp.ts). A comment that matches the markup probe AND contains such a
// character is an mXSS vector: '<!--\uFEFF><iframe onload=...>-></body>-->'
// re-parses as a live iframe once the character is stripped, because
// '<!--\uFEFF>' becomes '<!-->' (an abruptly closed empty comment). Such
// comments are never compensated - they are left for the tripwire to remove.
// The /u flag makes the surrogate range match only *unpaired* surrogates, so valid astral
// characters (e.g. emoji) in markup comments are not treated as re-parse sensitive.
const reparseSensitiveChar = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF0-\uFFFB\uD800-\uDFFF]/u;
const reparseSensitiveCharsAll = new RegExp(reparseSensitiveChar.source, 'gu');

// Read DOM properties through their prototype getters: form controls named e.g. "tagName",
// "parentElement" or "contains" can shadow them, and the comment pre-walk runs before
// DOMPurify's own clobbering defence removes such forms.
const lookupGetter = (proto: object, name: string): ((this: unknown) => unknown) | undefined =>
  Object.getOwnPropertyDescriptor(proto, name)?.get;

const parentElementGetter = lookupGetter(window.Node.prototype, 'parentElement');
const tagNameGetter = lookupGetter(window.Element.prototype, 'tagName');
const shadowRootGetter = lookupGetter(window.Element.prototype, 'shadowRoot');
const templateContentGetter = Type.isFunction(window.HTMLTemplateElement)
  ? lookupGetter(window.HTMLTemplateElement.prototype, 'content')
  : undefined;
const nodeContains = window.Node.prototype.contains;

const getParentElement = (node: Node): Element | null =>
  Type.isFunction(parentElementGetter) ? parentElementGetter.call(node) as Element | null : node.parentElement;

const getTagName = (element: Element): string =>
  Type.isFunction(tagNameGetter) ? String(tagNameGetter.call(element)) : element.tagName;

const getShadowRoot = (element: Element): ShadowRoot | null =>
  Type.isFunction(shadowRootGetter) ? shadowRootGetter.call(element) as ShadowRoot | null : element.shadowRoot;

const getTemplateContent = (element: Element): DocumentFragment | null =>
  Type.isFunction(templateContentGetter) && getTagName(element).toLowerCase() === 'template'
    ? templateContentGetter.call(element) as DocumentFragment | null
    : null;

const containsNode = (root: Node, node: Node): boolean => nodeContains.call(root, node);

// Elements whose content serialises as raw text (never entity-escaped), so a
// "<" in their text also appears in their innerHTML and trips the element
// tripwire (elements like textarea/title are RCDATA and escape on
// serialisation, so they can never trip the probe).
// - codeElements: user-allowlisted code, preserved via save/restore
// - fallbackElements: embedded/fallback content, shell kept, text dropped
const codeElements = Tools.makeMap('script,style');
const fallbackElements = Tools.makeMap('iframe,noscript,noembed,noframes,xmp,plaintext');

// Sequences that can terminate a comment or the document when raw text is
// re-processed downstream. Raw text containing these is characteristic of the
// ZWNBSP comment-mXSS family (e.g. the '<iframe>-></body>-->' artifact left
// behind when '<!--\uFEFF><iframe onload=...>-></body>-->' is ZWSP-trimmed),
// so such fallback elements are NOT shell-preserved - the tripwire removes
// them.
const reparseBoundaryProbe = /-->|--!>|<\/body|<\/html/i;

// Original content of nodes that was temporarily neutralised while DOMPurify
// ran its tripwire; restored by the afterSanitizeElements hook. Weak keys mean
// a node removed by the tripwire is simply garbage-collected, entry and all.
const savedNodeContent = new WeakMap<Node, string>();

const getTextContent = (node: Node): string => node.textContent ?? '';

const restoreSavedNodeContent = (node: Node): void => {
  const saved = savedNodeContent.get(node);
  if (Type.isString(saved)) {
    if (NodeType.isCData(node)) {
      node.nodeValue = saved;
    } else if (NodeType.isElement(node)) {
      node.textContent = saved;
    }
  }
};

// Pad conditional comments with a leading space when they aren't allowed, so their data
// cannot be read as a conditional comment on re-parse. The padded value is what must be
// saved and restored (padding is idempotent: a leading space stops the /^\[if/ test).
const padConditionalComment = (comment: Comment, settings: DomParserSettings): void => {
  const commentValue = comment.nodeValue ?? '';
  if (!settings.allow_conditional_comments && /^\[if/i.test(commentValue)) {
    comment.nodeValue = ' ' + commentValue;
  }
};

const hasRawOrRcdataAncestor = (node: Node, root: Node): boolean => {
  const seen = new Set<Element>();
  let parent: Element | null = getParentElement(node);
  while (Type.isNonNullable(parent) && !seen.has(parent)) {
    seen.add(parent);
    if (Obj.has(rawOrRcdataElements, getTagName(parent).toLowerCase())) {
      return true;
    }
    if (parent === root) {
      break;
    }
    parent = getParentElement(parent);
  }
  return false;
};

const commentTripwireMatches = (data: string): boolean =>
  probeMatches(commentMarkupProbe, data) || commentResidualProbe.test(data);

// Characters downstream code strips (e.g. Zwsp.trim on setContent) can turn an ordinary-looking
// comment into one with markup or comment-closing sequences: '<!--\uFEFF><\uFEFFimg ...>-->'
// becomes '<!--><img ...>-->' on re-parse. Classify against both the raw and the stripped data.
const stripReparseSensitive = (value: string): string => value.replace(reparseSensitiveCharsAll, '');

// Comments that DOMPurify's comment tripwire would strip but which are legitimate content:
// markup-bearing comments (e.g. '<!-- <div>keep</div> -->' or conditional comments) with no
// residual comment-closing data, no re-parse sensitive characters, and not inside a raw-text
// or RCDATA element.
const isCompensableComment = (comment: Comment, root: Node, data: string): boolean =>
  probeMatches(commentMarkupProbe, data)
    && !commentResidualProbe.test(data)
    && !reparseSensitiveChar.test(data)
    && !hasRawOrRcdataAncestor(comment, root);

interface SavedComment {
  readonly placeholder: Text;
  readonly comment: Comment;
  readonly root: Node;
}

interface CollectedComment {
  readonly comment: Comment;
  readonly root: Node;
}

// TreeWalker does not enter <template> content or open shadow roots, both of which DOMPurify
// sanitises, so collect those subtrees explicitly.
const collectComments = (root: Node, out: CollectedComment[]): void => {
  // eslint-disable-next-line no-bitwise
  const walker = window.document.createTreeWalker(root, window.NodeFilter.SHOW_ELEMENT | window.NodeFilter.SHOW_COMMENT);
  let current: Node | null = walker.nextNode();
  while (Type.isNonNullable(current)) {
    const nodeType = current.nodeType;
    if (nodeType === NodeTypes.COMMENT) {
      out.push({ comment: current as Comment, root });
    } else if (nodeType === NodeTypes.ELEMENT) {
      const element = current as Element;
      const templateContent = getTemplateContent(element);
      if (Type.isNonNullable(templateContent)) {
        collectComments(templateContent, out);
      }
      const shadowRoot = getShadowRoot(element);
      if (Type.isNonNullable(shadowRoot)) {
        collectComments(shadowRoot, out);
      }
    }
    current = walker.nextNode();
  }
};

// DOMPurify 3.5.2's IN_PLACE pre-pass removes comments matching the markup probe before any
// hook runs (up to 3.5.1 that pre-pass called Element.prototype.remove on the Comment, which
// threw and was swallowed, so in-hook compensation happened to work). Replace every
// surviving comment with an empty text placeholder before the sanitize walk, so that:
// - comments we want to keep survive to be restored after a successful sanitize;
// - the pre-pass and the comment tripwire never see them;
// - no "<!--" remains in innerHTML during the walk, where it would otherwise make a parent
//   element whose text contains markup-like sequences trip the element probe (removing the
//   whole parent, or the root body);
// Comments that DOMPurify would remove (markup probe without being compensable, or widened
// COMMENT_UNSAFE residual data), and comments that would become unsafe after re-parse
// sensitive characters are stripped, are dropped here and not restored.
const compensateCommentsBeforeSanitize = (body: HTMLElement, settings: DomParserSettings): SavedComment[] => {
  const collected: CollectedComment[] = [];
  collectComments(body, collected);
  const saved: SavedComment[] = [];

  for (const { comment, root } of collected) {
    padConditionalComment(comment, settings);
    const data = comment.data;
    const placeholderFor = (): void => {
      const placeholder = window.document.createTextNode('');
      comment.replaceWith(placeholder);
      saved.push({ placeholder, comment, root });
    };

    if (isCompensableComment(comment, root, data)) {
      placeholderFor();
    } else if (commentTripwireMatches(data) || commentTripwireMatches(stripReparseSensitive(data))) {
      comment.remove();
    } else {
      // Ordinary comment: park it as a placeholder so it cannot contribute "<!--" to a
      // parent's innerHTML during the walk.
      placeholderFor();
    }
  }

  return saved;
};

const restoreSavedComments = (saved: SavedComment[]): void => {
  for (const { placeholder, comment, root } of saved) {
    if (containsNode(root, placeholder)) {
      placeholder.replaceWith(comment);
    }
  }
};

// DOMPurify removes an element with no element children when its textContent looks like
// markup. Compensate for the legitimate cases: allowlisted <script>/<style> code is saved,
// emptied for the duration of the tripwire check and restored afterwards; <iframe> fallback
// text is dropped while keeping the element shell. For other elements the markup-like text
// can only come from a CDATA section - CDATA is inert raw data, so it is saved, emptied and
// restored (never inside raw-text/RCDATA elements, where a CDATA payload could close the
// element on re-serialisation, and never when it contains "]]>").
const compensateRawTextElement = (element: Element, tagName: string): void => {
  const textContent = getTextContent(element);
  if (element.hasChildNodes() && !Type.isNonNullable(element.firstElementChild)
      && probeMatches(elementMarkupProbe, textContent)) {
    if (Obj.has(codeElements, tagName) && !new RegExp(`</${tagName}`, 'i').test(textContent)) {
      // Keep the allowlisted code, unless it could prematurely close the
      // element again on re-serialisation (e.g. '</script>' inside a script
      // node built programmatically)
      savedNodeContent.set(element, textContent);
      Remove.empty(SugarElement.fromDom(element));
    } else if (Obj.has(fallbackElements, tagName) && !reparseBoundaryProbe.test(textContent)) {
      // Drop the markup-like fallback text, keep the shell - unless the text
      // contains comment-boundary/document-closing sequences, in which case
      // the element is left for the tripwire to remove entirely
      Remove.empty(SugarElement.fromDom(element));
    } else if (!Obj.has(rawOrRcdataElements, tagName) && probeMatches(elementMarkupProbe, element.innerHTML)) {
      // The markup probe on innerHTML can only be satisfied by CDATA children in this
      // situation - neutralise them for the tripwire check and restore their data
      // afterwards (unless re-parse sensitive). Raw-text/RCDATA elements are excluded:
      // their CDATA children could close the element on re-serialisation.
      for (const child of Array.from(element.childNodes)) {
        const childValue = child.nodeValue ?? '';
        if (NodeType.isCData(child) && probeMatches(elementMarkupProbe, childValue)
            && !reparseSensitiveChar.test(childValue) && !/\]\]>/.test(childValue)) {
          savedNodeContent.set(child, childValue);
          child.nodeValue = '';
        }
      }
    }
  }
};

let uid = 0;
const processNode = (node: Node, settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType, evt?: UponSanitizeElementHookEvent): void => {
  const validate = settings.validate;

  if (node.nodeType === NodeTypes.COMMENT) {
    // In the DOMPurify path comments are padded and compensated before the sanitize walk;
    // this remains for the sanitize: false path.
    padConditionalComment(node as Comment, settings);
  }

  const lcTagName = evt?.tagName ?? node.nodeName.toLowerCase();

  if (scope !== 'html' && schema.isValid(scope)) {
    if (Type.isNonNullable(evt)) {
      evt.allowedTags[lcTagName] = true;
    }
    return;
  }

  // Just leave non-elements such as text and comments up to dompurify
  if (node.nodeType !== NodeTypes.ELEMENT) {
    return;
  }
  if (lcTagName === 'body') {
    // The root can carry CDATA children (xhtml), which would otherwise trip the element
    // probe on the root itself.
    if (Type.isNonNullable(evt)) {
      compensateRawTextElement(node as Element, lcTagName);
    }
    return;
  }

  // Construct the sugar element wrapper
  const element = SugarElement.fromDom(node) as SugarElement<Element>;

  // Determine if we're dealing with an internal attribute
  const isInternalElement = Attribute.has(element, internalElementAttr);

  // Cleanup bogus elements
  const bogus = Attribute.get(element, 'data-mce-bogus');
  if (!isInternalElement && Type.isString(bogus)) {
    if (Type.isNonNullable(evt)) {
      if (bogus === 'all') {
        Remove.empty(element);
      }
      evt.allowedTags[lcTagName] = false;
    } else if (bogus === 'all') {
      Remove.remove(element);
    } else {
      Remove.unwrap(element);
    }
    return;
  }

  // Determine if the schema allows the element and either add it or remove it
  const rule = schema.getElementRule(lcTagName);
  if (validate && !rule) {
    if (Type.isNonNullable(evt)) {
      if (Obj.has(schema.getSpecialElements(), lcTagName)) {
        Remove.empty(element);
      }
      evt.allowedTags[lcTagName] = false;
      return;
    }
    // If a special element is invalid, then remove the entire element instead of unwrapping
    if (Obj.has(schema.getSpecialElements(), lcTagName)) {
      Remove.remove(element);
    } else {
      Remove.unwrap(element);
    }
    return;
  } else {
    if (Type.isNonNullable(evt)) {
      evt.allowedTags[lcTagName] = true;
    }
  }

  // Validate the element using the attribute rules
  if (validate && rule && !isInternalElement) {
    // Fix the attributes for the element, unwrapping it if we have to
    Arr.each(rule.attributesForced ?? [], (attr) => {
      Attribute.set(element, attr.name, attr.value === '{$uid}' ? `mce_${uid++}` : attr.value);
    });
    Arr.each(rule.attributesDefault ?? [], (attr) => {
      if (!Attribute.has(element, attr.name)) {
        Attribute.set(element, attr.name, attr.value === '{$uid}' ? `mce_${uid++}` : attr.value);
      }
    });

    // If none of the required attributes were found then remove
    if (rule.attributesRequired && !Arr.exists(rule.attributesRequired, (attr) => Attribute.has(element, attr))) {
      if (Type.isNonNullable(evt)) {
        evt.allowedTags[lcTagName] = false;
      } else {
        Remove.unwrap(element);
      }
      return;
    }

    // If there are no attributes then remove
    if (rule.removeEmptyAttrs && Attribute.hasNone(element)) {
      if (Type.isNonNullable(evt)) {
        evt.allowedTags[lcTagName] = false;
      } else {
        Remove.unwrap(element);
      }
      return;
    }

    // Change the node name if the schema says to
    if (rule.outputName && rule.outputName !== lcTagName) {
      Replication.mutate(element, rule.outputName as keyof HTMLElementTagNameMap);
    }
  }

  // Tripwire compensation for raw-text/cdata content that survived the schema
  // validation above (only in the DOMPurify-backed sanitize path)
  if (Type.isNonNullable(evt)) {
    compensateRawTextElement(node as Element, lcTagName);
  }
};

const processAttr = (ele: Element, settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType, evt: UponSanitizeAttributeHookEvent) => {
  const tagName = ele.tagName.toLowerCase();
  const { attrName, attrValue } = evt;

  evt.keepAttr = shouldKeepAttribute(settings, schema, scope, tagName, attrName, attrValue);

  if (evt.keepAttr) {
    evt.allowedAttributes[attrName] = true;

    if (isBooleanAttribute(attrName, schema)) {
      evt.attrValue = attrName;
    }

    // We need to tell DOMPurify to forcibly keep the attribute if it's an SVG data URI and svg data URIs are allowed
    if (settings.allow_svg_data_urls && Strings.startsWith(attrValue, 'data:image/svg+xml')) {
      evt.forceKeepAttr = true;
    }
    // For internal elements always keep the attribute if the attribute name is id, class or style
  } else if (isRequiredAttributeOfInternalElement(ele, attrName)) {
    evt.forceKeepAttr = true;
  }
};

const shouldKeepAttribute = (settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType, tagName: string, attrName: string, attrValue: string): boolean => {
  // All attributes within non-HTML namespaces are considered valid,
  // but inline event handlers (onclick, onload, onbegin, etc.) are
  // never legitimate content attributes in any scope.
  if (scope !== 'html' && !Namespace.isNonHtmlElementRootName(tagName)) {
    if (isEventHandlerAttr(attrName)) {
      return false;
    }
    return true;
  }

  return !(attrName in filteredUrlAttrs && URI.isInvalidUri(settings, attrValue, tagName)) &&
    (!settings.validate || schema.isValid(tagName, attrName) || Strings.startsWith(attrName, 'data-') || Strings.startsWith(attrName, 'aria-'));
};

const isEventHandlerAttr = (name: string): boolean => /^on[a-z]/i.test(name);

const isRequiredAttributeOfInternalElement = (ele: Element, attrName: string): boolean =>
  ele.hasAttribute(internalElementAttr) && (attrName === 'id' || attrName === 'class' || attrName === 'style');

const isBooleanAttribute = (attrName: string, schema: Schema): boolean =>
  attrName in schema.getBoolAttrs();

const filterAttributes = (ele: Element, settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType): void => {
  const { attributes } = ele;
  for (let i = attributes.length - 1; i >= 0; i--) {
    const attr = attributes[i];
    const attrName = attr.name;
    const attrValue = attr.value;
    if (!shouldKeepAttribute(settings, schema, scope, ele.tagName.toLowerCase(), attrName, attrValue) && !isRequiredAttributeOfInternalElement(ele, attrName)) {
      ele.removeAttribute(attrName);
    } else if (isBooleanAttribute(attrName, schema)) {
      ele.setAttribute(attrName, attrName);
    }
  }
};

const setupPurify = (settings: DomParserSettings, schema: Schema, namespaceTracker: Namespace.NamespaceTracker): DOMPurify => {
  const purify = createDompurify();

  // We use this to add new tags to the allow-list as we parse, if we notice that a tag has been banned but it's still in the schema
  purify.addHook('uponSanitizeElement', (ele, evt) => {
    processNode(ele, settings, schema, namespaceTracker.track(ele), evt);
  });

  // Let's do the same thing for attributes
  purify.addHook('uponSanitizeAttribute', (ele, evt) => {
    processAttr(ele, settings, schema, namespaceTracker.current(), evt);
  });

  // Restore any content we temporarily neutralised to get it past the
  // SAFE_FOR_XML mXSS tripwire. This hook only runs for nodes that survived
  // the tripwire; nodes it removed never reach this point.
  purify.addHook('afterSanitizeElements', (node) => {
    restoreSavedNodeContent(node);
  });

  return purify;
};

const getPurifyConfig = (settings: DomParserSettings, mimeType: DOMParserSupportedType): Config => {
  const basePurifyConfig: Config = {
    IN_PLACE: true,
    ALLOW_UNKNOWN_PROTOCOLS: true,
    // Deliberately ban all tags and attributes by default, and then un-ban them on demand in hooks
    // #comment and #cdata-section are always allowed as they aren't controlled via the schema
    // body is also allowed due to the DOMPurify checking the root node before sanitizing
    ALLOWED_TAGS: [ '#comment', '#cdata-section', 'body' ],
    ALLOWED_ATTR: [],
    // DOMPurify replaces (does not merge) its default FORBID_CONTENTS list when an
    // array is supplied. Its default list includes tags like thead, colgroup, svg
    // and math, so disallowed elements on that list lose their children instead of
    // being unwrapped. Only keep contents forbidden for tags whose text must never
    // be hoisted: HugeRTE's raw-text/special elements (which processNode also empties
    // before banning) and selectedcontent (DOMPurify forbids its contents to avoid a
    // mirroring loop). Every other disallowed element is unwrapped by DOMPurify and
    // its children are sanitised individually by the hooks.
    FORBID_CONTENTS: [
      'iframe',
      'noembed',
      'noframes',
      'noscript',
      'plaintext',
      'script',
      'selectedcontent',
      'style',
      'textarea',
      'title',
      'xmp'
    ],
    // We sanitize in place and never read the returned TrustedHTML, so don't let every
    // DOMPurify instance try to register its own "dompurify" Trusted Types policy
    TRUSTED_TYPES_POLICY: null,
    // Keep the SAFE_FOR_XML mXSS tripwires explicitly active: they strip ZWNBSP-based
    // comment mXSS (see issue #203). The legitimate content they would otherwise remove is
    // compensated for in compensateCommentsBeforeSanitize/compensateRawTextElement above.
    SAFE_FOR_XML: true
  };
  const config = { ...basePurifyConfig };

  // Set the relevant parser mimetype
  config.PARSER_MEDIA_TYPE = mimeType;

  // Allow any URI when allowing script urls
  if (settings.allow_script_urls) {
    config.ALLOWED_URI_REGEXP = /.*/;
  // Allow anything except javascript (or similar) URIs if all html data urls are allowed
  } else if (settings.allow_html_data_urls) {
    config.ALLOWED_URI_REGEXP = /^(?!(\w+script|mhtml):)/i;
  }

  return config;
};

const sanitizeNamespaceElement = (ele: Element) => {
  // USE_PROFILES supplies the SVG allow-list (xlink:href/xlink:title included) and replaces
  // ALLOWED_ATTR. Passing an explicit ALLOWED_ATTR alongside it is ignored and makes
  // DOMPurify (3.4.18+) warn on every call, so it is omitted deliberately.
  const config: Config = {
    IN_PLACE: true,
    USE_PROFILES: {
      html: true,
      svg: true,
      svgFilters: true
    },
    TRUSTED_TYPES_POLICY: null
  };

  createDompurify().sanitize(ele, config);

  return ele.innerHTML;
};

const getSanitizer = (settings: DomParserSettings, schema: Schema): Sanitizer => {
  const namespaceTracker = Namespace.createNamespaceTracker();

  if (settings.sanitize) {
    const purify = setupPurify(settings, schema, namespaceTracker);
    const sanitizeHtmlElement = (body: HTMLElement, mimeType: MimeType) => {
      try {
        const savedComments = compensateCommentsBeforeSanitize(body, settings);
        purify.sanitize(body, getPurifyConfig(settings, mimeType));
        restoreSavedComments(savedComments);
      } catch (e) {
        // Fail closed: never restore comments on failure, and empty the body so no
        // unsanitised content remains. Element.prototype.replaceChildren is called directly
        // so a clobbered element property (e.g. <form><input name="replaceChildren">) cannot
        // shadow it. This also covers DOMPurify's post-walk discarded-node throw, which sits
        // outside its own fail-closed try block.
        try {
          window.Element.prototype.replaceChildren.call(body);
        } catch {
          // ignore: the body is not an Element
        }
        throw e;
      } finally {
        purify.removed = [];
        namespaceTracker.reset();
      }
    };

    return {
      sanitizeHtmlElement,
      sanitizeNamespaceElement
    };
  } else {
    const sanitizeHtmlElement = (body: HTMLElement, _mimeType: MimeType) => {
      try {
        // eslint-disable-next-line no-bitwise
        const nodeIterator = document.createNodeIterator(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_TEXT);
        let node;
        while ((node = nodeIterator.nextNode())) {
          const currentScope = namespaceTracker.track(node);

          processNode(node, settings, schema, currentScope);
          if (NodeType.isElement(node)) {
            filterAttributes(node, settings, schema, currentScope);
          }
        }
      } finally {
        namespaceTracker.reset();
      }
    };

    const sanitizeNamespaceElement = Fun.noop;

    return {
      sanitizeHtmlElement,
      sanitizeNamespaceElement
    };
  }
};

export {
  getSanitizer,
  internalElementAttr
};
