import { gzipSync } from 'node:zlib';
import { Response as HttpResponse } from 'undici';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserData } from '../db/index.js';

vi.mock('../utils/index.js', () => ({
  Cache: { getInstance: () => ({ get: vi.fn(), set: vi.fn() }) },
  fromUrlSafeBase64: (value: string) =>
    Buffer.from(value, 'base64url').toString(),
  makeRequest: vi.fn(),
  toUrlSafeBase64: (value: string) => Buffer.from(value).toString('base64url'),
}));

const {
  encodeChannelId,
  M3uAddon,
  clearM3uSourceCache,
  parseM3u,
  parseM3uEpgUrls,
  XmltvAddon,
  parseXmltv,
  parseXmltvData,
  clearXmltvSourceCache,
} = await Promise.all([
  import('./live-tv/index.js'),
  import('./m3u-reader/index.js'),
  import('./xmltv-reader/index.js'),
]).then(([liveTv, m3u, xmltv]) => ({
  ...liveTv,
  ...m3u,
  ...xmltv,
}));
const {
  applyEpgTimeShift,
  combineChannelSchedules,
  parseCatalogExtras,
  toContentRatings,
} = await import('./live-tv/epg.js');
const { normalizeChannelGroup } = await import('../utils/channelName.js');
const {
  getChannelMapping,
  getChannelMatchConfidence,
  isChannelAddonEnabled,
  isHighConfidenceChannelMatch,
  isChannelMappingSuggestion,
} = await import('../main/channelMappings.js');
const { makeRequest } = await import('../utils/index.js');
function sourceResponse(text: string | Uint8Array<ArrayBuffer>) {
  return new Response(text) as unknown as Awaited<
    ReturnType<typeof makeRequest>
  >;
}

beforeEach(() => {
  // Parsed XMLTV guides are cached in-process; keep tests independent.
  clearXmltvSourceCache();
  clearM3uSourceCache();
  vi.mocked(makeRequest).mockReset();
});

describe('live TV sources', () => {
  it('reports a missing playlist channel as 404 without inventing metadata or streams', async () => {
    vi.mocked(makeRequest).mockResolvedValue(sourceResponse('#EXTM3U\n'));
    const addon = new M3uAddon({
      sourceUrl: 'https://example.com/list.m3u',
      timeout: 1000,
    });
    await expect(
      addon.getMeta(encodeChannelId('missing'))
    ).rejects.toMatchObject({
      statusCode: 404,
      message: 'Channel not found in this playlist',
    });
    expect(await addon.getStreams(encodeChannelId('missing'))).toEqual([]);
  });
  it('preserves XMLTV icons and selects the largest landscape programme backdrop', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc"><display-name>BBC</display-name></channel><programme channel="bbc" start="20261021120000 +0000" stop="20261021130000 +0000"><title>News</title><icon src="https://example.com/icon.jpg"/><image type="backdrop" orient="L" size="1">https://example.com/small.jpg</image><image type="backdrop" orient="P" size="3">https://example.com/portrait.jpg</image><image type="backdrop" orient="L" size="3">https://example.com/wide.jpg</image></programme></tv>'
      )
    );
    const addon = new XmltvAddon({
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
    });
    expect(
      (await addon.getCatalogGuide(0, '2026-10-21'))[0].videos?.[0]
    ).toMatchObject({
      thumbnail: 'https://example.com/icon.jpg',
      background: 'https://example.com/wide.jpg',
    });
  });

  it('uses small still images when XMLTV has no icon and does not invent a backdrop from a poster', async () => {
    const data = await parseXmltvData(
      '<tv><programme channel="bbc" start="20261021120000 +0000" stop="20261021130000 +0000"><title>News</title><image type="poster" orient="P">https://example.com/poster.jpg</image><image type="still" orient="L" size="3">https://example.com/large.jpg</image><image type="still" orient="L" size="1">https://example.com/small.jpg</image></programme></tv>'
    );
    expect(data.programs[0]).toMatchObject({
      thumbnail: 'https://example.com/small.jpg',
    });
    expect(data.programs[0].background).toBeUndefined();
  });

  it('preserves XMLTV content identifiers, production year and zero-based episode numbers', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc"><display-name>BBC</display-name></channel><programme channel="bbc" start="20261021120000 +0000" stop="20261021130000 +0000"><title>A Series</title><date>1999</date><episode-num system="xmltv_ns">0.1.</episode-num><url>https://www.themoviedb.org/tv/123</url><url>https://www.imdb.com/title/tt123456/</url></programme></tv>'
      )
    );
    const addon = new XmltvAddon({
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
    });
    expect(
      (await addon.getCatalogGuide(0, '2026-10-21'))[0].videos?.[0]
    ).toMatchObject({
      productionYear: 1999,
      season: 1,
      episode: 2,
      mediaType: 'tv',
      tmdbId: 123,
      imdbId: 'tt123456',
    });
  });
  it.each([
    ['<episode-num>S10 E16</episode-num>', 10, 16],
    ['<episode-num system="onscreen">S18E7</episode-num>', 18, 7],
    [
      '<episode-num system="onscreen">S10 E16</episode-num><episode-num system="xmltv_ns">0.1.</episode-num>',
      1,
      2,
    ],
    [
      '<episode-num system="custom">S10 E16</episode-num>',
      undefined,
      undefined,
    ],
    ['<episode-num>Episode 16</episode-num>', undefined, undefined],
  ])(
    'reads explicit onscreen episodes without guessing: %s',
    async (episodeNumber, season, episode) => {
      const data = await parseXmltvData(
        `<tv><programme channel="axn" start="20261021120000 +0000" stop="20261021130000 +0000"><title>Criminal Minds</title>${episodeNumber}</programme></tv>`
      );
      expect(data.programs[0].season).toBe(season);
      expect(data.programs[0].episode).toBe(episode);
    }
  );

  it('returns channel logos in XMLTV and M3U details', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="axn"><display-name>AXN</display-name><icon src="https://example.com/axn.png" /></channel></tv>'
      )
    );
    expect(
      await new XmltvAddon({
        sourceUrl: 'https://example.com/guide.xml',
        timeout: 1000,
      }).getMeta(encodeChannelId('axn'))
    ).toMatchObject({
      logo: 'https://example.com/axn.png',
      poster: 'https://example.com/axn.png',
    });
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '#EXTM3U\n#EXTINF:-1 tvg-id="axn" tvg-logo="https://example.com/axn.png",AXN\nhttps://example.com/live.m3u8'
      )
    );
    expect(
      await new M3uAddon({
        sourceUrl: 'https://example.com/list.m3u',
        timeout: 1000,
      }).getMeta(encodeChannelId('axn'))
    ).toMatchObject({
      logo: 'https://example.com/axn.png',
      poster: 'https://example.com/axn.png',
    });
  });

  it('discovers only valid, unique HTTP guide URLs from the playlist header', () => {
    expect(
      parseM3uEpgUrls(
        '\uFEFF#EXTM3U x-tvg-url="https://example.com/a.xml?x=1&amp;y=2, https://example.com/b.xml.gz" url-tvg=\'https://example.com/b.xml.gz javascript:alert(1) invalid\'\n#EXTINF:-1 url-tvg="https://example.com/not-a-guide",BBC\nhttps://example.com/live'
      )
    ).toEqual([
      'https://example.com/a.xml?x=1&y=2',
      'https://example.com/b.xml.gz',
    ]);
    expect(
      parseM3uEpgUrls('#EXTM3U\n#EXTINF:-1,BBC\nhttps://example.com/live')
    ).toEqual([]);
  });

  it.each([
    '<tv/>',
    '<tv><channel id="bbc"><display-name>BBC</display-name></channel></tv>',
    '<tv><channel id="bbc"><display-name>BBC</display-name></channel><programme channel="unknown" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title></programme></tv>',
    '<tv><channel id="bbc"><display-name>BBC</display-name></channel><programme channel="bbc" start="20260628130000 +0000" stop="20260628120000 +0000"><title>News</title></programme></tv>',
  ])(
    'does not advertise native EPG without valid channel programmes',
    async (xml) => {
      vi.mocked(makeRequest).mockResolvedValueOnce(sourceResponse(xml));
      const manifest = await new XmltvAddon({
        sourceUrl: 'https://example.com/empty.xml',
        timeout: 1000,
      }).getManifest();
      expect(manifest.behaviorHints?.epgProvider).toBeUndefined();
    }
  );

  it('keeps an unavailable XMLTV manifest usable without claiming EPG', async () => {
    vi.mocked(makeRequest).mockRejectedValueOnce(new Error('offline'));
    const manifest = await new XmltvAddon({
      sourceUrl: 'https://example.com/offline.xml',
      timeout: 1000,
    }).getManifest();
    expect(manifest.resources).toHaveLength(2);
    expect(manifest.behaviorHints?.epgProvider).toBeUndefined();
  });

  it('reuses the parsed M3U for guide discovery and channel catalogs', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '#EXTM3U url-tvg="https://example.com/guide.xml"\n#EXTINF:-1,BBC\nhttps://example.com/live'
      )
    );
    const addon = new M3uAddon({
      sourceUrl: 'https://example.com/list.m3u',
      timeout: 1000,
    });
    const urls = await addon.getEpgUrls();
    urls.length = 0;
    expect(await addon.getEpgUrls()).toEqual(['https://example.com/guide.xml']);
    expect(await addon.getCatalog()).toHaveLength(1);
    expect(makeRequest).toHaveBeenCalledTimes(1);
    expect(
      (await addon.getManifest()).behaviorHints?.epgProvider
    ).toBeUndefined();
  });
  it('honors the administrator source size limit for downloads and gzip expansion', async () => {
    const { fetchSourceText } = await import('./live-tv/shared.js');
    const config = {
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
      maxBytes: 100,
      timeShiftMinutes: 0,
    };
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse('x'.repeat(101))
    );
    await expect(fetchSourceText(config)).rejects.toThrow(
      'LIVE_TV_SOURCE_MAX_BYTES'
    );
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(Uint8Array.from(gzipSync('x'.repeat(101))))
    );
    await expect(fetchSourceText(config)).rejects.toThrow(
      'LIVE_TV_SOURCE_MAX_BYTES'
    );
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse('x'.repeat(101))
    );
    expect(await fetchSourceText({ ...config, maxBytes: 200 })).toHaveLength(
      101
    );
  });
  it('explains transport failures without exposing the full source URL', async () => {
    const { fetchSourceText } = await import('./live-tv/shared.js');
    const config = {
      sourceUrl: 'https://example.com/private/guide.xml?token=secret',
      timeout: 1000,
      timeShiftMinutes: 0,
    };
    const failure = (cause: unknown) =>
      Object.assign(new TypeError('fetch failed'), { cause });
    vi.mocked(makeRequest)
      .mockRejectedValueOnce(
        failure(Object.assign(new Error('lookup'), { code: 'ENOTFOUND' }))
      )
      .mockRejectedValueOnce(
        failure(
          Object.assign(new Error('certificate'), {
            code: 'CERT_HAS_EXPIRED',
          })
        )
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('timed out'), { name: 'TimeoutError' })
      );
    const dnsError = await fetchSourceText(config).catch((error) => error);
    expect(dnsError).toBeInstanceOf(Error);
    expect((dnsError as Error).message).toContain('DNS resolution failed');
    expect((dnsError as Error).message).not.toContain('/private/guide.xml');
    await expect(fetchSourceText(config)).rejects.toThrow(
      'TLS verification failed'
    );
    await expect(fetchSourceText(config)).rejects.toThrow('Request timed out');
  });
  it('prunes all expired sources and bounds retained input bytes', async () => {
    const { trimSourceCache } = await import('./live-tv/shared.js');
    const entries = new Map([
      ['expired', { expiresAt: 100, sourceBytes: 50 * 1024 * 1024 }],
      ['oldest', { expiresAt: 200, sourceBytes: 50 * 1024 * 1024 }],
      ['current', { expiresAt: 200, sourceBytes: 50 * 1024 * 1024 }],
      ['latest', { expiresAt: 200, sourceBytes: 50 * 1024 * 1024 }],
    ]);
    trimSourceCache(entries, 100);
    expect([...entries.keys()]).toEqual(['current', 'latest']);
  });

  it('keeps the existing eight-entry cache cap for small sources', async () => {
    const { trimSourceCache } = await import('./live-tv/shared.js');
    const entries = new Map(
      Array.from({ length: 10 }, (_, index) => [
        String(index),
        { expiresAt: 200, sourceBytes: 1 },
      ])
    );
    trimSourceCache(entries, 100);
    expect(entries.size).toBe(8);
    expect(entries.has('0')).toBe(false);
    expect(entries.has('9')).toBe(true);
  });
  it('yields to other requests while parsing large XMLTV documents', async () => {
    const xml =
      '<tv>' +
      Array.from(
        { length: 2000 },
        (_, index) =>
          `<channel id="${index}"><display-name>Channel ${index}</display-name></channel>`
      ).join('') +
      '</tv>';
    let heartbeat = false;
    const pending = parseXmltvData(xml);
    setImmediate(() => {
      heartbeat = true;
    });
    const data = await pending;
    expect(data.channels).toHaveLength(2000);
    expect(heartbeat).toBe(true);
  });
  it('parses catalog extras including optional genre', () => {
    expect(parseCatalogExtras('skip=50/genre=VARIEDADES')).toMatchObject({
      skip: 50,
      genre: 'VARIEDADES',
    });
    expect(
      parseCatalogExtras('skip=0&date=2026-06-28&genre=News')
    ).toMatchObject({
      skip: 0,
      date: '2026-06-28',
      genre: 'News',
    });
  });

  it('cleans channel group labels', () => {
    expect(normalizeChannelGroup('VARIEDADES')).toBe('Variedades');
    expect(normalizeChannelGroup('ESPORTES FHD')).toBe('Esportes');
    expect(normalizeChannelGroup('CANAIS | FILMES HD')).toBe('Filmes');
    expect(normalizeChannelGroup('CANAIS HD')).toBeUndefined();
    expect(normalizeChannelGroup('News, UK')).toBe('News Uk');
  });

  it('shifts EPG program times by configured minutes', () => {
    expect(
      applyEpgTimeShift(
        '2026-06-28T12:00:00.000Z',
        '2026-06-28T13:00:00.000Z',
        30
      )
    ).toEqual({
      startTime: '2026-06-28T12:30:00.000Z',
      endTime: '2026-06-28T13:30:00.000Z',
    });
  });

  it('combines explicit guide fallbacks without clipping preferred programmes', () => {
    const programme = (id: string, start: string, end: string) => ({
      id,
      title: id,
      startTime: start,
      endTime: end,
    });
    const preferred = [
      programme('p1', '2026-10-21T10:00:00Z', '2026-10-21T11:00:00Z'),
      programme('p2', '2026-10-21T12:00:00Z', '2026-10-21T13:00:00Z'),
    ];
    const backup = [
      programme('b1', '2026-10-21T10:30:00Z', '2026-10-21T11:30:00Z'),
      programme('b2', '2026-10-21T11:00:00Z', '2026-10-21T12:00:00Z'),
      programme('b3', '2026-10-21T13:00:00Z', '2026-10-21T14:00:00Z'),
    ];
    expect(combineChannelSchedules([[], backup], 'strict')).toEqual([]);
    expect(combineChannelSchedules([[], backup], 'fallback')).toEqual(backup);
    expect(combineChannelSchedules([preferred, backup], 'strict')).toEqual(
      preferred
    );
    expect(combineChannelSchedules([preferred, backup], 'fallback')).toEqual(
      preferred
    );
    expect(combineChannelSchedules([preferred, backup], 'merge')).toEqual([
      preferred[0],
      backup[1],
      preferred[1],
      backup[2],
    ]);
    expect(
      combineChannelSchedules(
        [
          [programme('late', '2026-10-21T12:00:00Z', '2026-10-21T13:00:00Z')],
          [
            programme('invalid', 'not-a-date', '2026-10-21T10:00:00Z'),
            programme('early', '2026-10-21T08:00:00Z', '2026-10-21T09:00:00Z'),
          ],
        ],
        'merge'
      ).map((video) => video.id)
    ).toEqual(['early', 'late']);
  });

  it('fills missing content rating icons from age-rating-kit', () => {
    expect(toContentRatings([{ value: '12', system: 'ClassInd' }])).toEqual([
      {
        value: '12',
        system: 'ClassInd',
        icon: 'https://cdn.jsdelivr.net/gh/mrcanelas/age-rating-kit@latest/icons/classind/12.svg',
      },
    ]);
    expect(toContentRatings([{ value: 'PG-13', system: 'MPAA' }])).toEqual([
      {
        value: 'PG-13',
        system: 'MPAA',
        icon: 'https://cdn.jsdelivr.net/gh/mrcanelas/age-rating-kit@latest/icons/mpa/pg-13.svg',
      },
    ]);
    expect(
      toContentRatings([
        {
          value: 'L',
          system: 'ClassInd',
          icon: 'https://cdn.example/cover-l.png',
        },
      ])
    ).toEqual([
      {
        value: 'L',
        system: 'ClassInd',
        icon: 'https://cdn.example/cover-l.png',
      },
    ]);
    expect(toContentRatings([{ value: 12, system: 'ClassInd' }])).toEqual([
      {
        value: '12',
        system: 'ClassInd',
        icon: 'https://cdn.jsdelivr.net/gh/mrcanelas/age-rating-kit@latest/icons/classind/12.svg',
      },
    ]);
    expect(
      toContentRatings([{ value: { code: 12 }, system: 'ClassInd' }])
    ).toEqual([
      {
        value: '12',
        system: 'ClassInd',
        icon: 'https://cdn.jsdelivr.net/gh/mrcanelas/age-rating-kit@latest/icons/classind/12.svg',
      },
    ]);
    expect(toContentRatings([{ value: '0', system: 'TVP' }])).toEqual([
      {
        value: '0',
        system: 'TVP',
        icon: 'https://s.tvp.pl/files/portale-v4/tvp-pl/default/assets/images/elements/smile_green.svg',
      },
    ]);
    expect(toContentRatings([{ value: 'JM', system: 'TVP' }])).toEqual([
      {
        value: 'JM',
        system: 'TVP',
        icon: 'https://s.tvp.pl/files/portale-v4/tvp-pl/default/assets/images/elements/jm.svg',
      },
    ]);
    expect(toContentRatings([{ value: 'N', system: 'TVP' }])).toEqual([
      {
        value: 'N',
        system: 'TVP',
        icon: 'https://s.tvp.pl/files/portale-v4/tvp-pl/default/assets/images/elements/N.svg',
      },
    ]);
    expect(toContentRatings([{ value: 'AD', system: 'TVP' }])).toEqual([
      {
        value: 'AD',
        system: 'TVP',
        icon: 'https://s.tvp.pl/files/portale-v4/tvp-pl/default/assets/images/elements/AD.svg',
      },
    ]);
    expect(toContentRatings([{ value: '18', system: 'TVP' }])).toEqual([
      {
        value: '18',
        system: 'TVP',
        icon: 'https://s.tvp.pl/files/portale-v4/tvp-pl/default/assets/images/elements/adult.svg',
      },
    ]);
  });

  it('uses the same channel ID for XMLTV and M3U identifiers', async () => {
    const [channel] = await parseXmltv(
      '<tv><channel id="BBC.ONE"><display-name>BBC One</display-name></channel></tv>'
    );
    const [stream] = parseM3u(
      '#EXTM3U\n#EXTINF:-1 tvg-id="bbc.one" tvg-name="BBC One" group-title="News, UK",BBC One\nhttps://example.com/live.m3u8'
    );

    expect(channel.name).toBe('BBC One');
    expect(stream.group).toBe('News Uk');
    expect(encodeChannelId(channel.id)).toBe(encodeChannelId(stream.channelId));
  });

  it('parses tvg-chno and ignores invalid values', () => {
    const entries = parseM3u(`#EXTM3U
#EXTINF:-1 tvg-id="a" tvg-chno="12" tvg-name="A",A
https://example.com/a.m3u8
#EXTINF:-1 tvg-id="b" tvg-chno="-1" tvg-name="B",B
https://example.com/b.m3u8
#EXTINF:-1 tvg-id="c" tvg-chno="nope" tvg-name="C",C
https://example.com/c.m3u8
#EXTINF:-1 tvg-id="d" tvg-chno="3.5" tvg-name="D",D
https://example.com/d.m3u8`);
    expect(entries.map((entry) => entry.channelNumber)).toEqual([
      12,
      undefined,
      undefined,
      3.5,
    ]);
  });

  it('parses extra XMLTV display-names as aliases and indexes programs by tvg-id', async () => {
    const data = await parseXmltvData(`<tv>
      <channel id="rtp1">
        <display-name>RTP 1</display-name>
        <display-name>RTP1</display-name>
      </channel>
      <programme channel="RTP1" start="20260628120000 +0000" stop="20260628130000 +0000">
        <title>Jornal</title>
      </programme>
    </tv>`);
    expect(data.channels[0]).toMatchObject({
      id: 'rtp1',
      name: 'RTP 1',
      aliases: ['RTP1'],
    });
    expect(data.programsByChannelId.get('rtp1')?.[0]?.title).toBe('Jornal');
  });

  it.each([true, false])(
    'reads XMLTV .gz with compressed body: %s',
    async (compressed) => {
      const xml =
        '<tv><channel id="bbc.one"><display-name>BBC One</display-name></channel><programme channel="bbc.one" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title></programme></tv>';
      vi.mocked(makeRequest).mockResolvedValueOnce(
        sourceResponse(compressed ? Uint8Array.from(gzipSync(xml)) : xml)
      );
      const addon = new XmltvAddon({
        sourceUrl: 'https://example.com/guide.xml.gz',
        timeout: 1000,
      });
      expect(await addon.getCatalog()).toMatchObject([{ name: 'BBC One' }]);
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-28T12:00:00.000Z'));
      try {
        const meta = await addon.getMeta(encodeChannelId('bbc.one'));
        expect(meta.videos?.[0]?.title).toBe('News');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('returns XMLTV programs only from channel meta', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc.one"><display-name>BBC One</display-name></channel><programme channel="bbc.one" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title><sub-title>Evening</sub-title><desc>Latest news</desc><category>News</category><credits><actor>Jane Doe</actor><director>John Doe</director></credits><icon src="https://example.com/news.jpg" /><rating system="MPAA"><value>PG</value><icon src="https://example.com/pg.png" /></rating></programme></tv>'
      )
    );
    const addon = new XmltvAddon({
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
    });

    const manifest = await addon.getManifest();
    expect(manifest.behaviorHints?.epgProvider).toBe(true);
    expect(manifest.catalogs[0].extra).toEqual([
      { name: 'skip' },
      { name: 'date' },
    ]);
    expect(await addon.getCatalog()).toHaveLength(1);
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc.one"><display-name>BBC One</display-name></channel><programme channel="bbc.one" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title><sub-title>Evening</sub-title><desc>Latest news</desc><category>News</category><credits><actor>Jane Doe</actor><director>John Doe</director></credits><icon src="https://example.com/news.jpg" /><rating system="MPAA"><value>PG</value><icon src="https://example.com/pg.png" /></rating></programme></tv>'
      )
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-28T12:00:00.000Z'));
    const meta = await addon.getMeta(encodeChannelId('bbc.one'));
    vi.useRealTimers();
    expect(meta.videos?.[0]).toMatchObject({
      title: 'News',
      subtitle: 'Evening',
      overview: 'Latest news',
      thumbnail: 'https://example.com/news.jpg',
      startTime: '2026-06-28T12:00:00.000Z',
      endTime: '2026-06-28T13:00:00.000Z',
      released: '2026-06-28T12:00:00.000Z',
      releaseInfo: '2026',
      runtime: '60 min',
      genres: ['News'],
      cast: ['Jane Doe'],
      directors: ['John Doe'],
      ratings: [
        {
          value: 'PG',
          system: 'MPAA',
          icon: 'https://example.com/pg.png',
        },
      ],
    });
  });

  it('applies XMLTV time shift to program videos', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc.one"><display-name>BBC One</display-name></channel><programme channel="bbc.one" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title></programme></tv>'
      )
    );
    const addon = new XmltvAddon({
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
      timeShiftMinutes: -15,
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-28T12:00:00.000Z'));
    const meta = await addon.getMeta(encodeChannelId('bbc.one'));
    vi.useRealTimers();
    expect(meta.videos?.[0]?.startTime).toBe('2026-06-28T11:45:00.000Z');
    expect(meta.videos?.[0]?.endTime).toBe('2026-06-28T12:45:00.000Z');
  });

  it('uses an M3U as catalog and channel metadata without program videos', async () => {
    vi.mocked(makeRequest).mockResolvedValue(
      sourceResponse(
        '#EXTM3U\n#EXTINF:-1 tvg-name="BBC One" group-title="News",BBC One\nhttps://example.com/live.m3u8'
      )
    );
    const addon = new M3uAddon({
      sourceUrl: 'https://example.com/list.m3u',
      timeout: 1000,
    });
    const manifest = await addon.getManifest();
    expect(manifest.behaviorHints?.epgProvider).toBeUndefined();
    expect(manifest).toMatchObject({
      resources: [{ name: 'catalog' }, { name: 'meta' }, { name: 'stream' }],
    });
    expect(manifest.catalogs[0].extra).toEqual(
      expect.arrayContaining([
        { name: 'skip' },
        expect.objectContaining({ name: 'genre', isRequired: false }),
      ])
    );
    const [channel] = await addon.getCatalog();
    const meta = await addon.getMeta(channel.id);

    expect(channel.name).toBe('BBC One');
    expect(channel.genres).toEqual(['News']);
    expect(meta.name).toBe('BBC One');
    expect(meta.genres).toEqual(['News']);
    expect(meta.videos).toBeUndefined();
  });

  it('returns guide catalog with programs when date extra is present', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc.one"><display-name>BBC One</display-name></channel><programme channel="bbc.one" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title></programme></tv>'
      )
    );
    const addon = new XmltvAddon({
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
    });

    const response = await addon.getCatalogResponse(0, '2026-06-28');
    expect(response.metas).toBeUndefined();
    expect(response.metasDetailed).toHaveLength(1);
    expect(response.metasDetailed?.[0]).toMatchObject({
      name: 'BBC One',
      type: 'tv',
      behaviorHints: { hasScheduledVideos: true },
    });
    expect(response.metasDetailed?.[0]?.videos?.[0]).toMatchObject({
      title: 'News',
      released: '2026-06-28T12:00:00.000Z',
      startTime: '2026-06-28T12:00:00.000Z',
    });
  });

  it('paginates Live TV catalogs in groups of twenty-five channels', async () => {
    const playlist = [
      '#EXTM3U',
      ...Array.from({ length: 55 }, (_, index) => {
        const number = String(index + 1).padStart(2, '0');
        return `#EXTINF:-1 tvg-id="channel.${number}",Channel ${number}\nhttps://example.com/${number}.m3u8`;
      }),
    ].join('\n');
    vi.mocked(makeRequest).mockResolvedValue(sourceResponse(playlist));
    const addon = new M3uAddon({
      sourceUrl: 'https://example.com/large.m3u',
      timeout: 1000,
    });

    expect(await addon.getCatalog()).toHaveLength(25);
    expect(await addon.getCatalog(25)).toHaveLength(25);
    expect(await addon.getCatalog(50)).toHaveLength(5);
  });

  it('falls back program released to startTime when XMLTV date is missing', async () => {
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(
        '<tv><channel id="bbc.one"><display-name>BBC One</display-name></channel><programme channel="bbc.one" start="20260628120000 +0000" stop="20260628130000 +0000"><title>News</title></programme></tv>'
      )
    );
    const addon = new XmltvAddon({
      sourceUrl: 'https://example.com/guide.xml',
      timeout: 1000,
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-28T12:00:00.000Z'));
    const meta = await addon.getMeta(encodeChannelId('bbc.one'));
    vi.useRealTimers();
    expect(meta.videos?.[0]?.released).toBe('2026-06-28T12:00:00.000Z');
  });

  it('shares concurrent M3U loads and isolates returned catalog pages', async () => {
    vi.mocked(makeRequest).mockResolvedValue(
      sourceResponse(
        '#EXTM3U\n#EXTINF:-1 tvg-id="bbc" group-title="News",BBC One\nhttps://example.com/bbc.m3u8'
      )
    );
    const config = {
      sourceUrl: 'https://example.com/shared.m3u',
      timeout: 1000,
    };
    const [first, second] = await Promise.all([
      new M3uAddon(config).getCatalog(),
      new M3uAddon(config).getCatalog(),
    ]);
    expect(makeRequest).toHaveBeenCalledTimes(1);
    first[0].name = 'Edited';
    first[0].genres!.push('Changed');
    expect(second[0]).toMatchObject({ name: 'BBC One', genres: ['News'] });
    expect(await new M3uAddon(config).getCatalog(0, 'NEWS HD')).toEqual(second);
    expect(makeRequest).toHaveBeenCalledTimes(1);
  });

  it('retains pending playlist metadata across a parser yield and a final line without newline', async () => {
    const { parseM3uAsync } = await import('./m3u-reader/parser.js');
    const playlist =
      '#EXTM3U\r\n' +
      '# comment\r\n'.repeat(2045) +
      '#EXTINF:-1 tvg-id="bbc",BBC\r\n#EXTVLCOPT:http-user-agent=Player\r\nhttps://example.com/live';
    expect(await parseM3uAsync(playlist)).toMatchObject([
      {
        channelId: 'bbc',
        headers: { 'User-Agent': 'Player' },
        url: 'https://example.com/live',
      },
    ]);
  });

  it('shares refreshes but never serves stale playback or extends the maximum age', async () => {
    const { requireFreshSource } = await import('./live-tv/shared.js');
    const sourceUrl = 'https://example.com/refresh.m3u';
    const addon = new M3uAddon({ sourceUrl, timeout: 1000 });
    vi.mocked(makeRequest)
      .mockResolvedValueOnce(
        sourceResponse(
          '#EXTM3U\n#EXTINF:-1 tvg-id="bbc",BBC One\nhttps://example.com/live'
        )
      )
      .mockRejectedValue(new Error('offline'));
    const catalog = await addon.getCatalog();
    clearM3uSourceCache(sourceUrl, true);
    await Promise.all([
      expect(addon.getCatalog()).resolves.toEqual(catalog),
      expect(addon.getStreams(catalog[0].id)).rejects.toThrow(),
    ]);
    expect(await addon.getCatalog()).toEqual(catalog);
    await expect(requireFreshSource(() => addon.getCatalog())).rejects.toThrow(
      /Could not fetch/
    );
    expect(await addon.getCatalog()).toEqual(catalog);
    expect(makeRequest).toHaveBeenCalledTimes(2);
    await expect(addon.getStreams(catalog[0].id)).rejects.toThrow();
    expect(makeRequest).toHaveBeenCalledTimes(3);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_800_001);
    try {
      await expect(addon.getCatalog()).rejects.toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a useful guide after a truncated refresh and accepts a valid empty replacement', async () => {
    const sourceUrl = 'https://example.com/guide.xml';
    const addon = new XmltvAddon({ sourceUrl, timeout: 1000 });
    vi.mocked(makeRequest)
      .mockResolvedValueOnce(
        sourceResponse(
          '<tv><channel id="a"><display-name>A</display-name></channel><programme channel="a" start="20990101120000 +0000" stop="20990101130000 +0000"><title>Test</title></programme></tv>'
        )
      )
      .mockResolvedValueOnce(sourceResponse('<tv><channel id="a">'))
      .mockResolvedValueOnce(sourceResponse('<tv/>'));
    expect(await addon.getCatalog()).toHaveLength(1);
    clearXmltvSourceCache(sourceUrl, true);
    expect(await addon.getCatalog()).toHaveLength(1);
    clearXmltvSourceCache(sourceUrl, true);
    expect(await addon.getCatalog()).toHaveLength(0);
    expect(
      (await addon.getManifest()).behaviorHints?.epgProvider
    ).toBeUndefined();
  });

  it('drops previous metadata on authorization denial', async () => {
    const sourceUrl = 'https://example.com/private.m3u';
    const addon = new M3uAddon({ sourceUrl, timeout: 1000 });
    vi.mocked(makeRequest)
      .mockResolvedValueOnce(
        sourceResponse('#EXTM3U\n#EXTINF:-1,BBC\nhttps://example.com/live')
      )
      .mockResolvedValueOnce(new HttpResponse(null, { status: 403 }))
      .mockRejectedValueOnce(new Error('offline'));
    await addon.getCatalog();
    clearM3uSourceCache(sourceUrl, true);
    await expect(addon.getCatalog()).rejects.toThrow(/403/);
    await expect(addon.getCatalog()).rejects.toThrow(/Could not fetch/);
  });

  it('reloads an expired M3U source and retries failed downloads', async () => {
    const config = {
      sourceUrl: 'https://example.com/expire.m3u',
      timeout: 1000,
    };
    const addon = new M3uAddon(config);
    vi.mocked(makeRequest).mockRejectedValueOnce(new Error('offline'));
    await expect(addon.getCatalog()).rejects.toThrow(
      'Could not fetch source from example.com'
    );
    vi.mocked(makeRequest).mockImplementation(async () =>
      sourceResponse(
        '#EXTM3U\n#EXTINF:-1 tvg-id="bbc",BBC One\nhttps://example.com/bbc.m3u8'
      )
    );
    expect(await addon.getCatalog()).toHaveLength(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
    try {
      expect(await addon.getCatalog()).toHaveLength(1);
      expect(makeRequest).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the M3U catalog duplicate policy and all playback variants', async () => {
    vi.mocked(makeRequest).mockResolvedValue(
      sourceResponse(
        '#EXTM3U\n#EXTINF:-1 tvg-id="bbc" group-title="News",BBC One\nhttps://example.com/one.m3u8\n#EXTINF:-1 tvg-id="bbc" group-title="Sports",BBC Two\nhttps://example.com/two.m3u8'
      )
    );
    const addon = new M3uAddon({
      sourceUrl: 'https://example.com/variants.m3u',
      timeout: 1000,
    });
    const [channel] = await addon.getCatalog();
    expect(channel.name).toBe('BBC Two');
    expect(await addon.getCatalog(0, 'News')).toEqual([]);
    expect(await addon.getCatalog(0, 'Sports')).toHaveLength(1);
    expect((await addon.getMeta(channel.id)).name).toBe('BBC One');
    const streams = await addon.getStreams(channel.id);
    expect(streams.map((stream) => stream.url)).toEqual([
      'https://example.com/one.m3u8',
      'https://example.com/two.m3u8',
    ]);
  });
});

describe('channel mappings', () => {
  const userData = {
    channelMappings: [
      {
        id: 'channel-1',
        enabled: false,
        streams: [{ addonId: 'm3u-1', enabled: false }],
      },
    ],
  } as UserData;

  it('defaults unknown mappings to enabled and preserves explicit disables', () => {
    expect(getChannelMapping(userData, 'channel-1')?.enabled).toBe(false);
    expect(isChannelAddonEnabled(userData, 'channel-1', 'm3u-1')).toBe(false);
    expect(isChannelAddonEnabled(userData, 'channel-1', 'm3u-2')).toBe(true);
  });

  it('matches equivalent channels by tvg-id before comparing names', () => {
    expect(
      getChannelMatchConfidence(
        { id: 'xmltv:bbc', name: 'BBC One', tvgId: 'bbc.one' },
        { id: 'm3u:bbc-hd', name: 'BBC HD', tvgId: 'BBC.ONE' }
      )
    ).toBe(1);
    expect(
      getChannelMatchConfidence(
        { id: 'xmltv:bbc', name: 'BBC One', tvgId: 'bbc.one' },
        { id: 'm3u:cnn', name: 'CNN', tvgId: 'cnn' }
      )
    ).toBe(0);
    expect(
      getChannelMatchConfidence(
        { id: 'rtp1', name: 'RTP Internacional' },
        { id: 'other', name: 'CNN', tvgId: 'rtp1' }
      )
    ).toBe(1);
  });

  it('automatically matches only high-confidence channel metadata', () => {
    const confidence = getChannelMatchConfidence(
      { id: 'one', name: 'RTP 1', country: 'PT' },
      { id: 'two', name: 'RTP-1', country: 'PT' }
    );
    expect(confidence).toBe(0.93);
    expect(isHighConfidenceChannelMatch(confidence)).toBe(true);
    expect(
      isHighConfidenceChannelMatch(
        getChannelMatchConfidence(
          { id: 'vivo:globo', name: 'Globo', country: 'BR' },
          { id: 'mitv:globo', name: 'Rede Globo', country: 'BR' }
        )
      )
    ).toBe(true);
    expect(
      isHighConfidenceChannelMatch(
        getChannelMatchConfidence(
          { id: 'vivo:globosat', name: 'Globosat', country: 'BR' },
          { id: 'mitv:globosat', name: '+ Globosat', country: 'BR' }
        )
      )
    ).toBe(true);
    expect(
      isHighConfidenceChannelMatch(
        getChannelMatchConfidence(
          { id: 'vivo:globo', name: 'Globo', country: 'BR' },
          { id: 'mitv:globo-hd', name: 'Globo HD', country: 'BR' }
        )
      )
    ).toBe(true);
  });

  it('treats partial matches below 90% as suggestions', () => {
    const aliasConfidence = getChannelMatchConfidence(
      { id: 'one', name: 'News', aliases: ['World News'] },
      { id: 'two', name: 'World News' }
    );
    expect(aliasConfidence).toBe(0.88);
    expect(isChannelMappingSuggestion(aliasConfidence)).toBe(true);
    expect(isChannelMappingSuggestion(1)).toBe(false);
    expect(isChannelMappingSuggestion(0)).toBe(false);
  });

  it('matches channels when one side uses encoded HTML entities', () => {
    const confidence = getChannelMatchConfidence(
      { id: 'one', name: 'A&amp;E' },
      { id: 'two', name: 'A&E' }
    );
    expect(confidence).toBeGreaterThanOrEqual(0.9);
    expect(isHighConfidenceChannelMatch(confidence)).toBe(true);
  });

  it('matches streams with resolution and language suffixes to the base channel', () => {
    const channel = { id: 'amc', name: 'AMC' };
    for (const streamName of [
      'AMC 4K',
      'AMC FHD',
      'AMC HD',
      'AMC HD2',
      'AMC LEG FHD',
      'AMC LEG HD',
      'AMC LEG SD',
      'AMC SD',
      'Minha TV · AMC LEG FHD',
    ]) {
      const confidence = getChannelMatchConfidence(
        { id: 'stream', name: streamName },
        channel
      );
      expect(
        isHighConfidenceChannelMatch(confidence),
        `expected auto-match for ${streamName}`
      ).toBe(true);
    }
  });

  it('does not suggest unrelated channels for short names like A&E', () => {
    const channel = { id: 'a-and-e', name: 'A&E' };
    for (const streamName of [
      'Record TV Franca e Ribeirão Preto',
      'Record Tv Tv Vitória ESPIRITO SANTO',
      'NBA EXTRA',
      'Pestinha e Feroz',
      'A Vaca e o Frango',
    ]) {
      const confidence = getChannelMatchConfidence(
        { id: 'stream', name: streamName },
        channel
      );
      expect(confidence, `expected no match for ${streamName}`).toBe(0);
    }
    for (const streamName of ['A&E FHD', 'A&E HD', 'A&E SD']) {
      const confidence = getChannelMatchConfidence(
        { id: 'stream', name: streamName },
        channel
      );
      expect(isHighConfidenceChannelMatch(confidence)).toBe(true);
    }
  });

  it('matches streams with codec suffixes to the base channel', () => {
    const channel = { id: 'axn', name: 'AXN' };
    for (const streamName of [
      'AXN H265',
      'AXN H264',
      'AXN HEVC',
      'AXN x265',
      'Minha TV · AXN H265',
    ]) {
      const confidence = getChannelMatchConfidence(
        { id: 'stream', name: streamName },
        channel
      );
      expect(
        isHighConfidenceChannelMatch(confidence),
        `expected auto-match for ${streamName}`
      ).toBe(true);
    }
  });

  it('rejects oversized live TV source downloads', async () => {
    const { fetchSourceText } = await import('./live-tv/shared.js');
    vi.mocked(makeRequest).mockResolvedValueOnce({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length'
            ? String(60 * 1024 * 1024)
            : null,
      },
      text: async () => '',
    } as unknown as Awaited<ReturnType<typeof makeRequest>>);

    await expect(
      fetchSourceText({
        sourceUrl: 'https://example.com/huge.m3u',
        timeout: 1000,
        timeShiftMinutes: 0,
      })
    ).rejects.toThrow(/maximum size/);
  });

  it('bounds the decompressed size of gzip sources', async () => {
    const { fetchSourceText } = await import('./live-tv/shared.js');
    vi.mocked(makeRequest).mockResolvedValueOnce(
      sourceResponse(Uint8Array.from(gzipSync('x'.repeat(1000))))
    );
    await expect(
      fetchSourceText(
        {
          sourceUrl: 'https://example.com/guide.xml.gz',
          timeout: 1000,
          timeShiftMinutes: 0,
        },
        { maxBytes: 100 }
      )
    ).rejects.toThrow();
  });

  it('cancels oversized chunked downloads before reading the rest', async () => {
    const { fetchSourceText } = await import('./live-tv/shared.js');
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array(8));
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    vi.mocked(makeRequest).mockResolvedValueOnce(
      new Response(body) as unknown as Awaited<ReturnType<typeof makeRequest>>
    );
    await expect(
      fetchSourceText(
        {
          sourceUrl: 'https://example.test/list',
          timeout: 1000,
          timeShiftMinutes: 0,
        },
        { maxBytes: 10 }
      )
    ).rejects.toThrow('maximum size');
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBe(2);
  });

  it('decodes UTF-8 characters split across response chunks', async () => {
    const { fetchSourceText } = await import('./live-tv/shared.js');
    const bytes = new TextEncoder().encode('TV \u00e9');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, -1));
        controller.enqueue(bytes.slice(-1));
        controller.close();
      },
    });
    vi.mocked(makeRequest).mockResolvedValueOnce(
      new Response(body) as unknown as Awaited<ReturnType<typeof makeRequest>>
    );
    expect(
      await fetchSourceText({
        sourceUrl: 'https://example.test/list',
        timeout: 1000,
        timeShiftMinutes: 0,
      })
    ).toBe('TV \u00e9');
  });
});
