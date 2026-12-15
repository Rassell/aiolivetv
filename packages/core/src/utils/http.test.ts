import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('./index.js', () => ({
  Cache: { getInstance: vi.fn(() => ({ get: vi.fn(), set: vi.fn() })) },
  HEADERS_FOR_IP_FORWARDING: [],
  INTERNAL_SECRET_HEADER: 'x-internal',
  maskSensitiveInfo: () => '***',
}));
vi.mock('../config/index.js', () => ({
  config: {
    bootstrap: { internalUrl: 'http://localhost', allowPrivateUrls: true },
    http: {},
    recursion: { thresholdLimit: 10, thresholdWindow: 60 },
  },
}));
vi.mock('../logging/logger.js', () => ({
  createLogger: () => ({ trace: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('undici', async (original) => ({
  ...(await original<typeof import('undici')>()),
  fetch: vi.fn(),
}));

const { makeRequest, makeUrlLogSafe } = await import('./http.js');
const { fetch, Response } = await import('undici');
beforeEach(() => {
  vi.mocked(fetch).mockReset();
});

it('keeps userinfo, path credentials and signed queries out of diagnostics', () => {
  expect(makeUrlLogSafe('https://a:b@example.test/live/u/p/1.ts?sig=abc')).toBe(
    'https://example.test'
  );
});

it('handles redirects explicitly and strips private headers across origins', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://cdn.test/' },
      })
    )
    .mockResolvedValueOnce(new Response());
  await makeRequest('https://example.test/', {
    timeout: 1000,
    headers: { 'X-Key': 'private' },
  });
  expect(vi.mocked(fetch).mock.calls[0][1]?.redirect).toBe('manual');
  expect(vi.mocked(fetch).mock.calls[1][1]?.headers).not.toHaveProperty(
    'X-Key'
  );
  expect(
    Array.from(vi.mocked(fetch).mock.calls[1][1]?.headers as Headers)
  ).toEqual([]);
});

it.each([402, 407])(
  'exposes a safe diagnostic for proxy HTTP %i without retrying directly',
  async (status) => {
    const error = new TypeError('fetch failed', {
      cause: new Error('Request was cancelled.', {
        cause: new Error(
          `Proxy response (${status}) !== 200 when HTTP Tunneling`
        ),
      }),
    });
    vi.mocked(fetch).mockRejectedValue(error);
    await expect(
      makeRequest('https://example.com', { timeout: 1000 })
    ).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining(
        `Outbound proxy refused the connection (HTTP ${status})`
      ),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  }
);

it('preserves unrelated network errors', async () => {
  const error = new TypeError('fetch failed', {
    cause: new Error('DNS failure'),
  });
  vi.mocked(fetch).mockRejectedValue(error);
  await expect(
    makeRequest('https://example.com', { timeout: 1000 })
  ).rejects.toBe(error);
});

it('passes cancellation to the active transport', async () => {
  const controller = new AbortController();
  vi.mocked(fetch).mockImplementationOnce(async (_, init) => {
    controller.abort();
    init!.signal!.throwIfAborted();
    return new Response();
  });
  await expect(
    makeRequest('https://example.test/', {
      timeout: 5000,
      signal: controller.signal,
    })
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it.each(['60', new Date(Date.now() + 60000).toUTCString()])(
  'respects Retry-After %s only for equivalent requests',
  async (retry) => {
    const { Cache } = await import('./index.js');
    const state = new Map<string, number>();
    const cache = vi.mocked(Cache.getInstance).mock.results[0].value;
    cache.set.mockImplementation((key: string, value: number) =>
      state.set(key, value)
    );
    cache.get.mockImplementation((key: string) =>
      key.startsWith('retry:') ? state.get(key) : undefined
    );
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { 'Retry-After': retry },
        })
      )
      .mockResolvedValue(new Response());
    const request = (authorization: string) =>
      makeRequest('https://example.test/', {
        timeout: 1000,
        headers: { authorization },
      });
    expect((await request('one')).status).toBe(429);
    expect((await request('one')).status).toBe(429);
    expect((await request('two')).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  }
);
