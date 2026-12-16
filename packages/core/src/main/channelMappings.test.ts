import { describe, expect, it } from 'vitest';
import {
  applyLiveChannelGroupOverlay,
  bindsOwnCatalogStreams,
  buildManualParsedStreams,
  deduplicateLiveTvItems,
  findChannelMappingForId,
  findPossibleDuplicateChannels,
  getEffectiveChannelGroup,
  getPreparedChannelMatchConfidence,
  getChannelMatchConfidence,
  prepareChannelMatchCandidate,
  isLiveChannelVisible,
  isChannelAddonEnabled,
  MANUAL_STREAM_ADDON_ID,
  sortLiveCatalogItems,
} from './channelMappings.js';
import type { UserData } from '../db/index.js';
import { ChannelMapping } from '../db/channelMapping.js';

const baseUserData = { uuid: 'test' } as UserData;

describe('prepared channel matching', () => {
  it.each([
    ['CHANNEL 4', 'Channel 4.uk', 0.9],
    ['5', '5.uk', 0.9],
    ['Sky Sports+', 'Sky Sports+.uk', 0.9],
    ['PREMIER SPORTS 1', 'Premier Sports 2', 0],
    ['TNT SPORTS 1', 'TNT Sports 10', 0],
    ['GloboPlay Novelas FHD²', 'GloboPlay Novelas FHD', 0.9],
    ['ESPN 2 FHD²', 'ESPN 3 FHD', 0],
    ['GloboPlay Novelas SD²', 'GloboPlay Novelas SD', 0.9],
    ['ESPN 2 SD²', 'ESPN 3 SD', 0],
    ['Channel 44', 'Channel 4', 0],
    ['CHANNEL 4+1', 'Channel 4', 0],
    ['CHANNEL 4', 'Channel 4 +1', 0],
    ['CHANNEL 4+1', 'Channel 4 +1', 0.9],
    ['Channel 4+1', 'Channel 41', 0],
    ['ITV +1', 'ITV1', 0],
  ])('compares %s with %s safely', (name, other, expected) => {
    expect(
      getChannelMatchConfidence(
        { id: 'left', name },
        { id: 'right', name: other }
      )
    ).toBe(expected);
  });

  it('keeps metadata bonuses from promoting weak names to auto-match', () => {
    const metadata = {
      country: 'GB',
      language: 'en',
      categories: ['Sports'],
      logo: 'same',
    };
    expect(
      getChannelMatchConfidence(
        { id: 'left', name: 'Premier Sports', ...metadata },
        { id: 'right', name: 'Premier Sports Extra', ...metadata }
      )
    ).toBeLessThan(0.9);
  });

  it('reuses candidates without changing scores or mutating prepared data', () => {
    const canonical = prepareChannelMatchCandidate({
      id: 'catalog:bbc',
      name: 'BBC News',
      aliases: ['World News'],
      country: 'GB',
      language: 'en',
      categories: ['News'],
    });
    const cases = [
      { name: 'BBC News HD', expected: 0.98 },
      { name: 'World News', expected: 0.89 },
      { name: 'Unrelated Cinema', expected: undefined },
    ];
    const streams = cases.map(({ name }) =>
      prepareChannelMatchCandidate({
        id: 'stream:' + name,
        name,
        country: 'gb',
        language: 'EN',
        categories: ['NEWS HD'],
      })
    );
    const snapshot = structuredClone(canonical);
    const scores = streams.map((stream) =>
      getPreparedChannelMatchConfidence(stream, canonical)
    );
    expect(scores[0]).toBeCloseTo(cases[0].expected!);
    expect(scores[1]).toBeCloseTo(cases[1].expected!);
    expect(scores[2]).toBeLessThan(0.9);
    for (let pass = 0; pass < 3; pass++) {
      expect(
        streams.map((stream) =>
          getPreparedChannelMatchConfidence(stream, canonical)
        )
      ).toEqual(scores);
    }
    expect(canonical).toEqual(snapshot);
  });

  it('explains accepted matches and rejects cross-country identities', () => {
    const reasons: string[] = [];
    expect(
      getPreparedChannelMatchConfidence(
        prepareChannelMatchCandidate({
          id: 'stream',
          name: 'BBC News HD',
          country: 'gb',
          language: 'en',
        }),
        prepareChannelMatchCandidate({
          id: 'catalog:bbc',
          name: 'BBC News',
          country: 'GB',
          language: 'en',
        }),
        reasons
      )
    ).toBeGreaterThanOrEqual(0.9);
    expect(reasons).toContain('Normalized channel name');
    expect(reasons).toContain('Same country');

    const rejected: string[] = [];
    expect(
      getPreparedChannelMatchConfidence(
        prepareChannelMatchCandidate({
          id: 'stream',
          name: 'BBC News',
          country: 'us',
        }),
        prepareChannelMatchCandidate({
          id: 'catalog:bbc',
          name: 'BBC News',
          country: 'gb',
        }),
        rejected
      )
    ).toBe(0);
    expect(rejected).toEqual(['Different countries']);
  });

  it('prioritizes normalized TVG IDs and guards short names', () => {
    const canonical = prepareChannelMatchCandidate({
      id: 'Shared&amp;ID',
      name: 'TV',
    });
    expect(
      getPreparedChannelMatchConfidence(
        prepareChannelMatchCandidate({
          id: 'stream',
          tvgId: 'SHARED&ID',
          name: 'Different',
        }),
        canonical
      )
    ).toBe(1);
    expect(
      getPreparedChannelMatchConfidence(
        prepareChannelMatchCandidate({ id: 'stream', name: 'TV News' }),
        canonical
      )
    ).toBe(0);
  });
});

describe('channel group overlay', () => {
  it('treats catalog+stream sources as already bound', () => {
    expect(
      bindsOwnCatalogStreams({ contributesChannels: true, canStream: true })
    ).toBe(true);
    expect(
      bindsOwnCatalogStreams({ contributesChannels: true, canStream: false })
    ).toBe(false);
    expect(
      bindsOwnCatalogStreams({ contributesChannels: false, canStream: true })
    ).toBe(false);
  });

  it('prefers the mapping override over the source group', () => {
    const userData = {
      ...baseUserData,
      channelMappings: [{ id: 'aiolivetv:globo', group: 'ESPORTES' }],
    } as UserData;
    expect(
      getEffectiveChannelGroup(userData, 'aiolivetv:globo', 'VARIEDADES')
    ).toBe('Esportes');
    expect(
      applyLiveChannelGroupOverlay(userData, [
        { id: 'aiolivetv:globo', genres: ['VARIEDADES'] },
      ])
    ).toEqual([{ id: 'aiolivetv:globo', genres: ['Esportes'] }]);
  });

  it('applies mapping name and poster to catalog items', () => {
    const userData = {
      ...baseUserData,
      channelMappings: [
        {
          id: 'aiolivetv:globo',
          name: '01 Globo',
          poster: 'https://example.com/globo.png',
        },
      ],
    } as UserData;
    expect(
      applyLiveChannelGroupOverlay(userData, [
        {
          id: 'aiolivetv:globo',
          name: 'Globo',
          poster: 'https://cdn.example/old.png',
          genres: ['Variedades'],
        },
      ])
    ).toEqual([
      {
        id: 'aiolivetv:globo',
        name: '01 Globo',
        poster: 'https://example.com/globo.png',
        logo: 'https://example.com/globo.png',
        genres: ['Variedades'],
      },
    ]);
  });

  it('sorts catalog items by the overlaid name', () => {
    expect(
      sortLiveCatalogItems([
        { id: 'b', name: 'SBT' },
        { id: 'a', name: '01 Globo' },
      ]).map((item) => item.id)
    ).toEqual(['a', 'b']);
  });

  it('prefers saved order, then the current source number and name', () => {
    const items = [
      { id: 'a', name: 'Alpha', channelNumber: 5 },
      { id: 'b', name: 'Beta', channelNumber: 99 },
      { id: 'c', name: 'Charlie', channelNumber: '1' },
      { id: 'd', name: 'Delta' },
    ];
    expect(
      sortLiveCatalogItems(items, { channelOrder: ['b'] }).map(({ id }) => id)
    ).toEqual(['b', 'c', 'a', 'd']);
    items[0].channelNumber = 0;
    expect(sortLiveCatalogItems(items).map(({ id }) => id)).toEqual([
      'a',
      'c',
      'b',
      'd',
    ]);
  });

  it('keeps the source group when there is no override', () => {
    expect(
      getEffectiveChannelGroup(baseUserData, 'aiolivetv:globo', 'VARIEDADES')
    ).toBe('Variedades');
  });
});

describe('isLiveChannelVisible', () => {
  it('scopes disabled stream IDs to their addon', () => {
    const userData = {
      ...baseUserData,
      channelMappings: [
        {
          id: 'bbc',
          streams: [
            { addonId: 'A', channelId: 'shared', enabled: false },
            { addonId: 'B', channelId: 'shared', enabled: true },
          ],
        },
      ],
    } as UserData;
    expect(isChannelAddonEnabled(userData, 'bbc', 'A', 'shared')).toBe(false);
    expect(isChannelAddonEnabled(userData, 'bbc', 'B', 'shared')).toBe(true);
  });
  it('returns true when no mapping exists', () => {
    expect(isLiveChannelVisible(baseUserData, 'aiolivetv:abc')).toBe(true);
  });

  it('hides disabled channels', () => {
    expect(
      isLiveChannelVisible(
        {
          ...baseUserData,
          channelMappings: [{ id: 'aiolivetv:abc', enabled: false }],
        },
        'aiolivetv:abc'
      )
    ).toBe(false);
  });

  it('hides excluded channels', () => {
    expect(
      isLiveChannelVisible(
        {
          ...baseUserData,
          channelMappings: [{ id: 'aiolivetv:abc', hidden: true }],
        },
        'aiolivetv:abc'
      )
    ).toBe(false);
  });

  it('shows enabled channels with mappings', () => {
    expect(
      isLiveChannelVisible(
        {
          ...baseUserData,
          channelMappings: [
            {
              id: 'aiolivetv:abc',
              enabled: true,
              canonicalAddonId: 'vivo',
            },
          ],
        },
        'aiolivetv:abc'
      )
    ).toBe(true);
  });
});

describe('findChannelMappingForId', () => {
  const userData = {
    ...baseUserData,
    channelMappings: [
      {
        id: 'vivo:globo',
        streams: [{ addonId: 'claro', channelId: 'claro:globo' }],
      },
    ],
  } as UserData;

  it('finds the canonical mapping id', () => {
    expect(findChannelMappingForId(userData, 'vivo:globo')?.id).toBe(
      'vivo:globo'
    );
  });

  it('finds a mapping by linked stream channel id', () => {
    expect(findChannelMappingForId(userData, 'claro:globo')?.id).toBe(
      'vivo:globo'
    );
  });

  it('returns undefined when the id is not mapped', () => {
    expect(findChannelMappingForId(userData, 'vivo:sbt')).toBeUndefined();
  });
});

describe('findPossibleDuplicateChannels', () => {
  it('groups enabled channels with the same compact name', () => {
    expect(
      findPossibleDuplicateChannels([
        { id: 'xmltv:globo', name: 'Globo HD', enabled: true },
        { id: 'm3u:globo', name: 'Globo FHD', enabled: true },
        { id: 'xmltv:sbt', name: 'SBT', enabled: true },
        { id: 'm3u:sbt-off', name: 'SBT HD', enabled: false },
      ])
    ).toEqual([
      {
        name: 'Globo HD',
        channelIds: ['xmltv:globo', 'm3u:globo'],
      },
    ]);
  });
});

describe('deduplicateLiveTvItems', () => {
  it('keeps the canonical mapped channel and drops aliases', () => {
    const userData = {
      ...baseUserData,
      channelMappings: [
        {
          id: 'vivo:globo',
          streams: [{ addonId: 'claro', channelId: 'claro:globo' }],
        },
      ],
    } as UserData;

    expect(
      deduplicateLiveTvItems(userData, [
        { id: 'vivo:globo', name: 'Globo' },
        { id: 'claro:globo', name: 'Globo' },
      ]).map((item) => item.id)
    ).toEqual(['vivo:globo']);
  });

  it('keeps the same name from every provider until the user hides one', () => {
    expect(
      deduplicateLiveTvItems(baseUserData, [
        { id: 'vivo:sbt', name: 'SBT' },
        { id: 'claro:sbt', name: 'SBT' },
        { id: 'mitv:sbt', name: 'SBT' },
      ]).map((item) => item.id)
    ).toEqual(['vivo:sbt', 'claro:sbt', 'mitv:sbt']);
  });

  it('hides disabled mapped channels', () => {
    const userData = {
      ...baseUserData,
      channelMappings: [{ id: 'vivo:sbt', enabled: false }],
    } as UserData;

    expect(
      deduplicateLiveTvItems(userData, [{ id: 'vivo:sbt', name: 'SBT' }])
    ).toEqual([]);
  });
});

const persistedMappings = [
  {
    id: 'aiolivetv:bbc.one',
    canonicalAddonId: 'xmltv-1',
    enabled: true,
    name: 'BBC One',
    streams: [
      {
        addonId: 'm3u-1',
        channelId: 'aiolivetv:bbc.one',
        confidence: 1,
        enabled: true,
      },
    ],
    rejectedStreams: [{ addonId: 'm3u-2', channelId: 'aiolivetv:other' }],
  },
  {
    id: 'aiolivetv:rtp1',
    canonicalAddonId: 'm3u-1',
    enabled: false,
    streams: [
      {
        addonId: 'm3u-1',
        channelId: 'aiolivetv:rtp1',
        enabled: true,
      },
    ],
  },
] satisfies UserData['channelMappings'];

describe('channelMappings persistence', () => {
  it('round-trips mappings through JSON like the stored UserData blob', () => {
    const parsed = ChannelMapping.array().parse(
      JSON.parse(JSON.stringify(persistedMappings))
    );
    const userData = { ...baseUserData, channelMappings: parsed };
    expect(parsed).toEqual(persistedMappings);
    expect(isLiveChannelVisible(userData, 'aiolivetv:rtp1')).toBe(false);
    expect(isLiveChannelVisible(userData, 'aiolivetv:bbc.one')).toBe(true);
  });

  it('rejects mappings with invalid stream confidence', () => {
    expect(() =>
      ChannelMapping.parse({
        id: 'aiolivetv:bbc.one',
        streams: [
          {
            addonId: 'm3u-1',
            channelId: 'aiolivetv:bbc.one',
            confidence: 1.5,
          },
        ],
      })
    ).toThrow();
  });
});

describe('buildManualParsedStreams', () => {
  it('attaches headers and declared metadata to the Stremio stream', () => {
    const streams = buildManualParsedStreams(
      {
        ...baseUserData,
        channelMappings: [
          {
            id: 'aiolivetv:caras',
            streams: [
              {
                addonId: MANUAL_STREAM_ADDON_ID,
                channelId: 'manual:https://example.com/live.m3u8',
                url: 'https://example.com/live.m3u8',
                name: 'Caras TV FHD',
                headers: {
                  Referer: 'https://example.com/',
                  'User-Agent': 'VLC',
                },
                resolution: '1080p',
                encode: 'HEVC',
                languages: ['Portuguese (Brazil)'],
              },
            ],
          },
        ],
      },
      'aiolivetv:caras'
    );

    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://example.com/live.m3u8');
    expect(streams[0].requestHeaders).toEqual({
      Referer: 'https://example.com/',
      'User-Agent': 'VLC',
    });
    expect(streams[0].notWebReady).toBe(true);
    expect(streams[0].parsedFile?.resolution).toBe('1080p');
    expect(streams[0].parsedFile?.encode).toBe('HEVC');
    expect(streams[0].parsedFile?.languages).toEqual(['Portuguese (Brazil)']);
  });

  it('detects resolution from the stream label when none is set', () => {
    const streams = buildManualParsedStreams(
      {
        ...baseUserData,
        channelMappings: [
          {
            id: 'aiolivetv:caras',
            streams: [
              {
                addonId: MANUAL_STREAM_ADDON_ID,
                channelId: 'manual:https://example.com/live.m3u8',
                url: 'https://example.com/live.m3u8',
                name: 'Caras TV FHD',
              },
            ],
          },
        ],
      },
      'aiolivetv:caras'
    );

    expect(streams[0].parsedFile?.resolution).toBe('1080p');
    expect(streams[0].notWebReady).toBeUndefined();
  });
});
