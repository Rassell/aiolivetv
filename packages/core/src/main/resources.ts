import pLimit from 'p-limit';
import {
  combineChannelSchedules,
  mapWithEpgConcurrency,
} from '../builtins/live-tv/epg.js';
import { addonProvidesNativeEpg } from './epgProvider.js';
import { ChannelNotFoundError } from '../utils/constants.js';
import {
  createLogger,
  constants,
  Env,
  ExtrasParser,
  addonProvidesResource,
} from '../utils/index.js';
import { canRunFfprobe } from '../utils/runtime.js';
import { config as appConfig } from '../config/index.js';
import { getAddonName } from '../utils/general.js';
import { Wrapper } from './wrapper.js';
import {
  LIVE_TV_MERGED_CATALOG_ID,
  SPORTS_EVENT_PREFIX,
  isSportsCatalogId,
} from '../utils/identity.js';
import {
  SportsConfigSchema,
  sportsEventState,
} from '../builtins/sports/addon.js';
import {
  loadSportsBroadcasters,
  loadSportsEvent,
} from '../builtins/sports/provider.js';
import {
  selectSportsChannels,
  sportsTitlesMatch,
} from '../builtins/sports/playback.js';
import { PresetManager } from '../presets/index.js';
import { FeatureControl } from '../utils/feature.js';
import { StreamContext } from '../streams/index.js';
import {
  enrichStreamsWithProbe,
  enrichStreamsWithHealth,
} from '../streams/stream-probe.js';
import { applyLiveStreamWebHints } from '../streams/web-readiness.js';
import {
  attachLiveMetadataToStreams,
  currentProgramMetadata,
} from '../streams/live-metadata.js';
import type { PrecomputeSubTimings } from '../streams/precomputer.js';
import type {
  ParsedMeta,
  ParsedStream,
  Subtitle,
  AddonCatalog,
} from '../db/schemas.js';
import type { Addon } from '../db/index.js';
import type {
  AIOStreamsContext,
  AIOStreamsError,
  AIOStreamsResponse,
} from './types.js';
import { buildStatistics } from './statistics.js';
import {
  applyPosterModifications,
  convertDiscoverDeepLinks,
  getMergedCatalog,
} from './catalog.js';
import {
  hmac,
  sampleConfigFeatures,
  track,
  userAnalyticsEnabled,
  type AnalyticsServiceBreakdown,
} from '../analytics/index.js';
import type { AddonDispositionMap } from '../streams/fetcher.js';
import {
  getCanonicalChannelId,
  getChannelMapping,
  getEffectiveChannelGroup,
  isChannelAddonEnabled,
  isLiveChannelVisible,
  isLiveChannelType,
  isManualStreamSource,
  buildManualParsedStreams,
  orderLiveStreamsByMapping,
  prepareChannelMatchCandidate,
  getPreparedChannelMatchConfidence,
  isHighConfidenceChannelMatch,
  type ChannelMatchCandidate,
  type PreparedChannelMatchCandidate,
} from './channelMappings.js';
import { decodeHtmlEntities } from '../utils/text.js';
import { configurationProvidesNativeEpg } from './epgProvider.js';

const logger = createLogger('core');

/**
 * Returns all addons that support the given resource name, type, and id.
 * An addon is included if it has a matching resource where either:
 *  - it declares idPrefixes and at least one matches the id, or
 *  - it declares no idPrefixes (accepts all ids)
 */
const LIVE_CHANNEL_STREAM_TYPES = [
  constants.TV_TYPE,
  constants.CHANNEL_TYPE,
] as const;

function resourceSupportsRequestType(
  resourceTypes: string[],
  requestType: string
): boolean {
  if (resourceTypes.includes(requestType)) return true;
  if (!isLiveChannelType(requestType)) return false;
  return LIVE_CHANNEL_STREAM_TYPES.some((type) => resourceTypes.includes(type));
}

function getAddonsForResource(
  ctx: Pick<AIOStreamsContext, 'supportedResources' | 'addons'>,
  resourceName: string,
  type: string,
  id: string
): Addon[] {
  const addons: Addon[] = [];
  for (const [instanceId, resources] of Object.entries(
    ctx.supportedResources
  )) {
    const supported = resources.find(
      (r) =>
        r.name === resourceName &&
        resourceSupportsRequestType(r.types, type) &&
        (r.idPrefixes ? r.idPrefixes.some((p) => id.startsWith(p)) : true)
    );
    if (supported) {
      const addon = ctx.addons.find((a) => a.instanceId === instanceId);
      if (addon) addons.push(addon);
    }
  }
  return addons;
}

function resolveAddonResourceType(
  ctx: Pick<AIOStreamsContext, 'supportedResources'>,
  instanceId: string,
  resourceName: 'stream' | 'meta',
  preferredType: string
): string | undefined {
  const resource = ctx.supportedResources[instanceId]?.find(
    (entry) => entry.name === resourceName
  );
  if (!resource?.types.length) return undefined;
  if (resource.types.includes(preferredType)) return preferredType;
  return resource.types[0];
}

function resolveAddonStreamType(
  ctx: Pick<AIOStreamsContext, 'supportedResources'>,
  instanceId: string,
  preferredType: string
): string | undefined {
  return resolveAddonResourceType(ctx, instanceId, 'stream', preferredType);
}

function findMappedStreamAddon(
  ctx: Pick<AIOStreamsContext, 'supportedResources' | 'addons'>,
  preferredType: string,
  _mappedId: string,
  addonId: string
): Addon | undefined {
  const addon = ctx.addons.find(
    (candidate) => candidate.instanceId === addonId
  );
  if (!addon?.instanceId) return undefined;
  if (!resolveAddonStreamType(ctx, addon.instanceId, preferredType)) {
    return undefined;
  }
  return addon;
}

function buildAddonStreamTypes(
  ctx: Pick<AIOStreamsContext, 'supportedResources'>,
  addons: Addon[],
  preferredType: string
): Map<string, string> {
  const types = new Map<string, string>();
  for (const addon of addons) {
    const resolved = resolveAddonStreamType(
      ctx,
      addon.instanceId!,
      preferredType
    );
    if (resolved) types.set(addon.instanceId!, resolved);
  }
  return types;
}

/**
 * Returns candidate addons for a meta request in two priority tiers:
 *  1. Addons with a matching idPrefix (tried first, errors are reported)
 *  2. Addons with general type support and no idPrefixes (fallback, errors are silently skipped)
 */
function getMetaCandidates(
  ctx: Pick<AIOStreamsContext, 'supportedResources' | 'addons'>,
  type: string,
  id: string
): Array<{
  addon: Addon;
  instanceId: string;
  reason: 'matching id prefix' | 'general type support';
}> {
  const results: Array<{
    addon: Addon;
    instanceId: string;
    reason: 'matching id prefix' | 'general type support';
  }> = [];

  for (const [instanceId, resources] of Object.entries(
    ctx.supportedResources
  )) {
    if (
      resources.find(
        (r) =>
          r.name === 'meta' &&
          r.types.includes(type) &&
          r.idPrefixes?.some((p) => id.startsWith(p))
      )
    ) {
      const addon = ctx.addons.find((a) => a.instanceId === instanceId);
      if (addon)
        results.push({ addon, instanceId, reason: 'matching id prefix' });
    }
  }

  for (const [instanceId, resources] of Object.entries(
    ctx.supportedResources
  )) {
    if (results.some((r) => r.instanceId === instanceId)) continue;
    if (
      resources.find(
        (r) =>
          r.name === 'meta' && r.types.includes(type) && !r.idPrefixes?.length
      )
    ) {
      const addon = ctx.addons.find((a) => a.instanceId === instanceId);
      if (addon)
        results.push({ addon, instanceId, reason: 'general type support' });
    }
  }

  return results;
}

type MetaCandidate = {
  addon: Addon;
  instanceId: string;
  reason: 'matching id prefix' | 'general type support';
  metaType: string;
  metaId: string;
};

function resolveAddonMetaType(
  ctx: Pick<AIOStreamsContext, 'supportedResources'>,
  instanceId: string,
  preferredType: string
): string | undefined {
  return resolveAddonResourceType(ctx, instanceId, 'meta', preferredType);
}

function collectLiveChannelMetaCandidates(
  ctx: Pick<AIOStreamsContext, 'supportedResources' | 'addons' | 'userData'>,
  type: string,
  channelId: string
): MetaCandidate[] {
  const channelMapping = getChannelMapping(ctx.userData, channelId);
  const requestTypes = [type];
  const candidates = new Map<string, MetaCandidate>();

  const addCandidates = (metaId: string, instanceId?: string) => {
    for (const metaType of requestTypes) {
      for (const candidate of getMetaCandidates(ctx, metaType, metaId)) {
        if (instanceId && candidate.instanceId !== instanceId) continue;
        const existing = candidates.get(candidate.instanceId);
        if (
          existing &&
          existing.metaType === constants.CHANNEL_TYPE &&
          metaType === constants.TV_TYPE
        ) {
          candidates.set(candidate.instanceId, {
            ...candidate,
            metaType,
            metaId,
          });
          continue;
        }
        if (existing) continue;
        candidates.set(candidate.instanceId, {
          ...candidate,
          metaType,
          metaId,
        });
      }
    }
  };

  if (channelMapping?.epgSource) {
    addCandidates(
      channelMapping.epgSource.channelId,
      channelMapping.epgSource.addonId
    );
  }
  if (channelMapping?.canonicalAddonId) {
    addCandidates(channelId, channelMapping.canonicalAddonId);
  }
  for (const source of channelMapping?.streams ?? []) {
    if (isManualStreamSource(source)) continue;
    addCandidates(source.channelId ?? channelId, source.addonId);
  }
  addCandidates(channelId);

  if (channelMapping?.epgSource) return [...candidates.values()];
  return [...candidates.values()].sort((left, right) =>
    left.instanceId === channelMapping?.canonicalAddonId
      ? -1
      : right.instanceId === channelMapping?.canonicalAddonId
        ? 1
        : 0
  );
}

export async function processStreams(
  ctx: AIOStreamsContext,
  streams: ParsedStream[],
  context: StreamContext,
  isMeta: boolean = false
): Promise<{
  streams: ParsedStream[];
  errors: AIOStreamsError[];
  timings: {
    metaFilterMs: number;
    deduplicationMs: number;
    precomputeMs: number;
    precomputeSubTimings?: PrecomputeSubTimings;
    sortMs: number;
    limitMs: number;
    selMs: number;
  };
}> {
  const { type, id } = context;
  let processedStreams = streams;
  let errors: AIOStreamsError[] = [];

  let metaFilterMs = 0;
  let deduplicationMs = 0;
  let precomputeMs = 0;
  let precomputeSubTimings: PrecomputeSubTimings | undefined;
  let sortMs = 0;
  let limitMs = 0;
  let selMs = 0;

  if (isMeta) {
    const metaFilterStart = Date.now();
    processedStreams = await ctx.filterer.filter(processedStreams, context);
    metaFilterMs = Date.now() - metaFilterStart;
  }

  const dedupStart = Date.now();
  processedStreams = await ctx.deduplicator.deduplicate(processedStreams);
  deduplicationMs = Date.now() - dedupStart;

  if (isMeta) {
    const precomputeStart = Date.now();
    precomputeSubTimings = await ctx.precomputer.precomputePreferred(
      processedStreams,
      context
    );
    precomputeMs = Date.now() - precomputeStart;
  }

  const sortStart = Date.now();
  if (isLiveChannelType(type))
    processedStreams = await enrichStreamsWithHealth(
      processedStreams,
      ctx.userData
    );
  let finalStreams = await ctx.sorter.sort(processedStreams, context);
  sortMs = Date.now() - sortStart;

  const limitStart = Date.now();
  finalStreams = await ctx.limiter.limit(finalStreams);
  limitMs = Date.now() - limitStart;

  if (
    ctx.userData.streamProbe?.enabled &&
    canRunFfprobe() &&
    isLiveChannelType(type)
  ) {
    finalStreams = await enrichStreamsWithProbe(finalStreams, ctx.userData);
    finalStreams = await applyLiveStreamWebHints(finalStreams, {
      probe: true,
      timeoutMs: ctx.userData.streamProbe.timeoutMs,
    });
  } else if (isLiveChannelType(type)) {
    finalStreams = await applyLiveStreamWebHints(finalStreams, {
      probe: false,
    });
  }

  const selStart = Date.now();
  finalStreams = await ctx.filterer.applyStreamExpressionFilters(
    finalStreams,
    context
  );
  selMs = Date.now() - selStart;

  ctx.filterer.generateFilterSummary(streams, finalStreams, type, id);

  const { streams: proxiedStreams, error } =
    await ctx.proxifier.proxify(finalStreams);

  if (error) {
    errors.push({ title: `Proxifier Error`, description: error });
  }
  finalStreams = proxiedStreams.map((stream) => {
    if (stream.parsedFile) {
      stream.parsedFile.visualTags = stream.parsedFile.visualTags.filter(
        (tag) => !constants.FAKE_VISUAL_TAGS.includes(tag as any)
      );
      stream.parsedFile.languages = stream.parsedFile.languages.filter(
        (lang) => !['Original'].includes(lang as any)
      );
    }
    return stream;
  });

  return {
    streams: finalStreams,
    errors,
    timings: {
      metaFilterMs,
      deduplicationMs,
      precomputeMs,
      precomputeSubTimings,
      sortMs,
      limitMs,
      selMs,
    },
  };
}

/**
 * Emit one `addon_contribution` event per addon for the current stream
 * request. Gated by the per-user analytics flag and only fires when the
 * request has an attributable user (no anonymous attribution). All work is
 * O(addons + finalStreams) and stays on the hot path's caller (no I/O).
 */
function emitAddonContributions(args: {
  ctx: AIOStreamsContext;
  dispositions: AddonDispositionMap;
  byManifestUrl: Map<string, ParsedStream[]>;
}): void {
  if (!userAnalyticsEnabled()) return;
  const uuid = args.ctx.userData?.uuid;
  if (!uuid) return; // anonymous/probe traffic — nothing to attribute
  let uuidHash: string;
  try {
    uuidHash = hmac(uuid);
  } catch {
    return;
  }

  for (const [manifestUrl, info] of args.dispositions) {
    const survivors = args.byManifestUrl.get(manifestUrl) ?? [];

    // Build per-service breakdown over the surviving streams.
    let serviceBreakdown: AnalyticsServiceBreakdown | null = null;
    if (survivors.length > 0) {
      const map: AnalyticsServiceBreakdown = {};
      for (const s of survivors) {
        const id = s.service?.id ?? 'none';
        const slot = map[id] ?? { ok: 0, cached: 0, uncached: 0 };
        slot.ok += 1;
        if (s.service) {
          if (s.service.cached) slot.cached += 1;
          else slot.uncached += 1;
        }
        map[id] = slot;
      }
      serviceBreakdown = map;
    }

    let addonName: string | null = null;
    if (info.addon.name) {
      addonName = info.addon.name;
      if (info.addon.displayIdentifier) {
        addonName += ` (${info.addon.displayIdentifier})`;
      }
    }
    track({
      event_type: 'addon_contribution',
      resource: 'stream',
      uuid_hash: uuidHash,
      preset_id: info.addon.preset?.type ?? null,
      addon_instance_hash: hmac(manifestUrl),
      addon_name: addonName,
      url_overridden: false,
      status: info.status,
      error_kind: info.errorKind ?? null,
      latency_ms: info.latencyMs || null,
      result_count: info.rawCount,
      final_count: survivors.length,
      disposition: info.disposition,
      service_breakdown: serviceBreakdown,
    });
  }
}

const LIVE_STREAM_CATALOG_SCAN_LIMIT = 500;
const LIVE_STREAM_RESOLUTION_CONCURRENCY = 4;

function getAllLiveStreamAddons(
  ctx: Pick<AIOStreamsContext, 'supportedResources' | 'addons'>,
  preferredType: string
): Addon[] {
  return ctx.addons.filter(
    (addon) =>
      !!addon.instanceId &&
      !!resolveAddonStreamType(ctx, addon.instanceId, preferredType)
  );
}

async function loadCanonicalChannelCandidate(
  ctx: AIOStreamsContext,
  type: string,
  channelId: string,
  channelMapping?: ReturnType<typeof getChannelMapping>
): Promise<
  ChannelMatchCandidate & {
    program?: ReturnType<typeof currentProgramMetadata>;
  }
> {
  const mapped: ChannelMatchCandidate | undefined =
    channelMapping?.name || channelMapping?.poster || channelMapping?.group
      ? {
          id: channelId,
          name: decodeHtmlEntities(channelMapping.name ?? channelId),
          logo: channelMapping.poster ?? undefined,
          categories: channelMapping.group ? [channelMapping.group] : undefined,
        }
      : undefined;

  for (const candidate of collectLiveChannelMetaCandidates(
    ctx,
    type,
    channelId
  )) {
    try {
      const metaType =
        resolveAddonMetaType(ctx, candidate.instanceId, candidate.metaType) ??
        candidate.metaType;
      const meta = await new Wrapper(candidate.addon).getMeta(
        metaType,
        candidate.metaId
      );
      if (
        channelMapping?.epgSource &&
        channelMapping.epgMode &&
        channelMapping.epgMode !== 'strict'
      ) {
        meta.videos = await loadConfiguredSchedules(ctx, channelMapping);
      }
      const useSchedule =
        !channelMapping?.epgSource ||
        (channelMapping.epgMode && channelMapping.epgMode !== 'strict') ||
        candidate.instanceId === channelMapping.epgSource.addonId;
      const group = getEffectiveChannelGroup(
        ctx.userData,
        channelId,
        Array.isArray(meta.genres) ? meta.genres[0] : mapped?.categories?.[0]
      );
      return {
        id: channelId,
        name: mapped?.name ?? decodeHtmlEntities(meta.name ?? channelId),
        tvgId: typeof meta.tvgId === 'string' ? meta.tvgId : undefined,
        aliases: Array.isArray(meta.aliases)
          ? meta.aliases.map((alias) => decodeHtmlEntities(alias))
          : undefined,
        country: typeof meta.country === 'string' ? meta.country : undefined,
        language: typeof meta.language === 'string' ? meta.language : undefined,
        categories: group ? [group] : undefined,
        logo: mapped?.logo ?? meta.poster ?? undefined,
        hasSchedule:
          useSchedule &&
          Boolean(
            meta.behaviorHints?.hasScheduledVideos ||
            (Array.isArray(meta.videos) && meta.videos.length > 0)
          ),
        program: useSchedule
          ? currentProgramMetadata(meta.videos ?? [])
          : undefined,
      };
    } catch {
      continue;
    }
  }

  return mapped ?? { id: channelId, name: channelId };
}

async function loadConfiguredSchedules(
  ctx: AIOStreamsContext,
  mapping: NonNullable<ReturnType<typeof getChannelMapping>>
): Promise<NonNullable<ParsedMeta['videos']>> {
  const sources = mapping.epgSource
    ? [mapping.epgSource, ...(mapping.epgFallbackSources ?? [])]
    : [];
  const schedules = await mapWithEpgConcurrency(
    sources,
    async (source) => {
      const addon = ctx.addons.find(
        (item) => item.instanceId === source.addonId
      );
      const manifest = ctx.manifests[source.addonId];
      if (
        !addon ||
        !manifest ||
        !addonProvidesNativeEpg(manifest, addon.resources)
      )
        return [];
      const type = resolveAddonMetaType(ctx, source.addonId, constants.TV_TYPE);
      if (!type) return [];
      return (
        (await new Wrapper(addon).getMeta(type, source.channelId)).videos ?? []
      );
    },
    [] as NonNullable<ParsedMeta['videos']>
  );
  return combineChannelSchedules(schedules, mapping.epgMode);
}

async function resolveStreamChannelIdForAddon(
  ctx: AIOStreamsContext,
  channelId: string,
  addon: Addon,
  canonical: PreparedChannelMatchCandidate
): Promise<string | undefined> {
  const rejectedIds = new Set(
    getChannelMapping(ctx.userData, channelId)?.rejectedStreams?.flatMap(
      (stream) =>
        stream.addonId === addon.instanceId ? [stream.channelId] : []
    )
  );
  const streamResource = ctx.supportedResources[addon.instanceId!]?.find(
    (resource) => resource.name === 'stream'
  );
  const acceptsChannelId =
    !rejectedIds.has(channelId) &&
    (!streamResource?.idPrefixes?.length ||
      streamResource.idPrefixes.some((prefix) => channelId.startsWith(prefix)));
  if (
    acceptsChannelId &&
    (streamResource?.idPrefixes?.length ||
      addonProvidesResource(addon, constants.CATALOG_RESOURCE))
  ) {
    return channelId;
  }

  const catalog = ctx.manifests[addon.instanceId!]?.catalogs.find(
    (entry) => isLiveChannelType(entry.type) && !isSportsCatalogId(entry.id)
  );
  if (!catalog) return acceptsChannelId ? channelId : undefined;

  const response = await new Wrapper(addon).getCatalog(
    catalog.type,
    catalog.id,
    catalog.extra?.some((extra) => extra.name === 'skip') ? 'skip=0' : undefined
  );
  let best: { id: string; confidence: number } | undefined;
  for (const item of response.slice(0, LIVE_STREAM_CATALOG_SCAN_LIMIT)) {
    if (rejectedIds.has(item.id)) continue;
    const confidence = getPreparedChannelMatchConfidence(
      prepareChannelMatchCandidate({
        id: item.id,
        name: decodeHtmlEntities(item.name ?? item.id),
        tvgId: typeof item.tvgId === 'string' ? item.tvgId : undefined,
        aliases: Array.isArray(item.aliases)
          ? item.aliases.map((alias) => decodeHtmlEntities(alias))
          : undefined,
        country: typeof item.country === 'string' ? item.country : undefined,
        language: typeof item.language === 'string' ? item.language : undefined,
        categories: Array.isArray(item.genres) ? item.genres : undefined,
        logo: item.poster ?? undefined,
      }),
      canonical
    );
    if (
      isHighConfidenceChannelMatch(confidence) &&
      (!best || confidence > best.confidence)
    ) {
      best = { id: item.id, confidence };
    }
  }

  return best?.id ?? (acceptsChannelId ? channelId : undefined);
}

async function resolveLiveStreamFetchPlan(
  ctx: AIOStreamsContext,
  type: string,
  channelId: string
): Promise<{
  addons: Addon[];
  channelIds: Map<string, string[]>;
  streamTypes: Map<string, string>;
  canonical: ChannelMatchCandidate & {
    program?: ReturnType<typeof currentProgramMetadata>;
  };
}> {
  const channelMapping = getChannelMapping(ctx.userData, channelId);
  const canonical = await loadCanonicalChannelCandidate(
    ctx,
    type,
    channelId,
    channelMapping
  );
  const explicitSources =
    channelMapping?.streams?.filter(
      (source) => !isManualStreamSource(source) && source.enabled !== false
    ) ?? [];

  const addons: Addon[] = [];
  const channelIds = new Map<string, string[]>();

  const addAddon = (addon: Addon, mappedChannelId: string) => {
    if (!addon.instanceId) return;
    if (
      !isChannelAddonEnabled(
        ctx.userData,
        channelId,
        addon.instanceId,
        mappedChannelId
      )
    ) {
      return;
    }
    const ids = channelIds.get(addon.instanceId);
    if (ids) {
      if (!ids.includes(mappedChannelId)) ids.push(mappedChannelId);
    } else {
      addons.push(addon);
      channelIds.set(addon.instanceId, [mappedChannelId]);
    }
  };

  for (const source of explicitSources) {
    const mappedId = source.channelId ?? channelId;
    const addon = findMappedStreamAddon(ctx, type, mappedId, source.addonId);
    if (addon) addAddon(addon, mappedId);
  }

  if (addons.length === 0) {
    const preparedCanonical = prepareChannelMatchCandidate(canonical);
    const limit = pLimit(LIVE_STREAM_RESOLUTION_CONCURRENCY);
    const resolved = await Promise.all(
      getAllLiveStreamAddons(ctx, type).map((addon) =>
        limit(async () => {
          try {
            return {
              addon,
              id: await resolveStreamChannelIdForAddon(
                ctx,
                channelId,
                addon,
                preparedCanonical
              ),
            };
          } catch (error) {
            logger.warn(
              {
                addon: addon.name,
                err: error instanceof Error ? error.message : String(error),
              },
              'failed to resolve Live TV channel from source'
            );
            return { addon, id: undefined };
          }
        })
      )
    );
    for (const { addon, id } of resolved) if (id) addAddon(addon, id);
  }

  if (channelMapping?.streams?.length) {
    const priority = new Map(
      channelMapping.streams.map((stream, index) => [
        `${stream.addonId}\0${stream.channelId ?? channelId}`,
        index,
      ])
    );
    addons.sort(
      (left, right) =>
        (priority.get(
          `${left.instanceId}\0${channelIds.get(left.instanceId!)?.[0]}`
        ) ?? Number.MAX_SAFE_INTEGER) -
        (priority.get(
          `${right.instanceId}\0${channelIds.get(right.instanceId!)?.[0]}`
        ) ?? Number.MAX_SAFE_INTEGER)
    );
  }

  return {
    addons,
    channelIds,
    streamTypes: buildAddonStreamTypes(ctx, addons, type),
    canonical,
  };
}

async function getSportsStreams(
  ctx: AIOStreamsContext,
  id: string,
  type: string
): ReturnType<typeof getStreams> {
  const context = StreamContext.create(type, id, ctx.userData);
  ctx.streamContext = context;
  const empty = {
    success: true,
    data: { streams: [], statistics: [] },
    errors: [],
  };
  const addon = ctx.addons.find(
    (addon) =>
      addon.preset.type === 'sports' && ctx.manifests[addon.instanceId!]
  );
  const eventId = id.slice(SPORTS_EVENT_PREFIX.length);
  if (type !== constants.TV_TYPE || !addon || !/^\d+$/.test(eventId))
    return empty;
  const { market, theSportsDbApiKey } = SportsConfigSchema.parse(
    addon.preset.options
  );
  const event = await loadSportsEvent(theSportsDbApiKey, eventId).catch(
    () => undefined
  );
  if (!event || sportsEventState(event) !== 'live') return empty;
  const broadcasters = await loadSportsBroadcasters(
    theSportsDbApiKey,
    eventId,
    market
  ).catch(() => []);
  if (!broadcasters.length) return empty;

  const inventory = ctx.userData.mergedCatalogs?.some(
    ({ id }) => id === LIVE_TV_MERGED_CATALOG_ID
  )
    ? await getMergedCatalog(
        ctx,
        type,
        LIVE_TV_MERGED_CATALOG_ID,
        undefined,
        false
      )
    : undefined;
  // A partial inventory cannot establish whether a channel name is unique.
  if (inventory?.cacheable === false || inventory?.success === false)
    return empty;
  const channels = new Map(
    (inventory?.data ?? []).map((item) => [item.id, item])
  );
  for (const mapping of ctx.userData.channelMappings ?? []) {
    if (mapping.name && !channels.has(mapping.id)) {
      channels.set(mapping.id, { id: mapping.id, type, name: mapping.name });
    }
  }
  const confirm = pLimit(LIVE_STREAM_RESOLUTION_CONCURRENCY);
  const channelIds = await selectSportsChannels(
    [...channels.values()].filter(
      (channel) =>
        !channel.id.startsWith(SPORTS_EVENT_PREFIX) &&
        isLiveChannelVisible(ctx.userData, channel.id)
    ),
    broadcasters,
    market,
    ({ id: channelId, type: channelType }) =>
      confirm(async () => {
        const meta = await getMeta(ctx, channelType, channelId);
        const program = currentProgramMetadata(meta.data?.videos ?? []);
        return [program.programTitle, program.programSubtitle].some(
          (title) => title && sportsTitlesMatch(event.strEvent, title)
        );
      })
  );
  if (!channelIds.length) return empty;

  const streams: ParsedStream[] = [];
  const errors: AIOStreamsError[] = [];
  for (const channelId of channelIds) {
    const result = await getStreams(
      ctx,
      channelId,
      channels.get(channelId)?.type ?? type
    );
    streams.push(...result.data.streams);
    errors.push(...result.errors);
  }
  ctx.streamContext = context;
  const unique = await ctx.deduplicator.deduplicate(streams);
  const sorted = await ctx.sorter.sort(unique, context);
  return {
    success: true,
    data: { streams: await ctx.limiter.limit(sorted), statistics: [] },
    errors,
  };
}

export async function getStreams(
  ctx: AIOStreamsContext,
  id: string,
  type: string
): Promise<
  AIOStreamsResponse<{
    streams: ParsedStream[];
    statistics: { title: string; description: string; forced?: boolean }[];
  }>
> {
  logger.debug({ type, id }, 'handling stream request');
  if (id.startsWith(SPORTS_EVENT_PREFIX))
    return getSportsStreams(ctx, id, type);
  const statistics: { title: string; description: string; forced?: boolean }[] =
    [];

  const isLiveChannel = isLiveChannelType(type);
  const channelId = isLiveChannel ? getCanonicalChannelId(id) : id;
  const channelMapping = isLiveChannel
    ? getChannelMapping(ctx.userData, channelId)
    : undefined;
  if (isLiveChannel && !isLiveChannelVisible(ctx.userData, channelId)) {
    return {
      success: true,
      data: { streams: [], statistics: [] },
      errors: [],
    };
  }
  if (isLiveChannel && id !== channelId) {
    const meta = await getMeta(ctx, type, channelId);
    const program = meta.data?.videos?.find((video) => video.id === id);
    const now = Date.now();
    if (
      !program ||
      typeof program.startTime !== 'string' ||
      typeof program.endTime !== 'string' ||
      !(
        Date.parse(program.startTime) <= now &&
        now < Date.parse(program.endTime)
      )
    ) {
      return {
        success: true,
        data: { streams: [], statistics: [] },
        errors: [],
      };
    }
  }
  const liveStreamPlan = isLiveChannel
    ? await resolveLiveStreamFetchPlan(ctx, type, channelId)
    : undefined;
  let supportedAddons =
    liveStreamPlan?.addons ?? getAddonsForResource(ctx, 'stream', type, id);

  logger.debug(
    {
      count: supportedAddons.length,
      addons: supportedAddons.map((a) => a.name),
    },
    'found addons for stream resource'
  );

  const context = StreamContext.create(type, channelId, ctx.userData);
  ctx.streamContext = context;

  ctx.filterer.resetFilterTimings();
  ctx.precomputer.resetPrecomputeTimings();

  const fetchStart = Date.now();
  const channelAddonIds = isLiveChannel
    ? liveStreamPlan!.channelIds
    : undefined;
  const addonStreamTypes = isLiveChannel
    ? liveStreamPlan!.streamTypes
    : undefined;
  const {
    streams,
    errors,
    statistics: addonStatistics,
    dispositions,
  } = await ctx.fetcher.fetch(
    supportedAddons,
    context,
    channelAddonIds,
    addonStreamTypes
  );
  const fetchMs = Date.now() - fetchStart;

  const canonical = liveStreamPlan?.canonical;
  let fetchedStreams = isLiveChannel
    ? attachLiveMetadataToStreams(
        orderLiveStreamsByMapping(
          streams.map((stream) => ({
            ...stream,
            live: {
              ...stream.live,
              sourceChannelId: stream.live?.sourceChannelId ?? channelId,
            },
          })),
          buildManualParsedStreams(ctx.userData, channelId),
          channelMapping?.streams
        ),
        {
          channelId,
          channelName: channelMapping?.name ?? canonical?.name,
          canonicalName: canonical?.name,
          tvgId: canonical?.tvgId,
          country: canonical?.country,
          language: canonical?.language,
          group: getEffectiveChannelGroup(
            ctx.userData,
            channelId,
            canonical?.categories?.[0]
          ),
          logo: canonical?.logo ?? channelMapping?.poster,
          mapping: channelMapping,
          epgProvider: configurationProvidesNativeEpg(
            ctx.addons,
            ctx.manifests
          ),
          hasSchedule: canonical?.hasSchedule,
          program: canonical?.program,
        }
      )
    : streams;

  if (
    ctx.userData.statistics?.enabled &&
    ctx.userData.statistics?.statsToShow?.includes('addon')
  ) {
    statistics.push(...addonStatistics);
  }

  errors.push(
    ...ctx.addonInitialisationErrors.map((e) => ({
      title: `[❌] ${getAddonName(e.addon)}`,
      description: e.error,
    }))
  );

  const processResults = await processStreams(ctx, fetchedStreams, context);
  let finalStreams = processResults.streams;
  const pipelineTimings = processResults.timings;
  errors.push(...processResults.errors);

  if (FeatureControl.disabledStreamTypes.size > 0) {
    const removedByType = new Map<string, number>();
    finalStreams = finalStreams.filter((stream) => {
      if (FeatureControl.disabledStreamTypes.has(stream.type)) {
        removedByType.set(
          stream.type,
          (removedByType.get(stream.type) ?? 0) + 1
        );
        return false;
      }
      return true;
    });
    if (removedByType.size > 0) {
      const total = [...removedByType.values()].reduce((a, b) => a + b, 0);
      const lines: string[] = [
        `⚠️ The following stream types have been disabled by the instance owner.`,
        `📌 Disabled Stream Types (${total})`,
      ];
      for (const [type, count] of removedByType.entries()) {
        lines.push(`    • ${count}× ${type}`);
      }
      statistics.push({
        title: '🚫 Removal Reasons',
        description: lines.join('\n').trim(),
        forced: true,
      });
    }
  }

  statistics.push(
    ...buildStatistics(
      {
        userData: ctx.userData,
        filterer: ctx.filterer,
        precomputer: ctx.precomputer,
      },
      finalStreams,
      fetchMs,
      pipelineTimings
    )
  );

  const byPresetType = new Map<string, ParsedStream[]>();
  const byManifestUrl = new Map<string, ParsedStream[]>();
  for (const s of finalStreams) {
    const t = s.addon?.preset?.type ?? '';
    if (t) {
      const list = byPresetType.get(t) ?? [];
      list.push(s);
      byPresetType.set(t, list);
    }
    const m = s.addon?.manifestUrl;
    if (m) {
      const list = byManifestUrl.get(m) ?? [];
      list.push(s);
      byManifestUrl.set(m, list);
    }
  }
  for (const [presetType, list] of byPresetType) {
    if (!PresetManager.has(presetType)) continue;
    const PresetClass = PresetManager.fromId(presetType);
    if (typeof PresetClass.onStreamsReady === 'function') {
      PresetClass.onStreamsReady(list);
    }
  }

  emitAddonContributions({
    ctx,
    dispositions,
    byManifestUrl,
  });

  if (ctx.userData?.uuid) {
    const serviceIds: string[] = [];
    for (const s of ctx.userData.services ?? []) {
      if (s.enabled !== false && s.id) serviceIds.push(s.id);
    }
    const presetTypes: string[] = [];
    for (const p of ctx.userData.presets ?? []) {
      if (p.enabled !== false && p.type) presetTypes.push(p.type);
    }
    sampleConfigFeatures({
      uuid: ctx.userData.uuid,
      serviceIds,
      formatterId: ctx.userData.formatter?.id ?? null,
      presetTypes,
    });
  }

  logger.debug(
    {
      streams: finalStreams.length,
      errors: errors.length,
      statistics: statistics.length,
    },
    'stream request complete'
  );
  return {
    success: true,
    data: { streams: finalStreams, statistics },
    errors,
  };
}

export async function getMeta(
  ctx: AIOStreamsContext,
  type: string,
  id: string
): Promise<AIOStreamsResponse<ParsedMeta | null>> {
  logger.debug({ type, id }, 'handling meta request');

  const isSportsEvent = id.startsWith(SPORTS_EVENT_PREFIX);
  const isLiveChannel = isLiveChannelType(type) && !isSportsEvent;
  const channelId = isLiveChannel ? getCanonicalChannelId(id) : id;
  const channelMapping = isLiveChannel
    ? getChannelMapping(ctx.userData, channelId)
    : undefined;

  if (isLiveChannel && !isLiveChannelVisible(ctx.userData, channelId)) {
    return { success: false, data: null, errors: [] };
  }

  const candidates = isLiveChannel
    ? collectLiveChannelMetaCandidates(ctx, type, channelId)
    : getMetaCandidates(ctx, type, id)
        .filter(({ addon }) => !isSportsEvent || addon.preset.type === 'sports')
        .map((candidate) => ({
          ...candidate,
          metaType: type,
          metaId: id,
        }));

  if (candidates.length === 0) {
    logger.debug(
      { type, reason: 'unsupported_id' },
      'no supported addon found for meta request'
    );
    if (!channelMapping?.name?.trim())
      return { success: false, data: null, errors: [] };
  }

  const errors: Array<{ title: string; description: string }> = [];

  let failures = 0;
  for (const candidate of candidates) {
    logger.debug(
      {
        addon: candidate.addon.name,
        instanceId: candidate.instanceId,
        reason: candidate.reason,
        metaType: candidate.metaType,
      },
      'trying addon for meta resource'
    );
    try {
      const metaType =
        resolveAddonMetaType(ctx, candidate.instanceId, candidate.metaType) ??
        candidate.metaType;
      const meta = await new Wrapper(candidate.addon).getMeta(
        metaType,
        candidate.metaId
      );
      if (isLiveChannel) {
        meta.id = channelId;
        if (
          channelMapping?.epgSource &&
          channelMapping.epgMode &&
          channelMapping.epgMode !== 'strict'
        ) {
          meta.videos = await loadConfiguredSchedules(ctx, channelMapping);
          meta.behaviorHints = {
            ...meta.behaviorHints,
            hasScheduledVideos: meta.videos.length > 0,
          };
        } else if (
          channelMapping?.epgSource &&
          candidate.instanceId !== channelMapping.epgSource.addonId
        ) {
          meta.videos = [];
          meta.behaviorHints = {
            ...meta.behaviorHints,
            hasScheduledVideos: false,
          };
        }
        meta.videos = meta.videos?.map((video) =>
          video.startTime
            ? { ...video, id: `${channelId}:epg:${video.startTime}` }
            : video
        );
        const group = getEffectiveChannelGroup(
          ctx.userData,
          channelId,
          Array.isArray(meta.genres) ? meta.genres[0] : undefined
        );
        if (group) meta.genres = [group];
      }
      logger.debug(
        { addon: candidate.addon.name, instanceId: candidate.instanceId },
        'successfully got meta from addon'
      );
      if (ctx.userData.usePosterServiceForMeta) {
        await applyPosterModifications(ctx, [meta], type, true);
      } else {
        meta.links = convertDiscoverDeepLinks(ctx, meta.links);
      }
      if (isLiveChannel) {
        if (channelMapping?.name?.trim())
          meta.name = channelMapping.name.trim();
        if (channelMapping?.poster?.trim()) {
          meta.poster = channelMapping.poster.trim();
          meta.logo = channelMapping.poster.trim();
        }
      }
      if (meta.videos) {
        meta.videos = await Promise.all(
          meta.videos.map(async (video) => {
            if (!video.streams || video.startTime) return video;
            const context = StreamContext.create(type, id, ctx.userData);
            ctx.streamContext = context;
            video.streams = (
              await processStreams(ctx, video.streams, context, true)
            ).streams;
            return video;
          })
        );
      }
      return { success: true, data: meta, errors: [] };
    } catch (error) {
      if (error instanceof ChannelNotFoundError) continue;
      failures++;
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logger.warn(
        {
          addon: candidate.addon.name,
          err: errorMessage,
          reason: candidate.reason,
        },
        'failed to get meta from addon'
      );
      if (candidate.reason === 'general type support') continue;
      errors.push({
        title: `[❌] ${candidate.addon.name}`,
        description: errorMessage,
      });
    }
  }

  if (isLiveChannel && channelMapping?.name?.trim()) {
    const group = getEffectiveChannelGroup(ctx.userData, channelId);
    return {
      success: true,
      data: {
        id: channelId,
        type,
        name: channelMapping.name.trim(),
        poster: channelMapping.poster,
        genres: group ? [group] : undefined,
        videos: [],
        behaviorHints: { defaultVideoId: channelId, hasScheduledVideos: false },
      },
      errors: [],
    };
  }

  if (failures > 0) {
    logger.error(
      { candidates: candidates.length, failures, type, id },
      'meta unavailable after addon failures'
    );
  } else {
    logger.debug({ type, reason: 'channel_not_found' }, 'channel unavailable');
  }
  return { success: false, data: null, errors };
}

export async function getSubtitles(
  ctx: AIOStreamsContext,
  type: string,
  id: string,
  extras?: string
): Promise<AIOStreamsResponse<Subtitle[]>> {
  logger.debug({ type, id, extras }, 'handling subtitle request');

  const supportedAddons = getAddonsForResource(ctx, 'subtitles', type, id);
  const parsedExtras = new ExtrasParser(extras);

  let errors: AIOStreamsError[] = ctx.addonInitialisationErrors.map(
    (error) => ({
      title: `[❌] ${getAddonName(error.addon)}`,
      description: error.error,
    })
  );
  let allSubtitles: Subtitle[] = [];

  await Promise.all(
    supportedAddons.map(async (addon) => {
      try {
        const subtitles = await new Wrapper(addon).getSubtitles(
          type,
          id,
          parsedExtras.toString()
        );
        if (subtitles) allSubtitles.push(...subtitles);
      } catch (error) {
        errors.push({
          title: `[❌] ${getAddonName(addon)}`,
          description: error instanceof Error ? error.message : String(error),
        });
      }
    })
  );

  return { success: true, data: allSubtitles, errors };
}

export async function getAddonCatalog(
  ctx: AIOStreamsContext,
  type: string,
  id: string
): Promise<AIOStreamsResponse<AddonCatalog[]>> {
  logger.debug({ type, id }, 'handling addon catalog request');
  const addonInstanceId = id.split('.', 2)[0];
  const addon = ctx.addons.find((a) => a.instanceId === addonInstanceId);
  if (!addon) {
    return {
      success: false,
      data: [],
      errors: [
        {
          title: `Addon ${addonInstanceId} not found`,
          description: 'Addon not found',
        },
      ],
    };
  }
  const actualAddonCatalogId = id.split('.').slice(1).join('.');
  let addonCatalogs: AddonCatalog[] = [];
  try {
    addonCatalogs = await new Wrapper(addon).getAddonCatalog(
      type,
      actualAddonCatalogId
    );
  } catch (error) {
    return {
      success: false,
      data: [],
      errors: [
        {
          title: `[❌] ${getAddonName(addon)}`,
          description: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
  return { success: true, data: addonCatalogs, errors: [] };
}
