import assert from 'node:assert/strict';
import test from 'node:test';
import { isWrappedByMarker, toggleInlineMarker } from './inlineFormat.mjs';

function apply(value, needle, marker, placeholder) {
  const start = value.indexOf(needle);
  assert.notEqual(start, -1, needle);
  return toggleInlineMarker(value, start, start + needle.length, marker, placeholder);
}

test('highlighting a fragment next to an earlier one keeps both spans', () => {
  const first = toggleInlineMarker('hello world and later', 0, 5, '==');
  assert.equal(first.value, '==hello== world and later');

  const second = apply(first.value, 'world', '==');
  assert.equal(second.value, '==hello== ==world== and later');
  assert.equal(second.value.slice(second.selectionStart, second.selectionEnd), 'world');
  assert.equal(second.toggledOff, false);
});

test('a later marker must not swallow the previous highlight', () => {
  const value = '==hello== world and ==later==';
  assert.equal(isWrappedByMarker(value, value.indexOf('world'), value.indexOf('world') + 5, '=='), false);

  const result = apply(value, 'world', '==');
  assert.equal(result.value, '==hello== ==world== and ==later==');
  assert.equal(result.value.slice(result.selectionStart, result.selectionEnd), 'world');
});

test('bold next to an earlier bold span with another bold later stays separate', () => {
  const value = '**hello** world and **later**';
  const result = apply(value, 'world', '**');
  assert.equal(result.value, '**hello** **world** and **later**');
  assert.equal(result.value.slice(result.selectionStart, result.selectionEnd), 'world');
});

test('turning a wrapped fragment off leaves the selection on that fragment', () => {
  const value = '==hello world==';
  const start = value.indexOf('hello');
  const result = toggleInlineMarker(value, start, start + 'hello'.length, '==');
  assert.equal(result.value, 'hello world');
  assert.equal(result.value.slice(result.selectionStart, result.selectionEnd), 'hello');
});

test('turning off the second of two highlights does not erase the first', () => {
  const value = '==hello== ==world==';
  const result = apply(value, 'world', '==');
  assert.equal(result.value, '==hello== world');
  assert.equal(result.value.slice(result.selectionStart, result.selectionEnd), 'world');
});

test('adjacent fragments without a space both get their own highlight', () => {
  const first = toggleInlineMarker('helloworld', 0, 5, '==');
  const result = apply(first.value, 'world', '==');
  assert.equal(result.value, '==hello====world==');
  assert.equal(result.value.slice(result.selectionStart, result.selectionEnd), 'world');
});

test('italic marker does not treat a bold run as italics', () => {
  const value = '**hello** world';
  const start = value.indexOf('hello');
  assert.equal(isWrappedByMarker(value, start, start + 5, '*'), false);
});

test('inline code does not pair across a newline', () => {
  const value = '`hello`\nworld `later`';
  const start = value.indexOf('world');
  assert.equal(isWrappedByMarker(value, start, start + 5, '`', { singleLine: true }), false);
  const result = toggleInlineMarker(value, start, start + 5, '`', 'код', { singleLine: true });
  assert.equal(result.value, '`hello`\n`world` `later`');
});
