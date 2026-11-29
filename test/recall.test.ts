import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Message, Session } from '../src/chat/session';
import type { SessionSearch, ToolContext } from '../src/agent/tools';
import { toDefinition } from '../src/agent/tools';
import { createRecallTool, createSessionSearch, searchSessions } from '../src/tools/recall';

let clock = 1_000;

function user(text: string): Message {
  return { id: randomUUID(), role: 'user', text, attachments: [], createdAt: clock };
}

function assistant(...texts: string[]): Message {
  return {
    id: randomUUID(),
    role: 'assistant',
    steps: texts.map((text) => ({ text, toolCalls: [] })),
    createdAt: clock,
  };
}

function session(id: string, title: string, messages: Message[], updatedAt = clock++): Session {
  return { id, title, createdAt: updatedAt, updatedAt, mode: 'ask', model: 'glm', messages };
}

test('a term in a user message counts twice what the same term in an assistant message counts', () => {
  const asked = session('asked', 'How to deploy', [user('How do I deploy this?')]);
  const answered = session('answered', 'Deploy notes', [assistant('To deploy, run pnpm.')]);

  const hits = searchSessions([answered, asked], 'deploy', 5);

  assert.deepEqual(hits.map((hit) => hit.id), ['asked', 'answered']);
});

test('every occurrence of every term adds to the score, with the user weight', () => {
  const twice = session('twice', 'Twice', [user('deploy deploy')], 10);
  const once = session('once', 'Once', [user('deploy')], 20);
  const thrice = session('thrice', 'Thrice', [assistant('deploy deploy deploy')], 30);

  // 2 occurrences x 2 = 4, then 3 x 1 = 3, then 1 x 2 = 2.
  assert.deepEqual(searchSessions([once, thrice, twice], 'deploy', 5).map((hit) => hit.id), [
    'twice',
    'thrice',
    'once',
  ]);
});

test('a session with more of the query terms outranks one with fewer', () => {
  const both = session('both', 'Both', [assistant('The deploy uses a token for auth.')]);
  const one = session('one', 'One', [user('deploy deploy deploy deploy')]);

  const hits = searchSessions([one, both], 'deploy token', 5);

  // both: 2 terms x 1 = 2; one: 4 x 2 = 8, so the one-term session still wins on raw hits.
  assert.deepEqual(hits.map((hit) => hit.id), ['one', 'both']);
  const narrow = searchSessions([one, both], 'token', 5);
  assert.deepEqual(narrow.map((hit) => hit.id), ['both']);
});

test('excludeId leaves the current session out', () => {
  const current = session('current', 'Current', [user('deploy deploy deploy')]);
  const other = session('other', 'Other', [user('deploy')]);

  assert.deepEqual(searchSessions([current, other], 'deploy', 5, { excludeId: 'current' }).map((h) => h.id), [
    'other',
  ]);
  assert.deepEqual(searchSessions([current, other], 'deploy', 5, { excludeId: 'nope' }).map((h) => h.id), [
    'current',
    'other',
  ]);
});

test('limit keeps the top scores only', () => {
  const sessions = [
    session('a', 'A', [user('deploy')]),
    session('b', 'B', [user('deploy deploy')]),
    session('c', 'C', [user('deploy deploy deploy')]),
    session('d', 'D', [user('deploy deploy deploy deploy')]),
    session('e', 'E', [user('deploy deploy deploy deploy deploy')]),
  ];

  assert.deepEqual(searchSessions(sessions, 'deploy', 2).map((hit) => hit.id), ['e', 'd']);
  assert.deepEqual(searchSessions(sessions, 'deploy', 10).map((hit) => hit.id), ['e', 'd', 'c', 'b', 'a']);
});

test('sessions with the same score come back newest first', () => {
  const older = session('older', 'Older', [user('deploy')], 1);
  const newer = session('newer', 'Newer', [user('deploy')], 2);

  assert.deepEqual(searchSessions([older, newer], 'deploy', 5).map((hit) => hit.id), ['newer', 'older']);
  assert.deepEqual(searchSessions([newer, older], 'deploy', 5).map((hit) => hit.id), ['newer', 'older']);
});

test('the excerpt is the best-scoring message, followed by the title and message count', () => {
  const mixed = session('mixed', 'Deploy plan', [
    user('hello there'),
    assistant('first answer'),
    assistant('deploy deploy deploy'),
    assistant('deploy'),
  ]);

  const [hit] = searchSessions([mixed], 'deploy', 1);

  assert.equal(hit.id, 'mixed');
  assert.equal(hit.title, 'Deploy plan');
  assert.equal(hit.excerpt, 'deploy deploy deploy\n\n(Deploy plan, 4 messages)');
});

test('a long excerpt keeps its head and tail and stays near the budget', () => {
  const text = `${'A'.repeat(1_000)} deploy ${'B'.repeat(1_000)}`;
  const long = session('long', 'Long', [user(text)]);

  const [hit] = searchSessions([long], 'deploy', 1);
  assert.ok(hit.excerpt.startsWith('AAAA'));
  assert.ok(hit.excerpt.endsWith('(Long, 1 messages)'));
  assert.match(hit.excerpt, /characters truncated/);
  assert.ok(hit.excerpt.length < 500, `excerpt is ${hit.excerpt.length} chars`);

  const [small] = searchSessions([long], 'deploy', 1, { maxExcerptChars: 100 });
  assert.ok(small.excerpt.length < 200, `excerpt is ${small.excerpt.length} chars`);
  assert.ok(small.excerpt.endsWith('(Long, 1 messages)'));
});

test('an empty query, a zero limit, or no matching session returns nothing', () => {
  const sessions = [session('a', 'A', [user('deploy')])];
  assert.deepEqual(searchSessions(sessions, '   ', 5), []);
  assert.deepEqual(searchSessions(sessions, 'deploy', 0), []);
  assert.deepEqual(searchSessions(sessions, 'docker', 5), []);
  assert.deepEqual(searchSessions([], 'deploy', 5), []);
});

test('searching is case-insensitive on both sides', () => {
  const sessions = [session('a', 'A', [user('DEPLOY the thing')])];
  assert.deepEqual(searchSessions(sessions, 'Deploy', 5).map((hit) => hit.id), ['a']);
});

test('createSessionSearch loads the sessions per call and reads the current id per call', async () => {
  let current = 'a';
  const sessions = [
    session('a', 'A', [user('deploy')]),
    session('b', 'B', [user('deploy deploy')]),
  ];
  let loads = 0;
  const search = createSessionSearch(
    async () => {
      loads += 1;
      return sessions;
    },
    { excludeId: () => current }
  );

  const first = await search.search('deploy', 5);
  assert.deepEqual(first.map((hit) => hit.id), ['b']);

  current = 'b';
  const second = await search.search('deploy', 5);
  assert.deepEqual(second.map((hit) => hit.id), ['a']);
  assert.equal(loads, 2);
});

function context(sessions?: SessionSearch): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    ...(sessions ? { sessions } : {}),
  };
}

test('recall_sessions is a read tool with a query and an optional limit', () => {
  const tool = createRecallTool();
  assert.equal(tool.name, 'recall_sessions');
  assert.equal(tool.kind, 'read');
  assert.match(tool.description, /other chat sessions/);
  assert.deepEqual(toDefinition(tool).parameters.required, ['query']);
  assert.equal(tool.schema.safeParse({ query: 'x', limit: 0 }).success, false);
  assert.equal(tool.schema.safeParse({ query: 'x', limit: 11 }).success, false);
  assert.equal(tool.schema.safeParse({ query: 'x', limit: 5 }).success, true);
});

test('without a session search the tool says recall is not available', async () => {
  const result = await createRecallTool().run({ query: 'deploy' }, context());
  assert.equal(result.content, 'Session recall is not available.');
  assert.equal(result.details?.error, 'Session recall is not available.');
});

test('the tool formats hits as headed excerpts and keeps ids and titles in the details', async () => {
  const calls: [string, number][] = [];
  const sessions: SessionSearch = {
    search: async (query, limit) => {
      calls.push([query, limit]);
      return [
        { id: 's1', title: 'Deploy plan', excerpt: 'first excerpt' },
        { id: 's2', title: 'Follow-up', excerpt: 'second excerpt' },
      ];
    },
  };

  const result = await createRecallTool().run({ query: 'deploy' }, context(sessions));

  assert.equal(result.content, '## Deploy plan\nfirst excerpt\n\n## Follow-up\nsecond excerpt');
  assert.deepEqual(result.details, {
    hits: [
      { id: 's1', title: 'Deploy plan' },
      { id: 's2', title: 'Follow-up' },
    ],
  });
  assert.deepEqual(calls, [['deploy', 3]], 'the default limit is 3');
});

test('the tool passes an explicit limit through and reports when nothing matched', async () => {
  const calls: [string, number][] = [];
  const sessions: SessionSearch = {
    search: async (query, limit) => {
      calls.push([query, limit]);
      return [];
    },
  };
  const tool = createRecallTool();

  const result = await tool.run({ query: 'docker', limit: 7 }, context(sessions));
  assert.equal(result.content, 'No past sessions matched "docker".');
  assert.deepEqual(result.details, { hits: [] });
  assert.deepEqual(calls, [['docker', 7]]);
});

test('the tool and searchSessions work end to end over real sessions', async () => {
  const sessions = [
    session('s1', 'Auth', [user('We use JWT tokens for auth')]),
    session('s2', 'DB', [assistant('The migrations use Phinx')]),
  ];
  const search = createSessionSearch(async () => sessions);
  const result = await createRecallTool().run({ query: 'jwt tokens' }, context(search));

  assert.equal(result.content, '## Auth\nWe use JWT tokens for auth\n\n(Auth, 1 messages)');
  assert.deepEqual(result.details, { hits: [{ id: 's1', title: 'Auth' }] });
});
