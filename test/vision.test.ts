import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VISION_FALLBACK_MODELS,
  DEFAULT_VISION_MODEL,
  VISION_MAX_DESCRIPTION_CHARS,
  buildVisionPrompt,
  describeImage,
  describeImages,
  isImageAttachment,
  type VisionDeps,
} from '../src/harness/vision';

/**
 * A fake endpoint: a function of model and request body. It must build a
 * fresh Response per call; a Response body can be read only once.
 */
type Router = (model: string, body: Record<string, unknown>) => Response | Promise<Response>;

interface Recorded {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  model: string;
}

function makeFetch(router: Router): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const model = String(body.model);
    calls.push({ url: String(input), method: init?.method, headers, body, model });
    return router(model, body);
  }) as typeof fetch;
  return { fetch: fake, calls };
}

function ok(text: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });
}

function fail(status: number, message = 'boom'): Response {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

/** Routes each model to a fixed answer; unknown models get a 500. */
function byModel(routes: Record<string, () => Response>): Router {
  return (model) => routes[model]?.() ?? fail(500, `no route for ${model}`);
}

/** The image URL of the first content part in a request body. */
function imageUrlOf(body: Record<string, unknown>): string {
  const messages = body.messages as { content: { image_url: { url: string } }[] }[];
  return messages[0].content[0].image_url.url;
}

const BASE = { baseUrl: 'https://example.test/v4/', apiKey: 'test-key' };

function deps(doFetch: typeof fetch, overrides: Partial<VisionDeps> = {}): VisionDeps {
  return { ...BASE, fetch: doFetch, ...overrides };
}

let seq = 0;
/** A distinct image data URL per call, so tests never share a cache entry. */
function image(name = 'shot.png'): { name: string; dataUrl: string } {
  seq += 1;
  return { name, dataUrl: `data:image/png;base64,${Buffer.from(`image-${seq}`).toString('base64')}` };
}

test('describeImage uses the default model first and returns the trimmed content', async () => {
  const { fetch, calls } = makeFetch(() => ok('  A terminal showing a stack trace.  \n'));
  const out = await describeImage(image(), 'what is wrong?', deps(fetch));
  assert.equal(out, 'A terminal showing a stack trace.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, DEFAULT_VISION_MODEL);
});

test('describeImage sends the exact request shape with Bearer auth', async () => {
  const { fetch, calls } = makeFetch(() => ok('x'));
  const input = image();
  await describeImage(input, 'fix this', deps(fetch));
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, 'https://example.test/v4/chat/completions');
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.headers, {
    'Content-Type': 'application/json',
    Authorization: 'Bearer test-key',
  });
  assert.deepEqual(call.body, {
    model: 'glm-4.6v',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: input.dataUrl } },
          { type: 'text', text: buildVisionPrompt('fix this') },
        ],
      },
    ],
    max_tokens: 300,
    temperature: 0.2,
    thinking: { type: 'disabled' },
  });
});

test('the prompt carries the context', async () => {
  const { fetch, calls } = makeFetch(() => ok('x'));
  await describeImage(image(), 'Why does the build fail on CI?', deps(fetch));
  const body = calls[0].body as { messages: { content: { type: string; text?: string }[] }[] };
  const text = body.messages[0].content[1].text ?? '';
  assert.ok(text.startsWith('Describe this image for a software developer.'));
  assert.ok(text.includes('Context: Why does the build fail on CI?.'), text);
  assert.ok(text.endsWith('do not guess beyond what is visible.'));
});

test('describeImage falls back once per model on a 400 from a text-only model', async () => {
  const { fetch, calls } = makeFetch(
    byModel({
      'glm-4.6v': () => fail(400, "allowed values: ['text']"),
      'glm-5.3-flash': () => ok('from the first fallback'),
    })
  );
  const out = await describeImage(image(), '', deps(fetch));
  assert.equal(out, 'from the first fallback');
  assert.deepEqual(
    calls.map((call) => call.model),
    ['glm-4.6v', 'glm-5.3-flash']
  );
});

test('describeImage honours a custom model and fallback list', async () => {
  const { fetch, calls } = makeFetch(
    byModel({
      'custom-vision': () => fail(404, 'no such model'),
      'glm-4.5v': () => fail(400),
      'glm-5.3-flash': () => ok('third time lucky'),
    })
  );
  const out = await describeImage(
    image(),
    '',
    deps(fetch, { model: 'custom-vision', fallbackModels: ['glm-4.5v', 'glm-5.3-flash'] })
  );
  assert.equal(out, 'third time lucky');
  assert.deepEqual(
    calls.map((call) => call.model),
    ['custom-vision', 'glm-4.5v', 'glm-5.3-flash']
  );
  assert.deepEqual(DEFAULT_VISION_FALLBACK_MODELS, ['glm-5.3-flash', 'glm-4.5v']);
});

test('describeImage does not fall back on a 5xx or a transport failure', async () => {
  const server = makeFetch(() => fail(503, 'overloaded'));
  await assert.rejects(describeImage(image(), '', deps(server.fetch)), /HTTP 503: overloaded/);
  assert.equal(server.calls.length, 1);

  const broken = makeFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(describeImage(image(), '', deps(broken.fetch)), /Vision request to glm-4.6v failed: fetch failed/);
  assert.equal(broken.calls.length, 1);
});

test('describeImage times out on its own', async () => {
  const calls: Recorded[] = [];
  const hanging = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: '', method: init?.method, headers: {}, body: {}, model: '' });
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  }) as typeof fetch;
  await assert.rejects(describeImage(image(), '', deps(hanging, { timeoutMs: 20 })), /timed out after 20ms/);
  assert.equal(calls.length, 1);
});

test('describeImage refuses anything that is not an image data URL without calling out', async () => {
  const { fetch, calls } = makeFetch(() => ok('x'));
  await assert.rejects(
    describeImage({ name: 'notes.txt', dataUrl: 'data:text/plain;base64,aGk=' }, '', deps(fetch)),
    /not an image data URL/
  );
  assert.equal(calls.length, 0);
});

test('describeImage reports every model when all of them fail', async () => {
  const { fetch, calls } = makeFetch(() => fail(400, 'no image support'));
  await assert.rejects(describeImage(image('error.png'), '', deps(fetch)), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /No vision model could describe "error.png"/);
    assert.match(err.message, /glm-4\.6v \(HTTP 400: no image support\)/);
    assert.match(err.message, /glm-5\.3-flash \(HTTP 400/);
    assert.match(err.message, /glm-4\.5v \(HTTP 400/);
    return true;
  });
  assert.equal(calls.length, 3);
});

test('describeImage caps the description', async () => {
  const { fetch } = makeFetch(() => ok('x'.repeat(5000)));
  const out = await describeImage(image(), '', deps(fetch));
  assert.equal(out.length, VISION_MAX_DESCRIPTION_CHARS);
  assert.equal(out, 'x'.repeat(1200));
});

test('describeImages mixes successes and failures in one batch without throwing', async () => {
  const good1 = image('a.png');
  const bad = image('b.png');
  const good2 = image('c.png');
  const { fetch, calls } = makeFetch((model, body) =>
    imageUrlOf(body) === bad.dataUrl ? fail(400, 'bad image') : ok(`described by ${model}`)
  );
  const out = await describeImages([good1, bad, good2], '', deps(fetch));
  assert.deepEqual(
    out.map((item) => item.name),
    ['a.png', 'b.png', 'c.png']
  );
  assert.equal(out[0].description, `described by ${DEFAULT_VISION_MODEL}`);
  assert.equal(out[0].error, undefined);
  assert.equal(out[1].description, '');
  assert.match(out[1].error ?? '', /bad image/);
  assert.equal(out[2].description, `described by ${DEFAULT_VISION_MODEL}`);
  assert.equal(out[2].error, undefined);
  // Good images take one call each; the bad one burned the primary and both fallbacks, in order.
  assert.deepEqual(
    calls.map((call) => call.model),
    ['glm-4.6v', 'glm-4.6v', 'glm-5.3-flash', 'glm-4.5v', 'glm-4.6v']
  );
});

test('describeImages runs sequentially in list order', async () => {
  const { fetch, calls } = makeFetch((_model, body) => ok(`d${calls.length}`));
  const urls = [image('1.png').dataUrl, image('2.png').dataUrl, image('3.png').dataUrl];
  const out = await describeImages(
    urls.map((dataUrl, index) => ({ name: `${index}.png`, dataUrl })),
    '',
    deps(fetch)
  );
  assert.deepEqual(
    out.map((item) => item.description),
    ['d1', 'd2', 'd3']
  );
  assert.deepEqual(calls.map((call) => imageUrlOf(call.body)), urls);
});

test('describeImages caches by data URL so the same image is described once', async () => {
  const { fetch, calls } = makeFetch(() => ok('a settings panel'));
  const same = image('same.png');
  const first = await describeImages([same], 'first question', deps(fetch));
  const second = await describeImages([{ name: 'renamed.png', dataUrl: same.dataUrl }], 'second question', deps(fetch));
  assert.equal(calls.length, 1);
  assert.equal(first[0].description, 'a settings panel');
  assert.equal(second[0].description, 'a settings panel');
  assert.equal(second[0].name, 'renamed.png');
});

test('describeImages keeps at most 20 images in the cache', async () => {
  const { fetch, calls } = makeFetch(() => ok('cached'));
  const many = Array.from({ length: 21 }, (_, index) => image(`${index}.png`));
  const batch = await describeImages(many, '', deps(fetch));
  assert.deepEqual(
    batch.filter((item) => item.error !== undefined),
    []
  );
  assert.equal(calls.length, 21);
  // The first entry was evicted by the 21st; the last is still warm.
  await describeImages([many[0]], '', deps(fetch));
  assert.equal(calls.length, 22);
  await describeImages([many[20]], '', deps(fetch));
  assert.equal(calls.length, 22);
});

test('describeImages does not cache failures', async () => {
  let attempt = 0;
  const { fetch, calls } = makeFetch(() => {
    attempt += 1;
    return attempt === 1 ? fail(503, 'overloaded') : ok('recovered');
  });
  const same = image('retry.png');
  const first = await describeImages([same], '', deps(fetch));
  assert.match(first[0].error ?? '', /HTTP 503/);
  const second = await describeImages([same], '', deps(fetch));
  assert.equal(second[0].error, undefined);
  assert.equal(second[0].description, 'recovered');
  assert.equal(calls.length, 2);
});

test('isImageAttachment recognises inline image content only', () => {
  assert.equal(isImageAttachment({ kind: 'file', content: 'data:image/png;base64,AAAA' }), true);
  assert.equal(isImageAttachment({ kind: 'file', content: 'data:image/jpeg;base64,AAAA' }), true);
  assert.equal(isImageAttachment({ kind: 'file', content: 'hello' }), false);
  assert.equal(isImageAttachment({ kind: 'file', path: '/tmp/a.png' }), false);
  assert.equal(isImageAttachment({ kind: 'selection' }), false);
  // A real attachment ref, label and all, passes through the guard.
  const ref = { kind: 'file' as const, label: 'a.png', content: 'data:image/webp;base64,AAAA' };
  assert.equal(isImageAttachment(ref), true);
});
