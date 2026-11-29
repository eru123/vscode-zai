import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage } from '../src/core/glmClient';
import { SAVE_DEBOUNCE_MS, CodeObserver, type ObserverDeps, type ObserverEvent } from '../src/observe/observer';
import { DEFAULT_OBSERVE_SETTINGS, type ObserveSettings } from '../src/observe/settings';

const PATH = '/work/src/app.ts';
const RESPONSION_JSON = JSON.stringify({
  offer: true,
  kind: 'bug',
  title: 'Missing await',
  detail: 'The promise returned by load() is never awaited.',
  confidence: 0.9,
});

interface HarnessOptions {
  settings?: Partial<ObserveSettings>;
  complete?: (messages: ChatMessage[], model: string) => Promise<string>;
  diagnosticsFor?: (path: string) => string[];
  gitDiffFor?: (path: string) => Promise<string | undefined>;
  workingTreeDiff?: () => Promise<{ repo: string; diff: string } | undefined>;
  quota?: () => Promise<{ maxPercentage?: number } | null>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeObserver(options: HarnessOptions = {}) {
  const events: ObserverEvent[] = [];
  const calls: { messages: ChatMessage[]; model: string }[] = [];
  const logs: string[] = [];
  const settings: ObserveSettings = { ...DEFAULT_OBSERVE_SETTINGS, ...options.settings };
  let clock = 1_000_000;
  let response = RESPONSION_JSON;
  const deps: ObserverDeps = {
    settings: () => settings,
    complete: async (messages, model) => {
      calls.push({ messages, model });
      return options.complete ? options.complete(messages, model) : response;
    },
    diagnosticsFor: options.diagnosticsFor ?? (() => []),
    gitDiffFor: options.gitDiffFor,
    workingTreeDiff: options.workingTreeDiff,
    quota: options.quota,
    now: () => clock,
    onEvent: (event) => events.push(event),
    log: (message) => logs.push(message),
  };
  const observer = new CodeObserver(deps);
  return {
    observer,
    events,
    calls,
    logs,
    settings,
    advance: (ms: number) => {
      clock += ms;
    },
    setResponse: (text: string) => {
      response = text;
    },
  };
}

function edit(h: { observer: CodeObserver }, from: string, to: string): void {
  h.observer.noteDocument(PATH, from, 'typescript');
  h.observer.noteDocument(PATH, to, 'typescript');
}

type OfferEvent = Extract<ObserverEvent, { type: 'offer' }>;

function offersOf(h: { events: ObserverEvent[] }): OfferEvent[] {
  return h.events.filter((event): event is OfferEvent => event.type === 'offer');
}

test('a save schedules one review that emits the parsed offer', async () => {
  const h = makeObserver();
  edit(h, 'const a = 1;\n', 'const a = 2;\n');
  h.observer.noteSaved(PATH);
  await sleep(SAVE_DEBOUNCE_MS + 250);
  assert.equal(h.calls.length, 1);
  const offered = offersOf(h);
  assert.equal(offered.length, 1);
  assert.equal(offered[0].type, 'offer');
  assert.equal(offered[0].offer.kind, 'bug');
  assert.equal(offered[0].offer.title, 'Missing await');
  assert.equal(offered[0].offer.confidence, 0.9);
  assert.ok(h.events.some((event) => event.type === 'reviewed' && event.path === PATH && event.offered));
  assert.equal(h.observer.offersList().length, 1);
  const user = String(h.calls[0].messages[1].content);
  assert.match(user, /File: \/work\/src\/app\.ts/);
  assert.match(user, /^\+const a = 2;$/m);
});

test('rapid saves share a single model call', async () => {
  const h = makeObserver();
  edit(h, 'a\n', 'b\n');
  h.observer.noteSaved(PATH);
  await sleep(300);
  h.observer.noteDocument(PATH, 'c\n', 'typescript');
  h.observer.noteSaved(PATH);
  await sleep(SAVE_DEBOUNCE_MS + 250);
  assert.equal(h.calls.length, 1);
  assert.match(String(h.calls[0].messages[1].content), /^\+c$/m);
});

test('the tick reviews documents idle long enough, and not before', async () => {
  const h = makeObserver();
  edit(h, 'a\n', 'b\n');
  await h.observer.tick();
  assert.equal(h.calls.length, 0);
  h.advance(46_000);
  await h.observer.tick();
  assert.equal(h.calls.length, 1);
  assert.ok(h.events.some((event) => event.type === 'reviewed' && event.offered));
  // The document is no longer dirty, so a later tick reviews nothing.
  h.advance(60_000);
  await h.observer.tick();
  assert.equal(h.calls.length, 1);
});

test('new diagnostics become an offer immediately without a model call', () => {
  const h = makeObserver();
  h.observer.noteDiagnostics(PATH, 'typescript', [
    { line: 3, message: "Cannot find name 'x'.", source: 'ts' },
  ]);
  assert.equal(h.calls.length, 0);
  const offered = offersOf(h);
  assert.equal(offered.length, 1);
  assert.equal(offered[0].offer.kind, 'diagnostic');
  assert.equal(offered[0].offer.title, 'New problem in app.ts:3');
  assert.equal(offered[0].offer.path, PATH);
});

test('diagnostics already seen do not re-offer, but new ones do', () => {
  const h = makeObserver();
  h.observer.noteDiagnostics(PATH, 'typescript', [
    { line: 3, message: "Cannot find name 'x'.", source: 'ts' },
  ]);
  h.observer.noteDiagnostics(PATH, 'typescript', [
    { line: 3, message: "Cannot find name 'x'.", source: 'ts' },
  ]);
  assert.equal(offersOf(h).length, 1);
  h.observer.noteDiagnostics(PATH, 'typescript', [
    { line: 3, message: "Cannot find name 'x'.", source: 'ts' },
    { line: 7, message: 'Expected a semicolon.', source: 'ts' },
  ]);
  assert.equal(offersOf(h).length, 2);
  assert.equal(offersOf(h)[1].offer.line, 7);
  assert.equal(offersOf(h)[1].offer.title, 'New problem in app.ts:7');
});

test('dismiss removes one offer and dismissAll clears the rest', () => {
  const h = makeObserver();
  h.observer.noteDiagnostics('/work/a.ts', 'typescript', [{ line: 1, message: 'one' }]);
  h.observer.noteDiagnostics('/work/b.ts', 'typescript', [{ line: 2, message: 'two' }]);
  const list = h.observer.offersList();
  assert.equal(list.length, 2);
  const target = list[0].id;
  h.observer.dismiss(target);
  assert.ok(h.events.some((event) => event.type === 'offerRemoved' && event.id === target));
  assert.equal(h.observer.offersList().length, 1);
  h.observer.dismissAll();
  assert.equal(h.observer.offersList().length, 0);
  const reset = h.events.find((event) => event.type === 'offersReset');
  assert.ok(reset && reset.offers.length === 0);
  assert.equal(h.events.filter((event) => event.type === 'offerRemoved').length, 2);
});

test('a disabled observer makes no model calls, offers nothing, and drops pending saves', async () => {
  const h = makeObserver();
  edit(h, 'a\n', 'b\n');
  h.observer.noteSaved(PATH);
  h.observer.setEnabled(false);
  h.observer.noteDocument(PATH, 'c\n', 'typescript');
  h.observer.noteSaved(PATH);
  h.advance(46_000);
  await h.observer.tick();
  await h.observer.reviewDocument(PATH, 'typescript');
  h.observer.noteDiagnostics(PATH, 'typescript', [{ line: 1, message: 'boom' }]);
  await sleep(SAVE_DEBOUNCE_MS + 250);
  assert.equal(h.calls.length, 0);
  assert.equal(offersOf(h).length, 0);
  assert.ok(h.events.some((event) => event.type === 'status' && event.enabled === false));
});

test('low quota skips model calls but still offers diagnostics', async () => {
  const h = makeObserver({ quota: async () => ({ maxPercentage: 95 }) });
  edit(h, 'a\n', 'b\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.calls.length, 0);
  assert.ok(h.events.some((event) => event.type === 'reviewed' && !event.offered));
  h.observer.noteDiagnostics(PATH, 'typescript', [{ line: 2, message: 'broken' }]);
  assert.equal(offersOf(h).length, 1);
  // The pause is logged once per hour, not on every review.
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.logs.filter((line) => line.includes('quota at 95')).length, 1);
});

test('junk model output means no offer and no throw', async () => {
  const h = makeObserver();
  h.setResponse('I am sorry, I cannot help with that.');
  edit(h, 'a\n', 'b\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.calls.length, 1);
  assert.equal(offersOf(h).length, 0);
  assert.ok(h.events.some((event) => event.type === 'reviewed' && !event.offered));
});

test('the model refusing (offer:false) is quiet too', async () => {
  const h = makeObserver();
  h.setResponse('{"offer": false}');
  edit(h, 'a\n', 'b\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(offersOf(h).length, 0);
  assert.ok(h.events.some((event) => event.type === 'reviewed'));
});

test('a throwing completion is logged and swallowed', async () => {
  const h = makeObserver({
    complete: () => Promise.reject(new Error('http 500')),
  });
  edit(h, 'a\n', 'b\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.calls.length, 1);
  assert.equal(offersOf(h).length, 0);
  assert.ok(h.logs.some((line) => line.includes('review failed')));
  assert.ok(h.events.some((event) => event.type === 'reviewed' && !event.offered));
});

test('the sweep reviews the working tree and admits at most 5 offers', async () => {
  const findings = Array.from({ length: 8 }, (_, index) => ({
    kind: 'bug',
    title: `Bug ${index}`,
    detail: 'detail',
    confidence: 0.9,
  }));
  const h = makeObserver({
    workingTreeDiff: async () => ({
      repo: 'work',
      diff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b',
    }),
  });
  h.setResponse(JSON.stringify({ findings }));
  // Not yet: the sweep interval has not elapsed.
  await h.observer.tick();
  assert.equal(h.calls.length, 0);
  h.advance(11 * 60_000);
  await h.observer.tick();
  assert.equal(h.calls.length, 1);
  assert.match(String(h.calls[0].messages[1].content), /diff --git a\/x b\/x/);
  assert.equal(offersOf(h).length, 5);
  assert.equal(h.observer.offersList().length, 5);
  // Another tick inside the interval sweeps nothing.
  h.advance(60_000);
  await h.observer.tick();
  assert.equal(h.calls.length, 1);
});

test('an empty working tree means no sweep call', async () => {
  const h = makeObserver({ workingTreeDiff: async () => ({ repo: 'work', diff: '   ' }) });
  h.advance(11 * 60_000);
  await h.observer.tick();
  assert.equal(h.calls.length, 0);
});

test('the git diff is preferred over the local snapshot', async () => {
  const h = makeObserver({
    gitDiffFor: async () =>
      'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+from git',
  });
  edit(h, 'old\n', 'from editor\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.calls.length, 1);
  const user = String(h.calls[0].messages[1].content);
  assert.match(user, /diff --git a\/src\/app\.ts b\/src\/app\.ts/);
  assert.match(user, /^\+from git$/m);
  assert.doesNotMatch(user, /\+from editor/);
});

test('an empty git diff falls back to the snapshot', async () => {
  const h = makeObserver({ gitDiffFor: async () => '' });
  edit(h, 'a\n', 'b\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.calls.length, 1);
  assert.match(String(h.calls[0].messages[1].content), /^\+b$/m);
});

test('a first sighting is the baseline, so an untouched file is not reviewed', async () => {
  const h = makeObserver();
  h.observer.noteDocument(PATH, 'untouched\n', 'typescript');
  await h.observer.reviewDocument(PATH, 'typescript');
  // No diff and no diagnostics: nothing to spend a call on.
  assert.equal(h.calls.length, 0);
  assert.ok(h.events.some((event) => event.type === 'reviewed' && !event.offered));
  // Diagnostics alone are enough to ask the model.
  const withDiagnostics = makeObserver({
    diagnosticsFor: (path) => (path === PATH ? [`${path}:1:1 - Missing await (ts)`] : []),
  });
  withDiagnostics.observer.noteDocument(PATH, 'untouched\n', 'typescript');
  await withDiagnostics.observer.reviewDocument(PATH, 'typescript');
  assert.equal(withDiagnostics.calls.length, 1);
  assert.match(String(withDiagnostics.calls[0].messages[1].content), /No textual diff; new diagnostics below\./);
});

test('results from a previous generation are ignored after disable and enable', async () => {
  let resolveReview: ((text: string) => void) | undefined;
  const h = makeObserver({
    complete: () =>
      new Promise<string>((resolve) => {
        resolveReview = resolve;
      }),
  });
  edit(h, 'a\n', 'b\n');
  const pending = h.observer.reviewDocument(PATH, 'typescript');
  await sleep(1);
  assert.ok(resolveReview);
  h.observer.setEnabled(false);
  h.observer.setEnabled(true);
  resolveReview(JSON.stringify({ offer: true, kind: 'bug', title: 'Stale', detail: 'd', confidence: 0.99 }));
  await pending;
  assert.equal(offersOf(h).length, 0);
  assert.equal(h.events.filter((event) => event.type === 'reviewed').length, 0);
  assert.ok(h.events.some((event) => event.type === 'status' && event.enabled === true));
});

test('an edit made during a review stays dirty for the next review', async () => {
  const h = makeObserver();
  edit(h, 'a\n', 'b\n');
  const pending = h.observer.reviewDocument(PATH, 'typescript');
  h.observer.noteDocument(PATH, 'c\n', 'typescript');
  await pending;
  const review = h.events.find((event) => event.type === 'reviewed');
  assert.ok(review);
  await sleep(1);
  h.advance(46_000);
  await h.observer.tick();
  assert.equal(h.calls.length, 2);
  assert.match(String(h.calls[1].messages[1].content), /^\+c$/m);
});

test('the offer list is capped at 20, evicting the oldest', () => {
  const h = makeObserver({ settings: { maxPerHour: 100 } });
  for (let line = 1; line <= 25; line++) {
    h.observer.noteDiagnostics('/work/big.ts', 'typescript', [
      { line, message: `error ${line}` },
    ]);
  }
  assert.equal(h.observer.offersList().length, 20);
  assert.equal(offersOf(h).length, 25);
  assert.equal(h.events.filter((event) => event.type === 'offerRemoved').length, 5);
  assert.equal(h.observer.offersList()[0].line, 25);
});

test('the same model offer twice is a duplicate', async () => {
  const h = makeObserver();
  h.setResponse(
    JSON.stringify({ offer: true, kind: 'bug', title: 'Same', detail: 'd', confidence: 0.9 })
  );
  edit(h, 'a\n', 'b\n');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(offersOf(h).length, 1);
  h.advance(1_000);
  h.observer.noteDocument(PATH, 'c\n', 'typescript');
  await h.observer.reviewDocument(PATH, 'typescript');
  assert.equal(h.calls.length, 2);
  assert.equal(offersOf(h).length, 1);
  assert.ok(h.logs.some((line) => line.includes('duplicate')));
});
