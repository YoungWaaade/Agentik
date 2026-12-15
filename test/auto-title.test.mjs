import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { titleDue, titlePrompt, sanitizeTitle, TITLE_ARGS, FIRST_AFTER, EVERY } from '../server/titles.js';

// Automatic conversation titles: when Haiku is asked, what it is told, how its answer is cleaned, and the rule
// that a title the user gave (or « Mission de X ») is never replaced.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentik-auto-title-'));
process.env.HOME = path.join(tmp, 'home');
process.env.CLAUDE_HUB_DIR = path.join(tmp, '.claude-hub');
process.env.SUPERSEPT_AGENTS_DIR = path.join(tmp, 'agents');
fs.mkdirSync(process.env.HOME, { recursive: true });

const agents = await import('../server/agents.js');
const chat = await import('../server/chat.js');
const { db } = await import('../server/db.js');
const events = [];
chat.initChat({ claude: '/bin/false', port: 1, userName: 'Test', broadcast: (e) => events.push(e), env: () => ({ ...process.env }) });
agents.saveAgent('robin', { label: 'Robin', description: 'test', prompt: 'test' });

test('first title after the first exchange, then every few messages; user and system titles never', () => {
  assert.equal(titleDue({ count: 1 }), false);
  assert.equal(titleDue({ count: FIRST_AFTER }), true);
  assert.equal(titleDue({ source: 'auto', title: 'Refonte du site', count: FIRST_AFTER + EVERY - 1, titledAt: FIRST_AFTER }), false);
  assert.equal(titleDue({ source: 'auto', title: 'Refonte du site', count: FIRST_AFTER + EVERY, titledAt: FIRST_AFTER }), true);
  // A failed call: tried again later, not after every turn.
  assert.equal(titleDue({ count: 3, titledAt: 2 }), false);
  assert.equal(titleDue({ source: 'user', title: 'Mon nom', count: 50 }), false);
  assert.equal(titleDue({ source: 'system', title: 'Mission de Nami', count: 50 }), false);
  assert.equal(titleDue({ source: null, title: 'Ancien titre', count: 50 }), false);
});

test('the prompt asks for a short title in the conversation language, keeps the current one unless the subject moved', () => {
  const msgs = [{ role: 'user', text: 'Refais la page d’accueil' }, { role: 'activity', text: 'Read' }, { role: 'assistant', text: 'OK, je regarde.' }];
  const p = titlePrompt(msgs);
  assert.match(p, /3 à 6 mots/);
  assert.match(p, /langue de la conversation/);
  assert.match(p, /Utilisateur : Refais la page d’accueil\nAgent : OK, je regarde\./);
  assert.doesNotMatch(p, /Read|Titre actuel/);
  const long = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `message ${i} ${'x'.repeat(i === 19 ? 1000 : 1)}` }));
  const q = titlePrompt(long, 'Refonte du site');
  assert.match(q, /Titre actuel : Refonte du site/);
  assert.match(q, /message 0 .*\n.*message 1 .*\n\[…\]\n.*message 14 /);
  assert.doesNotMatch(q, /message 5 /);
  assert.ok(!q.includes('x'.repeat(500)), 'long messages are clipped');
});

test('the answer is cleaned: quotes, Markdown, label, final punctuation, length', () => {
  assert.equal(sanitizeTitle('« Refonte de la page d’accueil. »'), 'Refonte de la page d’accueil');
  assert.equal(sanitizeTitle('"Plan de lancement produit"\n\nVoilà !'), 'Plan de lancement produit');
  assert.equal(sanitizeTitle('**Titre : Analyse des ventes Q3 !**'), 'Analyse des ventes Q3');
  assert.equal(sanitizeTitle('# Audit du design system…'), 'Audit du design system');
  assert.equal(sanitizeTitle('un deux trois quatre cinq six sept huit neuf dix'), 'un deux trois quatre cinq six sept huit');
  assert.ok(sanitizeTitle('Anticonstitutionnellement '.repeat(4)).length <= 60);
  assert.equal(sanitizeTitle(''), null);
  assert.equal(sanitizeTitle('  "" '), null);
  assert.equal(sanitizeTitle(null), null);
});

test('Haiku without tools, prompt on stdin (no positional argument)', () => {
  assert.deepEqual(TITLE_ARGS.slice(0, 3), ['-p', '--model', 'haiku']);
  assert.equal(TITLE_ARGS[TITLE_ARGS.indexOf('--tools') + 1], '');
  assert.ok(TITLE_ARGS.every((a, i) => a === '' || a.startsWith('-') || TITLE_ARGS[i - 1].startsWith('--')));
});

const row = (conv) => ({ ...db.prepare('SELECT title, title_source, title_count FROM agent_convs WHERE agent = ? AND conversation = ?').get('robin', conv) });

test('a generated title is stored and announced, then never overwrites a name given by the user', () => {
  const conv = chat.newConversation('robin');
  events.length = 0;
  assert.equal(chat.applyAutoTitle('robin', conv, 'Refonte du site', 2), true);
  assert.deepEqual(row(conv), { title: 'Refonte du site', title_source: 'auto', title_count: 2 });
  assert.ok(events.some((e) => e.type === 'chat-convs' && e.agent === 'robin'));
  // Same title again: nothing to announce, only the count moves.
  events.length = 0;
  assert.equal(chat.applyAutoTitle('robin', conv, 'Refonte du site', 10), false);
  assert.equal(row(conv).title_count, 10);
  assert.equal(events.length, 0);
  // A failed call keeps the title.
  chat.applyAutoTitle('robin', conv, null, 18);
  assert.deepEqual(row(conv), { title: 'Refonte du site', title_source: 'auto', title_count: 18 });

  chat.updateConversation('robin', conv, { title: 'Mon chantier' });
  assert.equal(row(conv).title_source, 'user');
  assert.equal(chat.applyAutoTitle('robin', conv, 'Autre sujet', 26), false);
  assert.equal(row(conv).title, 'Mon chantier');
  assert.equal(chat.titleState('robin', conv).source, 'user');
});

test('« Mission de X » conversations and titles from before the column are left alone', () => {
  agents.saveAgent('nami', { label: 'Nami', description: 'lead', prompt: 'test' });
  const conv = chat.newConversation('robin');
  db.prepare("UPDATE agent_convs SET title = 'Mission de Nami', title_source = 'system' WHERE agent = 'robin' AND conversation = ?").run(conv);
  assert.equal(chat.applyAutoTitle('robin', conv, 'Autre chose', 4), false);
  assert.equal(row(conv).title, 'Mission de Nami');
  const old = chat.newConversation('robin');
  db.prepare("UPDATE agent_convs SET title = 'Ancien nom', title_source = NULL WHERE agent = 'robin' AND conversation = ?").run(old);
  assert.equal(chat.applyAutoTitle('robin', old, 'Autre chose', 4), false);
  assert.equal(row(old).title, 'Ancien nom');
});
