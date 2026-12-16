import pLimit from 'p-limit';
import type { ContentRating, Meta, MetaPreview } from '../../db/index.js';
import { TV_TYPE } from '../../utils/constants.js';
import { normalizeChannelGroup } from '../../utils/channelName.js';
import { getContentRatingIconUrl } from './content-rating-icon.js';
import { programRuntime } from './shared.js';

export const LIVE_TV_CATALOG_PAGE_SIZE = 25;
export const EPG_FETCH_CONCURRENCY = 4;

/** Priority is explicit: lower-priority programmes may only fill whole gaps. */
export function combineChannelSchedules<T extends Record<string, unknown>>(
  schedules: Array<T[] | null | undefined>,
  mode: 'strict' | 'fallback' | 'merge' = 'strict'
): T[] {
  const time = (value: unknown) =>
    typeof value === 'string' ? Date.parse(value) : NaN;
  if (mode === 'strict') return schedules[0] ?? [];
  const valid = schedules.map((videos) =>
    (videos ?? [])
      .filter((video) => {
        const start = time(video.startTime);
        const end = time(video.endTime);
        return Number.isFinite(start) && Number.isFinite(end) && end > start;
      })
      .sort((a, b) => time(a.startTime) - time(b.startTime))
  );
  if (mode === 'fallback') return valid.find((videos) => videos.length) ?? [];
  const result: T[] = [];
  for (const videos of valid) {
    for (const video of videos) {
      const start = time(video.startTime);
      const end = time(video.endTime);
      if (
        !result.some(
          (existing) =>
            start < time(existing.endTime) && end > time(existing.startTime)
        )
      )
        result.push(video);
    }
  }
  return result.sort((a, b) => time(a.startTime) - time(b.startTime));
}

export async function mapWithEpgConcurrency<T, R>(
  items: readonly T[],
  mapper: (item: T) => Promise<R>,
  fallback: R
): Promise<R[]> {
  const limit = pLimit(EPG_FETCH_CONCURRENCY);
  return Promise.all(
    items.map((item) =>
      limit(async () => {
        try {
          return await mapper(item);
        } catch {
          return fallback;
        }
      })
    )
  );
}

export interface CatalogExtras {
  skip: number;
  date?: string;
  genre?: string;
}

export interface CatalogHandlerResponse {
  metas?: MetaPreview[];
  metasDetailed?: Meta[];
  cacheMaxAge?: number;
  staleRevalidate?: number;
  staleError?: number;
}

export interface EpgProgramVideoInput {
  channelEncodedId: string;
  title: string;
  subtitle?: string;
  description?: string;
  thumbnail?: string;
  background?: string;
  season?: number;
  episode?: number;
  startTime: string;
  endTime: string;
  airedYear?: string;
  categories?: string[];
  cast?: string[];
  directors?: string[];
  ratings?: ContentRating[];
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (value && typeof value === 'object' && 'code' in value) {
    return asTrimmedString((value as { code?: unknown }).code);
  }
  return undefined;
}

export function toContentRatings(
  ratings?: Array<{ value?: unknown; system?: unknown; icon?: unknown }>
): ContentRating[] | undefined {
  const normalized = (ratings ?? [])
    .map((rating) => {
      const value = asTrimmedString(rating.value);
      if (!value) return undefined;
      const system = asTrimmedString(rating.system);
      const icon =
        asTrimmedString(rating.icon) || getContentRatingIconUrl(system, value);
      return {
        value,
        ...(system ? { system } : {}),
        ...(icon ? { icon } : {}),
      };
    })
    .filter((rating): rating is ContentRating => Boolean(rating));
  return normalized.length ? normalized : undefined;
}

export function parseCatalogExtras(extras?: string): CatalogExtras {
  const params = new URLSearchParams(
    extras?.replace(/^\//, '').replace(/\//g, '&') ?? ''
  );
  return {
    skip: Math.max(0, Number.parseInt(params.get('skip') ?? '0', 10) || 0),
    date: params.get('date') ?? undefined,
    genre: params.get('genre') ?? undefined,
  };
}

export function channelGenres(group?: string): string[] | undefined {
  const normalized = normalizeChannelGroup(group);
  return normalized ? [normalized] : undefined;
}

export function uniqueChannelGroups(
  groups: Array<string | undefined>
): string[] {
  return [
    ...new Set(
      groups
        .map((group) => normalizeChannelGroup(group))
        .filter((group): group is string => Boolean(group))
    ),
  ].sort((left, right) => left.localeCompare(right, 'pt-BR'));
}

export function matchesCatalogGenre(
  group: string | undefined,
  genre?: string
): boolean {
  if (!genre) return true;
  return normalizeChannelGroup(group) === normalizeChannelGroup(genre);
}

export function itemMatchesCatalogGenre(
  item: { genres?: string[] | null },
  genre?: string
): boolean {
  if (!genre || genre === 'None') return true;
  const wanted = normalizeChannelGroup(genre);
  return (
    Boolean(wanted) &&
    Array.isArray(item.genres) &&
    item.genres.some((value) => normalizeChannelGroup(value) === wanted)
  );
}

export function channelGenreCatalogExtra(
  groups: Array<string | undefined> = []
): {
  name: 'genre';
  isRequired: false;
  options?: string[];
} {
  const options = uniqueChannelGroups(groups);
  return options.length
    ? { name: 'genre', isRequired: false, options }
    : { name: 'genre', isRequired: false };
}

export function resolveGuideDate(date?: string): string {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  return new Date().toISOString().slice(0, 10);
}

export function utcDayBounds(date: string): { start: string; end: string } {
  return {
    start: `${date}T00:00:00.000Z`,
    end: `${date}T23:59:59.999Z`,
  };
}

export function utcDayUnixBounds(date: string): { start: number; end: number } {
  const startMs = Date.parse(`${date}T00:00:00.000Z`);
  const endMs = Date.parse(`${date}T23:59:59.999Z`);
  return {
    start: Math.floor(startMs / 1000),
    end: Math.floor((endMs + 1) / 1000),
  };
}

export function applyEpgTimeShift(
  startTime: string,
  endTime: string,
  shiftMinutes = 0
): { startTime: string; endTime: string } {
  if (!shiftMinutes) return { startTime, endTime };
  const deltaMs = shiftMinutes * 60_000;
  return {
    startTime: new Date(Date.parse(startTime) + deltaMs).toISOString(),
    endTime: new Date(Date.parse(endTime) + deltaMs).toISOString(),
  };
}

export function shiftedProgramOverlapsUtcDay(
  program: { startTime: string; endTime: string },
  date: string,
  shiftMinutes = 0
): boolean {
  const shifted = applyEpgTimeShift(
    program.startTime,
    program.endTime,
    shiftMinutes
  );
  return programOverlapsUtcDay(shifted, date);
}

export function programOverlapsUtcDay(
  program: { startTime: string; endTime: string },
  date: string
): boolean {
  const { start, end } = utcDayBounds(date);
  return program.endTime > start && program.startTime < end;
}

export function programToVideo(
  input: EpgProgramVideoInput
): NonNullable<Meta['videos']>[number] {
  return {
    id: `${input.channelEncodedId}:epg:${input.startTime}`,
    title: input.title,
    subtitle: input.subtitle,
    overview: input.description,
    thumbnail: input.thumbnail,
    background: input.background,
    season: input.season,
    episode: input.episode,
    genres: input.categories,
    cast: input.cast,
    directors: input.directors,
    ratings: toContentRatings(input.ratings),
    released: input.startTime,
    releaseInfo: input.airedYear ?? input.startTime.slice(0, 4),
    runtime: programRuntime(input.startTime, input.endTime),
    startTime: input.startTime,
    endTime: input.endTime,
  } as NonNullable<Meta['videos']>[number];
}

export function guideChannelMeta(
  channel: {
    id: string;
    name: string;
    logo?: string;
    language?: string;
    country?: string;
    tvgId?: string;
    aliases?: string[];
    genres?: string[];
  },
  videos: NonNullable<Meta['videos']>
): Meta {
  return {
    id: channel.id,
    type: TV_TYPE,
    name: channel.name,
    poster: channel.logo,
    logo: channel.logo,
    posterShape: 'landscape',
    language: channel.language,
    country: channel.country,
    tvgId: channel.tvgId,
    aliases: channel.aliases,
    genres: channel.genres,
    behaviorHints: { hasScheduledVideos: true },
    videos,
  };
}

export function bareChannelPreview(channel: {
  id: string;
  name: string;
  logo?: string;
  poster?: string;
  tvgId?: string;
  aliases?: string[];
  language?: string;
  country?: string;
  genres?: string[];
  channelNumber?: number;
}): MetaPreview {
  return {
    id: channel.id,
    type: TV_TYPE,
    name: channel.name,
    poster: channel.poster,
    posterShape: 'landscape',
    tvgId: channel.tvgId,
    aliases: channel.aliases,
    language: channel.language,
    country: channel.country,
    genres: channel.genres,
    ...(channel.channelNumber !== undefined
      ? { channelNumber: channel.channelNumber }
      : {}),
  };
}

export const EPG_CACHE_HEADERS = {
  cacheMaxAge: 300,
  staleRevalidate: 1800,
  staleError: 604800,
} as const;

export const EPG_GUIDE_CATALOG_EXTRAS = [
  { name: 'skip' },
  { name: 'date' },
] as const;

export async function buildEpgCatalogResponse(
  getBare: (skip: number) => Promise<MetaPreview[]>,
  getGuide: (skip: number, date: string) => Promise<Meta[]>,
  skip = 0,
  date?: string
): Promise<CatalogHandlerResponse> {
  if (date) {
    return {
      metasDetailed: await getGuide(skip, date),
      ...EPG_CACHE_HEADERS,
    };
  }
  return {
    metas: await getBare(skip),
    ...EPG_CACHE_HEADERS,
  };
}
