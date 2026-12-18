import { describe, expect, it } from 'vitest';
import type { ChannelInfo } from '@/lib/api';
import {
  asChannelsResponse,
  channelDiagnosticReport,
  buildVisibleChannelMappings,
  unlinkChannelStream,
  clearAutomaticChannelMappings,
  type ChannelMappingProjectionCache,
  channelHasPlayableStream,
  channelHasSchedule,
  compactChannelLabel,
  filterChannelsByReview,
  findDuplicateGroups,
  getChannelSourceLabel,
  getRemovedChannels,
  parseStreamSourceKey,
  streamSourceKey,
  isVisibleChannelSuggestion,
  normalizeChannelGroup,
  compareChannelScans,
  matchesChannelFilters,
  moveChannelInOrder,
  sortChannels,
} from '../utils';

describe('clearAutomaticChannelMappings', () => {
  it('keeps a catalog channel playable through its own provider', () => {
    const ownStream = { addonId: 'm3u', channelId: 'bbc', confidence: 1 };
    const [cleared] = clearAutomaticChannelMappings([
      {
        id: 'bbc',
        canonicalAddonId: 'm3u',
        name: 'Custom name',
        streams: [
          ownStream,
          { addonId: 'other', channelId: 'bbc', confidence: 1 },
        ],
      },
    ]);
    expect(cleared.streams).toEqual([ownStream]);
  });

  it.each([true, false])(
    'persists rebuilt mappings in the draft with epg=%s',
    (epgProvider) => {
      const saved = [
        {
          id: 'bbc',
          canonicalAddonId: 'guide',
          enabled: false,
          streams: [
            { addonId: 'streams', channelId: 'old', confidence: 1 },
            { addonId: 'streams', channelId: 'manual', confidence: 0 },
          ],
          rejectedStreams: [{ addonId: 'streams', channelId: 'new' }],
        },
      ];
      const cleared = clearAutomaticChannelMappings(saved);
      const rebuilt = buildVisibleChannelMappings(
        [
          channel({
            id: 'bbc',
            name: 'BBC',
            canonicalAddonId: 'guide',
            enabled: false,
            epgProvider,
            mappings: ['manual', 'new'].map((channelId) => ({
              id: channelId,
              channelId,
              addonId: 'streams',
              addonName: 'Streams',
              name: 'BBC',
              confidence: channelId === 'manual' ? 0 : 1,
              enabled: true,
              canStream: true,
              epgProvider: false,
            })),
          }),
        ],
        cleared,
        new Set(),
        new WeakMap()
      );
      expect(rebuilt[0].enabled).toBe(false);
      expect(rebuilt[0].rejectedStreams).toBeUndefined();
      expect(rebuilt[0].streams?.map((stream) => stream.channelId)).toEqual([
        'manual',
        'new',
      ]);
      expect(saved[0].streams.map((stream) => stream.channelId)).toEqual([
        'old',
        'manual',
      ]);
    }
  );

  it('clears automatic bindings and rejections while preserving manual links and channel edits', () => {
    const manual = [
      { addonId: 'streams', channelId: 'linked', confidence: 0 },
      { addonId: 'streams', channelId: 'unscored' },
      {
        addonId: 'manual',
        channelId: 'hls',
        confidence: 1,
        url: 'https://example.com/live.m3u8',
      },
    ];
    const saved = [
      {
        id: 'bbc',
        canonicalAddonId: 'xmltv',
        name: 'Custom BBC',
        poster: 'https://example.com/logo.png',
        group: 'News',
        enabled: false,
        streams: [
          ...manual,
          { addonId: 'streams', channelId: 'auto', confidence: 1 },
          { addonId: 'streams', channelId: 'suggested', confidence: 0.85 },
        ],
        rejectedStreams: [{ addonId: 'streams', channelId: 'rejected' }],
      },
      { id: 'removed', hidden: true },
    ];
    const original = structuredClone(saved);
    const cleared = clearAutomaticChannelMappings(saved);
    expect(cleared[0]).toEqual({
      ...saved[0],
      streams: manual,
      rejectedStreams: undefined,
    });
    expect(cleared[1].hidden).toBe(true);
    expect(saved).toEqual(original);
    expect(clearAutomaticChannelMappings(undefined)).toEqual([]);
  });
});

describe('shared channel group normalization', () => {
  it('decodes HTML entities consistently with delivery', () => {
    expect(normalizeChannelGroup('News &amp; Sports HD')).toBe('News & Sports');
    expect(normalizeChannelGroup('CANAIS | FILMES FHD')).toBe('Filmes');
    expect(normalizeChannelGroup('News &#1114112;')).toBe('News &#1114112;');
  });
});

describe('visible stream suggestions', () => {
  it.each([0, 0.5, 0.75, 0.9, 1])(
    'does not show score %s as a suggestion',
    (confidence) => {
      expect(isVisibleChannelSuggestion(confidence)).toBe(false);
    }
  );
  it.each([0.7501, 0.8, 0.89])(
    'shows score %s as a suggestion',
    (confidence) => {
      expect(isVisibleChannelSuggestion(confidence)).toBe(true);
    }
  );
});

function channel(
  overrides: Partial<ChannelInfo> & Pick<ChannelInfo, 'id' | 'name'>
): ChannelInfo {
  return {
    canonicalAddonId: 'xmltv',
    enabled: true,
    mappings: [],
    ...overrides,
  };
}

describe('buildVisibleChannelMappings', () => {
  it('keeps the channel and remembers the rejection when its only linked stream is removed', () => {
    const source = {
      id: 'fayatv:universal',
      addonId: 'fayatv',
      addonName: 'FayaTV',
      channelId: 'fayatv:universal',
      name: 'TV Universal (Brazil)',
      confidence: 1,
      enabled: true,
      canStream: true,
      epgProvider: false,
    };
    const original = channel({
      id: 'guide:universal',
      name: 'Universal TV',
      mappings: [source],
    });
    const next = unlinkChannelStream(
      original,
      source.addonId,
      source.channelId
    );
    expect(next.availableStreamSources).toMatchObject([
      { addonId: source.addonId, channelId: source.channelId },
    ]);
    expect(
      buildVisibleChannelMappings([next], [], new Set(), new WeakMap())
    ).toMatchObject([
      {
        id: original.id,
        canonicalAddonId: original.canonicalAddonId,
        enabled: true,
        streams: [],
        rejectedStreams: [
          { addonId: source.addonId, channelId: source.channelId },
        ],
      },
    ]);
  });

  it('preserves a guide choice even when the channel has no streams or custom name', () => {
    const epgSource = { addonId: 'other-guide', channelId: 'different-id' };
    const item = channel({ id: 'bbc', name: 'BBC', epgSource });
    expect(
      buildVisibleChannelMappings([item], [], new Set(), new WeakMap())[0]
    ).toMatchObject({ id: 'bbc', epgSource });
  });
  it.each([false, true])(
    'preserves saved edits and bindings when a source channel is absent (empty=%s)',
    (empty) => {
      const saved = {
        id: 'aiolivetv:MzI4',
        canonicalAddonId: 'claro',
        name: 'Canal do Boi',
        poster: 'https://example.com/custom-boi.png',
        streams: [{ addonId: 'streams', channelId: 'boi', enabled: true }],
      };
      const hidden = { id: 'removed', hidden: true };
      const channels = empty
        ? []
        : [channel({ id: 'vivo:other', name: 'Other', enabled: false })];

      const mappings = buildVisibleChannelMappings(
        channels,
        [saved, hidden],
        new Set(),
        new WeakMap()
      );

      expect(mappings.find((mapping) => mapping.id === saved.id)).toBe(saved);
      expect(mappings.some((mapping) => mapping.id === hidden.id)).toBe(false);
    }
  );

  it('reuses unchanged projections and existing mappings on a single-channel edit', () => {
    const cache: ChannelMappingProjectionCache = new WeakMap();
    const channels = Array.from({ length: 1287 }, (_, index) =>
      channel({ id: String(index), name: String(index), enabled: false })
    );
    const initial = buildVisibleChannelMappings(channels, [], new Set(), cache);
    const next = channels.map((item, index) =>
      index === 0 ? { ...item, enabled: true } : item
    );
    const updated = buildVisibleChannelMappings(
      next,
      initial,
      new Set(),
      cache
    );
    expect(updated).toHaveLength(1286);
    updated.forEach((mapping, index) =>
      expect(mapping).toBe(initial[index + 1])
    );
    expect(
      buildVisibleChannelMappings(next, updated, new Set(), cache)
    ).toEqual(updated);
  });

  it('retains manual fields and rejections without persisting pending suggestions', () => {
    const item = channel({
      id: 'bbc',
      name: 'BBC',
      rejectedStreams: [{ addonId: 'rejected', channelId: 'bbc' }],
      mappings: [
        {
          id: 'manual:bbc',
          addonId: 'manual',
          addonName: 'Manual',
          channelId: 'manual:bbc',
          name: 'BBC HD',
          confidence: 1,
          enabled: true,
          canStream: true,
          epgProvider: false,
          url: 'https://example.com/live.m3u8',
          headers: { Referer: 'https://example.com' },
          languages: ['en'],
          resolution: '1080p',
        },
        {
          id: 'suggestion',
          addonId: 'streams',
          addonName: 'Streams',
          channelId: 'suggestion',
          name: 'BBC',
          confidence: 0.85,
          enabled: true,
          canStream: true,
          epgProvider: false,
        },
      ],
    });
    const [mapping] = buildVisibleChannelMappings(
      [item],
      [],
      new Set(),
      new WeakMap()
    );
    expect(mapping.rejectedStreams).toEqual(item.rejectedStreams);
    expect(mapping.streams).toHaveLength(1);
    expect(mapping.streams?.[0]).toMatchObject({
      url: 'https://example.com/live.m3u8',
      headers: { Referer: 'https://example.com' },
      languages: ['en'],
      resolution: '1080p',
    });
  });

  it('reprojects an unchanged channel when it becomes customized', () => {
    const item = channel({
      id: 'bbc',
      name: 'BBC',
      poster: 'https://example.com/logo.png',
    });
    const cache: ChannelMappingProjectionCache = new WeakMap();
    expect(buildVisibleChannelMappings([item], [], new Set(), cache)).toEqual(
      []
    );
    const [mapping] = buildVisibleChannelMappings(
      [item],
      [],
      new Set(['bbc']),
      cache
    );
    expect(mapping).toMatchObject({ name: 'BBC', poster: item.poster });
  });

  it('preserves bindings discovered on untouched channels during refresh', () => {
    const item = channel({
      id: 'bbc',
      name: 'BBC',
      mappings: [
        {
          id: 'm3u:bbc',
          addonId: 'm3u',
          addonName: 'M3U',
          channelId: 'm3u:bbc',
          name: 'BBC',
          confidence: 1,
          enabled: true,
          canStream: true,
          epgProvider: false,
        },
      ],
    });
    const [mapping] = buildVisibleChannelMappings(
      [item],
      [],
      new Set(),
      new WeakMap()
    );
    expect(mapping.streams?.[0].channelId).toBe('m3u:bbc');
  });

  it('keeps source numbers out of saved mappings', () => {
    const item = channel({
      id: 'bbc',
      name: 'BBC',
      channelNumber: 7,
      enabled: true,
      mappings: [],
    });
    expect(
      buildVisibleChannelMappings([item], [], new Set(), new WeakMap())
    ).toEqual([]);
  });
});

describe('channel order', () => {
  it('moves filtered channels while preserving other and unavailable channels', () => {
    const order = moveChannelInOrder(
      ['a', 'hidden', 'b', 'unavailable', 'c'],
      ['a', 'b', 'c'],
      2,
      0
    );
    expect(order).toEqual(['c', 'hidden', 'a', 'unavailable', 'b']);
    expect(
      sortChannels(
        [
          channel({ id: 'a', name: 'Alpha', channelNumber: 1 }),
          channel({ id: 'b', name: 'Beta', channelNumber: 2 }),
          channel({ id: 'c', name: 'Charlie', channelNumber: 3 }),
          channel({ id: 'new', name: 'New', channelNumber: 0 }),
        ],
        'number',
        order
      ).map(({ id }) => id)
    ).toEqual(['c', 'a', 'b', 'new']);
  });
});

describe('compactChannelLabel', () => {
  it('strips quality markers so Globo HD matches Globo FHD', () => {
    expect(compactChannelLabel('Globo HD')).toBe(
      compactChannelLabel('Globo FHD')
    );
  });

  it('strips Rede so Rede Globo matches Globo', () => {
    expect(compactChannelLabel('Rede Globo')).toBe(
      compactChannelLabel('Globo')
    );
  });
});

describe('getChannelSourceLabel', () => {
  it('uses the catalog source name when there are no stream mappings', () => {
    expect(
      getChannelSourceLabel(
        channel({ id: 'sbt', name: 'SBT', sourceName: 'Vivo TV' })
      )
    ).toBe('Vivo TV');
  });
});

describe('channelHasPlayableStream', () => {
  it('ignores pending suggestions', () => {
    expect(
      channelHasPlayableStream(
        channel({
          id: 'bbc',
          name: 'BBC One',
          mappings: [
            {
              id: 'm3u:bbc',
              addonId: 'm3u',
              addonName: 'M3U',
              channelId: 'm3u:bbc',
              name: 'BBC One HD',
              confidence: 0.85,
              enabled: true,
              epgProvider: false,
              canStream: true,
            },
          ],
        })
      )
    ).toBe(false);
  });

  it('requires an enabled stream mapping', () => {
    expect(
      channelHasPlayableStream(
        channel({
          id: 'bbc',
          name: 'BBC One',
          mappings: [
            {
              id: 'm3u:bbc',
              addonId: 'm3u',
              addonName: 'M3U',
              channelId: 'm3u:bbc',
              name: 'BBC One',
              confidence: 1,
              enabled: true,
              epgProvider: false,
              canStream: true,
            },
          ],
        })
      )
    ).toBe(true);
  });
});

describe('channelHasSchedule', () => {
  it('treats EPG-backed channels as having a schedule', () => {
    expect(
      channelHasSchedule(
        channel({ id: 'bbc', name: 'BBC One', epgProvider: true })
      )
    ).toBe(true);
  });
});

describe('findDuplicateGroups', () => {
  it('groups enabled channels with the same compact name', () => {
    expect(
      findDuplicateGroups([
        channel({ id: 'xmltv:globo', name: 'Globo HD' }),
        channel({ id: 'm3u:globo', name: 'Globo FHD' }),
        channel({ id: 'xmltv:sbt', name: 'SBT' }),
      ])
    ).toEqual([{ name: 'Globo HD', channelIds: ['xmltv:globo', 'm3u:globo'] }]);
  });
});

describe('filterChannelsByReview', () => {
  const channels = [
    channel({ id: 'no-stream', name: 'Guide only', epgProvider: true }),
    channel({
      id: 'streamed',
      name: 'With stream',
      mappings: [
        {
          id: 'm3u:with',
          addonId: 'm3u',
          addonName: 'M3U',
          channelId: 'm3u:with',
          name: 'With stream',
          confidence: 1,
          enabled: true,
          epgProvider: false,
          canStream: true,
        },
      ],
    }),
  ];

  it('keeps enabled channels without an accepted stream', () => {
    expect(
      filterChannelsByReview(channels, 'no-stream', new Set()).map(
        (item) => item.id
      )
    ).toEqual(['no-stream']);
  });

  it('keeps channels without EPG as no-schedule', () => {
    expect(
      filterChannelsByReview(channels, 'no-schedule', new Set()).map(
        (item) => item.id
      )
    ).toEqual(['streamed']);
  });
});

describe('asChannelsResponse', () => {
  it('wraps a legacy channel array', () => {
    expect(
      asChannelsResponse([channel({ id: 'a', name: 'A' })]).channels
    ).toHaveLength(1);
  });
});

describe('refresh summaries and bulk filters', () => {
  const source = {
    instanceId: 'xmltv',
    name: 'Guide',
    contributesChannels: true,
    canStream: false,
    epgProvider: true,
    ok: true,
    durationMs: 10,
    fetchedAt: '2026-10-21T12:00:00Z',
    channelCount: 2,
    streamCount: 0,
  };
  const before = {
    ...asChannelsResponse([]),
    sources: [source],
    channels: [
      channel({ id: 'a', name: 'A' }),
      channel({ id: 'b', name: 'B' }),
    ],
  };
  const after = {
    ...before,
    channels: [
      channel({ id: 'a', name: 'Updated A' }),
      channel({ id: 'c', name: 'C' }),
    ],
  };

  it('reports additions, missing channels and changed metadata after a complete scan', () => {
    const changes = compareChannelScans(before, after);
    expect(changes.added.map((item) => item.id)).toEqual(['c']);
    expect(changes.removed.map((item) => item.id)).toEqual(['b']);
    expect(changes.changed.map((item) => item.id)).toEqual(['a']);
    expect(changes.incomplete).toBe(false);
  });

  it('only exports safe source diagnostics, not credentials, identifiers or raw error details', () => {
    const report = channelDiagnosticReport({
      ...before,
      scan: {
        durationMs: 15,
        budgetMs: null,
        truncated: false,
        version: '1.9.2',
        inventoryId: 'private',
      },
      sources: [
        {
          ...source,
          name: 'private',
          instanceId: 'private',
          presetId: 'private',
          error: 'https://user:private@test/',
          skippedCatalogs: ['private'],
          issue: 'credentials',
          ok: false,
        },
      ],
    });
    expect(report).not.toContain('private');
    expect(JSON.parse(report)).toMatchObject({
      version: '1.9.2',
      sources: [{ source: 1, ok: false, issue: 'credentials', skipped: 1 }],
    });
  });

  it.each([
    { sources: [{ ...source, ok: false }] },
    { sources: [{ ...source, truncated: true }] },
    { scan: { truncated: true, durationMs: 10, budgetMs: 10 } },
  ])('does not report removals from incomplete sources', (overrides) => {
    const changes = compareChannelScans(before, { ...after, ...overrides });
    expect(changes.removed).toEqual([]);
    expect(changes.changed).toEqual([]);
    expect(changes.incomplete).toBe(true);
  });

  it('combines country, language and group filters without requiring EPG', () => {
    const item = channel({
      id: 'a',
      name: 'A',
      country: 'BR',
      language: 'pt',
      group: 'News',
      epgProvider: false,
    });
    expect(
      matchesChannelFilters(item, {
        country: 'BR',
        language: 'pt',
        group: 'News',
      })
    ).toBe(true);
    expect(
      matchesChannelFilters(item, { country: 'BR', language: 'en', group: '' })
    ).toBe(false);
    expect(
      matchesChannelFilters(item, { country: '', language: '', group: '' })
    ).toBe(true);
  });
});

describe('stream source search', () => {
  it('keeps encoded channel ids when parsing the selected key', () => {
    const key = streamSourceKey('frost-view', 'aiolivetv:abc123');
    expect('frost-view:aiolivetv:abc123'.split(':', 2)).toEqual([
      'frost-view',
      'aiolivetv',
    ]);
    expect(parseStreamSourceKey(key)).toEqual({
      addonId: 'frost-view',
      streamChannelId: 'aiolivetv:abc123',
    });
  });
});

describe('getRemovedChannels', () => {
  it('lists hidden mappings by saved name', () => {
    expect(
      getRemovedChannels([
        { id: 'keep', name: 'Globo' },
        {
          id: 'gone',
          name: 'SBT',
          hidden: true,
          poster: 'https://cdn/sbt.png',
        },
        { id: 'noid', hidden: true },
      ])
    ).toEqual([
      { id: 'noid', name: 'noid', poster: undefined, sourceName: undefined },
      {
        id: 'gone',
        name: 'SBT',
        poster: 'https://cdn/sbt.png',
        sourceName: undefined,
      },
    ]);
  });

  it('fills name and poster from the catalog when the mapping only has an id', () => {
    expect(
      getRemovedChannels(
        [{ id: 'aiolivetv:bGNoMjA1MA', hidden: true }],
        [
          {
            id: 'aiolivetv:bGNoMjA1MA',
            name: 'Band',
            poster: 'https://cdn/band.png',
            sourceName: 'Claro TV',
          },
        ]
      )
    ).toEqual([
      {
        id: 'aiolivetv:bGNoMjA1MA',
        name: 'Band',
        poster: 'https://cdn/band.png',
        sourceName: 'Claro TV',
      },
    ]);
  });
});
