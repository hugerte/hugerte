import { describe, it } from '@ephox/bedrock-client';
import { LegacyUnit, TinyAssertions, TinyHooks } from '@ephox/wrap-mcagar';
import { assert } from 'chai';

import Editor from 'hugerte/core/api/Editor';
import Plugin from 'hugerte/plugins/lists/Plugin';

describe('browser.hugerte.plugins.lists.DirectListTextTest', () => {
  const hook = TinyHooks.bddSetupLight<Editor>({
    plugins: 'lists',
    base_url: '/project/hugerte/js/hugerte'
  }, [ Plugin ]);

  const execOnItem = (editor: Editor, selector: string, command: string): string => {
    LegacyUnit.setSelection(editor, selector, 0);
    editor.execCommand(command);
    return editor.getBody().innerHTML;
  };

  for (const tag of [ 'ul', 'ol' ]) {
    for (const command of [ 'InsertOrderedList', 'InsertUnorderedList', 'Indent', 'Outdent', 'RemoveList' ]) {
      it(`${command} handles direct text children of ${tag}`, () => {
        const editor = hook.editor();
        editor.setContent(`<${tag}><li>first</li><li>a</li><li>middle</li><li>b</li><li>last</li></${tag}>`);
        const expected = execOnItem(editor, `${tag} > li:nth-child(2)`, command);

        editor.setContent(`<${tag}><li>a</li><li>b</li></${tag}>`);
        const list = editor.getBody().firstElementChild as HTMLElement;
        list.prepend('first');
        list.lastElementChild?.before('mid', 'dle');
        list.append('last');
        assert.equal(execOnItem(editor, `${tag} > li:first-child`, command), expected);
      });
    }
  }

  it('Outdent handles text and a comment in a nested list', () => {
    const editor = hook.editor();
    editor.setContent('<ul><li>a<ol><!-- comment --><li>stray</li><li>b</li></ol></li></ul>');
    const expected = execOnItem(editor, 'ol > li:nth-child(2)', 'Outdent');

    editor.setContent('<ul><li>a<ol><!-- comment --><li>b</li></ol></li></ul>');
    const list = editor.getBody().querySelector('ol') as HTMLOListElement;
    list.firstElementChild?.before('stray');
    assert.equal(execOnItem(editor, 'ol > li', 'Outdent'), expected);
  });

  it('Outdent ignores empty and whitespace-only text children', () => {
    const editor = hook.editor();
    editor.setContent('<ul><li>a</li><li>b</li></ul>');
    const expected = execOnItem(editor, 'li', 'Outdent');

    editor.setContent('<ul><li>a</li><li>b</li></ul>');
    const list = editor.getBody().firstElementChild as HTMLElement;
    list.prepend('', ' \n\t');
    assert.equal(execOnItem(editor, 'li', 'Outdent'), expected);
  });

  it('Outdent handles a caret inside a direct text child', () => {
    const editor = hook.editor();
    editor.setContent('<ul><li>a</li></ul>');
    const list = editor.getBody().querySelector('ul') as HTMLUListElement;
    const text = editor.getDoc().createTextNode('stray');
    list.prepend(text);
    LegacyUnit.setSelection(editor, text, 2);

    editor.execCommand('Outdent');

    assert.equal(editor.getBody().textContent, 'straya');
    assert.isTrue(Array.from(editor.getBody().querySelectorAll('ul')).every((list) => list.childNodes.length === list.children.length));
  });

  it('InsertOrderedList normalizes direct text in multiple selected lists', () => {
    const editor = hook.editor();
    editor.setContent('<ul><li>a</li></ul><ul><li>b</li></ul>');
    const [ first, second ] = Array.from(editor.getBody().querySelectorAll('ul'));
    first.append('first');
    second.prepend('second');
    LegacyUnit.setSelection(editor, 'ul:first-child > li', 0, 'ul:last-child > li', 1);

    editor.execCommand('InsertOrderedList');

    TinyAssertions.assertRawContent(editor, '<ol><li>a</li><li>first</li></ol><ol><li>second</li><li>b</li></ol>');
  });
});
