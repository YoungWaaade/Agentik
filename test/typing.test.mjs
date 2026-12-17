// Messages typed into sessions: never a bracketed paste, one line, invisible chars cleaned, chunks intact.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cleanTyped, chunks, typeText } from '../server/typing.js';

test('cleanTyped: one line, no invisible or control characters', () => {
  assert.equal(cleanTyped('a : b​\r\nc\nd\te\x1b[201~'), 'a : b c d e[201~');
});

test('chunks keep emoji whole and the text intact', () => {
  const text = 'é😀'.repeat(50);
  const parts = chunks(text, 7);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every((p) => !/[\ud800-\udbff]$/.test(p)));
});

test('typeText writes every chunk then calls done, without paste markers', async () => {
  const out = [];
  const s = { alive: true, write: (d) => out.push(d) };
  await new Promise((done) => typeText(s, 'x'.repeat(100), done, { size: 24, gap: 1 }));
  assert.equal(out.length, 5);
  assert.equal(out.join(''), 'x'.repeat(100));
});

test('typeText stops when the session dies', async () => {
  const out = [];
  const s = { alive: true, write: (d) => { out.push(d); s.alive = false; } };
  let called = false;
  typeText(s, 'x'.repeat(100), () => { called = true; }, { size: 10, gap: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(out.length, 1);
  assert.equal(called, false);
});

test('no simulated paste sent to sessions or terminals', () => {
  for (const f of ['server/index.js', 'src/components/Terminal.jsx']) {
    assert.doesNotMatch(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /\\x1b\[20[01]~/, f);
  }
});
