import type {
  ChannelInfo,
  ChannelSourceDiagnostic,
  ChannelsResponse,
  RemovedChannelInfo,
} from '@/lib/api';
import type { UserData } from '@aiolivetv/core';
import equal from 'fast-deep-equal';

type ChannelMapping = NonNullable<UserData['channelMappings']>[number];

export const sourceActions: Record<
  NonNullable<ChannelSourceDiagnostic['issue']>,
  string
> = {
  url: 'Invalid URL. Check the source address in Addons.',
  credentials:
    'Access denied. Check your credentials and subscription in Addons.',
  network:
    'Network policy blocked this source. Use an address reachable from this instance.',
  dns: 'DNS lookup failed. Check the hostname and the server’s DNS settings.',
  tls: 'TLS verification failed. Check the provider’s certificate and hostname.',
  timeout: 'Request timed out. Retry or choose a smaller regional list.',
  rate_limit: 'Provider rate limit reached. Wait before retrying.',
  format: 'Unsupported or incomplete data. Check the source format in Addons.',
  limit: 'Scan limit reached. Select fewer groups or a smaller playlist.',
  no_epg:
    'No usable schedule. Check programme dates and channel IDs in your guide.',
  unavailable: 'Source unavailable. Test again or check the provider’s status.',
};

// Construct a new report, never redact or serialize the draft or raw errors.
export function channelDiagnosticReport(response: ChannelsResponse) {
  const scan = response.scan;
  const version = (value?: string) =>
    value && /^v?\d+\.\d+\.\d+$/.test(value) ? value : undefined;
  const count = (n?: number) => (Number.isFinite(n) ? n : undefined);
  return JSON.stringify(
    {
      version: version(scan?.version),
      node: version(scan?.runtime),
      scanId:
        scan?.scanId &&
        /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(scan.scanId)
          ? scan.scanId
          : undefined,
      channels: response.channels.length,
      durationMs: count(scan?.durationMs),
      preparationMs: count(scan?.preparationMs),
      inventoryMs: count(scan?.inventoryMs),
      processingMs: count(scan?.processingMs),
      partial: !!(scan?.truncated || scan?.matchingTruncated),
      sources: response.sources.map((s, index) => ({
        source: index + 1,
        stage: s.stage === 'manifest' ? 'manifest' : 'catalog',
        issue:
          s.issue && Object.hasOwn(sourceActions, s.issue)
            ? s.issue
            : s.ok
              ? undefined
              : 'unavailable',
        ok: !!s.ok,
        cached: !!s.cached,
        truncated: !!s.truncated,
        epg: !!s.epgProvider,
        channels: count(s.channelCount),
        streams: count(s.streamCount),
        programmes: count(s.programCount),
        skipped: s.skippedCatalogs?.length ?? 0,
        durationMs: count(s.durationMs),
        manifestMs: count(s.manifestMs),
      })),
    },
    null,
    2
  );
}

export function compareChannelScans(
  previous: ChannelsResponse,
  next: ChannelsResponse
) {
  const before = new Map(
    previous.channels.map((channel) => [channel.id, channel])
  );
  const after = new Map(next.channels.map((channel) => [channel.id, channel]));
  const skippedInventory = (source: ChannelsResponse['sources'][number]) =>
    source.skippedCatalogs?.some(
      (catalog) => !catalog.endsWith(' (one-off events)')
    );
  const complete = (scan: ChannelsResponse, addonId: string) =>
    !scan.scan?.truncated &&
    scan.sources.some(
      (source) =>
        source.instanceId === addonId &&
        source.ok &&
        !source.truncated &&
        !skippedInventory(source)
    );
  const changed = next.channels.filter((channel) => {
    const old = before.get(channel.id);
    return (
      old &&
      complete(previous, old.canonicalAddonId) &&
      complete(next, channel.canonicalAddonId) &&
      !equal(
        [old.name, old.poster, old.sourceGroup, old.country, old.language],
        [
          channel.name,
          channel.poster,
          channel.sourceGroup,
          channel.country,
          channel.language,
        ]
      )
    );
  });
  return {
    added: next.channels.filter(
      (channel) =>
        !before.has(channel.id) && complete(previous, channel.canonicalAddonId)
    ),
    removed: previous.channels.filter(
      (channel) =>
        !after.has(channel.id) && complete(next, channel.canonicalAddonId)
    ),
    changed,
    incomplete: Boolean(
      next.scan?.truncated ||
      next.sources.some(
        (source) => !source.ok || source.truncated || skippedInventory(source)
      )
    ),
  };
}

export function matchesChannelFilters(
  channel: ChannelInfo,
  filters: { group: string; country: string; language: string }
) {
  return (
    (!filters.group || channel.group === filters.group) &&
    (!filters.country || channel.country === filters.country) &&
    (!filters.language || channel.language === filters.language)
  );
}

export function clearAutomaticChannelMappings(
  mappings: UserData['channelMappings']
): ChannelMapping[] {
  return (mappings ?? []).map((mapping) => ({
    ...mapping,
    rejectedStreams: undefined,
    streams: mapping.streams?.filter(
      (stream) =>
        isManualStreamMapping(stream) ||
        (stream.confidence ?? 0) === 0 ||
        // A catalog's own playback binding is not a match to another channel.
        (stream.addonId === mapping.canonicalAddonId &&
          stream.channelId === mapping.id)
    ),
  }));
}

export type ChannelMappingProjectionCache = WeakMap<
  ChannelInfo,
  { customized: boolean; mapping: ChannelMapping | undefined }
>;

export function buildVisibleChannelMappings(
  channels: ChannelInfo[],
  currentMappings: UserData['channelMappings'],
  customizedIds: ReadonlySet<string>,
  cache: ChannelMappingProjectionCache
): ChannelMapping[] {
  const byId = new Map((currentMappings ?? []).map((item) => [item.id, item]));
  const visibleIds = new Set(channels.map((channel) => channel.id));
  const result: ChannelMapping[] = [];
  for (const channel of channels) {
    const existing = byId.get(channel.id);
    const customized = Boolean(
      customizedIds.has(channel.id) ||
      existing?.name ||
      existing?.poster ||
      existing?.group ||
      (channel.group && channel.group !== channel.sourceGroup)
    );
    let projection = cache.get(channel);
    if (!projection || projection.customized !== customized) {
      const streams = channel.mappings
        .filter((mapping) => !isChannelSuggestion(mapping.confidence))
        .map((mapping) => ({
          addonId: mapping.addonId,
          channelId: mapping.channelId,
          confidence: mapping.confidence,
          enabled: mapping.enabled,
          ...(mapping.url
            ? persistableManualStreamFields({ ...mapping, url: mapping.url })
            : {}),
        }));
      const rejectedStreams = channel.rejectedStreams?.length
        ? channel.rejectedStreams
        : undefined;
      projection = {
        customized,
        mapping:
          channel.enabled &&
          streams.length === 0 &&
          !rejectedStreams &&
          !channel.epgSource &&
          !customized
            ? undefined
            : {
                id: channel.id,
                canonicalAddonId: channel.canonicalAddonId,
                ...(channel.epgSource ? { epgSource: channel.epgSource } : {}),
                ...(channel.epgSource && channel.epgMode
                  ? {
                      epgMode: channel.epgMode,
                      epgFallbackSources: channel.epgFallbackSources,
                    }
                  : {}),
                enabled: channel.enabled,
                ...(customized
                  ? {
                      name: channel.name,
                      ...(channel.poster ? { poster: channel.poster } : {}),
                      ...(channel.group && channel.group !== channel.sourceGroup
                        ? { group: channel.group }
                        : {}),
                    }
                  : {}),
                ...(rejectedStreams ? { rejectedStreams } : {}),
                streams,
              },
      };
      cache.set(channel, projection);
    }
    if (projection.mapping) {
      const mapping =
        existing && equal(existing, projection.mapping)
          ? existing
          : projection.mapping;
      projection.mapping = mapping;
      result.push(mapping);
    }
  }
  // A missing source channel is not an instruction to delete its saved edits.
  for (const mapping of currentMappings ?? []) {
    if (!mapping.hidden && !visibleIds.has(mapping.id)) result.push(mapping);
  }
  return result;
}

export function isChannelSuggestion(confidence: number) {
  return confidence > 0 && confidence < 0.9;
}

export function isVisibleChannelSuggestion(confidence: number) {
  return confidence > 0.75 && isChannelSuggestion(confidence);
}

export function canUnlinkChannelStream(
  channel: ChannelInfo,
  mapping: ChannelInfo['mappings'][number]
) {
  return (
    !isManualStreamMapping(mapping) &&
    !isChannelSuggestion(mapping.confidence) &&
    (mapping.addonId !== channel.canonicalAddonId ||
      mapping.channelId !== channel.id)
  );
}

export function unlinkChannelStream(
  channel: ChannelInfo,
  addonId: string,
  channelId: string
): ChannelInfo {
  const matches = (source: { addonId: string; channelId: string }) =>
    source.addonId === addonId && source.channelId === channelId;
  const mapping = channel.mappings.find(matches);
  if (!mapping || !canUnlinkChannelStream(channel, mapping)) return channel;

  return {
    ...channel,
    mappings: channel.mappings.filter((source) => !matches(source)),
    rejectedStreams: [
      ...(channel.rejectedStreams ?? []).filter((source) => !matches(source)),
      { addonId, channelId },
    ],
    availableStreamSources: [
      {
        addonId,
        addonName: mapping.addonName,
        channelId,
        name: mapping.name,
        poster: mapping.poster,
        confidence: mapping.confidence,
      },
      ...(channel.availableStreamSources ?? []).filter(
        (source) => !matches(source)
      ),
    ],
  };
}

export {
  normalizeChannelGroup,
  resolveChannelGroup,
} from '../../../../../core/src/utils/channelName';

export function countSuggestions(channels: ChannelInfo[]) {
  return channels.reduce(
    (total, channel) =>
      total +
      channel.mappings.filter((mapping) =>
        isVisibleChannelSuggestion(mapping.confidence)
      ).length,
    0
  );
}

export function getMappingStats(channel: ChannelInfo) {
  const total = channel.mappings.filter(
    (mapping) =>
      !isChannelSuggestion(mapping.confidence) ||
      isVisibleChannelSuggestion(mapping.confidence)
  ).length;
  const pending = channel.mappings.filter((mapping) =>
    isVisibleChannelSuggestion(mapping.confidence)
  ).length;
  const accepted = total - pending;
  return { accepted, pending, total };
}

export function getChannelSourceLabel(channel: ChannelInfo) {
  if (channel.sourceName?.trim()) return channel.sourceName.trim();
  const canonical = channel.mappings.find(
    (mapping) => mapping.addonId === channel.canonicalAddonId
  );
  return canonical?.addonName ?? channel.mappings[0]?.addonName ?? 'Other';
}

export type ChannelSortMode = 'alphabetical' | 'source' | 'number';

export const MANUAL_STREAM_ADDON_ID = 'manual';

const STREAM_SOURCE_KEY_SEP = '\0';

export function streamSourceKey(addonId: string, channelId: string) {
  return `${addonId}${STREAM_SOURCE_KEY_SEP}${channelId}`;
}

export function parseStreamSourceKey(key: string) {
  const sep = key.indexOf(STREAM_SOURCE_KEY_SEP);
  if (sep <= 0 || sep === key.length - 1) return undefined;
  return {
    addonId: key.slice(0, sep),
    streamChannelId: key.slice(sep + 1),
  };
}

export type ManualHlsDetails = {
  url: string;
  name: string;
  headers?: Record<string, string>;
  resolution?: string;
  encode?: string;
  quality?: string;
  languages?: string[];
  audioChannels?: string[];
  visualTags?: string[];
};

export function buildManualStreamChannelId(url: string) {
  return `manual:${encodeURIComponent(url)}`;
}

export function persistableManualStreamFields(details: ManualHlsDetails) {
  return {
    url: details.url,
    name: details.name,
    ...(details.headers && Object.keys(details.headers).length
      ? { headers: details.headers }
      : {}),
    ...(details.resolution ? { resolution: details.resolution } : {}),
    ...(details.encode ? { encode: details.encode } : {}),
    ...(details.quality ? { quality: details.quality } : {}),
    ...(details.languages?.length ? { languages: details.languages } : {}),
    ...(details.audioChannels?.length
      ? { audioChannels: details.audioChannels }
      : {}),
    ...(details.visualTags?.length ? { visualTags: details.visualTags } : {}),
  };
}

export function declaredFromManualDetails(
  details: ManualHlsDetails
): ChannelInfo['mappings'][number]['declared'] {
  const parsedFile = {
    resolution: details.resolution,
    quality: details.quality,
    encode: details.encode,
    audioChannels: details.audioChannels ?? [],
    audioTags: [] as string[],
    visualTags: details.visualTags ?? [],
    languages: details.languages ?? [],
  };
  if (
    !parsedFile.resolution &&
    !parsedFile.encode &&
    !parsedFile.quality &&
    !parsedFile.languages.length &&
    !parsedFile.audioChannels.length &&
    !parsedFile.visualTags.length
  ) {
    return null;
  }
  return {
    parsedFile,
    source: 'name',
    label: details.name,
  };
}

export function isManualStreamMapping(mapping: {
  addonId: string;
  url?: string | null;
}) {
  return Boolean(mapping.url) || mapping.addonId === MANUAL_STREAM_ADDON_ID;
}

export function isValidStreamUrl(url: string) {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function compareChannelsByNumber(a: ChannelInfo, b: ChannelInfo) {
  const left = a.channelNumber ?? Infinity;
  const right = b.channelNumber ?? Infinity;
  return left === right
    ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    : left - right;
}

export function sortChannels(
  channels: ChannelInfo[],
  mode: ChannelSortMode,
  channelOrder?: readonly string[]
): ChannelInfo[] {
  if (mode === 'alphabetical') {
    return [...channels].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    );
  }
  if (mode === 'number') {
    const order = new Map(channelOrder?.map((id, index) => [id, index]));
    return [...channels].sort((a, b) => {
      const left = order.get(a.id) ?? Infinity;
      const right = order.get(b.id) ?? Infinity;
      return left === right ? compareChannelsByNumber(a, b) : left - right;
    });
  }
  return [...channels].sort((a, b) => {
    const sourceCompare = getChannelSourceLabel(a).localeCompare(
      getChannelSourceLabel(b),
      undefined,
      { sensitivity: 'base' }
    );
    if (sourceCompare !== 0) return sourceCompare;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

/** Reorder the visible channels in their existing slots, preserving absent IDs. */
export function moveChannelInOrder(
  channelOrder: readonly string[],
  visibleIds: readonly string[],
  from: number,
  to: number
): string[] {
  const reordered = [...visibleIds];
  const [moved] = reordered.splice(from, 1);
  reordered.splice(to, 0, moved);
  const visible = new Set(visibleIds);
  let index = 0;
  return channelOrder.map((id) => (visible.has(id) ? reordered[index++] : id));
}

export function groupChannelsBySource(channels: ChannelInfo[]) {
  const groups = new Map<string, ChannelInfo[]>();
  for (const channel of channels) {
    const label = getChannelSourceLabel(channel);
    const list = groups.get(label) ?? [];
    list.push(channel);
    groups.set(label, list);
  }
  return [...groups.entries()].sort(([a], [b]) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' })
  );
}

export function getRemovedChannels(
  mappings:
    | Array<{
        id: string;
        hidden?: boolean;
        name?: string;
        poster?: string;
      }>
    | undefined,
  catalogRemoved: RemovedChannelInfo[] = []
) {
  const fromCatalog = new Map(
    catalogRemoved.map((channel) => [channel.id, channel])
  );
  return (mappings ?? [])
    .filter((mapping) => mapping.hidden)
    .map((mapping) => {
      const snapshot = fromCatalog.get(mapping.id);
      return {
        id: mapping.id,
        name: mapping.name?.trim() || snapshot?.name?.trim() || mapping.id,
        poster: mapping.poster || snapshot?.poster || undefined,
        sourceName: snapshot?.sourceName,
      };
    })
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    );
}

export function emptyChannelsResponse(): ChannelsResponse {
  return {
    channels: [],
    sources: [],
    unmatchedStreams: [],
    unavailableStreams: [],
    duplicates: [],
    removedChannels: [],
  };
}

export function asChannelsResponse(
  data: ChannelsResponse | ChannelInfo[] | undefined
): ChannelsResponse {
  if (!data) return emptyChannelsResponse();
  if (Array.isArray(data)) {
    return { ...emptyChannelsResponse(), channels: data };
  }
  return {
    channels: data.channels ?? [],
    sources: data.sources ?? [],
    unmatchedStreams: data.unmatchedStreams ?? [],
    unavailableStreams: data.unavailableStreams ?? [],
    duplicates: data.duplicates ?? [],
    removedChannels: data.removedChannels ?? [],
    scan: data.scan,
  };
}

export function channelHasPlayableStream(channel: ChannelInfo) {
  return channel.mappings.some(
    (mapping) =>
      mapping.canStream &&
      mapping.enabled &&
      !isChannelSuggestion(mapping.confidence)
  );
}

export function channelHasSchedule(channel: ChannelInfo) {
  return (
    channel.epgProvider === true ||
    channel.mappings.some((mapping) => mapping.epgProvider)
  );
}

export type ChannelReviewFilter =
  | 'all'
  | 'no-stream'
  | 'suggestions'
  | 'duplicates'
  | 'no-schedule';

export function compactChannelLabel(name: string) {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(hd|fhd|uhd|4k|sd|tv|channel|canal|rede|live)\b/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

export function findDuplicateGroups(channels: ChannelInfo[]) {
  const groups = new Map<string, { name: string; channelIds: string[] }>();
  for (const channel of channels) {
    if (!channel.enabled) continue;
    const key = compactChannelLabel(channel.name);
    if (key.length < 2) continue;
    const group = groups.get(key);
    if (group) {
      group.channelIds.push(channel.id);
    } else {
      groups.set(key, { name: channel.name, channelIds: [channel.id] });
    }
  }
  return [...groups.values()].filter((group) => group.channelIds.length > 1);
}

export function filterChannelsByReview(
  channels: ChannelInfo[],
  filter: ChannelReviewFilter,
  duplicateIds: Set<string>
) {
  switch (filter) {
    case 'no-stream':
      return channels.filter(
        (channel) => channel.enabled && !channelHasPlayableStream(channel)
      );
    case 'suggestions':
      return channels.filter((channel) =>
        channel.mappings.some((mapping) =>
          isVisibleChannelSuggestion(mapping.confidence)
        )
      );
    case 'duplicates':
      return channels.filter((channel) => duplicateIds.has(channel.id));
    case 'no-schedule':
      return channels.filter(
        (channel) => channel.enabled && !channelHasSchedule(channel)
      );
    default:
      return channels;
  }
}
