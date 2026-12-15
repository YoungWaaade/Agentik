import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../src/compose.js';

const L = (start, end, url = 'https://ex.com/') => ({ start, end, url });

test('only a lone web address pasted can become a link', () => {
  assert.equal(C.pastedUrl('https://ex.com/a?b=1'), 'https://ex.com/a?b=1');
  assert.equal(C.pastedUrl('  https://ex.com  '), 'https://ex.com/');
  assert.equal(C.pastedUrl('voir https://ex.com'), null);
  assert.equal(C.pastedUrl('javascript:alert(1)'), null);
  assert.equal(C.pastedUrl('ex.com'), null);
  assert.equal(C.pastedUrl(''), null);
});

test('links follow their words while the text is edited', () => {
  const t = 'voir la doc ici';
  const l = [L(8, 11)]; // "doc"
  // typing before moves it, after leaves it, right after or right before doesn't extend it
  assert.deepEqual(C.adjustLinks(t, 'à ' + t, l), [L(10, 13)]);
  assert.deepEqual(C.adjustLinks(t, t + ' !', l), l);
  assert.deepEqual(C.adjustLinks(t, 'voir la docs ici', l), l);
  assert.deepEqual(C.adjustLinks(t, 'voir la xdoc ici', l), [L(9, 12)]);
  // typing inside stretches it, deleting inside shrinks it
  assert.deepEqual(C.adjustLinks(t, 'voir la dooc ici', l), [L(8, 12)]);
  assert.deepEqual(C.adjustLinks(t, 'voir la dc ici', l), [L(8, 10)]);
  // replacing the whole word, or cutting across its edge, drops it
  assert.deepEqual(C.adjustLinks(t, 'voir la page ici', l), []);
  assert.deepEqual(C.adjustLinks(t, 'voir lc ici', l), []);
  assert.deepEqual(C.adjustLinks(t, '', l), []);
});

test('a link goes on the selection without its spaces, and replaces the links it overlaps', () => {
  const t = 'la doc et le site';
  assert.deepEqual(C.addLink(t, [], 2, 7, 'https://a.fr'), [L(3, 6, 'https://a.fr/')]);
  assert.deepEqual(C.addLink(t, [L(3, 6)], 3, 9, 'https://b.fr'), [L(3, 9, 'https://b.fr/')]);
  assert.deepEqual(C.addLink(t, [L(3, 6)], 13, 17, 'https://b.fr'), [L(3, 6), L(13, 17, 'https://b.fr/')]);
  assert.deepEqual(C.addLink(t, [], 6, 7, 'https://a.fr'), []); // blank
  assert.deepEqual(C.addLink(t, [], 3, 6, 'javascript:x'), []);
});

test('the message carries links as Markdown, with brackets and parentheses escaped', () => {
  assert.equal(C.toMarkdown('voir la doc ici', [L(8, 11, 'https://ex.com/a')]), 'voir la [doc](https://ex.com/a) ici');
  assert.equal(C.toMarkdown('[x] (y)', [L(0, 7, 'https://ex.com/a(b) c')]), '[\\[x\\] (y)](https://ex.com/a%28b%29%20c)');
  assert.equal(C.toMarkdown('sans lien', []), 'sans lien');
});

test('long bare URLs are shortened, short ones kept', () => {
  assert.equal(C.shortUrl('https://ex.com/a'), 'https://ex.com/a');
  const u = 'https://github.com/YoungWaaade/Agentik/pull/1234/files?diff=split&w=1#diff-abcdef0123456789';
  const s = C.shortUrl(u);
  assert.ok(s.length <= 48, s);
  assert.ok(s.startsWith('github.com/YoungWaaade'), s);
  assert.equal(C.shortUrl('https://www.example.org/' + 'x'.repeat(80)).startsWith('example.org/'), true);
});

test('a long paste is one past 800 characters or 10 lines', () => {
  assert.equal(C.isLongPaste('a'.repeat(800)), false);
  assert.equal(C.isLongPaste('a'.repeat(801)), true);
  assert.equal(C.isLongPaste(Array(10).fill('l').join('\n')), false);
  assert.equal(C.isLongPaste(Array(11).fill('l').join('\n')), true);
  assert.equal(C.isLongPaste(Array(10).fill('l').join('\n') + '\n\n'), false); // trailing newlines don't count
});

test('pasted blocks are sent whole between tags, and read back folded', () => {
  const block = 'ligne 1\nligne 2\n</pasted-text> piège\nfin';
  const msg = C.compose({ text: 'regarde ce log', links: [L(8, 10, 'https://ex.com/')], pastes: [{ id: 'a', text: block + '\n' }, { id: 'b', text: '  ' }] });
  assert.ok(msg.startsWith('regarde [ce](https://ex.com/) log\n\n<pasted-text'), msg);
  assert.match(msg, /<pasted-text lines="4">\n/);
  assert.equal((msg.match(/<\/pasted-text>/g) || []).length, 1); // the one inside is escaped
  const parts = C.splitPastes(msg);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].paste, block);
  assert.equal(C.foldPastes(msg).split('\n')[1], '[Texte collé · 4 lignes]');
  assert.deepEqual(C.splitPastes('texte simple'), [{ text: 'texte simple' }]);
  assert.deepEqual(C.splitPastes(''), [{ text: '' }]);
  assert.equal(C.compose({ text: '  ', pastes: [] }), '');
  // only a pasted block
  const only = C.compose({ text: '', pastes: [{ id: 'c', text: 'x\ny' }] });
  assert.deepEqual(C.splitPastes(only), [{ paste: 'x\ny' }]);
});

test('word at the caret, link at a position', () => {
  assert.deepEqual(C.wordAt('le mot-clé ici', 5), [3, 10]);
  assert.equal(C.wordAt('a  b', 2), null);
  assert.deepEqual(C.linkAt([L(3, 6)], 4), L(3, 6));
  assert.equal(C.linkAt([L(3, 6)], 8), null);
  assert.deepEqual(C.segments('ab cd', [L(3, 5)]), [{ text: 'ab ' }, { text: 'cd', link: L(3, 5) }]);
});
