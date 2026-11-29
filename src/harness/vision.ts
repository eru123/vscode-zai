import { createHash } from 'node:crypto';

/**
 * Image attachments, described in words before the turn. The chat model is
 * text-only, so a screenshot only reaches it as the text a vision model
 * wrote about it. Every call goes through the Coding Plan endpoint with an
 * injectable fetch, so nothing here touches the network unless asked.
 */

/** One image the user attached, already loaded as a data URL. */
export interface ImageInput {
  name: string;
  /** `data:image/<type>;base64,...` */
  dataUrl: string;
}

export interface VisionDeps {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  /** The first model to try; a vision-capable one. */
  model?: string;
  /** Tried in order when the primary model rejects the image (HTTP 4xx). */
  fallbackModels?: string[];
  /** Per request; vision answers in a few seconds, so a minute is generous. */
  timeoutMs?: number;
}

export interface ImageDescription {
  name: string;
  /** The description, or an empty string when the call failed. */
  description: string;
  error?: string;
}

export const DEFAULT_VISION_MODEL = 'glm-4.6v';
/** The order that works live: 4.6v answers, 5.3-flash also accepts image parts, 4.5v is the older vision model. */
export const DEFAULT_VISION_FALLBACK_MODELS: readonly string[] = ['glm-5.3-flash', 'glm-4.5v'];
export const VISION_MAX_DESCRIPTION_CHARS = 1200;
const DEFAULT_TIMEOUT_MS = 60_000;
const CACHE_LIMIT = 20;

/** A failure to describe one image, with the HTTP status when the server answered. */
export class VisionError extends Error {
  constructor(
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = 'VisionError';
  }
}

type VisionContentPart =
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'text'; text: string };

interface VisionResponse {
  choices?: { message?: { content?: string | { type?: string; text?: string }[] } }[];
  error?: { message?: string; code?: string };
  message?: string;
}

/** The prompt sent next to the image. `context` is the user's message, so the description stays on topic. */
export function buildVisionPrompt(context: string): string {
  const trimmed = context.trim();
  const contextSentence = trimmed ? ` Context: ${trimmed}.` : '';
  return (
    'Describe this image for a software developer. If it is a screenshot or photo of an editor, terminal, browser or design: ' +
    'describe the UI regions, the exact text of any error message or stack trace, and anything a developer would need to act on. ' +
    'If it is a diagram: describe the structure and the labeled relationships.' +
    contextSentence +
    ' Be concise and literal; do not guess beyond what is visible.'
  );
}

/**
 * True for an attachment whose content is an inline image rather than text.
 * The webview sends images as `{ kind: 'file', label, content: dataUrl }`
 * because that is the only shape the attachment schema accepts today.
 */
export function isImageAttachment(attachment: { kind: string; content?: string; path?: string }): boolean {
  return attachment.content?.startsWith('data:image/') ?? false;
}

function requestPath(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

function flattenContent(content: string | { text?: string }[] | undefined): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => part.text ?? '').join('');
  }
  return '';
}

function cap(text: string): string {
  return text.length > VISION_MAX_DESCRIPTION_CHARS ? text.slice(0, VISION_MAX_DESCRIPTION_CHARS) : text;
}

/** The server's own words for a failure, read from the body when it is JSON. */
async function errorDetail(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  try {
    const parsed = raw ? (JSON.parse(raw) as VisionResponse) : undefined;
    return parsed?.error?.message ?? parsed?.message ?? raw.slice(0, 200) ?? res.statusText;
  } catch {
    return raw.slice(0, 200) || res.statusText;
  }
}

function isClientError(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

/** One request to one model; throws VisionError on any failure. */
async function requestDescription(
  image: ImageInput,
  context: string,
  model: string,
  deps: VisionDeps,
  timeoutMs: number
): Promise<string> {
  const doFetch = deps.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const content: VisionContentPart[] = [
    { type: 'image_url', image_url: { url: image.dataUrl } },
    { type: 'text', text: buildVisionPrompt(context) },
  ];
  try {
    let res: Response;
    try {
      res = await doFetch(requestPath(deps.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${deps.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content }],
          max_tokens: 300,
          temperature: 0.2,
          thinking: { type: 'disabled' },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new VisionError(`Vision request to ${model} timed out after ${timeoutMs}ms`);
      }
      throw new VisionError(`Vision request to ${model} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      const detail = await errorDetail(res);
      throw new VisionError(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`, res.status);
    }
    const raw = await res.text();
    let parsed: VisionResponse;
    try {
      parsed = JSON.parse(raw) as VisionResponse;
    } catch {
      throw new VisionError(`Vision response from ${model} was not JSON`);
    }
    const text = flattenContent(parsed?.choices?.[0]?.message?.content).trim();
    if (!text) {
      throw new VisionError(`Vision model ${model} returned no description`);
    }
    return cap(text);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Describes one image with the Coding Plan's vision models. A text-only
 * model answers 400, so the primary model falls through to the fallbacks on
 * any 4xx; transport failures and 5xx are reported at once.
 */
export async function describeImage(image: ImageInput, context: string, deps: VisionDeps): Promise<string> {
  if (!image.dataUrl.startsWith('data:image/')) {
    throw new VisionError(`"${image.name}" is not an image data URL`);
  }
  const models = [...new Set([deps.model ?? DEFAULT_VISION_MODEL, ...(deps.fallbackModels ?? DEFAULT_VISION_FALLBACK_MODELS)])];
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const failures: string[] = [];
  for (const model of models) {
    try {
      return await requestDescription(image, context, model, deps, timeoutMs);
    } catch (err) {
      if (!(err instanceof VisionError) || !isClientError(err.status)) {
        throw err;
      }
      failures.push(`${model} (${err.message})`);
    }
  }
  throw new VisionError(`No vision model could describe "${image.name}": ${failures.join('; ')}`);
}

const cache = new Map<string, string>();

function cacheKey(dataUrl: string): string {
  return createHash('sha1').update(dataUrl).digest('hex');
}

/**
 * Describes a list of images one after another (the endpoint takes one
 * image per call). A failure is isolated to that image's `error`; the batch
 * never throws. Descriptions are memoized by the image's sha1, so sending
 * the same screenshot again costs nothing.
 */
export async function describeImages(
  images: readonly ImageInput[],
  context: string,
  deps: VisionDeps
): Promise<ImageDescription[]> {
  const out: ImageDescription[] = [];
  for (const image of images) {
    const key = cacheKey(image.dataUrl);
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key);
      cache.set(key, cached);
      out.push({ name: image.name, description: cached });
      continue;
    }
    try {
      const description = await describeImage(image, context, deps);
      cache.set(key, description);
      if (cache.size > CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) {
          cache.delete(oldest);
        }
      }
      out.push({ name: image.name, description });
    } catch (err) {
      out.push({
        name: image.name,
        description: '',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}
