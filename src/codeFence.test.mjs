import assert from 'node:assert/strict';
import test from 'node:test';
import { detectFenceLanguage, wrapCodeBlock } from './codeFence.mjs';

test('plain prose and notes stay text', () => {
  assert.equal(detectFenceLanguage('Обычный абзац про редактор.'), 'text');
  assert.equal(detectFenceLanguage('TODO: fix later'), 'text');
  assert.equal(detectFenceLanguage('return to the start of the class'), 'text');
  assert.equal(detectFenceLanguage('a class of objects in the model'), 'text');
  assert.equal(detectFenceLanguage(''), 'text');
  assert.equal(detectFenceLanguage('   \n'), 'text');
  assert.equal(detectFenceLanguage('{ color: red }'), 'text');
});

test('php, js, html, and css are recognized from a clear sample', () => {
  assert.equal(detectFenceLanguage('<?php\necho $name;\n'), 'php');
  assert.equal(detectFenceLanguage('$user = new User();\n$user->save();'), 'php');
  assert.equal(detectFenceLanguage('<?= $title ?>'), 'php');

  assert.equal(detectFenceLanguage('const n = 1;\nfunction add(a, b) { return a + b; }'), 'js');
  assert.equal(detectFenceLanguage('items.map(x => x.id)'), 'js');
  assert.equal(detectFenceLanguage('class Foo {\n  constructor() {}\n}'), 'js');
  assert.equal(detectFenceLanguage("document.querySelector('#app')"), 'js');
  assert.equal(detectFenceLanguage('const view = <div className="card" />'), 'js');

  assert.equal(detectFenceLanguage('<p>Hello</p>'), 'html');
  assert.equal(detectFenceLanguage('<!DOCTYPE html>\n<html><body><p>Hi</p></body></html>'), 'html');
  assert.equal(detectFenceLanguage('<div>const x = 1</div>'), 'html');

  assert.equal(detectFenceLanguage('.card {\n  color: red;\n  padding: 8px;\n}'), 'css');
  assert.equal(detectFenceLanguage('color: #333;\nfont-size: 14px;\nmargin: 0;'), 'css');
  assert.equal(detectFenceLanguage('@media (max-width: 600px) {\n  .a { color: red }\n}'), 'css');
});

test('wrap puts the language on the opening fence and keeps the selection on the body', () => {
  const block = wrapCodeBlock('просто текст');
  assert.equal(block.lang, 'text');
  assert.equal(block.formatted, '```text\nпросто текст\n```');
  assert.equal(block.formatted.slice(block.contentStart, block.contentEnd), 'просто текст');

  const code = wrapCodeBlock('const x = 1;');
  assert.equal(code.formatted.startsWith('```js\n'), true);
  assert.equal(code.formatted.slice(code.contentStart, code.contentEnd), 'const x = 1;');
});
