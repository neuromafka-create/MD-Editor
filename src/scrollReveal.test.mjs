import assert from 'node:assert/strict';
import test from 'node:test';
import { computeScrollToReveal, matchOrdinal, nthIndexOf } from './scrollReveal.mjs';

test('keeps scroll when the fragment is already visible', () => {
  assert.equal(computeScrollToReveal({
    scrollTop: 100,
    viewSize: 200,
    focusTop: 140,
    focusBottom: 160,
    margin: 20
  }), 100);
});

test('scrolls up when the fragment is above the viewport', () => {
  assert.equal(computeScrollToReveal({
    scrollTop: 400,
    viewSize: 200,
    focusTop: 50,
    focusBottom: 70,
    margin: 20
  }), 30);
});

test('scrolls down when the fragment is below the viewport', () => {
  assert.equal(computeScrollToReveal({
    scrollTop: 0,
    viewSize: 200,
    focusTop: 500,
    focusBottom: 520,
    margin: 20
  }), 340);
});

test('pins a fragment taller than the viewport by the cursor anchor', () => {
  assert.equal(computeScrollToReveal({
    scrollTop: 0,
    viewSize: 200,
    focusTop: 1000,
    focusBottom: 2000,
    margin: 20,
    anchorTop: 1500
  }), 1480);
});

test('match ordinal follows the source occurrence used by search', () => {
  const text = 'one two one two';
  const second = text.lastIndexOf('two');
  assert.equal(matchOrdinal(text, 'two', second), 2);
  assert.equal(matchOrdinal(text, 'two', 0), 0);
  assert.equal(nthIndexOf(text, 'two', 2), second);
  assert.equal(nthIndexOf(text, 'two', 3), -1);
});
