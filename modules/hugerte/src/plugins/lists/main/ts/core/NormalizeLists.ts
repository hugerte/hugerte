import { Arr } from '@ephox/katamari';
import { Insert, InsertAll, SugarElement, SugarNode, Traverse } from '@ephox/sugar';

import DOMUtils from 'hugerte/core/api/dom/DOMUtils';
import Tools from 'hugerte/core/api/util/Tools';

import * as NodeType from './NodeType';

const DOM = DOMUtils.DOM;

const normalizeListText = (list: SugarElement<Element>): SugarElement<Node>[] =>
  Arr.bind(Arr.groupBy(Traverse.children(list), SugarNode.isText), (children) => {
    const first = children[0];
    if (!SugarNode.isText(first)) {
      return children;
    } else if (Arr.forall(children, (child) => /^[ \t\r\n\f]*$/.test(child.dom.textContent ?? ''))) {
      return [];
    } else {
      const item = SugarElement.fromTag('li', list.dom.ownerDocument);
      Insert.before(first, item);
      InsertAll.append(item, children);
      return [ item ];
    }
  });

const normalizeList = (dom: DOMUtils, list: HTMLUListElement | HTMLOListElement): void => {
  const parentNode = list.parentElement;

  // Move UL/OL to previous LI if it's the only child of a LI
  if (parentNode && parentNode.nodeName === 'LI' && parentNode.firstChild === list) {
    const sibling = parentNode.previousSibling;
    if (sibling && sibling.nodeName === 'LI') {
      sibling.appendChild(list);

      if (NodeType.isEmpty(dom, parentNode)) {
        DOM.remove(parentNode);
      }
    } else {
      DOM.setStyle(parentNode, 'listStyleType', 'none');
    }
  }

  // Append OL/UL to previous LI if it's in a parent OL/UL i.e. old HTML4
  if (NodeType.isListNode(parentNode)) {
    const sibling = parentNode.previousSibling;
    if (sibling && sibling.nodeName === 'LI') {
      sibling.appendChild(list);
    }
  }
};

const normalizeLists = (dom: DOMUtils, element: Element): void => {
  const lists = Tools.grep(dom.select<HTMLUListElement | HTMLOListElement>('ol,ul', element));
  Tools.each(lists, (list) => {
    normalizeList(dom, list);
  });
};

export {
  normalizeList,
  normalizeLists,
  normalizeListText
};
