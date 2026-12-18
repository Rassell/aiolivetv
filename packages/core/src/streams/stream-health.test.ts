import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedStream, UserData } from '../db/schemas.js';

const fixture = vi.hoisted(() => ({
  makeRequest: vi.fn(),
  stores: new Map<string, Map<string, unknown>>(),
}));

vi.mock('../utils/index.js', () => ({
  Cache: {
    getInstance: (name: string) => {
      const store = fixture.stores.get(name) ?? new Map<string, unknown>();
      fixture.stores.set(name, store);
      return {
        get: async (key: string) => store.get(key),
        set: async (key: string, value: unknown) => {
          store.set(key, value);
        },
      };
    },
  },
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  makeRequest: (...args: unknown[]) => fixture.makeRequest(...args),
}));

const { enrichStreamsWithHealth } = await import('./stream-probe.js');

function response(body: string, ok = true) {
  const bytes = new TextEncoder().encode(body);
  let sent = false;
  return {
    ok,
    body: {
      locked: false,
      getReader: () => ({
        read: async () =>
          sent
            ? { done: true, value: undefined }
            : ((sent = true), { done: false, value: bytes }),
        cancel: async () => {},
      }),
      cancel: async () => {},
    },
  };
}

const manifest = () =>
  response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8');

function liveStream(id: string, url = `https://example.com/${id}.m3u8`) {
  return { id, type: 'live', url, live: {} } as ParsedStream;
}

function userData(withHealth: boolean) {
  return {
    uuid: 'fixture',
    presets: [
      { instanceId: 'playlist', type: 'm3u', enabled: true, options: {} },
    ],
    sortCriteria: {
      global: [
        withHealth
          ? { key: 'health', direction: 'desc' }
          : { key: 'resolution', direction: 'desc' },
      ],
    },
  } as unknown as UserData;
}

describe('on-demand stream health', () => {
  beforeEach(() => {
    fixture.makeRequest.mockReset();
  });

  it('does not touch the network unless the health criterion is enabled', async () => {
    const streams = [liveStream('opt-out')];
    expect(await enrichStreamsWithHealth(streams, userData(false))).toEqual(
      streams
    );
    expect(fixture.makeRequest).not.toHaveBeenCalled();
  });

  it('reads only the manifest head and records the verdict', async () => {
    fixture.makeRequest.mockResolvedValueOnce(manifest());
    const [stream] = await enrichStreamsWithHealth(
      [liveStream('ok-head')],
      userData(true)
    );
    expect(fixture.makeRequest).toHaveBeenCalledTimes(1);
    expect(stream.live).toMatchObject({
      healthStatus: 'manifest-ok',
      healthFailures: 0,
    });
    expect(stream.live?.healthExpiresAt).toBeGreaterThan(Date.now());
    expect(stream.live?.responseTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('counts unavailable manifests without dropping the stream', async () => {
    fixture.makeRequest.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const [stream] = await enrichStreamsWithHealth(
      [liveStream('refused')],
      userData(true)
    );
    expect(stream.url).toBe('https://example.com/refused.m3u8');
    expect(stream.live).toMatchObject({
      healthStatus: 'unavailable',
      healthFailures: 1,
    });
  });

  it('reuses the cached verdict instead of rechecking the manifest', async () => {
    fixture.makeRequest.mockImplementation(async () => manifest());
    await enrichStreamsWithHealth([liveStream('cached')], userData(true));
    const [again] = await enrichStreamsWithHealth(
      [liveStream('cached')],
      userData(true)
    );
    expect(fixture.makeRequest).toHaveBeenCalledTimes(1);
    expect(again.live?.healthStatus).toBe('manifest-ok');
  });

  it('checks at most two manifests per request and leaves the rest unknown', async () => {
    fixture.makeRequest.mockImplementation(async () => manifest());
    const streams = ['a', 'b', 'c', 'd'].map((id) => liveStream(`limit-${id}`));
    const enriched = await enrichStreamsWithHealth(streams, userData(true));
    expect(fixture.makeRequest).toHaveBeenCalledTimes(2);
    const statuses = enriched.map((stream) => stream.live?.healthStatus);
    expect(statuses.filter((status) => status === 'manifest-ok')).toHaveLength(
      2
    );
    expect(statuses.filter((status) => status === 'unknown')).toHaveLength(2);
  });

  it('never checks non-HLS sources', async () => {
    const [stream] = await enrichStreamsWithHealth(
      [liveStream('ts', 'https://example.com/channel.ts')],
      userData(true)
    );
    expect(fixture.makeRequest).not.toHaveBeenCalled();
    expect(stream.live?.healthStatus).toBe('unknown');
  });
});
