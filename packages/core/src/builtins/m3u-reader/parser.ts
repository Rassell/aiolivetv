import { decodeHtmlEntities } from '../../utils/text.js';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import {
  normalizeChannelGroup,
  readChannelNumber,
} from '../../utils/channelName.js';

export interface M3uEntry {
  channelId: string;
  name: string;
  url: string;
  logo?: string;
  group?: string;
  country?: string;
  language?: string;
  /** Parsed from `tvg-chno` when present and valid. */
  channelNumber?: number;
  headers?: Record<string, string>;
}

/** Only playlist-level headers advertise guides; stream attributes do not. */
export function parseM3uEpgUrls(playlist: string): string[] {
  const urls = new Set<string>();
  const header = playlist.match(/^[^\S\r\n]*#EXTM3U(?=\s|$)[^\r\n]*/im)?.[0];
  if (!header) return [];
  for (const match of header.matchAll(
    /(?:^|\s)(?:x-tvg-url|url-tvg|tvg-url)\s*=\s*("[^"]*"|'[^']*'|[^\s]+)/gi
  )) {
    const value = decodeHtmlEntities(match[1].replace(/^["']|["']$/g, ''));
    for (const candidate of value.split(/[,\s]+/)) {
      try {
        const url = new URL(candidate);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          urls.add(url.href);
        }
      } catch {
        // A broken guide address must not prevent importing the playlist.
      }
    }
  }
  return [...urls];
}

function splitExtinf(line: string): [string, string] {
  let quote = '';
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (
      (character === '"' || character === "'") &&
      (!quote || quote === character)
    ) {
      quote = quote ? '' : character;
    } else if (character === ',' && !quote) {
      return [line.slice(0, index), line.slice(index + 1).trim()];
    }
  }
  return [line, ''];
}

export function parseM3u(playlist: string): M3uEntry[] {
  const parser = parseBatches(playlist);
  let batch = parser.next();
  while (!batch.done) batch = parser.next();
  return batch.value;
}

export async function parseM3uAsync(playlist: string): Promise<M3uEntry[]> {
  const parser = parseBatches(playlist);
  let batch = parser.next();
  while (!batch.done) {
    await yieldToRequests();
    batch = parser.next();
  }
  return batch.value;
}

function* parseBatches(playlist: string): Generator<void, M3uEntry[]> {
  const entries: M3uEntry[] = [];
  let metadata: Record<string, string> | undefined;
  let displayName = '';

  let offset = 0;
  let lines = 0;
  while (offset < playlist.length) {
    if (++lines % 2048 === 0) yield;
    const end = playlist.indexOf('\n', offset);
    const line = playlist.slice(offset, end < 0 ? undefined : end).trim();
    offset = end < 0 ? playlist.length : end + 1;
    if (line.startsWith('#EXTINF:')) {
      const [attributes, name] = splitExtinf(line);
      metadata = {};
      displayName = name;
      for (const match of attributes.matchAll(
        /([\w-]+)=("[^"]*"|'[^']*'|[^\s]+)/g
      )) {
        metadata[match[1].toLowerCase()] = match[2].replace(/^["']|["']$/g, '');
      }
    } else if (metadata && line.startsWith('#EXTVLCOPT:')) {
      const match = line.match(
        /^#EXTVLCOPT:(http-(?:user-agent|referrer|origin))=(.*)$/i
      );
      if (match) metadata[match[1].toLowerCase()] = match[2];
    } else if (line && !line.startsWith('#') && metadata) {
      const name = decodeHtmlEntities(metadata['tvg-name'] || displayName);
      const channelId = metadata['tvg-id'] || name;
      if (name && channelId) {
        const headers: Record<string, string> = {};
        for (const [attribute, header] of [
          ['http-user-agent', 'User-Agent'],
          ['http-referrer', 'Referer'],
          ['http-origin', 'Origin'],
        ]) {
          const value = metadata[attribute]?.trim();
          if (value && !/[\r\n]/.test(value)) headers[header] = value;
        }
        const channelNumber = readChannelNumber(metadata['tvg-chno']);
        entries.push({
          channelId,
          name,
          url: line,
          logo: metadata['tvg-logo'],
          group: normalizeChannelGroup(metadata['group-title']),
          country: metadata['tvg-country'],
          language: metadata['tvg-language'],
          ...(channelNumber !== undefined ? { channelNumber } : {}),
          ...(Object.keys(headers).length ? { headers } : {}),
        });
      }
      metadata = undefined;
      displayName = '';
    }
  }

  return entries;
}
