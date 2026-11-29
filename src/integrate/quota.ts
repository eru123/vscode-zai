import type { QuotaInfo } from '../chat/types';

/**
 * What the Z.AI Coding Plan behind a key may still use, read the way Z.AI's
 * own console reads it (a port of openllm's `quota/zai.rs` and `quota/mod.rs`).
 *
 * Z.AI publishes no call for this: the shapes were learned from its clients
 * and can change without notice. A refused key hides inside a successful
 * HTTP answer, so the answer is read rather than the status.
 *
 * A plan belongs to a person or to a team. Z.AI takes a team's key for
 * requests and still answers, asked about a plan, that the user has none; a
 * team is asked its own way, named in two headers. So a key without a plan
 * of its own is looked up among its user's teams first.
 *
 * This module is free of VS Code so it runs in plain Node tests: the key,
 * the clock and `fetch` are injected.
 */

const PATH = '/api/monitor/usage/quota/limit';
/** Where Z.AI tells which organizations and projects a key's user belongs to. */
const ACCOUNT = '/api/biz/customer/getCustomerInfo';
/** How many teams of one account are asked before giving up. */
const TEAMS_ASKED = 3;
/** How long a reading, good or bad, is reused before Z.AI is asked again. */
export const KEEP_FOR_MS = 50_000;
/** How long one request may take. */
export const TIMEOUT_MS = 12_000;

const SPAN_LABEL = { fiveHour: 'Five-hour', weekly: 'Weekly' } as const;

/** A team's coding project, as Z.AI's account answer names it. */
export interface Team {
  organization: string;
  project: string;
  /** The name of the team's organization, when Z.AI gives one. */
  name?: string;
}

/** Why Z.AI's answer is no quota, when it says so itself. */
export interface Failure {
  kind: 'key' | 'noPlan' | 'other';
  message: string;
}

/** Why a quota could not be read. */
export type Problem =
  /** The account refused the key. */
  | { kind: 'rejected'; message: string }
  /** The account could not be reached, or answered with something else. */
  | { kind: 'unreachable'; message: string }
  /** Z.AI took the key but says the account has no Coding Plan. */
  | { kind: 'noPlan'; message: string }
  /** The key belongs to a team plan, and Z.AI's answer held no window of it. */
  | { kind: 'teamUnsaid' }
  /** The account answered, but not with a quota anyone here can read. */
  | { kind: 'unreadable'; message: string }
  /** There is no key to ask with. */
  | { kind: 'noKey' };

export interface QuotaReaderDeps {
  /** The plan's API key, read when needed; undefined when none is stored. */
  apiKey: () => Promise<string | undefined>;
  /** The GLM endpoint; the quota is asked at its origin. */
  baseUrl: string;
  fetch?: typeof fetch;
  now?: () => Date;
  log?: (message: string) => void;
  /** Overrides the request timeout, for tests. */
  timeoutMs?: number;
}

type QuotaWindow = QuotaInfo['windows'][number];
type Parsed = { quota: QuotaInfo } | { problem: Problem };

class QuotaProblem extends Error {
  constructor(readonly problem: Problem) {
    super(describeProblem(problem));
  }
}

function describeProblem(problem: Problem): string {
  switch (problem.kind) {
    case 'rejected':
      return `the key was refused: ${problem.message}`;
    case 'unreachable':
      return `unreachable: ${problem.message}`;
    case 'noPlan':
      return `no coding plan: ${problem.message}`;
    case 'teamUnsaid':
      return 'team plan whose usage Z.AI does not tell';
    case 'unreadable':
      return `unreadable: ${problem.message}`;
    case 'noKey':
      return 'no key stored';
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** An integer as Z.AI sends it: a number that is one. */
function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/** An integer Z.AI may send as text too, as it does a project's type. */
function marked(value: unknown): number | undefined {
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) {
    return integer(Number(value.trim()));
  }
  return integer(value);
}

/** A figure as Z.AI counts it: a finite number that is not negative. */
function figure(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Text that says something, trimmed; undefined otherwise. */
function text(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** The answer inside its envelope, when it has one. */
function data(value: unknown): Record<string, unknown> | undefined {
  const outer = record(value);
  return outer ? (record(outer.data) ?? outer) : undefined;
}

/**
 * Why Z.AI's answer is no quota, when it says so itself: `success` is false
 * or `code` is a number other than 200. Undefined when the answer is not a
 * failure, whatever it holds.
 */
export function classifyFailure(value: unknown): Failure | undefined {
  const answer = record(value);
  if (!answer) {
    return undefined;
  }
  const code = integer(answer.code);
  const failed = answer.success === false || (code !== undefined && code !== 200);
  if (!failed) {
    return undefined;
  }
  const reason = text(answer.msg) ?? text(answer.message) ?? 'no reason given';
  const said = `${reason} (code ${code ?? 0})`;
  if (code === 401) {
    return { kind: 'key', message: said };
  }
  if (reason.toLowerCase().includes('coding plan')) {
    // "当前用户不存在coding plan": the user has no Coding Plan.
    return { kind: 'noPlan', message: said };
  }
  return { kind: 'other', message: said };
}

/**
 * The quota in Z.AI's answer, or undefined when the answer tells of none:
 * no limits at all, no window of the plan among them, or a window that says
 * nothing about what was used. A figure Z.AI leaves out is left out here
 * too: it is not worked out from a plan's known size.
 */
export function parseQuotaAnswer(value: unknown, now: Date): QuotaInfo | undefined {
  const parsed = parseQuota(value, now);
  return 'quota' in parsed ? parsed.quota : undefined;
}

function parseQuota(value: unknown, now: Date): Parsed {
  const body = data(value);
  const limits = body?.limits;
  if (!Array.isArray(limits) || limits.length === 0) {
    return { problem: { kind: 'unreadable', message: "Z.AI's answer held no limits." } };
  }
  const entry = (type: string, unit?: number): number | undefined => {
    const at = limits.findIndex((limit: unknown) => {
      const item = record(limit);
      return item?.type === type && (unit === undefined || integer(item.unit) === unit);
    });
    return at === -1 ? undefined : at;
  };
  // A Coding Plan answers one CREDIT_LIMIT entry per window: unit 3 is the
  // five-hour window and unit 6 the weekly one. An older account answers a
  // TOKENS_LIMIT entry for the five-hour window.
  const five = entry('CREDIT_LIMIT', 3) ?? entry('TOKENS_LIMIT') ?? entry('CREDIT_LIMIT');
  if (five === undefined) {
    return { problem: { kind: 'unreadable', message: "Z.AI's answer held no window of the plan." } };
  }
  const first = readWindow(limits[five], 'fiveHour', now);
  if ('problem' in first) {
    return first;
  }
  const windows = [first.window];
  // The same entry does not stand for both windows.
  const weekly = entry('CREDIT_LIMIT', 6);
  if (weekly !== undefined && weekly !== five) {
    const second = readWindow(limits[weekly], 'weekly', now);
    if ('problem' in second) {
      return second;
    }
    windows.push(second.window);
  }
  const level = text(body?.level);
  return {
    quota: {
      scope: 'personal',
      ...(level ? { level } : {}),
      windows,
      checkedAt: now.toISOString(),
    },
  };
}

/**
 * One entry of the answer. On a Coding Plan its names are the wrong way
 * round: `usage` is the limit and `currentValue` what has been used. An
 * answer may say what is left instead, or only the percentage.
 */
function readWindow(entry: unknown, span: QuotaWindow['span'], now: Date): { window: QuotaWindow } | { problem: Problem } {
  const item = record(entry) ?? {};
  const limit = figure(item.usage) ?? figure(item.limit);
  const remaining = figure(item.remaining);
  const told = figure(item.percentage);
  const used =
    figure(item.currentValue) ??
    (limit !== undefined && remaining !== undefined ? Math.max(limit - remaining, 0) : undefined) ??
    (limit !== undefined && told !== undefined ? (limit * told) / 100 : undefined);
  const percentage =
    told ??
    (used !== undefined && limit !== undefined && limit > 0 ? (used / limit) * 100 : undefined);
  if (used === undefined && percentage === undefined) {
    return { problem: { kind: 'unreadable', message: "Z.AI's answer said nothing about what was used." } };
  }
  const reset = integer(item.nextResetTime);
  const resetsAt = reset !== undefined ? new Date(reset) : undefined;
  return {
    window: {
      span,
      unit: item.type === 'TOKENS_LIMIT' ? 'tokens' : 'credits',
      ...(percentage !== undefined ? { percentage } : {}),
      ...(used !== undefined ? { used } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(resetsAt && !Number.isNaN(resetsAt.getTime()) ? { resetsAt: resetsAt.toISOString() } : {}),
    },
  };
}

/**
 * The teams in Z.AI's account answer: the organizations' projects that are
 * a team's coding plan. The account's own default project is not one.
 * Nothing is found when the answer failed or is not an account.
 */
export function extractTeams(value: unknown): Team[] {
  if (classifyFailure(value)) {
    return [];
  }
  const organizations = data(value)?.organizations;
  if (!Array.isArray(organizations)) {
    return [];
  }
  const teams: Team[] = [];
  for (const entry of organizations) {
    const organization = record(entry);
    const organizationId = text(organization?.organizationId);
    if (!organization || !organizationId || !Array.isArray(organization.projects)) {
      continue;
    }
    const name = text(organization.organizationName);
    for (const candidate of organization.projects) {
      const project = record(candidate);
      // Z.AI marks a team's coding project with the number 2; the account's
      // own default project is a 1. The mark may come as text.
      if (!project || marked(project.projectType) !== 2) {
        continue;
      }
      const projectId = text(project.projectId);
      if (!projectId) {
        continue;
      }
      teams.push({ organization: organizationId, project: projectId, ...(name ? { name } : {}) });
    }
  }
  return teams;
}

/** The plan and its windows in a few words, for a log line or a tooltip. */
export function describeQuota(info: QuotaInfo): string {
  const plan =
    info.scope === 'team'
      ? info.team
        ? `team plan of ${info.team}`
        : 'team plan'
      : info.level
        ? `${info.level} plan`
        : 'a plan';
  const windows = info.windows.map(
    (window) =>
      `${SPAN_LABEL[window.span]} ${
        window.percentage !== undefined ? `${window.percentage.toFixed(1)}%` : 'not told'
      }`
  );
  return `${plan}: ${windows.join(', ')}`;
}

/** Why a request did not get through, in the words of the cause at the bottom of the chain Node reports. */
function cause(error: unknown): string {
  let said: string | undefined;
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    said = current instanceof Error ? current.message : String(current);
    current = (current as { cause?: unknown }).cause;
  }
  // Neither the address asked nor "Connection refused (os error 111)" needs its tail.
  const words = (said ?? String(error)).split(' for url (')[0].split(' (os error')[0].trim();
  return words ? words[0].toLowerCase() + words.slice(1) : '';
}

/**
 * Asks Z.AI for the quota of a key. The key is sent as it is and then as a
 * Bearer token, because accounts differ in which they take; a refused key is
 * only known from the answer.
 */
export class QuotaReader {
  private readonly cache = new Map<string, { at: number; info: QuotaInfo }>();
  private readonly inFlight = new Map<string, Promise<QuotaInfo>>();
  private readonly deps: Required<Omit<QuotaReaderDeps, 'log' | 'timeoutMs'>> & {
    log: (message: string) => void;
    timeoutMs: number;
  };

  constructor(deps: QuotaReaderDeps) {
    this.deps = {
      apiKey: deps.apiKey,
      baseUrl: deps.baseUrl,
      fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
      now: deps.now ?? (() => new Date()),
      log: deps.log ?? (() => {}),
      timeoutMs: deps.timeoutMs ?? TIMEOUT_MS,
    };
  }

  /**
   * The quota of the key. A reading is reused for 50 s, successful or not,
   * unless `fresh` asks Z.AI again; one made for an earlier key is never
   * shown for a new one. Never throws: a failure is a QuotaInfo with an
   * `error` and no windows.
   */
  async read(fresh = false): Promise<QuotaInfo> {
    let key: string | undefined;
    try {
      key = await this.deps.apiKey();
    } catch (error) {
      return this.failed(
        { kind: 'unreadable', message: `The stored key could not be read: ${errorText(error)}` },
        ''
      );
    }
    if (!key) {
      return this.failed({ kind: 'noKey' }, '');
    }
    if (!fresh) {
      const cached = this.cached(key);
      if (cached) {
        return structuredClone(cached.info);
      }
      const running = this.inFlight.get(key);
      if (running) {
        return structuredClone(await running);
      }
    }
    const reading = this.ask(key);
    this.inFlight.set(key, reading);
    try {
      const info = await reading;
      this.cache.set(key, { at: this.now(), info });
      return structuredClone(info);
    } finally {
      // A fresher reading may have taken the slot in the meantime.
      if (this.inFlight.get(key) === reading) {
        this.inFlight.delete(key);
      }
    }
  }

  private now(): number {
    return this.deps.now().getTime();
  }

  /** A reading younger than KEEP_FOR_MS for the key; older ones are dropped on the way. */
  private cached(key: string): { at: number; info: QuotaInfo } | undefined {
    const at = this.now();
    for (const [known, entry] of this.cache) {
      if (at - entry.at >= KEEP_FOR_MS) {
        this.cache.delete(known);
      }
    }
    const entry = this.cache.get(key);
    return entry && at - entry.at < KEEP_FOR_MS ? entry : undefined;
  }

  private async ask(key: string): Promise<QuotaInfo> {
    try {
      const quota = await this.readRemote(key);
      this.deps.log(`Z.AI quota: ${describeQuota(quota)}`);
      return quota;
    } catch (error) {
      const problem: Problem =
        error instanceof QuotaProblem ? error.problem : { kind: 'unreadable', message: errorText(error) };
      return this.failed(problem, key);
    }
  }

  private failed(problem: Problem, key: string): QuotaInfo {
    const message = redact(describeProblem(problem), key);
    this.deps.log(`Z.AI quota unavailable: ${message}`);
    return { scope: 'personal', windows: [], checkedAt: this.deps.now().toISOString(), error: message };
  }

  private origin(): string {
    try {
      const origin = new URL(this.deps.baseUrl).origin;
      if (origin && origin !== 'null') {
        return origin;
      }
    } catch {
      // Not a URL, said below.
    }
    throw new QuotaProblem({ kind: 'unreadable', message: 'The address of Z.AI is not a URL.' });
  }

  private async readRemote(key: string): Promise<QuotaInfo> {
    const origin = this.origin();
    let noPlan: Problem;
    try {
      return await this.personal(origin, key);
    } catch (error) {
      if (!(error instanceof QuotaProblem) || error.problem.kind !== 'noPlan') {
        throw error;
      }
      noPlan = error.problem;
    }
    // Z.AI takes the key but knows no plan of its own. It may be a team's
    // key, which is asked its own way.
    const teams = await this.teamsOf(origin, key);
    if (teams.length === 0) {
      throw new QuotaProblem(noPlan);
    }
    return this.teamQuota(origin, key, teams);
  }

  /** The quota of a person's own plan. */
  private async personal(origin: string, key: string): Promise<QuotaInfo> {
    const url = `${origin}${PATH}`;
    let refused: string | undefined;
    for (const authorization of this.authorizations(key)) {
      const value = await this.get(url, authorization, key);
      const failure = classifyFailure(value);
      // The key was not taken: it is tried the other way.
      if (failure?.kind === 'key') {
        refused = failure.message;
        continue;
      }
      if (failure?.kind === 'noPlan') {
        throw new QuotaProblem({ kind: 'noPlan', message: failure.message });
      }
      if (failure) {
        throw new QuotaProblem({ kind: 'unreadable', message: `Z.AI answered: ${failure.message}.` });
      }
      const parsed = parseQuota(value, this.deps.now());
      if ('quota' in parsed) {
        return parsed.quota;
      }
      throw new QuotaProblem(parsed.problem);
    }
    throw new QuotaProblem({ kind: 'rejected', message: refused ?? 'the key was not taken' });
  }

  private authorizations(key: string): string[] {
    return [key, `Bearer ${key}`];
  }

  /**
   * The teams the key's user belongs to. Nothing is found when the account
   * cannot be read: the key is then said to have no plan, as Z.AI said of it.
   */
  private async teamsOf(origin: string, key: string): Promise<Team[]> {
    for (const authorization of this.authorizations(key)) {
      let value: unknown;
      try {
        value = await this.get(`${origin}${ACCOUNT}`, authorization, key);
      } catch {
        return [];
      }
      if (classifyFailure(value)?.kind === 'key') {
        continue;
      }
      return extractTeams(value);
    }
    return [];
  }

  /**
   * The quota of a team plan. The team is named in two headers and the
   * answer is asked for as a team's. A team whose answer holds no limits has
   * told nothing: that is said, not counted an error of this reader.
   */
  private async teamQuota(origin: string, key: string, teams: Team[]): Promise<QuotaInfo> {
    const url = `${origin}${PATH}?type=2`;
    for (const authorization of this.authorizations(key)) {
      let refused = false;
      for (const team of teams.slice(0, TEAMS_ASKED)) {
        const value = await this.get(url, authorization, key, team);
        const failure = classifyFailure(value);
        if (failure?.kind === 'key') {
          refused = true;
          continue;
        }
        if (failure?.kind === 'noPlan') {
          throw new QuotaProblem({ kind: 'noPlan', message: failure.message });
        }
        if (failure) {
          throw new QuotaProblem({ kind: 'unreadable', message: `Z.AI answered: ${failure.message}.` });
        }
        const limits = data(value)?.limits;
        if (!Array.isArray(limits) || limits.length === 0) {
          continue;
        }
        const parsed = parseQuota(value, this.deps.now());
        if ('problem' in parsed) {
          throw new QuotaProblem(parsed.problem);
        }
        return { ...parsed.quota, scope: 'team', ...(team.name ? { team: team.name } : {}) };
      }
      if (!refused) {
        break;
      }
    }
    throw new QuotaProblem({ kind: 'teamUnsaid' });
  }

  /** One GET to Z.AI with the key, a team named in headers when there is one. */
  private async get(url: string, authorization: string, key: string, team?: Team): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.deps.timeoutMs);
    const headers: Record<string, string> = {
      authorization,
      'accept-language': 'en-US,en',
      'content-type': 'application/json',
    };
    if (team) {
      headers['bigmodel-organization'] = team.organization;
      headers['bigmodel-project'] = team.project;
    }
    let response: Response;
    try {
      response = await this.deps.fetch(url, { method: 'GET', headers, signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      throw new QuotaProblem({
        kind: 'unreachable',
        message: timedOut
          ? 'Z.AI did not answer in time.'
          : `The connection could not be opened: ${cause(error)}.`,
      });
    }
    let body: string;
    try {
      body = await response.text();
    } catch {
      clearTimeout(timer);
      throw new QuotaProblem({
        kind: 'unreachable',
        message: timedOut ? 'Z.AI did not answer in time.' : "Z.AI's answer could not be read.",
      });
    }
    clearTimeout(timer);
    const status = response.status;
    if (status === 401 || status === 403) {
      throw new QuotaProblem({ kind: 'rejected', message: `The answer was HTTP ${status}.` });
    }
    if (status < 200 || status >= 300) {
      throw new QuotaProblem({ kind: 'unreachable', message: `Z.AI answered HTTP ${status}.` });
    }
    try {
      return JSON.parse(body);
    } catch {
      throw new QuotaProblem({ kind: 'unreadable', message: "Z.AI's answer was not JSON." });
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The text with the key, should it have slipped in, replaced. */
function redact(message: string, key: string): string {
  return key.length >= 4 ? message.split(key).join('***') : message;
}
