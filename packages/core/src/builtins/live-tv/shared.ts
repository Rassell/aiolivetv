import { gunzip } from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'node:util';
import { SsrfError } from '../../utils/ssrf.js';
import { z } from 'zod';
import { APIError, ErrorCode } from '../../utils/constants.js';
import {
  fromUrlSafeBase64,
  makeRequest,
  toUrlSafeBase64,
} from '../../utils/index.js';

export const CHANNEL_ID_PREFIX = 'aiolivetv:';
export { LIVE_TV_CATALOG_PAGE_SIZE } from './epg.js';

/** Upper bound for M3U/XMLTV downloads to keep Function memory in check. */
export const MAX_LIVE_TV_SOURCE_BYTES = 50 * 1024 * 1024;

/** Input-byte budget, not an exact measurement of parsed objects' heap usage. */
const MAX_CACHED_SOURCE_BYTES = 100 * 1024 * 1024;
const decompress = promisify(gunzip);
const FRESH_MS = 300_000;
const MAX_AGE_MS = 30 * 60_000;

export class TemporarySourceError extends APIError {}

// Diagnostic scans must see a failed refresh even when concurrent playback
// clients can still use the previous guide. The shared download stays intact.
const freshOnly = new AsyncLocalStorage<boolean>();
export function requireFreshSource<T>(run: () => T): T {
  return freshOnly.run(true, run);
}

// Keep parsed sources read-only. Only metadata callers may opt into a bounded
// fallback; playback and EPG URL discovery always require a fresh source.
export function parsedSourceCache<T>() {
  const entries = new Map<
    string,
    {
      data: T;
      freshUntil: number;
      retryAt?: number;
      failure?: TemporarySourceError;
      expiresAt: number;
      sourceBytes: number;
    }
  >();
  const pending = new Map<string, Promise<T>>();

  function clear(url?: string, refresh = false) {
    for (const [key, entry] of entries) {
      if (url && !key.endsWith(`\0${url}`)) continue;
      if (refresh) {
        entry.freshUntil = 0;
        entry.retryAt = undefined;
        entry.failure = undefined;
      } else entries.delete(key);
    }
    if (!refresh) {
      for (const key of pending.keys()) {
        if (!url || key.endsWith(`\0${url}`)) pending.delete(key);
      }
    }
  }

  async function load(
    config: LiveTvSourceConfig,
    namespace: string,
    parse: (text: string) => T | Promise<T>,
    allowStale?: (data: T) => boolean
  ): Promise<T> {
    trimSourceCache(entries);
    const key = `${namespace}\0${config.maxBytes ?? MAX_LIVE_TV_SOURCE_BYTES}\0${config.sourceUrl}`;
    const entry = entries.get(key);
    if (entry && entry.freshUntil > Date.now()) return entry.data;
    let request = pending.get(key);
    if (freshOnly.getStore()) {
      if (!request && entry?.failure && (entry.retryAt ?? 0) > Date.now())
        throw entry.failure;
      allowStale = undefined;
    }
    // Subsequent pages of the same inventory should not hammer an offline host.
    if (
      !request &&
      entry?.retryAt &&
      entry.retryAt > Date.now() &&
      allowStale?.(entry.data)
    )
      return entry.data;
    if (!request) {
      const next = fetchSourceText(config)
        .then(async (text) => {
          const data = await parse(text);
          if (pending.get(key) === next) {
            const now = Date.now();
            entries.set(key, {
              data,
              freshUntil: now + FRESH_MS,
              expiresAt: now + MAX_AGE_MS,
              sourceBytes: Buffer.byteLength(text),
            });
            trimSourceCache(entries, now);
          }
          return data;
        })
        .catch((error) => {
          if (pending.get(key) === next) {
            if (!(error instanceof TemporarySourceError)) entries.delete(key);
            else if (entry) {
              entry.retryAt = Date.now() + 15_000;
              entry.failure = error;
            }
          }
          throw error;
        })
        .finally(() => {
          if (pending.get(key) === next) pending.delete(key);
        });
      pending.set(key, next);
      request = next;
    }
    try {
      return await request;
    } catch (error) {
      if (
        error instanceof TemporarySourceError &&
        entry &&
        entries.get(key) === entry &&
        entry.expiresAt > Date.now() &&
        allowStale?.(entry.data)
      )
        return entry.data;
      throw error;
    }
  }
  return { clear, load };
}

export function trimSourceCache<
  T extends { expiresAt: number; sourceBytes: number },
>(entries: Map<string, T>, now = Date.now()) {
  let bytes = 0;
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
    else bytes += entry.sourceBytes;
  }
  for (const [key, entry] of entries) {
    if (entries.size <= 8 && bytes <= MAX_CACHED_SOURCE_BYTES) break;
    entries.delete(key);
    bytes -= entry.sourceBytes;
  }
}

export const LiveTvSourceConfigSchema = z.object({
  sourceUrl: z.url(),
  timeout: z.number().int().positive(),
  maxBytes: z.number().int().positive().optional(),
  /** Shift program start/end times by this many minutes (positive = later). */
  timeShiftMinutes: z.number().int().default(0),
});

export type LiveTvSourceConfig = z.infer<typeof LiveTvSourceConfigSchema>;

export function encodeChannelId(channelId: string): string {
  return `${CHANNEL_ID_PREFIX}${toUrlSafeBase64(channelId.trim().toLowerCase())}`;
}

export function decodeChannelId(id: string): string {
  id = id.split(':epg:', 1)[0];
  if (!id.startsWith(CHANNEL_ID_PREFIX))
    throw new Error(`Unsupported ID: ${id}`);
  return fromUrlSafeBase64(id.slice(CHANNEL_ID_PREFIX.length));
}

export function programLinks(
  genres: string[] = [],
  cast: string[] = [],
  directors: string[] = []
) {
  return [
    ...genres.map((name) => ({
      category: 'Genres',
      name,
      url: `stremio:///search?search=${encodeURIComponent(name)}`,
    })),
    ...cast.map((name) => ({
      category: 'Cast',
      name,
      url: `stremio:///search?search=${encodeURIComponent(name)}`,
    })),
    ...directors.map((name) => ({
      category: 'Director',
      name,
      url: `stremio:///search?search=${encodeURIComponent(name)}`,
    })),
  ];
}

export function programRuntime(startTime: string, endTime: string) {
  const minutes = Math.round(
    (Date.parse(endTime) - Date.parse(startTime)) / 60_000
  );
  return minutes > 0 ? `${minutes} min` : undefined;
}

export async function fetchSourceText(
  config: LiveTvSourceConfig,
  options?: { maxBytes?: number }
): Promise<string> {
  const response = await makeRequest(config.sourceUrl, {
    timeout: config.timeout,
  }).catch((error: unknown) => {
    if (error instanceof APIError || error instanceof SsrfError) throw error;
    const hostname = new URL(config.sourceUrl).hostname;
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    const code = String(
      (cause as NodeJS.ErrnoException | undefined)?.code ?? ''
    );
    const reason = /ENOTFOUND|EAI_AGAIN/.test(code)
      ? 'DNS resolution failed.'
      : /CERT|TLS|SSL|SELF_SIGNED/.test(code)
        ? 'TLS verification failed.'
        : /TIMEDOUT|TIMEOUT/.test(code) ||
            (error instanceof Error && error.name === 'TimeoutError')
          ? 'Request timed out.'
          : 'Check that the source is available, its hostname resolves, and the instance can reach it.';
    throw new TemporarySourceError(
      ErrorCode.INTERNAL_SERVER_ERROR,
      502,
      `Could not fetch source from ${hostname}. ${reason}`
    );
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const Failure =
      response.status === 429 ||
      (response.status >= 500 && response.status < 600)
        ? TemporarySourceError
        : APIError;
    throw new Failure(
      ErrorCode.INTERNAL_SERVER_ERROR,
      502,
      `Source returned HTTP ${response.status}. Check the source URL and access requirements.`
    );
  }
  const maxBytes =
    options?.maxBytes ?? config.maxBytes ?? MAX_LIVE_TV_SOURCE_BYTES;
  const sizeError = () =>
    new APIError(
      ErrorCode.BAD_REQUEST,
      413,
      `Source exceeds maximum size of ${maxBytes} bytes. Use a smaller regional guide or ask the instance administrator to adjust LIVE_TV_SOURCE_MAX_BYTES in Dashboard settings.`
    );
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw sizeError();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read().catch(() => {
        throw new TemporarySourceError(
          ErrorCode.INTERNAL_SERVER_ERROR,
          502,
          'Source download interrupted'
        );
      });
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw sizeError();
      }
      parts.push(value);
    }
    const source = Buffer.concat(parts, bytes);
    let decoded: Buffer;
    try {
      decoded =
        source[0] === 0x1f && source[1] === 0x8b
          ? await decompress(source, { maxOutputLength: maxBytes })
          : source;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE')
        throw sizeError();
      if ((error as NodeJS.ErrnoException).code === 'Z_BUF_ERROR')
        throw new TemporarySourceError(
          ErrorCode.INTERNAL_SERVER_ERROR,
          502,
          'Incomplete compressed source'
        );
      throw error;
    }
    return new TextDecoder().decode(decoded);
  } finally {
    reader.releaseLock();
  }
}
