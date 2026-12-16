import type { ParsedFile, ParsedStream, UserData } from '../db/schemas.js';
import { Cache, createLogger, makeRequest } from '../utils/index.js';
import { createHash } from 'node:crypto';
import { canRunFfprobe } from '../utils/runtime.js';
import { parseDeclaredStreamInfo } from './declared.js';
import { runFfprobe } from './ffprobe-runner.js';
import {
  mergeDeclaredAndProbed,
  parseFfprobeJson,
  probedStreamToParsedFile,
} from './probed.js';
import { probeWebPlayable } from './web-readiness.js';

const logger = createLogger('stream-probe');
const PROBE_CACHE_PREFIX = 'spb:';
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_PROBES = 4;
const PROBE_CACHE_TTL_SECONDS = 60 * 60 * 6;

const probeCache = Cache.getInstance<string, Partial<ParsedFile>>(
  PROBE_CACHE_PREFIX
);

type Health = {
  healthStatus: 'manifest-ok' | 'unavailable' | 'unknown';
  healthCheckedAt: number;
  healthExpiresAt: number;
  healthFailures: number;
  responseTimeMs: number;
};
const healthCache = Cache.getInstance<string, Health>(
  'stream-health',
  512,
  'memory'
);
const healthRequests = new Map<string, Promise<Health>>();
let activeHealthRequests = 0;

/** Bounded, on-demand HLS checks. Never fetch media segments or probe all channels. */
export async function enrichStreamsWithHealth(
  streams: ParsedStream[],
  userData: UserData
): Promise<ParsedStream[]> {
  if (
    !userData.sortCriteria.global.some(
      (criterion) => criterion.key === 'health'
    )
  )
    return streams;
  const scope = createHash('sha256')
    .update(JSON.stringify(userData.presets))
    .digest('hex');
  let remaining = 2;
  return Promise.all(
    streams.map(async (stream) => {
      if (!stream.url || !shouldProbeStream(stream)) return stream;
      const headers = stream.requestHeaders ?? {};
      const key = createHash('sha256')
        .update(
          JSON.stringify([scope, stream.url, Object.entries(headers).sort()])
        )
        .digest('hex');
      const previous = await healthCache.get(key);
      if (previous && previous.healthExpiresAt > Date.now())
        return { ...stream, live: { ...stream.live, ...previous } };
      const existing = healthRequests.get(key);
      if (existing)
        return { ...stream, live: { ...stream.live, ...(await existing) } };
      if (
        remaining <= 0 ||
        activeHealthRequests >= 4 ||
        !new URL(stream.url).pathname.toLowerCase().endsWith('.m3u8')
      )
        return { ...stream, live: { ...stream.live, healthStatus: 'unknown' } };
      remaining--;
      activeHealthRequests++;
      const url = stream.url;
      const request = (async (): Promise<Health> => {
        const started = Date.now();
        let status: Health['healthStatus'] = 'unknown';
        try {
          const response = await makeRequest(url, { timeout: 4000, headers });
          try {
            if (!response.ok) status = 'unavailable';
            else if (response.body) {
              const reader = response.body.getReader();
              const decoder = new TextDecoder();
              let text = '';
              let bytes = 0;
              while (bytes <= 128 * 1024) {
                const chunk = await reader.read();
                if (chunk.done) {
                  text += decoder.decode();
                  status =
                    text.trimStart().startsWith('#EXTM3U') &&
                    /#EXT(?:INF|-X-STREAM-INF):/.test(text)
                      ? 'manifest-ok'
                      : 'unknown';
                  break;
                }
                bytes += chunk.value.byteLength;
                if (bytes <= 128 * 1024)
                  text += decoder.decode(chunk.value, { stream: true });
              }
              await reader.cancel().catch(() => {});
            }
          } finally {
            if (!response.body?.locked)
              await response.body?.cancel().catch(() => {});
          }
        } catch {
          status = 'unavailable';
        }
        const result: Health = {
          healthStatus: status,
          healthCheckedAt: Date.now(),
          healthExpiresAt: Date.now() + 60_000,
          healthFailures:
            status === 'unavailable' ? (previous?.healthFailures ?? 0) + 1 : 0,
          responseTimeMs: Date.now() - started,
        };
        await healthCache.set(key, result, 15 * 60);
        return result;
      })();
      healthRequests.set(key, request);
      try {
        return { ...stream, live: { ...stream.live, ...(await request) } };
      } finally {
        healthRequests.delete(key);
        activeHealthRequests--;
      }
    })
  );
}

function isProbeableUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function shouldProbeStream(stream: ParsedStream) {
  return (
    (stream.type === 'live' || stream.type === 'http') &&
    !!stream.url &&
    isProbeableUrl(stream.url)
  );
}

function getDeclaredParsedFile(stream: ParsedStream): ParsedFile | undefined {
  if (stream.parsedFile) return stream.parsedFile;
  return parseDeclaredStreamInfo({
    name: stream.filename ?? stream.message ?? stream.originalName,
    description: stream.originalDescription,
  })?.parsedFile;
}

async function probeStreamUrl(
  url: string,
  timeoutMs: number
): Promise<Partial<ParsedFile>> {
  const cached = await probeCache.get(url);
  if (cached) return cached;

  const raw = await runFfprobe(url, { timeoutMs });
  const probed = parseFfprobeJson(url, raw);
  const parsedFile = probedStreamToParsedFile(probed);
  await probeCache.set(url, parsedFile, PROBE_CACHE_TTL_SECONDS);
  return parsedFile;
}

export async function enrichStreamWithProbe(
  stream: ParsedStream,
  timeoutMs: number
): Promise<ParsedStream> {
  if (!shouldProbeStream(stream) || !stream.url) return stream;

  const declared = getDeclaredParsedFile(stream);
  try {
    const probed = await probeStreamUrl(stream.url, timeoutMs);
    stream.parsedFile = mergeDeclaredAndProbed(declared, probed);
    if (!stream.addon.resultPassthrough) {
      const playable = await probeWebPlayable(stream.url, timeoutMs);
      if (!playable) stream.notWebReady = true;
    }
  } catch (error) {
    logger.debug(
      {
        url: stream.url,
        err: error instanceof Error ? error.message : String(error),
      },
      'stream probe failed'
    );
    if (declared && !stream.parsedFile) {
      stream.parsedFile = declared;
    }
  }
  return stream;
}

async function mapWithConcurrency<T>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<T>
): Promise<T[]> {
  if (items.length === 0) return [];
  const results = new Array<T>(items.length);
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++;
        results[current] = await mapper(items[current]);
      }
    }
  );

  await Promise.all(workers);
  return results;
}

export async function enrichStreamsWithProbe(
  streams: ParsedStream[],
  userData: UserData
): Promise<ParsedStream[]> {
  if (!userData.streamProbe?.enabled) return streams;
  if (!canRunFfprobe()) {
    logger.debug('stream probe skipped: ffprobe is not available');
    return streams;
  }

  const timeoutMs = userData.streamProbe.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeTargets = streams.filter(shouldProbeStream);
  if (probeTargets.length === 0) return streams;

  const probedById = new Map<string, ParsedStream>();
  const probed = await mapWithConcurrency(
    probeTargets,
    MAX_CONCURRENT_PROBES,
    (stream) => enrichStreamWithProbe(structuredClone(stream), timeoutMs)
  );
  for (const stream of probed) {
    probedById.set(stream.id, stream);
  }

  return streams.map((stream) => probedById.get(stream.id) ?? stream);
}
