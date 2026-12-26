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

// Case-insensitive attribute lookup for HTML elements in XHTML mode: schema attribute names are
// lowercase while DOMPurify/XHTML keep the source case (e.g. SRC). SVG/MathML attributes are
// case-sensitive and keep exact matching.
const elementGetAttributeNames = window.Element.prototype.getAttributeNames;
const elementHasAttribute = window.Element.prototype.hasAttribute;
const elementSetAttribute = window.Element.prototype.setAttribute;

const findSchemaAttributeName = (element: Element, name: string, caseInsensitive: boolean): string | undefined => {
  if (caseInsensitive) {
    const lcName = name.toLowerCase();
    const names = elementGetAttributeNames.call(element) as string[];
    for (const attrName of names) {
      if (attrName.toLowerCase() === lcName) {
        return attrName;
      }
    }
    return undefined;
  }
  return elementHasAttribute.call(element, name) ? name : undefined;
};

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

// Cached Document methods and node filter constants: the pre-walk runs before DOMPurify's
// clobbering defence and host-page elements can shadow document.createTreeWalker /
// document.createTextNode through named properties ([LegacyOverrideBuiltins]).
const documentCreateTreeWalker = window.Document.prototype.createTreeWalker;
const documentCreateTextNode = window.Document.prototype.createTextNode;
const ownerDocumentGetter = lookupGetter(window.Node.prototype, 'ownerDocument');
const SHOW_ELEMENT = 1;
const SHOW_CDATA_SECTION = 8;
const SHOW_COMMENT = 128;

const getOwnerDocument = (node: Node): Document =>
  Type.isFunction(ownerDocumentGetter) ? ownerDocumentGetter.call(node) as Document : (node.ownerDocument ?? window.document);

interface SavedNode {
  readonly placeholder: Text;
  readonly node: Comment | CDATASection;
  readonly root: Node;
}

interface CollectedNode {
  readonly node: Comment | CDATASection;
  readonly root: Node;
}

// TreeWalker does not enter <template> content or open shadow roots, both of which DOMPurify
// sanitises, so collect those subtrees explicitly. CDATA sections are collected too: DOMPurify
// allows them through, and when serialised in HTML a CDATA section is parsed as a bogus comment
// that ends at the first '>', so markup inside one becomes live.
const collectSpecialNodes = (root: Node, out: CollectedNode[]): void => {
  const ownerDoc = getOwnerDocument(root);
  // eslint-disable-next-line no-bitwise
  const walker = documentCreateTreeWalker.call(ownerDoc, root, SHOW_ELEMENT | SHOW_COMMENT | SHOW_CDATA_SECTION) as TreeWalker;
  let current: Node | null = walker.nextNode();
  while (Type.isNonNullable(current)) {
    if (NodeType.isComment(current) || NodeType.isCData(current)) {
      out.push({ node: current, root });
    } else if (NodeType.isElement(current)) {
      const templateContent = getTemplateContent(current);
      if (Type.isNonNullable(templateContent)) {
        collectSpecialNodes(templateContent, out);
      }
      const shadowRoot = getShadowRoot(current);
      if (Type.isNonNullable(shadowRoot)) {
        collectSpecialNodes(shadowRoot, out);
      }
    }
    current = walker.nextNode();
  }
};

// DOMPurify 3.5.2's IN_PLACE pre-pass removes comments matching the markup probe before any
// hook runs (up to 3.5.1 that pre-pass called Element.prototype.remove on the Comment, which
// threw and was swallowed, so in-hook compensation happened to work). Replace every
// surviving comment/CDATA node with an empty text placeholder before the sanitize walk, so:
// - nodes we want to keep are restored after a successful sanitize;
// - the pre-pass, the comment tripwire and DOMPurify's element probes never see them;
// - no "<!--" or "<![CDATA[" remains in innerHTML during the walk, where it would otherwise
//   make a parent element whose text contains markup-like sequences trip the element probe.
// Comments that DOMPurify would remove (markup probe without being compensable, or widened
// COMMENT_UNSAFE residual data), and comments that would become unsafe after re-parse
// sensitive characters are stripped, are dropped and not restored. Comments inside raw-text/
// RCDATA elements are always dropped: in XHTML they become literal RCDATA content on HTML
// serialisation. CDATA sections are dropped when inside raw-text/RCDATA elements, contain
// re-parse sensitive characters, or contain "<" or ">" (which would break out of HTML's
// bogus-comment parse of "<![CDATA[...").
const prepareBeforeSanitize = (body: HTMLElement, settings: DomParserSettings): SavedNode[] => {
  const collected: CollectedNode[] = [];
  collectSpecialNodes(body, collected);
  const ownerDoc = getOwnerDocument(body);
  const saved: SavedNode[] = [];

  const park = (node: Comment | CDATASection, root: Node): void => {
    const placeholder = documentCreateTextNode.call(ownerDoc, '') as Text;
    node.replaceWith(placeholder);
    saved.push({ placeholder, node, root });
  };

  for (const { node, root } of collected) {
    if (NodeType.isComment(node)) {
      padConditionalComment(node, settings);
      const data = node.data;
      if (hasRawOrRcdataAncestor(node, root)) {
        node.remove();
      } else if (isCompensableComment(node, root, data)) {
        park(node, root);
      } else if (commentTripwireMatches(data) || commentTripwireMatches(stripReparseSensitive(data))) {
        node.remove();
      } else {
        // Ordinary comment: park it as a placeholder so it cannot contribute "<!--" to a
        // parent's innerHTML during the walk.
        park(node, root);
      }
    } else {
      const cdata = node as CDATASection;
      const data = cdata.data;
      const stripped = stripReparseSensitive(data);
      const unsafe = hasRawOrRcdataAncestor(cdata, root)
        || /[<>]/.test(data)
        || /[<>]/.test(stripped)
        || data.indexOf(']]>') !== -1
        || reparseSensitiveChar.test(data);
      if (unsafe) {
        cdata.remove();
      } else {
        park(cdata, root);
      }
    }
  }

  return saved;
};

const restoreSavedNodes = (saved: SavedNode[]): void => {
  for (const { placeholder, node, root } of saved) {
    if (containsNode(root, placeholder)) {
      placeholder.replaceWith(node);
    }
  }
};

// DOMPurify removes an element with no element children when its textContent looks like
// markup. Compensate for the legitimate cases: allowlisted <script>/<style> code is saved,
// emptied for the duration of the tripwire check and restored afterwards; <iframe> fallback
// text is dropped while keeping the element shell. Probes run on both the raw text and the
// text with re-parse sensitive characters stripped, because downstream trimming could reveal
// markup (or a closing tag) the raw probe misses. CDATA sections are handled by
// prepareBeforeSanitize and are not present here anymore.
const compensateRawTextElement = (element: Element, tagName: string, mimeType: MimeType): void => {
  const textContent = getTextContent(element);
  const strippedText = stripReparseSensitive(textContent);
  const rawMarkup = probeMatches(elementMarkupProbe, textContent);
  const strippedMarkup = probeMatches(elementMarkupProbe, strippedText);
  // DOMPurify lowercases tag names in text/html (transformCaseFunc), so its lowercase
  // tripwire tables always see HTML tags; in xhtml the source case is kept, so only
  // already-lowercase tags match them.
  const originalTag = getTagName(element);
  const tripwireSeesTag = mimeType === 'text/html' || originalTag === originalTag.toLowerCase();

  if (element.hasChildNodes() && !Type.isNonNullable(element.firstElementChild) && (rawMarkup || strippedMarkup)) {
    if (Obj.has(codeElements, tagName)) {
      const closesRaw = new RegExp(`</${tagName}`, 'i').test(textContent);
      const closesStripped = new RegExp(`</${tagName}`, 'i').test(strippedText);
      if (!closesRaw && !closesStripped) {
        // Keep the allowlisted code, unless it could prematurely close the element again on
        // re-serialisation (e.g. '</script>' inside a script node built programmatically).
        savedNodeContent.set(element, textContent);
        Remove.empty(SugarElement.fromDom(element));
      } else if (!rawMarkup || !tripwireSeesTag) {
        // Obfuscated closing sequence or non-lowercase tag (DOMPurify's tripwire uses
        // lowercase tag names and unstripped text, so it would not see this): drop the code.
        Remove.empty(SugarElement.fromDom(element));
      }
      // else: raw markup plus a closing tag; DOMPurify's tripwire removes the element.
    } else if (Obj.has(fallbackElements, tagName)) {
      // In text/html, entity-escaped fallback text (innerHTML probe false) is left for
      // DOMPurify (which removes the malformed element); in xhtml the innerHTML probe is
      // unreliable across engines, so only the text probe is used. Markup that only appears
      // after stripping re-parse sensitive characters is invisible to DOMPurify's own probe,
      // so always drop it.
      const innerHtmlMatches = mimeType === 'application/xhtml+xml' || probeMatches(elementMarkupProbe, element.innerHTML);
      const obfuscatedOnly = strippedMarkup && !rawMarkup;
      const canCompensate = innerHtmlMatches || obfuscatedOnly;
      if (canCompensate && (!(rawMarkup && reparseBoundaryProbe.test(textContent)) || !tripwireSeesTag)) {
        Remove.empty(SugarElement.fromDom(element));
      }
    }
  }
};

let uid = 0;
const processNode = (node: Node, settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType, mimeType: MimeType, evt?: UponSanitizeElementHookEvent): void => {
  const validate = settings.validate;

  if (node.nodeType === NodeTypes.COMMENT) {
    // In the DOMPurify path comments are padded and compensated before the sanitize walk;
    // this remains for the sanitize: false path.
    padConditionalComment(node as Comment, settings);
  }

  // DOMPurify does not lowercase tag names in XHTML mode, so keep the exact key for the
  // allowedTags map while validating against the schema/our lowercase maps.
  const tagName = evt?.tagName ?? node.nodeName;
  const lcTagName = tagName.toLowerCase();

  if (scope !== 'html' && schema.isValid(scope)) {
    if (Type.isNonNullable(evt)) {
      evt.allowedTags[tagName] = true;
    }
    return;
  }

  // Just leave non-elements such as text and comments up to dompurify
  if (node.nodeType !== NodeTypes.ELEMENT) {
    return;
  }
  if (lcTagName === 'body') {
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
      evt.allowedTags[tagName] = false;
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
      evt.allowedTags[tagName] = false;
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
      evt.allowedTags[tagName] = true;
    }
  }

  // Validate the element using the attribute rules
  if (validate && rule && !isInternalElement) {
    const caseInsensitiveAttrs = scope === 'html';
    const setSchemaAttr = (name: string, value: string): void => {
      const existing = findSchemaAttributeName(element.dom, name, caseInsensitiveAttrs);
      elementSetAttribute.call(element.dom, existing ?? name, value);
    };

    // Fix the attributes for the element, unwrapping it if we have to
    Arr.each(rule.attributesForced ?? [], (attr) => {
      setSchemaAttr(attr.name, attr.value === '{$uid}' ? `mce_${uid++}` : attr.value);
    });
    Arr.each(rule.attributesDefault ?? [], (attr) => {
      if (findSchemaAttributeName(element.dom, attr.name, caseInsensitiveAttrs) === undefined) {
        setSchemaAttr(attr.name, attr.value === '{$uid}' ? `mce_${uid++}` : attr.value);
      }
    });

    // If none of the required attributes were found then remove
    if (rule.attributesRequired && !Arr.exists(rule.attributesRequired, (attr) => findSchemaAttributeName(element.dom, attr, caseInsensitiveAttrs) !== undefined)) {
      if (Type.isNonNullable(evt)) {
        evt.allowedTags[tagName] = false;
      } else {
        Remove.unwrap(element);
      }
      return;
    }

    // If there are no attributes then remove
    if (rule.removeEmptyAttrs && Attribute.hasNone(element)) {
      if (Type.isNonNullable(evt)) {
        evt.allowedTags[tagName] = false;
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
    compensateRawTextElement(node as Element, lcTagName, mimeType);
  }
};

const processAttr = (ele: Element, settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType, evt: UponSanitizeAttributeHookEvent) => {
  const tagName = getTagName(ele).toLowerCase();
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
  // XHTML mode keeps the source case for tag and attribute names, so validate lowercase names.
  const lcTagName = tagName.toLowerCase();
  const lcAttrName = attrName.toLowerCase();
  // All attributes within non-HTML namespaces are considered valid,
  // but inline event handlers (onclick, onload, onbegin, etc.) are
  // never legitimate content attributes in any scope.
  if (scope !== 'html' && !Namespace.isNonHtmlElementRootName(lcTagName)) {
    if (isEventHandlerAttr(lcAttrName)) {
      return false;
    }
    return true;
  }

  return !(lcAttrName in filteredUrlAttrs && URI.isInvalidUri(settings, attrValue, lcTagName)) &&
    (!settings.validate || schema.isValid(lcTagName, lcAttrName) || Strings.startsWith(lcAttrName, 'data-') || Strings.startsWith(lcAttrName, 'aria-'));
};

const isEventHandlerAttr = (name: string): boolean => /^on[a-z]/i.test(name);

const isRequiredAttributeOfInternalElement = (ele: Element, attrName: string): boolean => {
  const lcAttrName = attrName.toLowerCase();
  return ele.hasAttribute(internalElementAttr) && (lcAttrName === 'id' || lcAttrName === 'class' || lcAttrName === 'style');
};

const isBooleanAttribute = (attrName: string, schema: Schema): boolean =>
  attrName.toLowerCase() in schema.getBoolAttrs();

const filterAttributes = (ele: Element, settings: DomParserSettings, schema: Schema, scope: Namespace.NamespaceType): void => {
  const { attributes } = ele;
  for (let i = attributes.length - 1; i >= 0; i--) {
    const attr = attributes[i];
    const attrName = attr.name;
    const attrValue = attr.value;
    if (!shouldKeepAttribute(settings, schema, scope, getTagName(ele).toLowerCase(), attrName, attrValue) && !isRequiredAttributeOfInternalElement(ele, attrName)) {
      ele.removeAttribute(attrName);
    } else if (isBooleanAttribute(attrName, schema)) {
      ele.setAttribute(attrName, attrName);
    }
  }
};

const setupPurify = (settings: DomParserSettings, schema: Schema, namespaceTracker: Namespace.NamespaceTracker, currentMimeType: { value: MimeType }): DOMPurify => {
  const purify = createDompurify();

  // We use this to add new tags to the allow-list as we parse, if we notice that a tag has been banned but it's still in the schema
  purify.addHook('uponSanitizeElement', (ele, evt) => {
    processNode(ele, settings, schema, namespaceTracker.track(ele), currentMimeType.value, evt);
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
    // Deliberately ban all tags and attributes by default, and then un-ban them on demand in hooks.
    // #comment is always allowed as it isn't controlled via the schema. CDATA sections are parked
    // as text placeholders by prepareBeforeSanitize and must not be allowed through here: in HTML
    // a CDATA section parses as a bogus comment that ends at the first ">".
    // body is also allowed due to the DOMPurify checking the root node before sanitizing
    ALLOWED_TAGS: [ '#comment', 'body' ],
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
  const currentMimeType: { value: MimeType } = { value: 'text/html' };

  if (settings.sanitize) {
    const purify = setupPurify(settings, schema, namespaceTracker, currentMimeType);
    const sanitizeHtmlElement = (body: HTMLElement, mimeType: MimeType) => {
      currentMimeType.value = mimeType;
      try {
        const savedNodes = prepareBeforeSanitize(body, settings);
        purify.sanitize(body, getPurifyConfig(settings, mimeType));
        restoreSavedNodes(savedNodes);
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

          processNode(node, settings, schema, currentScope, 'text/html');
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
