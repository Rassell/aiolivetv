import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockGetChannels = vi.fn();
const mockGetFullEpg = vi.fn();
const mockGenerateStreamUrl = vi.fn();
const mockGetChannelCategories = vi.fn();
vi.mock('../../logging/logger.js', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

vi.mock('@iptv/xtream-api', () => ({
  Xtream: vi.fn().mockImplementation(() => ({
    getFullEPG: mockGetFullEpg,
    generateStreamUrl: mockGenerateStreamUrl,
    getChannelCategories: mockGetChannelCategories,
  })),
}));

vi.mock('@iptv/xtream-api/standardized', () => ({
  standardizedSerializer: {
    type: 'standardized',
    serializers: {
      channels: (rows: Array<{ original: unknown }>) =>
        rows.map((row) => row.original),
    },
  },
}));

vi.mock('../../utils/http.js', () => ({
  makeRequest: async (url: string) => {
    if (url.includes('get_profile')) return Response.json({ user_info: {} });
    const categoryId =
      new URL(url).searchParams.get('category_id') ?? undefined;
    const channels = await mockGetChannels({ categoryId });
    return {
      ok: true,
      json: async () =>
        channels.map((original: { id: string; name: string }) => ({
          stream_id: original.id,
          name: original.name,
          original,
        })),
    };
  },
}));

vi.mock('../../utils/index.js', () => ({
  getSimpleTextHash: (value: string) => value,
  Cache: {
    getInstance: () => ({
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
    }),
  },
  toUrlSafeBase64: (value: string) => Buffer.from(value).toString('base64url'),
  fromUrlSafeBase64: (value: string) =>
    Buffer.from(value, 'base64url').toString(),
}));

vi.mock('../../streams/web-readiness.js', () => ({
  resolveNotWebReady: vi.fn().mockResolvedValue(undefined),
}));

const { XtreamAddon } = await import('./addon.js');
const { encodeChannelId } = await import('../live-tv/shared.js');

describe('XtreamAddon', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetChannels.mockResolvedValue([
      {
        id: '101',
        name: 'News 24',
        epgId: 'news24',
        number: 1,
        tvArchive: false,
        tvArchiveDuration: 0,
        logo: 'https://example.com/news.png',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        url: 'https://example.com/live/news.m3u8',
        categoryIds: ['10'],
      },
    ]);
    mockGetChannelCategories.mockResolvedValue([
      { id: '10', name: 'News' },
      { id: '20', name: 'Sports' },
    ]);
    mockGetFullEpg.mockResolvedValue([
      {
        id: '1',
        epgId: '1',
        title: 'Morning News',
        language: 'en',
        start: new Date('2026-06-28T12:00:00.000Z'),
        end: new Date('2026-06-28T13:00:00.000Z'),
        description: 'Latest headlines',
        channelId: '101',
        nowPlaying: false,
        hasArchive: false,
      },
    ]);
    mockGenerateStreamUrl.mockReturnValue(
      'https://example.com/live/generated.m3u8'
    );
  });

  it('exposes tv catalog, meta, stream and epgProvider manifest', async () => {
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    const manifest = await addon.getManifest();
    expect(manifest.behaviorHints?.epgProvider).toBe(true);
    expect(manifest.catalogs[0]).toMatchObject({
      type: 'tv',
      extra: [
        { name: 'skip' },
        { name: 'date' },
        { name: 'genre', isRequired: false, options: ['News'] },
      ],
    });
    expect(manifest.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'catalog' }),
        expect.objectContaining({ name: 'meta' }),
        expect.objectContaining({ name: 'stream' }),
      ])
    );
  });

  it('returns channel catalog previews', async () => {
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    const [channel] = await addon.getCatalog();
    expect(channel).toMatchObject({
      id: encodeChannelId('101'),
      type: 'tv',
      name: 'News 24',
      poster: 'https://example.com/news.png',
      tvgId: 'news24',
      genres: ['News'],
    });
  });

  it('coalesces large inventory loads and bounds preview and guide page sizes', async () => {
    const channel = (await mockGetChannels())[0];
    mockGetChannels.mockClear();
    mockGetChannels.mockResolvedValue(
      Array.from({ length: 32920 }, (_, index) => ({
        ...channel,
        id: String(index),
        name: `Channel ${String(index).padStart(5, '0')}`,
      }))
    );
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    const [first, second] = await Promise.all([
      addon.getCatalogResponse(0, undefined, undefined, 500),
      addon.getCatalogResponse(500, undefined, undefined, 500),
    ]);
    expect(mockGetChannels).toHaveBeenCalledTimes(1);
    expect(first.metas).toHaveLength(500);
    expect(second.metas?.[0].id).toBe(encodeChannelId('500'));
    expect(
      (await addon.getCatalogResponse(0, undefined, undefined, 99999)).metas
    ).toHaveLength(500);
    expect(
      (await addon.getCatalogResponse(32875, '2026-06-28', undefined, 500))
        .metasDetailed
    ).toHaveLength(25);
    expect(mockGetFullEpg).toHaveBeenCalledTimes(25);
  });

  it('retries after a coalesced channel load fails', async () => {
    const channel = (await mockGetChannels())[0];
    mockGetChannels.mockRejectedValueOnce(new Error('Unavailable'));
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    await expect(addon.getCatalog()).rejects.toThrow('provider unavailable');
    mockGetChannels.mockResolvedValue([channel]);
    expect(await addon.getCatalog()).toHaveLength(1);
  });

  it.each(['empty', 'failure', 'invalid-time', 'empty-title'])(
    'keeps catalog and stream resources without advertising unverified EPG: %s',
    async (failure) => {
      const listings = await mockGetFullEpg();
      if (failure === 'failure')
        mockGetFullEpg.mockRejectedValue(new Error('Unavailable'));
      else
        mockGetFullEpg.mockResolvedValue(
          failure === 'empty'
            ? []
            : [
                {
                  ...listings[0],
                  ...(failure === 'invalid-time'
                    ? { end: listings[0].start }
                    : { title: '' }),
                },
              ]
        );
      const addon = new XtreamAddon({
        url: 'example.com',
        username: 'user',
        password: 'pass',
        timeout: 5000,
      });
      expect(
        (await addon.getManifest()).behaviorHints?.epgProvider
      ).toBeUndefined();
      expect(await addon.getCatalog()).toHaveLength(1);
      expect(await addon.getStreams(encodeChannelId('101'))).toHaveLength(1);
    }
  );

  it('verifies EPG using a bounded sample and tolerates another channel failing', async () => {
    const channel = (await mockGetChannels())[0];
    const listings = await mockGetFullEpg();
    mockGetChannels.mockResolvedValue(
      Array.from({ length: 9 }, (_, index) => ({
        ...channel,
        id: String(index),
      }))
    );
    mockGetFullEpg.mockImplementation(async ({ channelId }) => {
      if (channelId === '0') throw new Error('Unavailable');
      return listings;
    });
    mockGetFullEpg.mockClear();
    const addon = new XtreamAddon({
      url: 'example.com',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    expect((await addon.getManifest()).behaviorHints?.epgProvider).toBe(true);
    expect(mockGetFullEpg).toHaveBeenCalledTimes(4);
  });

  it('returns meta with programs for the current UTC day', async () => {
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-28T12:00:00.000Z'));
    const meta = await addon.getMeta(encodeChannelId('101'));
    vi.useRealTimers();
    expect(meta.videos?.[0]).toMatchObject({
      title: 'Morning News',
      overview: 'Latest headlines',
      startTime: '2026-06-28T12:00:00.000Z',
      endTime: '2026-06-28T13:00:00.000Z',
    });
    expect(mockGetFullEpg).toHaveBeenCalledWith({ channelId: '101' });
  });

  it('fetches each comma-separated category id and dedupes channels', async () => {
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
      categoryId: ' 1339, 513 ,,1339',
    });
    const channels = await addon.getCatalog();
    const requested = mockGetChannels.mock.calls.map(
      ([args]) => args.categoryId
    );
    expect(requested).toEqual(['1339', '513']);
    expect(channels).toHaveLength(1);
  });

  it('does not cache partial catalogs or report missing channels as confirmed removals', async () => {
    const addon = new XtreamAddon({
      url: 'https://example.org',
      username: 'user',
      password: 'pass',
      timeout: 5000,
      categoryId: '10,20',
    });
    mockGetChannels.mockRejectedValueOnce(new Error('offline'));
    const response = await addon.getCatalogResponse();
    expect(response.metas).toHaveLength(1);
    expect(response.cacheMaxAge).toBe(0);
    mockGetChannels.mockRejectedValueOnce(new Error('offline'));
    await expect(
      addon.getMeta(encodeChannelId('missing'))
    ).rejects.toMatchObject({ statusCode: 502 });
    await expect(
      addon.getMeta(encodeChannelId('missing'))
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('adds categories whose name matches the regex, case-insensitively', async () => {
    mockGetChannelCategories.mockResolvedValue([
      { id: '1', name: 'CH| Swiss' },
      { id: '2', name: 'de| German' },
      { id: '3', name: 'FR| French' },
      { id: '4', name: 'Chile' },
    ]);
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
      categoryId: '99',
      categoryNameRegex: '^(?:CH|DE|AT|TR)\\|.+$',
    });
    await addon.getCatalog();
    const requested = mockGetChannels.mock.calls.map(
      ([args]) => args.categoryId
    );
    expect(requested.sort()).toEqual(['1', '2', '99']);
  });

  it('imports nothing when the regex matches no category', async () => {
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
      categoryNameRegex: '^NOPE\\|',
    });
    const channels = await addon.getCatalog();
    expect(mockGetChannels).not.toHaveBeenCalled();
    expect(channels).toEqual([]);
  });

  it('rejects an invalid category name regex when constructing the addon', () => {
    expect(
      () =>
        new XtreamAddon({
          url: 'http://example.com:8080',
          username: 'user',
          password: 'pass',
          timeout: 5000,
          categoryNameRegex: '(unclosed',
        })
    ).toThrow(/Invalid category name regex/);
  });

  it('returns live streams for a channel', async () => {
    const addon = new XtreamAddon({
      url: 'http://example.com:8080',
      username: 'user',
      password: 'pass',
      timeout: 5000,
      preferredFormat: 'm3u8',
    });
    const [stream] = await addon.getStreams(encodeChannelId('101'));
    expect(stream).toMatchObject({
      url: 'https://example.com/live/news.m3u8',
      name: 'News 24',
    });
  });

  it('limits guide concurrency and preserves channels when one EPG request fails', async () => {
    const channel = (await mockGetChannels())[0];
    mockGetChannels.mockResolvedValue(
      Array.from({ length: 9 }, (_, index) => ({
        ...channel,
        id: String(index),
        name: `Channel ${index}`,
      }))
    );
    const listings = await mockGetFullEpg();
    let active = 0,
      peak = 0;
    mockGetFullEpg.mockImplementation(async ({ channelId }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      if (channelId === '0') throw new Error('Service Temporarily Unavailable');
      return listings;
    });
    const addon = new XtreamAddon({
      url: 'example.com',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    const guide = await addon.getCatalogGuide(0, '2026-06-28');
    expect(peak).toBe(4);
    expect(guide).toHaveLength(9);
    expect(guide[0].videos).toEqual([]);
    expect(guide.slice(1).every((meta) => meta.videos?.length === 1)).toBe(
      true
    );
  });

  it('keeps channel metadata and streams when its EPG is unavailable', async () => {
    mockGetFullEpg.mockRejectedValue(
      new Error('Service Temporarily Unavailable')
    );
    const addon = new XtreamAddon({
      url: 'example.com',
      username: 'user',
      password: 'pass',
      timeout: 5000,
    });
    const meta = await addon.getMeta(encodeChannelId('101'));
    expect(meta.name).toBe('News 24');
    expect(meta.behaviorHints?.hasScheduledVideos).toBe(false);
    expect(await addon.getStreams(meta.id)).toHaveLength(1);
  });
});
