import { parseStringPromise } from 'xml2js';
import { compareChannelNames } from '../../utils/channelName.js';
import type { ContentRating } from '../../db/index.js';
import { decodeHtmlEntities } from '../../utils/text.js';
import { toContentRatings } from '../live-tv/epg.js';
import { programRuntime } from '../live-tv/shared.js';

export interface XmltvChannel {
  id: string;
  name: string;
  logo?: string;
  aliases?: string[];
  language?: string;
}

interface XmltvProgram {
  channelId: string;
  title: string;
  subtitle?: string;
  startTime: string;
  endTime: string;
  released?: string;
  runtime?: string;
  description?: string;
  thumbnail?: string;
  background?: string;
  categories?: string[];
  cast?: string[];
  directors?: string[];
  ratings?: ContentRating[];
  season?: number;
  episode?: number;
  tmdbId?: number;
  imdbId?: string;
  mediaType?: 'movie' | 'tv';
}

export interface XmltvData {
  channels: XmltvChannel[];
  programs: XmltvProgram[];
  programsByChannelId: Map<string, XmltvProgram[]>;
}

export function buildProgramsByChannelId(
  programs: XmltvProgram[]
): Map<string, XmltvProgram[]> {
  const byChannelId = new Map<string, XmltvProgram[]>();
  for (const program of programs) {
    const key = program.channelId.trim().toLowerCase();
    const list = byChannelId.get(key) ?? [];
    list.push(program);
    byChannelId.set(key, list);
  }
  for (const list of byChannelId.values()) {
    list.sort((a, b) => a.startTime.localeCompare(b.startTime));
  }
  return byChannelId;
}

function value(input: unknown): string | undefined {
  const raw =
    typeof input === 'string'
      ? input.trim() || undefined
      : input && typeof input === 'object' && '_' in input
        ? value((input as { _: unknown })._)
        : undefined;
  return raw ? decodeHtmlEntities(raw) : undefined;
}

function values(input: unknown): string[] {
  return (Array.isArray(input) ? input : input ? [input] : [])
    .map(value)
    .filter((entry): entry is string => Boolean(entry));
}

function programmeImage(
  images:
    | Array<{
        _?: string;
        $?: { type?: string; orient?: string; size?: string };
      }>
    | undefined,
  type: string,
  largest = false
): string | undefined {
  return (images ?? [])
    .filter(
      (image) =>
        image.$?.type === type && (type === 'poster' || image.$?.orient !== 'P')
    )
    .map((image) => ({ url: value(image), size: Number(image.$?.size) || 2 }))
    .filter((image) => image.url)
    .sort((a, b) => (largest ? b.size - a.size : a.size - b.size))[0]?.url;
}

function parseXmltvDate(input: unknown): string | undefined {
  const raw = value(input);
  const match = raw?.match(
    /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s+([+-])(\d{2})(\d{2}))?/
  );
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, sign, tzHour, tzMinute] =
    match;
  let timestamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
  if (sign) {
    const offset = (Number(tzHour) * 60 + Number(tzMinute)) * 60_000;
    timestamp += sign === '+' ? -offset : offset;
  }
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function parseProgramDate(input: unknown): string | undefined {
  const raw = value(input);
  if (!raw) return undefined;
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    const year = Number(compact[1]);
    const month = Number(compact[2]) - 1;
    const day = Number(compact[3]);
    const date = new Date(Date.UTC(year, month, day));
    return date.getUTCFullYear() === year &&
      date.getUTCMonth() === month &&
      date.getUTCDate() === day
      ? date.toISOString()
      : undefined;
  }
  const timestamp = Date.parse(raw);
  return Number.isNaN(timestamp)
    ? undefined
    : new Date(timestamp).toISOString();
}

function parseRatings(input: unknown): ContentRating[] | undefined {
  const entries = Array.isArray(input) ? input : input ? [input] : [];
  return toContentRatings(
    entries.map((entry) => {
      if (!entry || typeof entry !== 'object') {
        return { value: value(entry) };
      }
      const node = entry as {
        $?: { system?: string };
        value?: unknown;
        icon?: Array<{ $?: { src?: string } }>;
      };
      return {
        value: value(Array.isArray(node.value) ? node.value[0] : node.value),
        system: value(node.$?.system),
        icon: value(node.icon?.[0]?.$?.src),
      };
    })
  );
}

export async function parseXmltvData(xml: string): Promise<XmltvData> {
  const document = await parseStringPromise(xml, {
    async: true,
    chunkSize: 64 * 1024,
  });
  if (document?.tv === undefined) throw new Error('Invalid XMLTV document');
  const channels = Array.isArray(document?.tv?.channel)
    ? document.tv.channel
    : [];

  const parsedChannels = channels
    .map((channel: any): XmltvChannel | undefined => {
      const id = value(channel?.$?.id);
      const names: string[] = (channel?.['display-name'] ?? [])
        .map((entry: any) =>
          value(typeof entry === 'string' ? entry : entry?._)
        )
        .filter((entry: string | undefined): entry is string => Boolean(entry));
      const name = names[0];
      if (!id || !name) return undefined;
      return {
        id,
        name,
        logo: value(channel?.icon?.[0]?.$?.src),
        aliases: [...new Set(names.slice(1))],
        language: value(channel?.['display-name']?.[0]?.$?.lang),
      };
    })
    .filter((channel: XmltvChannel | undefined): channel is XmltvChannel =>
      Boolean(channel)
    )
    .sort((a: XmltvChannel, b: XmltvChannel) =>
      compareChannelNames(a.name, b.name)
    );

  const programs = (
    Array.isArray(document?.tv?.programme) ? document.tv.programme : []
  )
    .map((program: any): XmltvProgram | undefined => {
      const channelId = value(program?.$?.channel);
      const title = value(program?.title?.[0]?._ ?? program?.title?.[0]);
      const startTime = parseXmltvDate(program?.$?.start);
      const endTime = parseXmltvDate(program?.$?.stop);
      if (
        !channelId ||
        !title ||
        !startTime ||
        !endTime ||
        endTime <= startTime
      )
        return undefined;
      const episodeNumber = (program?.['episode-num'] ?? []).find(
        (entry: any) => entry?.$?.system === 'xmltv_ns'
      );
      const episodeParts = value(episodeNumber)?.match(
        /^(\d+)(?:\/\d+)?\.(\d+)(?:\/\d+)?\./
      );
      const onscreenEpisode = (program?.['episode-num'] ?? [])
        .filter(
          (entry: any) => !entry?.$?.system || entry.$.system === 'onscreen'
        )
        .map((entry: unknown) => value(entry)?.match(/^S(\d+)\s*E(\d+)$/i))
        .find(Boolean);
      const urls = values(program?.url);
      const tmdb = urls
        .map((url) =>
          url.match(
            /^https?:\/\/(?:www\.)?themoviedb\.org\/(movie|tv)\/(\d+)(?:[/?#-]|$)/i
          )
        )
        .find(Boolean);
      const imdb = urls
        .map((url) =>
          url.match(
            /^https?:\/\/(?:www\.)?imdb\.com\/title\/(tt\d+)(?:[/?#]|$)/i
          )
        )
        .find(Boolean);
      return {
        channelId,
        title,
        season: episodeParts
          ? Number(episodeParts[1]) + 1
          : onscreenEpisode
            ? Number(onscreenEpisode[1])
            : undefined,
        episode: episodeParts
          ? Number(episodeParts[2]) + 1
          : onscreenEpisode
            ? Number(onscreenEpisode[2])
            : undefined,
        tmdbId: tmdb ? Number(tmdb[2]) : undefined,
        imdbId: imdb?.[1],
        mediaType:
          tmdb?.[1] === 'movie'
            ? 'movie'
            : tmdb?.[1] === 'tv'
              ? 'tv'
              : undefined,
        subtitle: value(
          program?.['sub-title']?.[0]?._ ?? program?.['sub-title']?.[0]
        ),
        startTime,
        endTime,
        released: parseProgramDate(program?.date?.[0]),
        runtime: programRuntime(startTime, endTime),
        description: value(program?.desc?.[0]?._ ?? program?.desc?.[0]),
        thumbnail:
          value(program?.icon?.[0]?.$?.src) ||
          programmeImage(program?.image, 'still') ||
          programmeImage(program?.image, 'poster') ||
          programmeImage(program?.image, 'backdrop'),
        background: programmeImage(program?.image, 'backdrop', true),
        categories: values(program?.category),
        cast: values(program?.credits?.[0]?.actor),
        directors: values(program?.credits?.[0]?.director),
        ratings: parseRatings(program?.rating),
      };
    })
    .filter((program: XmltvProgram | undefined): program is XmltvProgram =>
      Boolean(program)
    );

  return {
    channels: parsedChannels,
    programs,
    programsByChannelId: buildProgramsByChannelId(programs),
  };
}

export async function parseXmltv(xml: string): Promise<XmltvChannel[]> {
  return (await parseXmltvData(xml)).channels;
}
