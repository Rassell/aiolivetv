import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadXtreamChannels } from './client.js';
vi.mock('../../utils/http.js', () => ({
  makeRequest: (url: string) => fetch(url),
}));
import { XtreamConfigSchema } from './config.js';

const config = XtreamConfigSchema.parse({
  url: 'http://example.invalid',
  username: 'fixture',
  password: 'fixture',
  timeout: 5000,
});
const channel = {
  stream_id: 123456,
  name: 'Schema Test',
  category_id: '157',
  stream_icon: '',
  epg_channel_id: '',
  added: '0',
  num: 1,
  tv_archive: 0,
  tv_archive_duration: 0,
};

afterEach(() => vi.unstubAllGlobals());

function provider(records: unknown) {
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes('action=get_profile')
            ? { user_info: { allowed_output_formats: ['ts'] } }
            : records
        )
      )
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('Xtream provider compatibility', () => {
  it.each([
    ['singular', channel, ['157']],
    ['plural', { ...channel, category_ids: [157, 158] }, ['157', '158']],
    ['string array', { ...channel, category_ids: ['157'] }, ['157']],
    ['missing', { ...channel, category_id: undefined }, []],
    ['null', { ...channel, category_id: null, category_ids: null }, []],
    ['empty array', { ...channel, category_ids: [] }, []],
  ])(
    'normalizes %s categories before the real serializer',
    async (_label, record, expected) => {
      provider([record]);
      const { channels: result } = await loadXtreamChannels(config);
      expect(result[0].categoryIds).toEqual(expected);
      expect(result[0].id).toBe('123456');
    }
  );

  it('fetches 33k channels in one live-stream request', async () => {
    const fetch = provider(
      Array.from({ length: 32920 }, (_, id) => ({ ...channel, stream_id: id }))
    );
    const { channels: result } = await loadXtreamChannels(config);
    expect(result).toHaveLength(32920);
    expect(
      fetch.mock.calls.filter(([url]) =>
        url.includes('action=get_live_streams')
      )
    ).toHaveLength(1);
  });

  it('fetches selected categories once each and deduplicates overlapping channels', async () => {
    const fetch = provider([channel]);
    expect(
      (await loadXtreamChannels(config, ['157', '158'])).channels
    ).toHaveLength(1);
    expect(
      fetch.mock.calls.filter(([url]) =>
        url.includes('action=get_live_streams')
      )
    ).toHaveLength(2);
  });

  it.each([401, 403, 404, 429, 503])(
    'sanitizes HTTP %i failures',
    async (status) => {
      vi.stubGlobal('fetch', async () => new Response('private', { status }));
      await expect(loadXtreamChannels(config)).rejects.toMatchObject({
        statusCode: status === 429 ? 503 : 502,
        message: expect.stringMatching(/^Xtream: (?!.*(?:private|fixture))/),
      });
    }
  );

  it('rejects incompatible responses before serialization', async () => {
    provider({ error: 'private' });
    await expect(loadXtreamChannels(config)).rejects.toThrow(
      'invalid channel list'
    );
    provider([null]);
    await expect(loadXtreamChannels(config)).rejects.toThrow(
      'invalid channel list'
    );
    vi.stubGlobal('fetch', async () => new Response('<html>private</html>'));
    await expect(loadXtreamChannels(config)).rejects.toThrow('invalid JSON');
    provider([]);
    expect((await loadXtreamChannels(config)).channels).toEqual([]);
  });

  it('classifies timeouts without leaking credentials', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('fixture', 'TimeoutError');
    });
    await expect(loadXtreamChannels(config)).rejects.toMatchObject({
      statusCode: 504,
      message: 'Xtream: provider timed out',
    });
  });

  it('retains healthy categories and reports partial data', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes('category_id=bad')
        ? new Response(null, { status: 500 })
        : Response.json(
            url.includes('get_profile') ? { user_info: {} } : [channel]
          )
    );
    const result = await loadXtreamChannels(config, ['bad', '157']);
    expect(result.channels).toHaveLength(1);
    expect(result.failedCategories).toBe(1);
    await expect(loadXtreamChannels(config, ['bad'])).rejects.toThrow(
      'HTTP 500'
    );
  });
});
