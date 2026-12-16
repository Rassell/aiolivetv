import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIOStreamsContext } from './types.js';
import type { MetaPreview } from '../db/schemas.js';
import { UserDataSchema } from '../db/schemas.js';
vi.mock('../config/index.js', () => ({
  config: { resources: { timeouts: { catalog: 30000 } } },
}));

const fixture = vi.hoisted(() => {
  process.env.BASE_URL = 'http://127.0.0.1:3000';
  return {
    fetch: vi.fn(),
    cache: new Map<string, { value: unknown; expires: number }>(),
  };
});
vi.mock('./wrapper.js', () => ({
  Wrapper: class {
    getCatalogResponse(...args: unknown[]) {
      return fixture.fetch(...args);
    }
  },
}));
vi.mock('./caches.js', () => ({
  shuffleCache: { get: vi.fn(), set: vi.fn() },
  mergedCatalogCache: {
    get: async (key: string) => {
      const entry = fixture.cache.get(key);
      return entry && entry.expires > Date.now()
        ? structuredClone(entry.value)
        : undefined;
    },
    set: async (key: string, value: unknown, ttl: number) => {
      fixture.cache.set(key, {
        value: structuredClone(value),
        expires: Date.now() + ttl * 1000,
      });
    },
  },
}));
vi.mock('../poster/index.js', () => ({ createPosterService: () => null }));
vi.mock('../utils/index.js', async () => ({
  ExtrasParser: (await import('../utils/extras.js')).ExtrasParser,
  constants: await import('../utils/constants.js'),
  getSimpleTextHash: (value: string) => value,
  getTimeTakenSincePoint: () => '',
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  maskSensitiveInfo: (value: string) => value,
  withTimeout: (await import('../utils/general.js')).withTimeout,
}));
import { getMergedCatalog, applyPreferredChannelGuides } from './catalog.js';
import {
  addLiveTvChannelMappingGenreOptions,
  buildLiveTvMergedCatalog,
  LIVE_TV_MERGED_CATALOG_ID,
} from './liveTvMergedCatalog.js';

function context(): AIOStreamsContext {
  return {
    userData: {
      uuid: 'fixture',
      mergedCatalogs: [
        {
          id: LIVE_TV_MERGED_CATALOG_ID,
          name: 'TV',
          type: 'tv',
          enabled: true,
          catalogIds: ['id=fixture.channels&type=tv'],
        },
      ],
    },
    addons: [{ instanceId: 'fixture', name: 'Fixture' }],
    manifests: {
      fixture: {
        catalogs: [
          {
            id: 'channels',
            type: 'tv',
            extra: [{ name: 'skip' }, { name: 'search' }, { name: 'date' }],
          },
        ],
      },
    },
    addonInitialisationErrors: [],
  } as unknown as AIOStreamsContext;
}

function provideChannels(count: number, detailed = false) {
  const items = Array.from({ length: count }, (_, index) => ({
    id: `channel:${index}`,
    type: 'tv',
    name: `Channel ${String(index).padStart(4, '0')}`,
    genres: [index % 2 ? 'News' : 'Sports'],
    ...(detailed
      ? { videos: [{ id: `programme:${index}`, title: 'News' }] }
      : {}),
  }));
  fixture.fetch.mockImplementation(async (_type, _id, extras) => {
    const skip = Number(new URLSearchParams(extras).get('skip') || 0);
    return {
      [detailed && new URLSearchParams(extras).has('date')
        ? 'metasDetailed'
        : 'metas']: items.slice(skip, skip + 25),
    };
  });
  return items;
}

beforeEach(() => {
  fixture.fetch.mockReset();
  fixture.cache.clear();
  vi.useRealTimers();
});

describe('explicit EPG guide selection', () => {
  it('uses the selected guide and remaps programme ids while preserving the canonical channel', async () => {
    const ctx = context();
    ctx.manifests.fixture!.behaviorHints = { epgProvider: true };
    ctx.userData.channelMappings = [
      {
        id: 'canonical',
        canonicalAddonId: 'playlist',
        epgSource: { addonId: 'fixture', channelId: 'channel:0' },
      },
    ];
    provideChannels(1, true);
    const source = {
      id: 'canonical',
      name: 'My channel',
      type: 'tv',
      videos: [{ id: 'old', title: 'Old guide' }],
    };
    const result = await applyPreferredChannelGuides(
      ctx,
      [source],
      '2026-10-21'
    );
    expect(result.items[0]).toMatchObject({
      id: 'canonical',
      name: 'My channel',
      videos: [{ title: 'News' }],
    });
    expect(source.videos[0].title).toBe('Old guide');
    expect(result.cacheable).toBe(true);
  });

  it('does not silently use another schedule when the selected guide is unavailable', async () => {
    const ctx = context();
    ctx.userData.channelMappings = [
      {
        id: 'canonical',
        epgSource: { addonId: 'missing', channelId: 'other' },
      },
    ];
    const result = await applyPreferredChannelGuides(
      ctx,
      [
        {
          id: 'canonical',
          type: 'tv',
          name: 'My channel',
          videos: [{ id: 'old', title: 'Wrong schedule' }],
        },
      ],
      '2026-10-21'
    );
    expect(result.items[0].videos).toEqual([]);
    expect(result.items[0].behaviorHints?.hasScheduledVideos).toBe(false);
    expect(result.cacheable).toBe(false);
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  const mainVideos = [
    {
      id: 'main-one',
      title: 'Main one',
      startTime: '2026-10-21T10:00:00.000Z',
      endTime: '2026-10-21T11:00:00.000Z',
    },
    {
      id: 'main-two',
      title: 'Main two',
      startTime: '2026-10-21T12:00:00.000Z',
      endTime: '2026-10-21T13:00:00.000Z',
    },
  ];
  const backupVideos = [
    {
      id: 'backup-early',
      title: 'Backup early',
      startTime: '2026-10-21T10:30:00.000Z',
      endTime: '2026-10-21T11:30:00.000Z',
    },
    {
      id: 'backup-late',
      title: 'Backup late',
      startTime: '2026-10-21T13:00:00.000Z',
      endTime: '2026-10-21T14:00:00.000Z',
    },
  ];

  function guideContext(
    epgMode: 'strict' | 'fallback' | 'merge',
    preferredVideos = mainVideos
  ) {
    const ctx = context();
    ctx.addons.push({
      instanceId: 'backup',
      name: 'Backup',
    } as (typeof ctx.addons)[number]);
    ctx.manifests.fixture!.behaviorHints = { epgProvider: true };
    ctx.manifests.backup = {
      catalogs: [
        {
          id: 'channels-backup',
          name: 'Backup guide',
          type: 'tv',
          extra: [{ name: 'skip' }, { name: 'date' }],
        },
      ],
      behaviorHints: { epgProvider: true },
    } as unknown as (typeof ctx.manifests)[string];
    ctx.userData.channelMappings = [
      {
        id: 'canonical',
        epgSource: { addonId: 'fixture', channelId: 'channel:0' },
        epgMode,
        epgFallbackSources: [{ addonId: 'backup', channelId: 'channel:0' }],
      },
    ];
    fixture.fetch.mockImplementation(async (_type, id, extras) => {
      const skip = Number(new URLSearchParams(extras).get('skip') || 0);
      if (skip > 0) return { metasDetailed: [] };
      return {
        metasDetailed: [
          {
            id: 'channel:0',
            type: 'tv',
            name: 'Channel',
            videos: id === 'channels-backup' ? backupVideos : preferredVideos,
          },
        ],
      };
    });
    return ctx;
  }

  it.each([
    ['strict', ['Main one', 'Main two']],
    ['fallback', ['Main one', 'Main two']],
    ['merge', ['Main one', 'Main two', 'Backup late']],
  ] as const)(
    'combines backup schedules only through the %s policy',
    async (epgMode, titles) => {
      const result = await applyPreferredChannelGuides(
        guideContext(epgMode),
        [{ id: 'canonical', type: 'tv', name: 'Channel' }],
        '2026-10-21'
      );
      expect(result.items[0].videos?.map((video) => video.title)).toEqual(
        titles
      );
      expect(
        result.items[0].videos?.every((video) =>
          String(video.id).startsWith('canonical:epg:')
        )
      ).toBe(true);
      expect(result.cacheable).toBe(true);
    }
  );

  it('falls back only when the preferred guide has no programmes', async () => {
    const strict = await applyPreferredChannelGuides(
      guideContext('strict', []),
      [{ id: 'canonical', type: 'tv', name: 'Channel' }],
      '2026-10-21'
    );
    expect(strict.items[0].videos).toEqual([]);
    expect(
      fixture.fetch.mock.calls.some((call) => call[1] === 'channels-backup')
    ).toBe(false);

    const fallback = await applyPreferredChannelGuides(
      guideContext('fallback', []),
      [{ id: 'canonical', type: 'tv', name: 'Channel' }],
      '2026-10-21'
    );
    expect(fallback.items[0].videos?.map((video) => video.title)).toEqual([
      'Backup early',
      'Backup late',
    ]);
  });
});

describe('merged Live TV pagination', () => {
  it.each([true, false])(
    'includes detailed-only channels without stream mappings (skip support: %s)',
    async (supportsSkip) => {
      const ctx = context();
      if (!supportsSkip) ctx.manifests.fixture!.catalogs[0].extra = [];
      const items = provideChannels(60, true);
      ctx.userData.channelMappings = [
        { id: 'channel:0', streams: [] },
        { id: 'channel:1', enabled: false },
        {
          id: 'channel:2',
          streams: [{ addonId: 'fixture', channelId: 'channel:2' }],
        },
      ];
      fixture.fetch.mockImplementation(async (_type, _id, extras) => {
        const skip = Number(new URLSearchParams(extras).get('skip') || 0);
        return {
          metasDetailed: supportsSkip ? items.slice(skip, skip + 25) : items,
        };
      });
      const collected: MetaPreview[] = [];
      for (const skip of [0, 25, 50, 75]) {
        const response = await getMergedCatalog(
          ctx,
          'tv',
          LIVE_TV_MERGED_CATALOG_ID,
          `skip=${skip}`
        );
        expect(response.success).toBe(true);
        collected.push(...response.data);
      }
      expect(collected.map((item) => item.id)).toEqual(
        items.filter((item) => item.id !== 'channel:1').map((item) => item.id)
      );
      if (supportsSkip) {
        const guide = await getMergedCatalog(
          ctx,
          'tv',
          LIVE_TV_MERGED_CATALOG_ID,
          'date=2026-10-20&skip=25'
        );
        expect(guide.metasDetailed?.map((item) => item.id)).toEqual(
          collected.slice(25, 50).map((item) => item.id)
        );
      }
    }
  );

  it('paginates sources that do not expose skip themselves', async () => {
    const ctx = context();
    ctx.manifests.fixture!.catalogs[0].extra = [];
    const items = provideChannels(60);
    fixture.fetch.mockResolvedValue({ metas: items });
    const first = await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    const second = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'skip=25'
    );
    expect(first.data.map((item) => item.id)).toEqual(
      items.slice(0, 25).map((item) => item.id)
    );
    expect(second.data.map((item) => item.id)).toEqual(
      items.slice(25, 50).map((item) => item.id)
    );
    expect(fixture.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps reverse ordering stable across pages', async () => {
    const ctx = context();
    const items = provideChannels(60);
    ctx.userData.catalogModifications = [
      { id: LIVE_TV_MERGED_CATALOG_ID, type: 'tv', reverse: true },
    ];
    const first = await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    const second = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'skip=25'
    );
    expect([...first.data, ...second.data].map((item) => item.id)).toEqual(
      [...items]
        .reverse()
        .slice(0, 50)
        .map((item) => item.id)
    );
  });

  it('returns only the channels selected for a collection, in the saved order', async () => {
    const ctx = context();
    provideChannels(6, true);
    ctx.userData.mergedCatalogs!.push({
      id: 'news',
      name: 'News',
      type: 'tv',
      enabled: true,
      catalogIds: ['id=fixture.channels&type=tv'],
      channelIds: ['channel:4', 'channel:0', 'missing'],
    });
    const response = await getMergedCatalog(ctx, 'tv', 'news');
    expect(response.success).toBe(true);
    expect(response.data.map((item) => item.id)).toEqual([
      'channel:4',
      'channel:0',
    ]);
  });

  it('returns every channel exactly once in pages of 25 without rescanning sources', async () => {
    const ctx = context();
    const items = provideChannels(1287);
    const collected: MetaPreview[] = [];
    for (let skip = 0; skip < 1300; skip += 25) {
      const response = await getMergedCatalog(
        ctx,
        'tv',
        LIVE_TV_MERGED_CATALOG_ID,
        `skip=${skip}`
      );
      expect(response.success).toBe(true);
      expect(response.data).toHaveLength(
        Math.min(25, Math.max(0, items.length - skip))
      );
      collected.push(...response.data);
    }
    expect(collected.map((item) => item.id)).toEqual(
      items.map((item) => item.id)
    );
    expect(fixture.fetch).toHaveBeenCalledTimes(53);
    expect(
      (
        await getMergedCatalog(
          ctx,
          'tv',
          LIVE_TV_MERGED_CATALOG_ID,
          'skip=1300'
        )
      ).data
    ).toEqual([]);
    expect(fixture.fetch).toHaveBeenCalledTimes(53);
  });

  it('applies visibility, deduplication and genre filters before pagination', async () => {
    const ctx = context();
    const items = provideChannels(80);
    ctx.userData.channelMappings = [
      { id: 'channel:1', hidden: true },
      { id: 'channel:3', enabled: false },
      {
        id: 'channel:5',
        streams: [{ addonId: 'fixture', channelId: 'channel:7' }],
      },
    ];
    const expected = items.filter(
      (item, index) => index % 2 && ![1, 3, 7].includes(index)
    );
    const first = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'genre=News'
    );
    const second = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'genre=News&skip=25'
    );
    expect([...first.data, ...second.data].map((item) => item.id)).toEqual(
      expected.map((item) => item.id)
    );
  });

  it('merges groups in the manifest, catalog and guide and restores them when undone', async () => {
    const ctx = context();
    const items = provideChannels(4, true);
    const schema = UserDataSchema.shape.channelGroupMerges;
    expect(schema.safeParse({ Sports: 'News', News: 'Sports' }).success).toBe(
      false
    );
    ctx.userData.channelGroupMerges = schema.parse({
      Sports: 'News',
      News: 'Live',
    });
    const extras = addLiveTvChannelMappingGenreOptions(
      [{ name: 'genre', options: ['News', 'SPORTS', 'LIVE', 'Weather'] }],
      undefined,
      ctx.userData.channelGroupMerges
    );
    expect(extras[0].options).toEqual(['Live', 'Weather']);

    const catalog = (extras: string) =>
      getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID, extras);
    expect((await catalog('genre=Live')).data).toEqual(
      items.map((item) =>
        expect.objectContaining({ id: item.id, genres: ['Live'] })
      )
    );
    expect((await catalog('genre=Live&date=2026-10-07')).metasDetailed).toEqual(
      items.map((item) =>
        expect.objectContaining({
          id: item.id,
          genres: ['Live'],
          videos: item.videos,
        })
      )
    );
    expect((await catalog('genre=Sports')).data).toEqual([]);

    delete ctx.userData.channelGroupMerges!.Sports;
    expect((await catalog('genre=Sports')).data.map((item) => item.id)).toEqual(
      ['channel:0', 'channel:2']
    );
  });

  it('serves late genres, manual groups and guide pages from a 33k Xtream inventory', async () => {
    const ctx = context();
    ctx.addons[0].preset = {
      type: 'xtream',
    } as (typeof ctx.addons)[0]['preset'];
    const items = provideChannels(32920, true);
    items.forEach((item, index) => {
      item.genres = [index >= 32898 ? 'USA Kids' : 'Other'];
    });
    ctx.userData.channelMappings = items.map((item) => ({
      id: item.id,
      streams: [{ addonId: 'fixture', channelId: item.id }],
      ...(item.id === 'channel:32897'
        ? { group: 'USA Kids', name: 'A manual channel' }
        : {}),
    }));
    fixture.fetch.mockImplementation(async (_type, _id, extras) => {
      const params = new URLSearchParams(extras);
      const skip = Number(params.get('skip') || 0);
      const limit = params.has('date') ? 25 : Number(params.get('limit') || 25);
      expect(params.has('genre')).toBe(false);
      return {
        [params.has('date') ? 'metasDetailed' : 'metas']: items.slice(
          skip,
          skip + limit
        ),
      };
    });
    const first = await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    expect(first.data).toHaveLength(25);
    expect(fixture.fetch).toHaveBeenCalledTimes(67);
    const filtered = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'genre=USA%20Kids'
    );
    expect(filtered.data).toHaveLength(23);
    expect(filtered.data[0].id).toBe('channel:32897');
    expect(fixture.fetch).toHaveBeenCalledTimes(67);
    const guide = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'genre=USA%20Kids&date=2026-10-07'
    );
    expect(guide.cacheable).toBe(true);
    expect(guide.metasDetailed).toHaveLength(23);
    expect(
      guide.metasDetailed?.every((item) => item.videos?.length === 1)
    ).toBe(true);
    expect(fixture.fetch).toHaveBeenCalledTimes(69);
    const page = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'skip=32900'
    );
    expect(page.data).toHaveLength(20);
    expect(fixture.fetch).toHaveBeenCalledTimes(69);
  }, 30000);

  it('keeps dates, searches and configuration changes isolated in the cache', async () => {
    const ctx = context();
    provideChannels(30);
    await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    expect(fixture.fetch).toHaveBeenCalledTimes(3);
    await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'search=Channel'
    );
    expect(fixture.fetch).toHaveBeenCalledTimes(6);
    ctx.userData.channelMappings = [{ id: 'channel:0', hidden: true }];
    const response = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID
    );
    expect(fixture.fetch).toHaveBeenCalledTimes(9);
    expect(response.data[0].id).toBe('channel:1');
  });

  it('paginates Native EPG without losing programmes and separates guide dates', async () => {
    const ctx = context();
    provideChannels(30, true);
    const first = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07'
    );
    const second = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07&skip=25'
    );
    expect(first.data).toEqual([]);
    expect(first.metasDetailed).toHaveLength(25);
    expect(second.metasDetailed).toHaveLength(5);
    expect(second.metasDetailed?.[0].videos?.[0].id).toBe('programme:25');
    expect(
      fixture.fetch.mock.calls.filter((call) =>
        new URLSearchParams(call[2]).has('date')
      )
    ).toHaveLength(2);
    const callsBeforeCacheHit = fixture.fetch.mock.calls.length;
    await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07&skip=25'
    );
    expect(fixture.fetch).toHaveBeenCalledTimes(callsBeforeCacheHit);
    await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-08'
    );
    expect(
      fixture.fetch.mock.calls.filter((call) =>
        new URLSearchParams(call[2]).has('date')
      )
    ).toHaveLength(3);
  });

  it('loads only the selected guide page from a large inventory', async () => {
    const ctx = context();
    const items = provideChannels(1287, true);
    const response = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07&skip=500'
    );
    expect(response.metasDetailed?.map((item) => item.id)).toEqual(
      items.slice(500, 525).map((item) => item.id)
    );
    const guideCalls = fixture.fetch.mock.calls.filter((call) =>
      new URLSearchParams(call[2]).has('date')
    );
    expect(guideCalls).toHaveLength(1);
    expect(new URLSearchParams(guideCalls[0][2]).get('skip')).toBe('500');
    expect(response.metasDetailed?.[0].videos?.[0].id).toBe('programme:500');
  });

  it('uses source offsets after visibility, genre and name overrides', async () => {
    const ctx = context();
    const items = provideChannels(80, true);
    ctx.userData.channelMappings = [
      { id: 'channel:1', hidden: true },
      { id: 'channel:3', enabled: false },
      { id: 'channel:79', name: 'A first channel' },
    ];
    const response = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07&genre=News'
    );
    expect(response.metasDetailed).toHaveLength(25);
    expect(response.metasDetailed?.[0].id).toBe('channel:79');
    expect(response.metasDetailed?.[0].name).toBe('A first channel');
    expect(response.metasDetailed?.[0].videos?.[0].id).toBe('programme:79');
    expect(
      response.metasDetailed?.some((item) =>
        ['channel:1', 'channel:3'].includes(item.id)
      )
    ).toBe(false);
    expect(
      response.metasDetailed?.every(
        (item) =>
          items.find((original) => original.id === item.id)?.genres[0] ===
          'News'
      )
    ).toBe(true);
  });

  it('waits beyond six seconds when the configured catalog timeout allows it', async () => {
    vi.useFakeTimers();
    const ctx = context();
    provideChannels(30, true);
    const healthy = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation(async (...args) => {
      if (new URLSearchParams(args[2]).has('date')) {
        await new Promise((resolve) => setTimeout(resolve, 7000));
      }
      return healthy(...args);
    });
    const pending = getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07'
    );
    await vi.advanceTimersByTimeAsync(7000);
    expect((await pending).metasDetailed?.[0].videos?.[0].id).toBe(
      'programme:0'
    );
  });

  it('bounds stalled guide requests and retries without caching missing schedules', async () => {
    vi.useFakeTimers();
    const ctx = context();
    provideChannels(30, true);
    const healthy = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation((...args) =>
      new URLSearchParams(args[2]).has('date')
        ? new Promise(() => {})
        : healthy(...args)
    );
    const pending = getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07'
    );
    await vi.advanceTimersByTimeAsync(30000);
    const response = await pending;
    expect(response.cacheable).toBe(false);
    expect(response.metasDetailed).toHaveLength(25);
    expect(
      response.metasDetailed?.every((item) => item.videos?.length === 0)
    ).toBe(true);
    fixture.fetch.mockImplementation(healthy);
    const recovered = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'date=2026-10-07'
    );
    expect(recovered.cacheable).toBe(true);
    expect(recovered.metasDetailed?.[0].videos?.[0].id).toBe('programme:0');
  });

  it('expires the consolidated cache after five minutes', async () => {
    vi.useFakeTimers();
    const ctx = context();
    provideChannels(30);
    await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(300001);
    await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID, 'skip=25');
    expect(fixture.fetch).toHaveBeenCalledTimes(6);
  });

  it('reports partial discovery and does not cache a catalog cut off at 50k items', async () => {
    const ctx = context();
    const items = provideChannels(50001);
    fixture.fetch.mockImplementation(async (_type, _id, extras) => {
      const skip = Number(new URLSearchParams(extras).get('skip') || 0);
      return { metas: items.slice(skip, skip + 1000) };
    });
    const result = await getMergedCatalog(
      ctx,
      'tv',
      LIVE_TV_MERGED_CATALOG_ID,
      'genre=Missing'
    );
    expect(result.data).toEqual([]);
    expect(result.cacheable).toBe(false);
    expect(result.errors[0].description).toContain('discovery limit');
    expect(fixture.cache.size).toBe(0);
  });

  it('bounds stalled discovery and reports partial results', async () => {
    vi.useFakeTimers();
    const ctx = context();
    const items = provideChannels(30);
    fixture.fetch.mockResolvedValueOnce({ metas: items.slice(0, 25) });
    fixture.fetch.mockImplementation(() => new Promise(() => {}));
    const pending = getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    await vi.advanceTimersByTimeAsync(45000);
    const result = await pending;
    expect(result.data).toHaveLength(25);
    expect(result.cacheable).toBe(false);
    expect(result.errors[0].description).toContain('45s discovery budget');
    expect(fixture.cache.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not cache upstream failures or partial scans', async () => {
    const ctx = context();
    const items = provideChannels(30);
    const timeout = new Error('504 - Claro TV+ API request timed out');
    fixture.fetch.mockRejectedValueOnce(timeout);
    const failed = await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID);
    expect(failed.success).toBe(false);
    expect(failed.errors).toContainEqual(
      expect.objectContaining({ description: timeout.message })
    );
    fixture.fetch
      .mockResolvedValueOnce({ metas: items.slice(0, 25) })
      .mockRejectedValueOnce(new Error('Unavailable'));
    expect(
      (await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID)).data
    ).toHaveLength(25);
    expect(fixture.cache.size).toBe(0);
    expect(
      (await getMergedCatalog(ctx, 'tv', LIVE_TV_MERGED_CATALOG_ID, 'skip=25'))
        .data
    ).toHaveLength(5);
  });
});

describe('buildLiveTvMergedCatalog', () => {
  it('returns undefined when there are no tv catalogs', () => {
    expect(
      buildLiveTvMergedCatalog(
        [{ id: 'movies', type: 'movie', name: 'Movies' }],
        'AIOLiveTV'
      )
    ).toBeUndefined();
  });

  it('merges every tv source into a single catalog', () => {
    const merged = buildLiveTvMergedCatalog(
      [
        { id: '0bbe3b0.vivo-tv-channels', type: 'tv', name: 'Vivo TV' },
        { id: '77ee3b0.claro-tv-channels', type: 'tv', name: 'Claro TV' },
        { id: 'movies', type: 'movie', name: 'Movies' },
      ],
      'AIOLiveTV'
    );

    expect(merged).toEqual({
      id: LIVE_TV_MERGED_CATALOG_ID,
      name: 'AIOLiveTV',
      type: 'tv',
      catalogIds: [
        'id=0bbe3b0.vivo-tv-channels&type=tv',
        'id=77ee3b0.claro-tv-channels&type=tv',
      ],
      enabled: true,
    });
  });

  it('omits source catalogs the user disabled', () => {
    const merged = buildLiveTvMergedCatalog(
      [
        { id: '0bbe3b0.vivo-tv-channels', type: 'tv', name: 'Vivo TV' },
        { id: '77ee3b0.claro-tv-channels', type: 'tv', name: 'Claro TV' },
      ],
      'AIOLiveTV',
      [{ id: '77ee3b0.claro-tv-channels', type: 'tv', enabled: false }]
    );

    expect(merged?.catalogIds).toEqual(['id=0bbe3b0.vivo-tv-channels&type=tv']);
  });
});

describe('addLiveTvChannelMappingGenreOptions', () => {
  it('adds saved channel groups to the merged Live TV genre extra', () => {
    const extras = [{ name: 'skip' }, { name: 'genre', options: ['News'] }];

    addLiveTvChannelMappingGenreOptions(extras, [
      { id: 'aiolivetv:a', group: 'Esportes' },
      { id: 'aiolivetv:b', group: 'ESPORTES' },
      { id: 'aiolivetv:c', group: 'Filmes', hidden: true },
      { id: 'aiolivetv:d', group: 'Kids', enabled: false },
    ]);

    expect(extras).toEqual([
      { name: 'skip' },
      { name: 'genre', options: ['Esportes', 'News'] },
    ]);
  });

  it('creates the genre extra when mappings are the only genre source', () => {
    const extras = [{ name: 'skip' }];

    addLiveTvChannelMappingGenreOptions(extras, [
      { id: 'aiolivetv:a', group: 'Variedades' },
    ]);

    expect(extras).toEqual([
      { name: 'skip' },
      { name: 'genre', isRequired: false, options: ['Variedades'] },
    ]);
  });
});
