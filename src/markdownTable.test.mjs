import assert from 'node:assert/strict';
import test from 'node:test';
import { marked } from 'marked';
import {
  blankMarkdownTable,
  delimitersFromChoice,
  expandExtraDelimiters,
  placeMarkdownBlock,
  textToMarkdownTable
} from './markdownTable.mjs';

test('tab-separated lines become a table with the first row as header', () => {
  const result = textToMarkdownTable(
    'Имя\tРоль\nАнна\tРедактор\n',
    delimitersFromChoice(['lf'], ''),
    delimitersFromChoice(['tab'], '')
  );
  assert.equal(result.ok, true);
  assert.equal(
    result.markdown,
    [
      '| Имя | Роль |',
      '| --- | --- |',
      '| Анна | Редактор |'
    ].join('\n')
  );
  const html = marked.parse(result.markdown);
  assert.match(html, /<table>/);
  assert.match(html, /<th>Имя<\/th>/);
  assert.match(html, /<td>Анна<\/td>/);
});

test('CRLF is one row break and a short row is padded', () => {
  const result = textToMarkdownTable(
    'a\tb\r\nc\r\n',
    delimitersFromChoice(['lf'], ''),
    delimitersFromChoice(['tab'], '')
  );
  assert.equal(result.ok, true);
  assert.equal(result.markdown, '| a | b |\n| --- | --- |\n| c |  |');
});

test('comma, semicolon, and an escaped tab in the extra field all split cells', () => {
  const cells = delimitersFromChoice(['comma', 'semicolon'], '\\t|');
  assert.deepEqual(cells, [',', ';', '\t', '|']);
  const result = textToMarkdownTable(
    'a,b;c\td',
    delimitersFromChoice(['lf'], ''),
    cells
  );
  assert.equal(result.ok, true);
  assert.equal(result.markdown, '| a | b | c | d |\n| --- | --- | --- | --- |');
});

test('a pipe inside a cell is escaped and a leftover line break becomes <br>', () => {
  const result = textToMarkdownTable(
    'a|b\tc',
    delimitersFromChoice(['lf'], ''),
    delimitersFromChoice(['tab'], '')
  );
  assert.equal(result.ok, true);
  assert.equal(result.markdown, '| a\\|b | c |\n| --- | --- |');
  const html = marked.parse(result.markdown);
  assert.match(html, /<table>/);
  assert.match(html, /a\|b/);
  const withBreak = textToMarkdownTable(
    'a\nb;c',
    delimitersFromChoice([], ';'),
    delimitersFromChoice([], '')
  );
  assert.equal(withBreak.ok, true);
  assert.equal(withBreak.markdown, '| a<br>b |\n| --- |\n| c |');
});

test('a sign chosen as both breaks is only a row break', () => {
  const result = textToMarkdownTable(
    'a,b,c',
    delimitersFromChoice(['comma'], ''),
    delimitersFromChoice(['comma'], '')
  );
  assert.equal(result.ok, true);
  assert.equal(
    result.markdown,
    '| a |\n| --- |\n| b |\n| c |'
  );
});

test('without the header option the parsed rows stay in the body', () => {
  const result = textToMarkdownTable(
    'один\tдва',
    delimitersFromChoice(['lf'], ''),
    delimitersFromChoice(['tab'], ''),
    { firstRowIsHeader: false }
  );
  assert.equal(result.ok, true);
  assert.equal(result.markdown, '| Столбец 1 | Столбец 2 |\n| --- | --- |\n| один | два |');
});

test('empty fragment and a missing row break are refused', () => {
  assert.equal(textToMarkdownTable('   \n\t', ['\n'], ['\t']).ok, false);
  assert.equal(textToMarkdownTable('a', [], ['\t']).ok, false);
});

test('extra field keeps a typed space and reads \\\\ as a backslash', () => {
  assert.deepEqual(expandExtraDelimiters(' \\t'), [' ', '\t']);
  assert.deepEqual(expandExtraDelimiters('\\\\'), ['\\']);
});

test('blank table uses the asked size and rejects a zero size', () => {
  const result = blankMarkdownTable(3, 2);
  assert.equal(result.ok, true);
  assert.equal(
    result.markdown,
    [
      '| Столбец 1 | Столбец 2 |',
      '| --- | --- |',
      '|   |   |',
      '|   |   |'
    ].join('\n')
  );
  assert.equal(blankMarkdownTable(0, 2).ok, false);
  assert.equal(blankMarkdownTable(2, 31).ok, false);
  const html = marked.parse(result.markdown);
  assert.match(html, /<table>/);
  assert.match(html, /<th>Столбец 1<\/th>/);
});

test('a block is placed on its own lines and replaces the selection', () => {
  const atEnd = placeMarkdownBlock('абзац', 5, 5, '| a |\n| --- |');
  assert.equal(atEnd.value, 'абзац\n| a |\n| --- |\n');
  assert.equal(atEnd.caret, atEnd.value.length);

  const replaced = placeMarkdownBlock('до СТАРОЕ после', 3, 9, '| a |\n| --- |');
  assert.equal(replaced.value, 'до \n| a |\n| --- |\n после');
});
