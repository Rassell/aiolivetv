import { z } from 'zod';
import type { Manifest, Meta, MetaPreview, Stream } from '../../db/index.js';
import { TV_TYPE, ChannelNotFoundError } from '../../utils/constants.js';
import { resolveNotWebReady } from '../../streams/web-readiness.js';
import {
  CHANNEL_ID_PREFIX,
  decodeChannelId,
  encodeChannelId,
  LiveTvSourceConfig,
  LiveTvSourceConfigSchema,
  LIVE_TV_CATALOG_PAGE_SIZE,
  parsedSourceCache,
} from '../live-tv/shared.js';
import {
  bareChannelPreview,
  channelGenreCatalogExtra,
  channelGenres,
} from '../live-tv/epg.js';
import { parseM3uAsync, parseM3uEpgUrls, type M3uEntry } from './parser.js';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { normalizeChannelGroup } from '../../utils/channelName.js';
import { compareChannelOrder } from '../../main/channelMappings.js';

type M3uData = {
  epgUrls: string[];
  catalog: MetaPreview[];
  catalogByGenre: Map<string | undefined, MetaPreview[]>;
  entriesByChannelId: Map<string, M3uEntry[]>;
  genreExtra: ReturnType<typeof channelGenreCatalogExtra>;
};
// Like XMLTV, keep parsed sources read-only in process; clone only returned pages.
const parsedSources = parsedSourceCache<M3uData>();
export const clearM3uSourceCache = parsedSources.clear;

async function prepareM3u(
  entries: M3uEntry[],
  epgUrls: string[]
): Promise<M3uData> {
  const entriesByChannelId = new Map<string, M3uEntry[]>();
  for (const entry of entries) {
    const key = entry.channelId.trim().toLowerCase();
    const group = entriesByChannelId.get(key) ?? [];
    group.push(entry);
    entriesByChannelId.set(key, group);
  }
  const catalog: MetaPreview[] = [];
  const channels = new Map<string, M3uEntry>();
  for (const entry of entries)
    channels.set(entry.channelId.toLowerCase(), entry);
  for (const entry of channels.values()) {
    if (catalog.length && catalog.length % 2048 === 0) await yieldToRequests();
    catalog.push(
      bareChannelPreview({
        id: encodeChannelId(entry.channelId),
        name: entry.name,
        poster: entry.logo,
        tvgId: entry.channelId,
        country: entry.country,
        language: entry.language,
        genres: channelGenres(entry.group),
        channelNumber: entry.channelNumber,
      })
    );
  }
  catalog.sort(compareChannelOrder);
  const catalogByGenre = new Map<string | undefined, MetaPreview[]>();
  for (const item of catalog) {
    const genre = item.genres?.[0];
    const group = catalogByGenre.get(genre) ?? [];
    group.push(item);
    catalogByGenre.set(genre, group);
  }
  return {
    epgUrls,
    catalog,
    catalogByGenre,
    entriesByChannelId,
    genreExtra: channelGenreCatalogExtra(entries.map((entry) => entry.group)),
  };
}

export async function loadM3u(
  config: LiveTvSourceConfig,
  metadataOnly = false
): Promise<M3uData> {
  return parsedSources.load(
    config,
    'm3u',
    async (text) => {
      const entries = await parseM3uAsync(text);
      if (
        !entries.length &&
        (!/^[^\S\r\n]*#EXTM3U(?:\s|$)/im.test(text) || /#EXTINF:/i.test(text))
      )
        throw new Error('Invalid or incomplete M3U playlist');
      return prepareM3u(entries, parseM3uEpgUrls(text));
    },
    metadataOnly ? (data) => data.catalog.length > 0 : undefined
  );
}

async function mapStream(entry: M3uEntry): Promise<Stream> {
  const stream: Stream = {
    url: entry.url,
    name: entry.name,
    description: entry.group,
    ...(entry.headers
      ? { behaviorHints: { proxyHeaders: { request: entry.headers } } }
      : {}),
  };
  const notWebReady = await resolveNotWebReady(stream, { probe: true });
  return notWebReady
    ? {
        ...stream,
        behaviorHints: { ...stream.behaviorHints, notWebReady: true },
      }
    : stream;
}

export class M3uAddon {
  private readonly config: LiveTvSourceConfig;

  constructor(config: z.input<typeof LiveTvSourceConfigSchema>) {
    this.config = LiveTvSourceConfigSchema.parse(config);
  }

  async getEpgUrls(): Promise<string[]> {
    return [...(await loadM3u(this.config)).epgUrls];
  }

  async getManifest(): Promise<Manifest> {
    let genreExtra = channelGenreCatalogExtra();
    try {
      genreExtra = structuredClone(
        (await loadM3u(this.config, true)).genreExtra
      );
    } catch {
      genreExtra = channelGenreCatalogExtra();
    }
    return {
      id: 'org.aiolivetv.m3u',
      name: 'M3U',
      version: '1.0.0',
      description: 'Live TV streams from M3U',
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
          id: 'aiolivetv-channels',
          type: TV_TYPE,
          name: 'Channels',
          extra: [{ name: 'skip' }, genreExtra],
        },
      ],
    };
  }

  async getCatalog(skip = 0, genre?: string): Promise<MetaPreview[]> {
    const data = await loadM3u(this.config, true);
    const catalog = genre
      ? (data.catalogByGenre.get(normalizeChannelGroup(genre)) ?? [])
      : data.catalog;
    return structuredClone(
      catalog.slice(skip, skip + LIVE_TV_CATALOG_PAGE_SIZE)
    );
  }

  async getMeta(id: string): Promise<Meta> {
    const channelId = decodeChannelId(id);
    const entry = (await loadM3u(this.config, true)).entriesByChannelId.get(
      channelId
    )?.[0];
    if (!entry)
      throw new ChannelNotFoundError('Channel not found in this playlist');
    return {
      id: id.split(':epg:', 1)[0],
      type: TV_TYPE,
      name: entry.name,
      poster: entry.logo,
      logo: entry.logo,
      posterShape: 'square',
      country: entry.country,
      language: entry.language,
      genres: entry.group ? [entry.group] : undefined,
      channelNumber: entry.channelNumber,
    };
  }

  async getStreams(id: string): Promise<Stream[]> {
    const channelId = decodeChannelId(id);
    const entries =
      (await loadM3u(this.config)).entriesByChannelId.get(channelId) ?? [];
    return Promise.all(entries.map((entry) => mapStream(entry)));
  }
}
