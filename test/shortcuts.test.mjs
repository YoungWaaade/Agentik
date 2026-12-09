import test from 'node:test';
import assert from 'node:assert/strict';
import { shortcutFor } from '../src/shortcuts.js';

const ev = (o) => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: '', code: '', ...o });

test('⌘1…⌘5 navigate on a French AZERTY Mac, where e.key is a symbol', () => {
  // French layout: the digit row gives & é " ' ( without Shift
  const azerty = ['&', 'é', '"', "'", '('];
  azerty.forEach((key, i) => assert.deepEqual(shortcutFor(ev({ metaKey: true, key, code: `Digit${i + 1}` })), { type: 'nav', index: i }));
});

test('⌘1 on QWERTY, Ctrl+1 elsewhere and the numeric keypad give the same screen', () => {
  assert.deepEqual(shortcutFor(ev({ metaKey: true, key: '1', code: 'Digit1' })), { type: 'nav', index: 0 });
  assert.deepEqual(shortcutFor(ev({ ctrlKey: true, key: '3', code: 'Digit3' })), { type: 'nav', index: 2 });
  assert.deepEqual(shortcutFor(ev({ metaKey: true, key: '2', code: 'Numpad2' })), { type: 'nav', index: 1 });
});

test('⌥⌘ + digit opens a session, whatever symbol ⌥ produces', () => {
  assert.deepEqual(shortcutFor(ev({ metaKey: true, altKey: true, key: '', code: 'Digit4' })), { type: 'ws', index: 3 });
});

test('digits without ⌘/Ctrl, with Shift, or 0 are left alone (typing in the chat is untouched)', () => {
  assert.equal(shortcutFor(ev({ key: '&', code: 'Digit1' })), null);
  assert.equal(shortcutFor(ev({ altKey: true, key: '{', code: 'Digit5' })), null);
  assert.equal(shortcutFor(ev({ metaKey: true, shiftKey: true, key: '1', code: 'Digit1' })), null);
  assert.equal(shortcutFor(ev({ metaKey: true, key: 'à', code: 'Digit0' })), null);
});

test('⌘N, ⌘K, ⌘, follow the letter the user sees', () => {
  assert.deepEqual(shortcutFor(ev({ metaKey: true, key: 'n', code: 'KeyN' })), { type: 'new' });
  assert.deepEqual(shortcutFor(ev({ metaKey: true, key: 'k', code: 'KeyK' })), { type: 'search' });
  assert.deepEqual(shortcutFor(ev({ metaKey: true, key: ',', code: 'KeyM' })), { type: 'settings' }); // AZERTY: "," sits on the M key
  assert.equal(shortcutFor(ev({ metaKey: true, shiftKey: true, key: 'N', code: 'KeyN' })), null);
});
