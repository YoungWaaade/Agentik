import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBlocks } from '../src/markdown.js';

const types = (bs) => bs.map((b) => b.type);

test('a "> " line is a quote, not raw text; consecutive lines stay one quote', () => {
  const [q, ...rest] = parseBlocks('> première ligne\n> deuxième **ligne**');
  assert.equal(q.type, 'quote');
  assert.deepEqual(q.children, [{ type: 'para', lines: ['première ligne', 'deuxième **ligne**'] }]);
  assert.equal(rest.length, 0);
});

test('quotes: ">" without a space, blank ">" lines between paragraphs, lazy continuation', () => {
  const [q] = parseBlocks('>un\n>\n> deux\nsuite');
  assert.deepEqual(q.children, [{ type: 'para', lines: ['un'] }, { type: 'para', lines: ['deux', 'suite'] }]);
});

test('nested quotes, and lists / emphasis inside a quote', () => {
  const [q] = parseBlocks('> Avis :\n> > cité deux fois\n>\n> - **un**\n> - *deux*');
  assert.equal(q.type, 'quote');
  assert.deepEqual(types(q.children), ['para', 'quote', 'list']);
  assert.deepEqual(q.children[1].children, [{ type: 'para', lines: ['cité deux fois'] }]);
  assert.deepEqual(q.children[2].items.map((it) => it.children[0].lines[0]), ['**un**', '*deux*']);
});

test('a quote between two paragraphs splits them', () => {
  assert.deepEqual(types(parseBlocks('Avant\n> citation\n\nAprès')), ['para', 'quote', 'para']);
});

test('headings keep their level and their text', () => {
  assert.deepEqual(parseBlocks('# Titre\n### Sous-titre ##'), [{ type: 'heading', level: 1, text: 'Titre' }, { type: 'heading', level: 3, text: 'Sous-titre' }]);
  assert.equal(parseBlocks('#hashtag')[0].type, 'para');
});

test('a list right after a paragraph line is a list; numbered lists keep their start', () => {
  const bs = parseBlocks('Voici :\n- a\n- b');
  assert.deepEqual(types(bs), ['para', 'list']);
  assert.equal(bs[1].ordered, false);
  const [ol] = parseBlocks('3. trois\n4. quatre');
  assert.equal(ol.ordered, true);
  assert.equal(ol.start, 3);
  assert.equal(ol.items.length, 2);
});

test('nested lists by indentation, and a loose list across blank lines stays one list', () => {
  const [l] = parseBlocks('- un\n  - un.a\n  - un.b\n- deux\n\n- trois');
  assert.equal(l.items.length, 3);
  assert.deepEqual(types(l.items[0].children), ['para', 'list']);
  assert.equal(l.items[0].children[1].items.length, 2);
  const [ol] = parseBlocks('1. étape\n   1. sous-étape\n2. fin');
  assert.equal(ol.items.length, 2);
  assert.equal(ol.items[0].children[1].ordered, true);
});

test('fenced code keeps its content verbatim (no Markdown inside), even unclosed', () => {
  const [c, p] = parseBlocks('```js\n> pas une citation\n- pas une liste\n```\nfin');
  assert.deepEqual(c, { type: 'code', lang: 'js', text: '> pas une citation\n- pas une liste' });
  assert.equal(p.type, 'para');
  assert.equal(parseBlocks('~~~\nx')[0].text, 'x');
});

test('separators, and tables between paragraphs', () => {
  assert.deepEqual(types(parseBlocks('a\n\n---\n\nb\n***')), ['para', 'hr', 'para', 'hr']);
  const bs = parseBlocks('Tableau :\n| a | b |\n|---|---|\n| 1 | 2 |\nfin');
  assert.deepEqual(types(bs), ['para', 'table', 'para']);
  assert.deepEqual(bs[1].rows, [['1', '2']]);
});

test('plain chat text keeps its line breaks and is never lost', () => {
  assert.deepEqual(parseBlocks('ligne 1\nligne 2\n\n\nligne 3'), [{ type: 'para', lines: ['ligne 1', 'ligne 2'] }, { type: 'para', lines: ['ligne 3'] }]);
  assert.deepEqual(parseBlocks(''), []);
  assert.deepEqual(parseBlocks('*emphase* au début'), [{ type: 'para', lines: ['*emphase* au début'] }]);
});
