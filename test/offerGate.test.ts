import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Offer } from '../src/observe/engine';
import { OfferGate } from '../src/observe/gate';

function offer(overrides: Partial<Offer> = {}): Offer {
  return {
    id: 'id',
    kind: 'bug',
    title: 'Missing await',
    detail: 'detail',
    confidence: 0.9,
    createdAt: 0,
    ...overrides,
  };
}

function gate(overrides: Partial<{ minConfidence: number; maxPerHour: number }> = {}): OfferGate {
  return new OfferGate({
    minConfidence: 0.6,
    maxPerHour: 6,
    duplicateWindowMs: 10 * 60_000,
    ...overrides,
  });
}

test('admits an offer at or above the minimum confidence', () => {
  const g = gate();
  assert.deepEqual(g.admit(offer({ confidence: 0.6 }), 0, true), { ok: true });
  assert.deepEqual(g.admit(offer({ confidence: 1 }), 0, true), { ok: true });
});

test('drops an offer below the minimum confidence', () => {
  assert.deepEqual(gate().admit(offer({ confidence: 0.59 }), 0, true), {
    ok: false,
    reason: 'confidence',
  });
});

test('refuses everything while disabled', () => {
  assert.deepEqual(gate().admit(offer({ confidence: 1 }), 0, false), {
    ok: false,
    reason: 'disabled',
  });
});

test('blocks a repeat of the same path and title within the duplicate window', () => {
  const g = gate();
  const first = offer({ path: 'src/a.ts', title: 'Missing await' });
  assert.equal(g.admit(first, 0, true).ok, true);
  g.mark(first, 0);
  // Case and punctuation do not make it a new offer.
  assert.deepEqual(g.admit(offer({ path: 'src/a.ts', title: 'missing  AWAIT!' }), 1000, true), {
    ok: false,
    reason: 'duplicate',
  });
  // A different title on the same file is fine.
  assert.equal(g.admit(offer({ path: 'src/a.ts', title: 'Add a test' }), 1000, true).ok, true);
  // The same title on another file is fine.
  assert.equal(g.admit(offer({ path: 'src/b.ts', title: 'Missing await' }), 1000, true).ok, true);
});

test('allows the same offer again once the duplicate window has passed', () => {
  const g = gate();
  const first = offer({ path: 'src/a.ts', title: 'Missing await' });
  g.mark(first, 0);
  const justInside = 10 * 60_000 - 1;
  const afterWindow = 10 * 60_000 + 1;
  assert.equal(g.admit(first, justInside, true).ok, false);
  assert.equal(g.admit(first, afterWindow, true).ok, true);
});

test('rate limits marks in the trailing hour', () => {
  const g = gate({ maxPerHour: 2 });
  g.mark(offer({ title: 'One' }), 0);
  g.mark(offer({ title: 'Two' }), 1);
  assert.deepEqual(g.admit(offer({ title: 'Three' }), 2, true), {
    ok: false,
    reason: 'rate',
  });
  // An hour later the window has moved on.
  assert.equal(g.admit(offer({ title: 'Three' }), 3_600_001, true).ok, true);
});

test('a zero duplicate window falls back to ten minutes', () => {
  const g = new OfferGate({ minConfidence: 0, maxPerHour: 10, duplicateWindowMs: 0 });
  const first = offer({ title: 'Missing await' });
  g.mark(first, 0);
  assert.equal(g.admit(first, 599_999, true).ok, false);
  assert.equal(g.admit(first, 600_001, true).ok, true);
});

test('updateOptions applies new settings without dropping marks', () => {
  const g = gate();
  g.mark(offer({ title: 'Missing await' }), 0);
  g.updateOptions({ minConfidence: 0.95 });
  assert.deepEqual(g.admit(offer({ title: 'Other', confidence: 0.9 }), 1, true), {
    ok: false,
    reason: 'confidence',
  });
  // The duplicate window survived the settings change.
  assert.deepEqual(g.admit(offer({ title: 'Missing await', confidence: 1 }), 1, true), {
    ok: false,
    reason: 'duplicate',
  });
});

test('reset forgets every mark', () => {
  const g = gate({ maxPerHour: 1 });
  g.mark(offer({ title: 'One' }), 0);
  assert.equal(g.admit(offer({ title: 'Two' }), 1, true).ok, false);
  g.reset();
  assert.equal(g.admit(offer({ title: 'Two' }), 1, true).ok, true);
});

test('duplicate keys treat backslashes as path separators', () => {
  const g = gate();
  const first = offer({ path: 'src\\a.ts', title: 'Missing await' });
  g.mark(first, 0);
  assert.deepEqual(g.admit(offer({ path: 'src/a.ts', title: 'Missing await' }), 1, true), {
    ok: false,
    reason: 'duplicate',
  });
});
