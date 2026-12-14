import { z } from 'zod';
import { createLogger } from '../../logging/logger.js';
import type { StandardXtreamChannel } from '@iptv/xtream-api/standardized';
import type { StandardXtreamFullEPGListing } from '@iptv/xtream-api/standardized';
import type { Manifest, Meta, MetaPreview, Stream } from '../../db/index.js';
import {
  TV_TYPE,
  ChannelNotFoundError,
  APIError,
  ErrorCode,
} from '../../utils/constants.js';
import { Cache, getSimpleTextHash } from '../../utils/index.js';
import { normalizeChannelGroup } from '../../utils/channelName.js';
import { resolveNotWebReady } from '../../streams/web-readiness.js';
import {
  applyEpgTimeShift,
  bareChannelPreview,
  buildEpgCatalogResponse,
  channelGenreCatalogExtra,
  channelGenres,
  EPG_GUIDE_CATALOG_EXTRAS,
  EPG_FETCH_CONCURRENCY,
  guideChannelMeta,
  LIVE_TV_CATALOG_PAGE_SIZE,
  matchesCatalogGenre,
  mapWithEpgConcurrency,
  programToVideo,
  resolveGuideDate,
  shiftedProgramOverlapsUtcDay,
  type CatalogHandlerResponse,
} from '../live-tv/epg.js';
import {
  CHANNEL_ID_PREFIX,
  decodeChannelId,
  encodeChannelId,
} from '../live-tv/shared.js';
import {
  compileCategoryNameRegex,
  createXtreamClient,
  loadXtreamChannels,
  parseCategoryIds,
  streamExtension,
} from './client.js';
import { XtreamConfigSchema } from './config.js';

const CHANNELS_CACHE_TTL = 300;
const EPG_CACHE_TTL = 300;
type ChannelList = Awaited<ReturnType<typeof loadXtreamChannels>>;
const pendingChannels = new Map<string, Promise<ChannelList>>();
const logger = createLogger('xtream');

const channelsCache = Cache.getInstance<string, StandardXtreamChannel[]>(
  'xtream-channels'
);
const epgCache = Cache.getInstance<string, StandardXtreamFullEPGListing[]>(
  'xtream-epg'
);
const categoriesCache = Cache.getInstance<
  string,
  Array<{ id: string; name: string }>
>('xtream-categories');

function channelsCacheKey(config: z.infer<typeof XtreamConfigSchema>): string {
  const categoryIds = parseCategoryIds(config.categoryId);
  const categoryKey = categoryIds.length
    ? [...categoryIds].sort().join(',')
    : 'all';
  const regexKey = config.categoryNameRegex?.trim() ?? '';
  return getSimpleTextHash(
    JSON.stringify([
      config.url,
      config.username,
      config.password,
      config.preferredFormat,
      categoryKey,
      regexKey,
    ])
  );
}

function categoriesCacheKey(
  config: z.infer<typeof XtreamConfigSchema>
): string {
  return getSimpleTextHash(
    JSON.stringify([config.url, config.username, config.password])
  );
}

async function resolveCategoryIds(
  config: z.infer<typeof XtreamConfigSchema>
): Promise<string[] | undefined> {
  const ids = parseCategoryIds(config.categoryId);
  const nameRegex = compileCategoryNameRegex(config.categoryNameRegex);
  if (!ids.length && !nameRegex) return undefined;
  if (nameRegex) {
    let categories: Array<{ id: string; name: string }>;
    try {
      categories = await fetchCategories(config);
    } catch {
      throw new APIError(
        ErrorCode.INTERNAL_SERVER_ERROR,
        502,
        'Failed to list Xtream live categories while resolving category name regex'
      );
    }
    for (const category of categories) {
      if (nameRegex.test(category.name)) ids.push(category.id);
    }
  }
  return [...new Set(ids)];
}

async function loadChannels(
  config: z.infer<typeof XtreamConfigSchema>
): Promise<ChannelList> {
  const cacheKey = channelsCacheKey(config);
  const cached = await channelsCache.get(cacheKey);
  if (cached) return { channels: cached, failedCategories: 0 };
  const pending = pendingChannels.get(cacheKey);
  if (pending) return pending;
  const request = (async () => {
    const result = await loadXtreamChannels(
      config,
      await resolveCategoryIds(config)
    );
    const channels = sortedChannels(result.channels);
    if (result.failedCategories) {
      logger.warn(
        { failedCategories: result.failedCategories },
        'partial Xtream channel list'
      );
    } else {
      await channelsCache.set(cacheKey, channels, CHANNELS_CACHE_TTL);
    }
    return { ...result, channels };
  })();
  pendingChannels.set(cacheKey, request);
  try {
    return await request;
  } finally {
    pendingChannels.delete(cacheKey);
  }
}

async function fetchCategories(
  config: z.infer<typeof XtreamConfigSchema>
): Promise<Array<{ id: string; name: string }>> {
  const cacheKey = categoriesCacheKey(config);
  const cached = await categoriesCache.get(cacheKey);
  if (cached) return cached;

  const client = createXtreamClient(config);
  const raw = await client.getChannelCategories();
  if (!Array.isArray(raw))
    throw new APIError(
      ErrorCode.INTERNAL_SERVER_ERROR,
      502,
      'Xtream: invalid categories'
    );
  const categories = raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const id =
      'id' in item && item.id !== undefined && item.id !== null
        ? String(item.id)
        : '';
    const name =
      'name' in item && typeof item.name === 'string' ? item.name.trim() : '';
    return id && name ? [{ id, name }] : [];
  });
  await categoriesCache.set(cacheKey, categories, CHANNELS_CACHE_TTL);
  return categories;
}

async function loadCategoryNames(
  config: z.infer<typeof XtreamConfigSchema>
): Promise<Map<string, string>> {
  try {
    const categories = await fetchCategories(config);
    return new Map(categories.map((category) => [category.id, category.name]));
  } catch {
    return new Map();
  }
}

function channelGroup(
  channel: StandardXtreamChannel,
  categoryNames: Map<string, string>
): string | undefined {
  for (const categoryId of channel.categoryIds ?? []) {
    const name = categoryNames.get(String(categoryId));
    if (name) return normalizeChannelGroup(name);
  }
  return undefined;
}

function findChannel(
  { channels, failedCategories }: ChannelList,
  streamId: string
): StandardXtreamChannel {
  const channel = channels.find((channel) => channel.id === streamId);
  if (channel) return channel;
  if (failedCategories) {
    throw new APIError(
      ErrorCode.INTERNAL_SERVER_ERROR,
      502,
      'Xtream: incomplete channel list'
    );
  }
  throw new ChannelNotFoundError();
}

function channelTvgId(channel: StandardXtreamChannel): string {
  return channel.epgId || channel.id;
}

function sortedChannels(
  channels: StandardXtreamChannel[]
): StandardXtreamChannel[] {
  return [...channels].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  );
}

function listingToVideo(
  encodedId: string,
  listing: StandardXtreamFullEPGListing,
  timeShiftMinutes: number
) {
  const { startTime, endTime } = applyEpgTimeShift(
    listing.start.toISOString(),
    listing.end.toISOString(),
    timeShiftMinutes
  );
  return programToVideo({
    channelEncodedId: encodedId,
    title: listing.title,
    description: listing.description || undefined,
    startTime,
    endTime,
    airedYear: startTime.slice(0, 4),
  });
}

async function loadChannelEpg(
  config: z.infer<typeof XtreamConfigSchema>,
  streamId: string
): Promise<StandardXtreamFullEPGListing[]> {
  const cacheKey = `${channelsCacheKey(config)}:${streamId}`;
  const cached = await epgCache.get(cacheKey);
  if (cached) return cached;
  const client = createXtreamClient(config);
  const listings = await client.getFullEPG({ channelId: streamId });
  await epgCache.set(cacheKey, listings, EPG_CACHE_TTL);
  return listings;
}

async function videosForGuideDay(
  config: z.infer<typeof XtreamConfigSchema>,
  encodedId: string,
  streamId: string,
  guideDate: string
) {
  const listings = await loadChannelEpg(config, streamId);
  return listings
    .filter((listing) =>
      shiftedProgramOverlapsUtcDay(
        {
          startTime: listing.start.toISOString(),
          endTime: listing.end.toISOString(),
        },
        guideDate,
        config.timeShiftMinutes
      )
    )
    .map((listing) =>
      listingToVideo(encodedId, listing, config.timeShiftMinutes)
    );
}

async function mapStream(
  config: z.infer<typeof XtreamConfigSchema>,
  channel: StandardXtreamChannel
): Promise<Stream> {
  const client = createXtreamClient(config);
  const url =
    channel.url ??
    client.generateStreamUrl({
      type: 'channel',
      streamId: channel.id,
      extension: streamExtension(config.preferredFormat),
    });
  if (!url)
    throw new Error(`Unable to build stream URL for channel ${channel.id}`);
  const stream: Stream = {
    url,
    name: channel.name,
    description: channel.epgId || undefined,
  };
  const notWebReady = await resolveNotWebReady(stream, { probe: true });
  return notWebReady
    ? { ...stream, behaviorHints: { notWebReady: true } }
    : stream;
}

export class XtreamAddon {
  private readonly config: z.infer<typeof XtreamConfigSchema>;

  constructor(config: z.input<typeof XtreamConfigSchema>) {
    this.config = XtreamConfigSchema.parse(config);
  }

  async getManifest(): Promise<Manifest> {
    let groups: Array<string | undefined> = [];
    let epg = false;
    try {
      const [{ channels }, categoryNames] = await Promise.all([
        loadChannels(this.config),
        loadCategoryNames(this.config),
      ]);
      groups = channels.map((channel) => channelGroup(channel, categoryNames));
      const schedules = await mapWithEpgConcurrency(
        channels.slice(0, EPG_FETCH_CONCURRENCY),
        (channel) => loadChannelEpg(this.config, channel.id),
        []
      );
      epg = schedules.some((listings) =>
        listings.some((listing) =>
          Boolean(
            listing.title?.trim() &&
            listing.start instanceof Date &&
            listing.end instanceof Date &&
            Number.isFinite(listing.start.getTime()) &&
            listing.end.getTime() > listing.start.getTime()
          )
        )
      );
    } catch {
      groups = [];
    }
    return {
      id: 'org.aiolivetv.xtream',
      name: 'Xtream Codes',
      version: '1.0.0',
      description:
        'Live TV channels, EPG and streams from an Xtream Codes provider',
      types: [TV_TYPE],
      resources: [
        {
          name: 'catalog',
          types: [TV_TYPE],
          idPrefixes: [CHANNEL_ID_PREFIX],
        },
        { name: 'meta', types: [TV_TYPE], idPrefixes: [CHANNEL_ID_PREFIX] },
        { name: 'stream', types: [TV_TYPE], idPrefixes: [CHANNEL_ID_PREFIX] },
      ],
      catalogs: [
        {
          id: 'xtream-channels',
          type: TV_TYPE,
          name: 'Channels',
          extra: [
            ...EPG_GUIDE_CATALOG_EXTRAS,
            channelGenreCatalogExtra(groups),
          ],
        },
      ],
      ...(epg ? { behaviorHints: { epgProvider: true } } : {}),
    };
  }

  async getCatalog(
    skip = 0,
    genre?: string,
    limit = LIVE_TV_CATALOG_PAGE_SIZE,
    list = loadChannels(this.config)
  ): Promise<MetaPreview[]> {
    const [{ channels }, categoryNames] = await Promise.all([
      list,
      loadCategoryNames(this.config),
    ]);
    return channels
      .filter((channel) =>
        matchesCatalogGenre(channelGroup(channel, categoryNames), genre)
      )
      .slice(
        skip,
        skip +
          Math.max(
            1,
            Math.min(500, Math.trunc(limit) || LIVE_TV_CATALOG_PAGE_SIZE)
          )
      )
      .map((channel) =>
        bareChannelPreview({
          id: encodeChannelId(channel.id),
          name: channel.name,
          poster: channel.logo || undefined,
          tvgId: channelTvgId(channel),
          genres: channelGenres(channelGroup(channel, categoryNames)),
        })
      );
  }

  async getCatalogGuide(
    skip = 0,
    date?: string,
    genre?: string,
    list = loadChannels(this.config)
  ): Promise<Meta[]> {
    const guideDate = resolveGuideDate(date);
    const [{ channels }, categoryNames] = await Promise.all([
      list,
      loadCategoryNames(this.config),
    ]);
    const page = channels
      .filter((channel) =>
        matchesCatalogGenre(channelGroup(channel, categoryNames), genre)
      )
      .slice(skip, skip + LIVE_TV_CATALOG_PAGE_SIZE);
    const videos = await mapWithEpgConcurrency(
      page,
      (channel) =>
        videosForGuideDay(
          this.config,
          encodeChannelId(channel.id),
          channel.id,
          guideDate
        ),
      []
    );
    return page.map((channel, index) =>
      guideChannelMeta(
        {
          id: encodeChannelId(channel.id),
          name: channel.name,
          logo: channel.logo || undefined,
          genres: channelGenres(channelGroup(channel, categoryNames)),
        },
        videos[index]
      )
    );
  }

  async getCatalogResponse(
    skip = 0,
    date?: string,
    genre?: string,
    limit?: number
  ): Promise<CatalogHandlerResponse> {
    const list = loadChannels(this.config);
    const response = await buildEpgCatalogResponse(
      (pageSkip) => this.getCatalog(pageSkip, genre, limit, list),
      (pageSkip, guideDate) =>
        this.getCatalogGuide(pageSkip, guideDate, genre, list),
      skip,
      date
    );
    return (await list).failedCategories
      ? { ...response, cacheMaxAge: 0, staleRevalidate: 0, staleError: 0 }
      : response;
  }

  async getMeta(id: string): Promise<Meta> {
    const streamId = decodeChannelId(id);
    const [channels, categoryNames] = await Promise.all([
      loadChannels(this.config),
      loadCategoryNames(this.config),
    ]);
    const channel = findChannel(channels, streamId);
    const encodedId = encodeChannelId(channel.id);
    const guideDate = resolveGuideDate();
    const videos = await videosForGuideDay(
      this.config,
      encodedId,
      channel.id,
      guideDate
    ).catch(() => []);
    return {
      id: encodedId,
      type: TV_TYPE,
      name: channel.name,
      poster: channel.logo || undefined,
      posterShape: 'square',
      tvgId: channelTvgId(channel),
      genres: channelGenres(channelGroup(channel, categoryNames)),
      behaviorHints: { hasScheduledVideos: videos.length > 0 },
      videos: videos.length ? videos : undefined,
    };
  }

  async getStreams(id: string): Promise<Stream[]> {
    const streamId = decodeChannelId(id);
    const channel = findChannel(await loadChannels(this.config), streamId);
    return [await mapStream(this.config, channel)];
  }
}
