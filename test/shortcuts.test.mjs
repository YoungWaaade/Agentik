import test from 'node:test';
import assert from 'node:assert/strict';
import { shortcutFor, tabStep, stepTab } from '../src/shortcuts.js';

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

test('⌥⌘← / ⌥⌘→ and ⌃Tab / ⌃⇧Tab switch agent chat tabs (Ctrl+Alt off Mac)', () => {
  assert.equal(tabStep(ev({ metaKey: true, altKey: true, code: 'ArrowLeft' }), true), -1);
  assert.equal(tabStep(ev({ metaKey: true, altKey: true, code: 'ArrowRight', key: 'ArrowRight' }), true), 1);
  assert.equal(tabStep(ev({ ctrlKey: true, altKey: true, code: 'ArrowRight' }), false), 1);
  assert.equal(tabStep(ev({ ctrlKey: true, altKey: true, code: 'ArrowRight' }), true), 0);
  assert.equal(tabStep(ev({ ctrlKey: true, code: 'Tab' }), true), 1);
  assert.equal(tabStep(ev({ ctrlKey: true, shiftKey: true, code: 'Tab' }), false), -1);
  // Plain editing keys stay with the text field: ⌥←, ⌘←, ⇧⌥⌘←, Tab.
  assert.equal(tabStep(ev({ altKey: true, code: 'ArrowLeft' }), true), 0);
  assert.equal(tabStep(ev({ metaKey: true, code: 'ArrowLeft' }), true), 0);
  assert.equal(tabStep(ev({ metaKey: true, altKey: true, shiftKey: true, code: 'ArrowLeft' }), true), 0);
  assert.equal(tabStep(ev({ code: 'Tab' }), true), 0);
});

test('the next tab goes round at both ends', () => {
  assert.equal(stepTab([3, 5, 8], 5, 1), 8);
  assert.equal(stepTab([3, 5, 8], 8, 1), 3);
  assert.equal(stepTab([3, 5, 8], 3, -1), 8);
  assert.equal(stepTab([3], 3, 1), 3);
  assert.equal(stepTab([3, 5], 9, 1), 3);
  assert.equal(stepTab([], 1, 1), null);
});

test('⌘N is still the same shortcut in an agent chat (App.jsx turns it into a new conversation there)', () => {
  assert.deepEqual(shortcutFor(ev({ metaKey: true, key: 'n', code: 'KeyN' })), { type: 'new' });
  assert.equal(shortcutFor(ev({ metaKey: true, altKey: true, code: 'ArrowLeft' })), null);
});

test('⌘⇧T / Ctrl+Shift+T reopen the last closed tab, read from the physical key (AZERTY too)', () => {
  assert.deepEqual(shortcutFor(ev({ metaKey: true, shiftKey: true, key: 'T', code: 'KeyT' })), { type: 'reopen' });
  assert.deepEqual(shortcutFor(ev({ ctrlKey: true, shiftKey: true, key: 'T', code: 'KeyT' })), { type: 'reopen' });
  assert.deepEqual(shortcutFor(ev({ metaKey: true, shiftKey: true, key: 't', code: 'KeyT' })), { type: 'reopen' });
  // ⌘T stays « new terminal » (WorkspaceView), ⌥⌘⇧T is nothing
  assert.equal(shortcutFor(ev({ metaKey: true, key: 't', code: 'KeyT' })), null);
  assert.equal(shortcutFor(ev({ metaKey: true, altKey: true, shiftKey: true, code: 'KeyT' })), null);
});
