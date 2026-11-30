import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QUOTE_MAX, truncate, plainText, quoteOf, replyPrefix } from '../src/reply.js';

// "Répondre à ce message": the quote Claude reads before the message, and the one stored with it.

test('short quotes are kept whole, long ones cut near 600 characters with …', () => {
  assert.equal(truncate('  bonjour  '), 'bonjour');
  const long = 'mot '.repeat(400);
  const t = truncate(long);
  assert.ok(t.length <= QUOTE_MAX, String(t.length));
  assert.ok(t.length > QUOTE_MAX * 0.8);
  assert.ok(t.endsWith('mot…'), t.slice(-10));
  const noSpace = 'x'.repeat(1000);
  assert.equal(truncate(noSpace), `${'x'.repeat(QUOTE_MAX - 1)}…`);
  assert.equal(truncate('Phrase finie. Et une suite très longue', 15), 'Phrase finie…');
});

test('Markdown is read as plain text in the quote', () => {
  assert.equal(plainText('## Titre\n**gras** et `code` et [lien](https://x.y)'), 'Titre\ngras et code et lien');
  assert.equal(plainText('| a | b |\n|---|---|\n| 1 | 2 |'), '| a | b |\n\n| 1 | 2 |');
});

test('the prompt says whose message is answered', () => {
  const agentMsg = quoteOf({ id: 3, role: 'assistant', text: 'Voici **trois** options' }, { agentLabel: 'Nami', userName: 'Emre' });
  assert.deepEqual(agentMsg, { id: 3, role: 'assistant', author: 'Nami', text: 'Voici trois options' });
  assert.equal(replyPrefix(agentMsg), '[En réponse à ton message : « Voici trois options »]\n\n');
  const own = quoteOf({ id: 4, role: 'user', text: 'ma question' }, { agentLabel: 'Nami', userName: 'Emre' });
  assert.equal(own.author, 'Emre');
  assert.equal(replyPrefix(own), '[En réponse à mon message : « ma question »]\n\n');
  const lead = quoteOf({ id: 5, role: 'user', text: 'fais ça', meta: { from: 'nami', fromLabel: 'Nami' } }, { agentLabel: 'Adi', userName: 'Emre' });
  assert.equal(replyPrefix(lead), '[En réponse au message de Nami : « fais ça »]\n\n');
  assert.equal(quoteOf({ id: 6, role: 'activity', text: 'Lecture' }, { agentLabel: 'A', userName: 'E' }), null);
  assert.equal(quoteOf({ id: 7, role: 'assistant', text: '   ' }, { agentLabel: 'A', userName: 'E' }), null);
  assert.equal(replyPrefix(null), '');
  const big = replyPrefix(quoteOf({ id: 8, role: 'assistant', text: 'a '.repeat(2000) }, { agentLabel: 'A', userName: 'E' }));
  assert.ok(big.length < QUOTE_MAX + 60 && big.includes('…'), String(big.length));
});

// End to end on the chat: stdin of a fake claude, the stored message, a reload, the recap.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentik-reply-'));
process.env.HOME = path.join(tmp, 'home');
process.env.CLAUDE_HUB_DIR = path.join(tmp, '.claude-hub');
process.env.SUPERSEPT_AGENTS_DIR = path.join(tmp, 'agents');
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.SUPERSEPT_AGENTS_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.SUPERSEPT_AGENTS_DIR, 'bot.md'), '---\nname: bot\ndescription: test\n---\nTu es un bot de test.\n');
const log = path.join(tmp, 'calls.jsonl');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
let stdin = '';
for await (const c of process.stdin) stdin += c;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Réponse ' + stdin.length + ' : ' + 'détail '.repeat(150) }] } }));
console.log(JSON.stringify({ type: 'result', is_error: false }));
`);
fs.chmodSync(fake, 0o755);
const lastCall = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).pop();

test('a reply reaches claude with its quote through stdin and is stored with the message', async () => {
  const chat = await import('../server/chat.js');
  chat.initChat({ claude: fake, port: 1, userName: 'Emre', broadcast: () => {}, env: () => ({ ...process.env }) });
  const wait = async (conv) => { while (chat.isBusy('bot', conv)) await new Promise((r) => setTimeout(r, 20)); };
  const conv = chat.newConversation('bot');
  chat.sendToAgent('bot', 'Première question', { conversation: conv });
  await wait(conv);
  let msgs = chat.chatHistory('bot', conv);
  const answer = msgs.find((m) => m.role === 'assistant');
  const first = msgs.find((m) => m.role === 'user');

  chat.sendToAgent('bot', '-- je parle de ça', { conversation: conv, replyTo: answer.id });
  await wait(conv);
  let call = lastCall();
  const quoted = truncate(answer.text);
  assert.ok(answer.text.length > 600 && quoted.endsWith('…'));
  assert.equal(call.stdin, `[En réponse à ton message : « ${quoted} »]\n\n-- je parle de ça`);
  assert.ok(!call.argv.some((a) => a.includes('je parle de ça')), 'never as an argument');

  chat.sendToAgent('bot', 'et ça aussi', { conversation: conv, replyTo: first.id });
  await wait(conv);
  assert.equal(lastCall().stdin, '[En réponse à mon message : « Première question »]\n\net ça aussi');

  // Stored: survives a reload (read back from the base), without changing the text shown.
  msgs = chat.chatHistory('bot', conv);
  const sent = msgs.filter((m) => m.role === 'user');
  assert.equal(sent[1].text, '-- je parle de ça');
  assert.deepEqual(sent[1].meta.reply, { id: answer.id, role: 'assistant', author: 'bot', text: quoted });
  assert.deepEqual(sent[2].meta.reply, { id: first.id, role: 'user', author: 'Emre', text: 'Première question' });
  assert.equal(sent[0].meta, null, 'messages without a quote are unchanged');

  // A message of another conversation (or a missing one) is not quoted: the message still goes.
  const other = chat.newConversation('bot');
  chat.sendToAgent('bot', 'ailleurs', { conversation: other, replyTo: answer.id });
  await wait(other);
  assert.equal(lastCall().stdin, 'ailleurs');
  chat.sendToAgent('bot', 'perdu', { conversation: other, replyTo: 999999 });
  await wait(other);
  assert.equal(lastCall().stdin, 'perdu');
  assert.ok(chat.chatHistory('bot', other).every((m) => !m.meta?.reply));
});
