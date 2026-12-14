import { z } from 'zod';
import type { Manifest, Meta, MetaPreview } from '../../db/index.js';
import { TV_TYPE, ChannelNotFoundError } from '../../utils/constants.js';
import {
  bareChannelPreview,
  buildEpgCatalogResponse,
  applyEpgTimeShift,
  EPG_CACHE_HEADERS,
  EPG_GUIDE_CATALOG_EXTRAS,
  guideChannelMeta,
  LIVE_TV_CATALOG_PAGE_SIZE,
  shiftedProgramOverlapsUtcDay,
  programToVideo,
  resolveGuideDate,
  type CatalogHandlerResponse,
} from '../live-tv/epg.js';
import {
  CHANNEL_ID_PREFIX,
  decodeChannelId,
  encodeChannelId,
  fetchSourceText,
  LiveTvSourceConfig,
  LiveTvSourceConfigSchema,
  trimSourceCache,
} from '../live-tv/shared.js';
import {
  parseXmltvData,
  buildProgramsByChannelId,
  type XmltvData,
} from './parser.js';

const SOURCE_CACHE_TTL_MS = 300_000;

/**
 * Parsed guides are kept in this process only. A whole country guide is far
 * too large to round-trip through Redis on every catalog page (it can exceed
 * the store's value limit or the Redis timeout, which turns every page into a
 * full re-download and re-parse). The shared `Cache` is not used even with
 * `store: 'memory'` because its memory backend `structuredClone`s on every
 * get/set, which would deep-copy the whole guide per catalog page. The parsed
 * data is treated as read-only instead.
 */
const parsedSources = new Map<
  string,
  { data: XmltvData; expiresAt: number; sourceBytes: number }
>();
const inflightSources = new Map<string, Promise<XmltvData>>();

/** Drop parsed guides held by this process (used by tests). */
export function clearXmltvSourceCache(sourceUrl?: string) {
  if (sourceUrl) {
    for (const key of parsedSources.keys()) {
      if (key === sourceUrl || key.endsWith(`:${sourceUrl}`))
        parsedSources.delete(key);
    }
    return;
  }
  parsedSources.clear();
  inflightSources.clear();
}

export interface XmltvReaderOptions {
  /** Keep provider-specific normalization out of the generic reader cache. */
  cacheNamespace: string;
  transform: (data: XmltvData) => XmltvData;
}

export async function loadXmltv(
  config: LiveTvSourceConfig,
  options?: XmltvReaderOptions
): Promise<XmltvData> {
  trimSourceCache(parsedSources);
  const cacheKey = options
    ? `${options.cacheNamespace}:${config.sourceUrl}`
    : config.sourceUrl;
  const cached = parsedSources.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  if (cached) parsedSources.delete(cacheKey);

  // Concurrent catalog/meta requests for the same guide share one download.
  const pending = inflightSources.get(cacheKey);
  if (pending) return pending;

  const load = (async () => {
    const text = await fetchSourceText(config);
    const parsed = hydrateXmltvData(await parseXmltvData(text));
    const data = options ? options.transform(parsed) : parsed;
    parsedSources.set(cacheKey, {
      data,
      expiresAt: Date.now() + SOURCE_CACHE_TTL_MS,
      sourceBytes: Buffer.byteLength(text),
    });
    trimSourceCache(parsedSources);
    return data;
  })();
  inflightSources.set(cacheKey, load);
  try {
    return await load;
  } finally {
    inflightSources.delete(cacheKey);
  }
}

function hydrateXmltvData(data: XmltvData): XmltvData {
  if (data.programsByChannelId instanceof Map) {
    return data;
  }
  return {
    ...data,
    programsByChannelId: buildProgramsByChannelId(data.programs ?? []),
  };
}

function programsForChannel(data: XmltvData, channelId: string) {
  return data.programsByChannelId.get(channelId.trim().toLowerCase()) ?? [];
}

function mapProgramToVideo(
  encodedId: string,
  program: XmltvData['programs'][number],
  timeShiftMinutes: number
) {
  const { startTime, endTime } = applyEpgTimeShift(
    program.startTime,
    program.endTime,
    timeShiftMinutes
  );
  return {
    ...programToVideo({
      channelEncodedId: encodedId,
      title: program.title,
      subtitle: program.subtitle,
      description: program.description,
      thumbnail: program.thumbnail,
      background: program.background,
      startTime,
      endTime,
      airedYear: program.released?.slice(0, 4),
      categories: program.categories,
      cast: program.cast,
      directors: program.directors,
      ratings: program.ratings,
    }),
    productionYear: program.released
      ? Number(program.released.slice(0, 4))
      : undefined,
    season: program.season,
    episode: program.episode,
    tmdbId: program.tmdbId,
    imdbId: program.imdbId,
    mediaType: program.mediaType,
  };
}

export class XmltvAddon {
  private readonly config: LiveTvSourceConfig;

  constructor(
    config: z.input<typeof LiveTvSourceConfigSchema>,
    private readonly readerOptions?: XmltvReaderOptions
  ) {
    this.config = LiveTvSourceConfigSchema.parse(config);
  }

  async getManifest(): Promise<Manifest> {
    let epgProvider = false;
    try {
      const data = await loadXmltv(this.config, this.readerOptions);
      epgProvider = data.channels.some(
        (channel) => programsForChannel(data, channel.id).length > 0
      );
    } catch {
      // Configured URLs alone do not prove the presence of a usable guide.
    }
    return {
      id: 'org.aiolivetv.xmltv',
      name: 'XMLTV',
      version: '1.0.0',
      description: 'Live TV channel metadata from XMLTV',
      types: [TV_TYPE],
      resources: [
        {
          name: 'catalog',
          types: [TV_TYPE],
          idPrefixes: [CHANNEL_ID_PREFIX],
        },
        {
          name: 'meta',
          types: [TV_TYPE],
          idPrefixes: [CHANNEL_ID_PREFIX],
        },
      ],
      catalogs: [
        {
          id: 'aiolivetv-channels',
          type: TV_TYPE,
          name: 'Channels',
          extra: [...EPG_GUIDE_CATALOG_EXTRAS],
        },
      ],
      ...(epgProvider ? { behaviorHints: { epgProvider: true } } : {}),
    };
  }

  async getCatalog(skip = 0): Promise<MetaPreview[]> {
    return (await loadXmltv(this.config, this.readerOptions)).channels
      .slice(skip, skip + LIVE_TV_CATALOG_PAGE_SIZE)
      .map((channel) =>
        bareChannelPreview({
          id: encodeChannelId(channel.id),
          name: channel.name,
          poster: channel.logo,
          tvgId: channel.id,
          aliases: channel.aliases,
          language: channel.language,
        })
      );
  }

  async getCatalogGuide(skip = 0, date?: string): Promise<Meta[]> {
    const guideDate = resolveGuideDate(date);
    const data = await loadXmltv(this.config, this.readerOptions);
    const { timeShiftMinutes } = this.config;
    return data.channels
      .slice(skip, skip + LIVE_TV_CATALOG_PAGE_SIZE)
      .map((channel) => {
        const encodedId = encodeChannelId(channel.id);
        const videos = programsForChannel(data, channel.id)
          .filter((program) =>
            shiftedProgramOverlapsUtcDay(program, guideDate, timeShiftMinutes)
          )
          .map((program) =>
            mapProgramToVideo(encodedId, program, timeShiftMinutes)
          );
        return guideChannelMeta(
          {
            id: encodedId,
            name: channel.name,
            logo: channel.logo,
            language: channel.language,
            tvgId: channel.id,
            aliases: channel.aliases,
          },
          videos
        );
      });
  }

  async getCatalogResponse(
    skip = 0,
    date?: string
  ): Promise<CatalogHandlerResponse> {
    return buildEpgCatalogResponse(
      (pageSkip) => this.getCatalog(pageSkip),
      (pageSkip, guideDate) => this.getCatalogGuide(pageSkip, guideDate),
      skip,
      date
    );
  }

  async getMeta(id: string): Promise<Meta> {
    const channelId = decodeChannelId(id);
    const data = await loadXmltv(this.config, this.readerOptions);
    const channel = data.channels.find(
      (item) => item.id.trim().toLowerCase() === channelId
    );
    if (!channel) throw new ChannelNotFoundError();
    const encodedId = encodeChannelId(channel.id);
    const guideDate = resolveGuideDate();
    const { timeShiftMinutes } = this.config;
    return {
      id: encodedId,
      type: TV_TYPE,
      name: channel.name,
      poster: channel.logo,
      logo: channel.logo,
      posterShape: 'square',
      behaviorHints: { hasScheduledVideos: true },
      videos: programsForChannel(data, channel.id)
        .filter((program) =>
          shiftedProgramOverlapsUtcDay(program, guideDate, timeShiftMinutes)
        )
        .map((program) =>
          mapProgramToVideo(encodedId, program, timeShiftMinutes)
        ),
    };
  }
}
