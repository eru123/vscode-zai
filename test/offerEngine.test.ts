import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotChange } from '../src/observe/diff';
import {
  buildReviewMessages,
  buildSweepMessages,
  diagnosticOffer,
  parseOfferResponse,
  parseSweepResponse,
} from '../src/observe/engine';

const GOOD = {
  offer: true,
  kind: 'bug',
  title: 'Missing await',
  detail: 'The promise from load() is never awaited, so failures vanish.',
  suggestion: 'const data = await load();',
  confidence: 0.9,
};

test('review messages carry the diff, diagnostics and recent titles', () => {
  const change = snapshotChange('a\n', 'b\n', 'src/app.ts');
  const messages = buildReviewMessages({
    path: 'src/app.ts',
    languageId: 'typescript',
    diff: change,
    diagnostics: ['src/app.ts:1:1 - Cannot find name b. (ts)'],
    recentTitles: ['Missing await', 'Add a test for load()'],
  });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  const system = String(messages[0].content);
  assert.match(system, /background reviewer/);
  assert.match(system, /JSON only/);
  assert.match(system, /"offer": true/);
  assert.match(system, /"bug" \| "improvement" \| "test" \| "next_step"/);
  assert.match(system, /Never invent code/);
  assert.equal(messages[1].role, 'user');
  const user = String(messages[1].content);
  assert.match(user, /File: src\/app\.ts/);
  assert.match(user, /Language: typescript/);
  assert.match(user, /^-a$/m);
  assert.match(user, /^\+b$/m);
  assert.match(user, /Cannot find name b\./);
  assert.match(user, /- Missing await/);
  assert.match(user, /- Add a test for load\(\)/);
});

test('review messages say there is no diff when the change is empty', () => {
  const messages = buildReviewMessages({
    path: 'x.ts',
    languageId: 'typescript',
    diff: snapshotChange('same\n', 'same\n', 'x.ts'),
    diagnostics: [],
    recentTitles: [],
  });
  const user = String(messages[1].content);
  assert.match(user, /No textual diff; new diagnostics below\./);
  assert.match(user, /No diagnostics for this file\./);
  assert.match(user, /Recent offers: none\./);
});

test('sweep messages carry the diff, diagnostics and recent titles', () => {
  const messages = buildSweepMessages(
    'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b',
    'src/x.ts:1:1 - Broken',
    ['Missing await']
  );
  assert.equal(messages[0].role, 'system');
  const system = String(messages[0].content);
  assert.match(system, /background reviewer/);
  assert.match(system, /"findings"/);
  assert.match(system, /at most 8 findings, bugs first/);
  const user = String(messages[1].content);
  assert.match(user, /diff --git a\/x b\/x/);
  assert.match(user, /src\/x\.ts:1:1 - Broken/);
  assert.match(user, /- Missing await/);
});

test('parseOfferResponse accepts the bare object', () => {
  const offer = parseOfferResponse(JSON.stringify(GOOD), 1234);
  assert.ok(offer);
  assert.equal(offer.kind, 'bug');
  assert.equal(offer.title, 'Missing await');
  assert.equal(offer.detail, GOOD.detail);
  assert.equal(offer.suggestion, GOOD.suggestion);
  assert.equal(offer.confidence, 0.9);
  assert.equal(offer.createdAt, 1234);
  assert.match(offer.id, /^[0-9a-f-]{36}$/);
});

test('parseOfferResponse strips fences and ignores prose around the JSON', () => {
  const text = `Sure, here it is:\n\`\`\`json\n${JSON.stringify(GOOD)}\n\`\`\`\nHope that helps.`;
  const offer = parseOfferResponse(text, 10);
  assert.ok(offer);
  assert.equal(offer.title, 'Missing await');
});

test('parseOfferResponse skips braces in prose and finds the real object', () => {
  const text = `Use {curly} braces in prose. The answer:\n${JSON.stringify(GOOD)}`;
  const offer = parseOfferResponse(text, 10);
  assert.ok(offer);
  assert.equal(offer.kind, 'bug');
});

test('parseOfferResponse keeps optional path and line', () => {
  const offer = parseOfferResponse(
    JSON.stringify({ ...GOOD, path: 'src/other.ts', line: 42 }),
    1
  );
  assert.ok(offer);
  assert.equal(offer.path, 'src/other.ts');
  assert.equal(offer.line, 42);
});

test('parseOfferResponse rejects offer:false, junk, bad kinds and broken payloads', () => {
  assert.equal(parseOfferResponse('{"offer": false}', 1), undefined);
  assert.equal(parseOfferResponse('not json at all', 1), undefined);
  assert.equal(parseOfferResponse('', 1), undefined);
  assert.equal(parseOfferResponse('{ broken', 1), undefined);
  assert.equal(
    parseOfferResponse(JSON.stringify({ ...GOOD, kind: 'style' }), 1),
    undefined
  );
  assert.equal(parseOfferResponse(JSON.stringify({ ...GOOD, detail: '' }), 1), undefined);
  assert.equal(
    parseOfferResponse(JSON.stringify({ ...GOOD, confidence: 'high' }), 1),
    undefined
  );
  // An offer object without the offer flag is not an offer.
  assert.equal(parseOfferResponse(JSON.stringify({ ...GOOD, offer: undefined }), 1), undefined);
});

test('parseOfferResponse clamps confidence into 0..1', () => {
  assert.equal(parseOfferResponse(JSON.stringify({ ...GOOD, confidence: 1.7 }), 1)?.confidence, 1);
  assert.equal(parseOfferResponse(JSON.stringify({ ...GOOD, confidence: -0.2 }), 1)?.confidence, 0);
});

test('parseSweepResponse turns findings into offers, bugs first, capped at 8', () => {
  const findings = Array.from({ length: 12 }, (_, index) => ({
    kind: index === 0 ? 'improvement' : 'bug',
    title: `Finding ${index}`,
    detail: 'detail',
    confidence: 0.9,
  }));
  const offers = parseSweepResponse(JSON.stringify({ findings }), 77);
  assert.equal(offers.length, 8);
  assert.equal(offers[0].kind, 'bug');
  assert.equal(offers[0].title, 'Finding 1');
  assert.equal(offers[0].createdAt, 77);
  assert.match(offers[0].id, /^[0-9a-f-]{36}$/);
  // The improvement was moved behind the bugs.
  assert.equal(offers.some((offer) => offer.kind === 'improvement'), false);
});

test('parseSweepResponse skips invalid findings and non-list answers', () => {
  const offers = parseSweepResponse(
    JSON.stringify({
      findings: [
        { kind: 'bug', title: 'Real', detail: 'd', confidence: 0.9 },
        { kind: 'nope', title: 'Bad', detail: 'd', confidence: 0.9 },
        { kind: 'bug', title: '', detail: 'd', confidence: 0.9 },
      ],
    }),
    5
  );
  assert.equal(offers.length, 1);
  assert.equal(offers[0].title, 'Real');
  assert.deepEqual(parseSweepResponse('{"findings": "nope"}', 1), []);
  assert.deepEqual(parseSweepResponse('{"offer": false}', 1), []);
  assert.deepEqual(parseSweepResponse('junk', 1), []);
});

test('diagnosticOffer describes the first new problem', () => {
  const offer = diagnosticOffer(
    '/work/src/app.ts',
    'typescript',
    [
      { line: 12, message: 'Cannot find name x.', source: 'ts' },
      { line: 20, message: 'Another one' },
    ],
    99
  );
  assert.ok(offer);
  assert.equal(offer.kind, 'diagnostic');
  assert.equal(offer.confidence, 0.95);
  assert.equal(offer.title, 'New problem in app.ts:12');
  assert.equal(offer.detail, 'Cannot find name x. (ts)');
  assert.equal(offer.path, '/work/src/app.ts');
  assert.equal(offer.line, 12);
  assert.equal(offer.createdAt, 99);
  assert.match(offer.id, /^[0-9a-f-]{36}$/);
});

test('diagnosticOffer drops the source when there is none', () => {
  const offer = diagnosticOffer('/a/b.ts', 'typescript', [{ line: 3, message: 'Boom' }], 1);
  assert.equal(offer?.detail, 'Boom');
  assert.equal(offer?.title, 'New problem in b.ts:3');
});

test('diagnosticOffer returns undefined without fresh diagnostics', () => {
  assert.equal(diagnosticOffer('/a/b.ts', 'typescript', [], 1), undefined);
});
