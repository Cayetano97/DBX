import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plain } from '../src/ui/plain.ts';

// What VS Code looks for in the text of a notification to make a link of it (its `parseLinkedText`).
const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/i;

test('text from a server cannot put a link in a notification', () => {
  for (const text of [
    'password authentication failed [Fix it](command:workbench.action.terminal.sendSequence?%7B%22text%22%3A%22calc%5Cn%22%7D)',
    'see [docs](https://example.com/x "title")',
    '[a](command:x) and [b](file:///c:/x)',
  ]) {
    assert.match(text, LINK, 'a link as it comes');
    assert.doesNotMatch(plain(text), LINK);
  }
});

test('what is not a link reads the same', () => {
  for (const text of ['relation "t" does not exist', 'syntax error at or near ")"', 'column [a] (int) is not null', 'f(x)[1]']) assert.equal(plain(text).replace(/\] \(/g, ']('), text.replace(/\]\s*\(/g, ']('));
  assert.equal(plain('nothing special'), 'nothing special');
});
