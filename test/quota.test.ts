import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QuotaReader,
  classifyFailure,
  describeQuota,
  extractTeams,
  parseQuotaAnswer,
  type Team,
} from '../src/integrate/quota';

const AT = new Date('2026-11-28T00:00:00.000Z');
const KEY = 'sk-test-key-123';
const ORIGIN = 'https://api.z.ai';
const PATH = '/api/monitor/usage/quota/limit';
const ACCOUNT = '/api/biz/customer/getCustomerInfo';

function entry(unit: number, number: number, percentage: number) {
  return {
    type: 'CREDIT_LIMIT',
    unit,
    number,
    percentage,
    currentValue: percentage * 8_000_000,
    usage: 800_000_000,
    nextResetTime: 1_800_000_000_000,
  };
}

const ok = (percentage = 61.5) => ({
  success: true,
  code: 200,
  data: { level: 'max', limits: [entry(3, 5, percentage), entry(6, 1, 14.25)] },
});
const refused = (message = 'token expired or incorrect') => ({
  code: 401,
  msg: message,
  success: false,
});
const noPlan = () => ({ code: 500, msg: '当前用户不存在coding plan', success: false });
const account = () => ({
  code: 200,
  success: true,
  data: {
    organizations: [
      { organizationName: "Ada's own", organizationId: 'org-ada', projects: [{ projectId: 'proj-default', projectType: 1 }] },
      { organizationName: ' Team A ', organizationId: 'org-team-a', projects: [{ projectId: 'proj-team-a', projectType: 2 }] },
      { organizationId: 'org-team-b', projects: [{ projectId: 'proj-team-b', projectType: '2' }] },
    ],
  },
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fetch that records every call and answers from `handler`. */
function harness(handler: (url: string, headers: Record<string, string>) => unknown | Response) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = (init?.headers as Record<string, string>) ?? {};
    calls.push({ url, headers });
    const answer = handler(url, headers);
    return answer instanceof Response ? answer : json(answer);
  };
  return { fetcher, calls };
}

function reader(
  fetcher: typeof fetch,
  options: {
    key?: () => Promise<string | undefined>;
    now?: () => Date;
    log?: (message: string) => void;
    timeoutMs?: number;
    baseUrl?: string;
  } = {}
): QuotaReader {
  return new QuotaReader({
    apiKey: options.key ?? (async () => KEY),
    baseUrl: options.baseUrl ?? `${ORIGIN}/api/coding/paas/v4`,
    fetch: fetcher,
    now: options.now,
    log: options.log,
    timeoutMs: options.timeoutMs,
  });
}

test('a coding plan answer gives both windows', () => {
  const quota = parseQuotaAnswer(ok(), AT);
  assert.ok(quota);
  assert.equal(quota.scope, 'personal');
  assert.equal(quota.team, undefined);
  assert.equal(quota.level, 'max');
  assert.equal(quota.checkedAt, '2026-11-28T00:00:00.000Z');
  assert.equal(quota.error, undefined);
  assert.deepEqual(quota.windows, [
    {
      span: 'fiveHour',
      unit: 'credits',
      percentage: 61.5,
      used: 492_000_000,
      limit: 800_000_000,
      resetsAt: '2027-01-15T08:00:00.000Z',
    },
    {
      span: 'weekly',
      unit: 'credits',
      percentage: 14.25,
      used: 114_000_000,
      limit: 800_000_000,
      resetsAt: '2027-01-15T08:00:00.000Z',
    },
  ]);
  assert.equal(describeQuota(quota), 'max plan: Five-hour 61.5%, Weekly 14.3%');
});

test('the answer may come without its envelope', () => {
  const bare = { limits: [entry(6, 1, 2.0), entry(3, 5, 3.0)] };
  const quota = parseQuotaAnswer(bare, AT);
  assert.ok(quota);
  assert.equal(quota.level, undefined);
  // The order of the entries does not matter.
  assert.equal(quota.windows[0].span, 'fiveHour');
  assert.equal(quota.windows[0].percentage, 3.0);
  assert.equal(quota.windows[1].span, 'weekly');
  assert.equal(quota.windows[1].percentage, 2.0);
});

test('an older account counts tokens and has no weekly window', () => {
  const answer = {
    data: {
      limits: [
        {
          type: 'TOKENS_LIMIT',
          percentage: 7.0,
          currentValue: 56_000_000.0,
          usage: 800_000_000.0,
        },
      ],
    },
  };
  const quota = parseQuotaAnswer(answer, AT);
  assert.ok(quota);
  assert.equal(quota.windows.length, 1);
  assert.equal(quota.windows[0].unit, 'tokens');
  assert.equal(quota.windows[0].percentage, 7.0);
  assert.equal(quota.windows[0].resetsAt, undefined);
});

test('a figure Z.AI leaves out is not invented', () => {
  // No limit and no percentage: neither is made up.
  const answer = { limits: [{ type: 'CREDIT_LIMIT', unit: 3, currentValue: 200_000_000.0 }] };
  const quota = parseQuotaAnswer(answer, AT);
  assert.ok(quota);
  assert.equal(quota.windows[0].used, 200_000_000.0);
  assert.equal(quota.windows[0].limit, undefined);
  assert.equal(quota.windows[0].percentage, undefined);
  // The same entry does not stand for both windows.
  assert.equal(quota.windows.length, 1);
});

test('a window may be told by what is left or by the percentage alone', () => {
  const left = {
    limits: [
      { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 15_000, remaining: 9_000 },
    ],
  };
  const quota = parseQuotaAnswer(left, AT);
  assert.ok(quota);
  assert.equal(quota.windows[0].used, 6_000.0);
  assert.equal(quota.windows[0].limit, 15_000.0);
  assert.equal(quota.windows[0].percentage, 40.0);

  // How Z.AI's own client documents a five-hour entry.
  const alone = {
    limits: [
      {
        type: 'TOKENS_LIMIT',
        unit: 3,
        number: 5,
        percentage: 1,
        nextResetTime: 1_778_753_640_304,
      },
    ],
  };
  const told = parseQuotaAnswer(alone, AT);
  assert.ok(told);
  assert.equal(told.windows[0].percentage, 1.0);
  assert.equal(told.windows[0].used, undefined);
  assert.equal(told.windows[0].limit, undefined);
  assert.equal(told.windows[0].resetsAt, '2026-05-14T10:14:00.304Z');
});

test('an answer that is not a quota tells nothing', () => {
  assert.equal(parseQuotaAnswer({ data: { limits: [] } }, AT), undefined);
  assert.equal(parseQuotaAnswer({ data: { limits: [{ type: 'OTHER' }] } }, AT), undefined);
  assert.equal(
    parseQuotaAnswer({ data: { limits: [{ type: 'CREDIT_LIMIT', unit: 3 }] } }, AT),
    undefined
  );
  // The weekly window has to say something too, when there is one.
  assert.equal(
    parseQuotaAnswer({ limits: [entry(3, 5, 10), { type: 'CREDIT_LIMIT', unit: 6 }] }, AT),
    undefined
  );
  assert.equal(parseQuotaAnswer('nothing', AT), undefined);
  assert.equal(parseQuotaAnswer(undefined, AT), undefined);
  // A negative or non-finite figure is no figure.
  assert.equal(
    parseQuotaAnswer({ limits: [{ type: 'CREDIT_LIMIT', unit: 3, usage: -1, percentage: 0 }] }, AT)
      ?.windows[0].limit,
    undefined
  );
});

test('a refused key hides inside a successful answer', () => {
  assert.deepEqual(
    classifyFailure({ code: 401, msg: 'token expired or incorrect', success: false }),
    { kind: 'key', message: 'token expired or incorrect (code 401)' }
  );
  assert.deepEqual(
    classifyFailure({ code: 500, msg: '当前用户不存在coding plan', success: false }),
    { kind: 'noPlan', message: '当前用户不存在coding plan (code 500)' }
  );
  assert.deepEqual(
    classifyFailure({ code: 1310, message: 'rate limited' }),
    { kind: 'other', message: 'rate limited (code 1310)' }
  );
  assert.deepEqual(
    classifyFailure({ success: false }),
    { kind: 'other', message: 'no reason given (code 0)' }
  );
  assert.equal(classifyFailure({ code: 200, success: true }), undefined);
  assert.equal(classifyFailure({ data: { limits: [] } }), undefined);
  // A code sent as text is no code: Z.AI sends numbers.
  assert.deepEqual(classifyFailure({ code: '401', success: false }), {
    kind: 'other',
    message: 'no reason given (code 0)',
  });
});

test('a team is found among an account\'s organizations', () => {
  const teams: Team[] = extractTeams(account());
  assert.deepEqual(teams, [
    { organization: 'org-team-a', project: 'proj-team-a', name: 'Team A' },
    // The mark sent as text, and an organization without a name of its own.
    { organization: 'org-team-b', project: 'proj-team-b' },
  ]);
  // An account without a team, an answer that is not an account, and one that failed.
  assert.deepEqual(
    extractTeams({
      data: {
        organizations: [
          { organizationId: 'org-ada', projects: [{ projectId: 'proj-default', projectType: 1 }] },
        ],
      },
    }),
    []
  );
  assert.deepEqual(extractTeams({ code: 500, msg: 'no', success: false }), []);
  assert.deepEqual(extractTeams({ data: {} }), []);
  assert.deepEqual(extractTeams(undefined), []);
  // A team without an id or a project id is skipped, as is one marked otherwise.
  assert.deepEqual(
    extractTeams({
      data: {
        organizations: [
          { organizationId: '  ', projects: [{ projectId: 'p', projectType: 2 }] },
          { organizationId: 'org', projects: [{ projectType: 2 }, { projectId: ' ', projectType: 2 }, { projectId: 'p', projectType: 'two' }] },
        ],
      },
    }),
    []
  );
});

test('a reading is reused for 50 s, and fresh asks again', async () => {
  let clock = Date.parse('2026-11-28T00:00:00.000Z');
  const { fetcher, calls } = harness(() => ok());
  const r = reader(fetcher, { now: () => new Date(clock) });
  const first = await r.read();
  const second = await r.read();
  assert.equal(calls.length, 1);
  assert.equal(second.checkedAt, first.checkedAt);
  assert.equal(second.error, undefined);
  assert.deepEqual(second, first);
  clock += 49_999;
  await r.read();
  assert.equal(calls.length, 1);
  clock += 1;
  const third = await r.read();
  assert.equal(calls.length, 2);
  assert.equal(third.checkedAt, '2026-11-28T00:00:50.000Z');
  await r.read(true);
  assert.equal(calls.length, 3);
  // Concurrent reads share one request.
  await Promise.all([r.read(), r.read(), r.read()]);
  assert.equal(calls.length, 3);
});

test('a reading made for an earlier key is never shown for a new one', async () => {
  let key = 'first-key';
  const { fetcher, calls } = harness((_url, headers) =>
    headers.authorization.startsWith('first') ? ok(10) : ok(20)
  );
  const r = reader(fetcher, { key: async () => key });
  assert.equal((await r.read()).windows[0].percentage, 10);
  key = 'second-key';
  assert.equal((await r.read()).windows[0].percentage, 20);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.authorization, 'second-key');
  // Back to the first key: its reading is still young.
  key = 'first-key';
  assert.equal((await r.read()).windows[0].percentage, 10);
  assert.equal(calls.length, 2);
});

test('a failed reading is kept too, and a missing key asks nobody', async () => {
  const { fetcher, calls } = harness(() => refused());
  const r = reader(fetcher);
  const first = await r.read();
  assert.equal(first.error, 'the key was refused: token expired or incorrect (code 401)');
  assert.deepEqual(first.windows, []);
  assert.equal(first.scope, 'personal');
  assert.equal(calls.length, 2);
  await r.read();
  assert.equal(calls.length, 2);
  await r.read(true);
  assert.equal(calls.length, 4);

  const none = reader(fetcher, { key: async () => undefined });
  const noKey = await none.read();
  assert.equal(noKey.error, 'no key stored');
  assert.equal(calls.length, 4);
});

test('a key sent as it is and then as a Bearer token', async () => {
  const { fetcher, calls } = harness((url, headers) => {
    if (url.endsWith(PATH) && headers.authorization === KEY) {
      return refused();
    }
    return ok();
  });
  const info = await reader(fetcher).read();
  assert.equal(info.error, undefined);
  assert.equal(info.windows[0].percentage, 61.5);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${ORIGIN}${PATH}`);
  assert.equal(calls[0].headers.authorization, KEY);
  assert.equal(calls[1].headers.authorization, `Bearer ${KEY}`);
  for (const call of calls) {
    assert.equal(call.headers['accept-language'], 'en-US,en');
    assert.equal(call.headers['content-type'], 'application/json');
  }
});

test('the key never appears in an error or a log line', async () => {
  const lines: string[] = [];
  const { fetcher } = harness(() => refused(`bad key ${KEY}`));
  const info = await reader(fetcher, { log: (line) => lines.push(line) }).read();
  assert.equal(info.error, 'the key was refused: bad key *** (code 401)');
  assert.ok(!JSON.stringify(info).includes(KEY));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(KEY));
  assert.match(lines[0], /quota unavailable/);
});

test('HTTP statuses, broken answers and networks are told apart', async () => {
  const cases: [unknown | Response | Error, RegExp][] = [
    [json({ code: 200 }, 401), /the key was refused: The answer was HTTP 401\./],
    [json({}, 403), /the key was refused: The answer was HTTP 403\./],
    [json({}, 500), /unreachable: Z\.AI answered HTTP 500\./],
    [new Response('<html>gateway</html>', { status: 200 }), /unreadable: Z\.AI's answer was not JSON\./],
    [new Error('boom'), /unreachable: The connection could not be opened: boom\./],
    [
      new Error('fetch failed', { cause: new Error('Connection refused (os error 111)') }),
      /unreachable: The connection could not be opened: connection refused\./,
    ],
  ];
  for (const [answer, expected] of cases) {
    const { fetcher } = harness(() => {
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    });
    const info = await reader(fetcher).read();
    assert.equal(info.windows.length, 0);
    assert.match(info.error ?? '', expected);
  }
  // A server that never answers.
  const slow: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')));
    });
  const timedOut = await reader(slow, { timeoutMs: 20 }).read();
  assert.equal(timedOut.error, 'unreachable: Z.AI did not answer in time.');
  // An address that names no origin.
  const { fetcher } = harness(() => ok());
  const nowhere = await reader(fetcher, { baseUrl: 'api.z.ai' }).read();
  assert.equal(nowhere.error, 'unreadable: The address of Z.AI is not a URL.');
});

test('a plan of the user\'s own, with the level and the time of the reading', async () => {
  let clock = Date.parse('2026-11-28T00:00:00.000Z');
  const { fetcher } = harness(() => ({ code: 200, msg: 'Operation successful', success: true, data: { level: 'pro', limits: [entry(3, 5, 40.0)] } }));
  const info = await reader(fetcher, { now: () => new Date(clock) }).read();
  assert.equal(info.level, 'pro');
  assert.equal(info.scope, 'personal');
  assert.equal(info.checkedAt, '2026-11-28T00:00:00.000Z');
  clock += 1;
});

test('an answer Z.AI calls a failure, other than the key or the plan, is unreadable', async () => {
  const { fetcher, calls } = harness(() => ({ code: 1310, message: 'rate limited', success: false }));
  const info = await reader(fetcher).read();
  assert.equal(info.error, 'unreadable: Z.AI answered: rate limited (code 1310).');
  assert.equal(calls.length, 1);
});

test('a key without a plan of its own is looked up among its teams', async () => {
  const { fetcher, calls } = harness((url, headers) => {
    if (url.endsWith(ACCOUNT)) {
      return headers.authorization === `Bearer ${KEY}` ? account() : refused();
    }
    if (url.endsWith(`${PATH}?type=2`)) {
      assert.equal(headers.authorization, KEY);
      if (headers['bigmodel-organization'] === 'org-team-a') {
        // A team whose answer holds no limits has told nothing: the next one is asked.
        return { code: 200, success: true, data: { limits: [] } };
      }
      return ok(40);
    }
    return noPlan();
  });
  const info = await reader(fetcher).read();
  assert.equal(info.error, undefined);
  assert.equal(info.scope, 'team');
  // The team that told has no name of its own.
  assert.equal(info.team, undefined);
  assert.equal(info.windows[0].percentage, 40);
  assert.equal(info.windows[0].span, 'fiveHour');
  assert.deepEqual(
    calls.map((call) => `${call.url.replace(ORIGIN, '')} ${call.headers.authorization}`),
    [
      `${PATH} ${KEY}`,
      `${ACCOUNT} ${KEY}`,
      `${ACCOUNT} Bearer ${KEY}`,
      `${PATH}?type=2 ${KEY}`,
      `${PATH}?type=2 ${KEY}`,
    ]
  );
  // The team is named in two headers.
  assert.deepEqual(
    calls.slice(3).map((call) => [call.headers['bigmodel-organization'], call.headers['bigmodel-project']]),
    [
      ['org-team-a', 'proj-team-a'],
      ['org-team-b', 'proj-team-b'],
    ]
  );
  assert.equal(calls[3].headers['accept-language'], 'en-US,en');
});

test('a named team gives the plan its name, and no team leaves the no-plan error', async () => {
  const named = harness((url) => (url.endsWith(ACCOUNT) ? account() : url.includes('type=2') ? ok(5) : noPlan()));
  const info = await reader(named.fetcher).read();
  assert.equal(info.scope, 'team');
  assert.equal(info.team, 'Team A');
  assert.equal(named.calls[2].headers['bigmodel-organization'], 'org-team-a');
  assert.equal(named.calls.length, 3);

  const alone = harness((url) =>
    url.endsWith(ACCOUNT) ? { code: 200, success: true, data: { organizations: [] } } : noPlan()
  );
  const info2 = await reader(alone.fetcher).read();
  assert.equal(info2.error, 'no coding plan: 当前用户不存在coding plan (code 500)');
  assert.equal(info2.scope, 'personal');
  assert.equal(alone.calls.length, 2);

  // The account cannot be read: the key is said to have no plan, as Z.AI said of it.
  const broken = harness((url) => (url.endsWith(ACCOUNT) ? json({}, 500) : noPlan()));
  const info3 = await reader(broken.fetcher).read();
  assert.match(info3.error ?? '', /no coding plan/);
  assert.equal(broken.calls.length, 2);
});

test('at most three teams are asked, and a team that never tells is said so', async () => {
  const many = {
    code: 200,
    success: true,
    data: {
      organizations: [1, 2, 3, 4].map((n) => ({
        organizationId: `org-${n}`,
        projects: [{ projectId: `proj-${n}`, projectType: 2 }],
      })),
    },
  };
  const { fetcher, calls } = harness((url) =>
    url.endsWith(ACCOUNT) ? many : url.includes('type=2') ? { data: {} } : noPlan()
  );
  const info = await reader(fetcher).read();
  assert.equal(info.error, 'team plan whose usage Z.AI does not tell');
  assert.equal(calls.filter((call) => call.url.includes('type=2')).length, 3);
});
