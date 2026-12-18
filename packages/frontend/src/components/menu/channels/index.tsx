import React from 'react';
import { BiRefresh, BiReset, BiUndo } from 'react-icons/bi';
import {
  LuArrowDownAZ,
  LuHash,
  LuLayers,
  LuPower,
  LuPowerOff,
  LuSquareCheck,
  LuTrash2,
} from 'react-icons/lu';
import { SearchIcon } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PageControls } from '@/components/shared/page-controls';
import { PRODUCT_DOCS_URL } from '@/constants/branding';
import { PageWrapper } from '@/components/shared/page-wrapper';
import { MergedCatalogsCard } from '../addons/_components/merged-catalogs';
import { SettingsCard } from '@/components/shared/settings-card';
import {
  ConfirmationDialog,
  useConfirmationDialog,
} from '@/components/shared/confirmation-dialog';
import { Button, IconButton } from '@/components/ui/button';
import { LoadingSpinner, Spinner } from '@/components/ui/loading-spinner';
import { Modal } from '@/components/ui/modal';
import { TextInput } from '@/components/ui/text-input';
import { Select } from '@/components/ui/select';
import { StaticTabs } from '@/components/ui/tabs';
import { useUserData } from '@/context/userData';
import { useDisclosure } from '@/hooks/disclosure';
import { channelsQuery, channelAlternativesQuery } from '@/lib/queries';
import {
  fetchChannels,
  type ChannelInfo,
  type ChannelsResponse,
} from '@/lib/api';
import { ChannelEditModal } from './_components/channel-edit-modal';
import {
  ChannelListItem,
  type ChannelListItemProps,
} from './_components/channel-list-item';
import { ChannelList } from './_components/channel-list';
import { ChannelMappingModal } from './_components/channel-mapping-modal';
import { ManualHlsModal } from './_components/manual-hls-modal';
import { NeedsReviewCard } from './_components/needs-review';
import { RemovedChannelsCard } from './_components/removed-channels';
import {
  type ChannelReviewFilter,
  type ChannelSortMode,
  countSuggestions,
  asChannelsResponse,
  moveChannelInOrder,
  buildVisibleChannelMappings,
  clearAutomaticChannelMappings,
  unlinkChannelStream,
  type ChannelMappingProjectionCache,
  filterChannelsByReview,
  findDuplicateGroups,
  getRemovedChannels,
  isVisibleChannelSuggestion,
  isManualStreamMapping,
  buildManualStreamChannelId,
  persistableManualStreamFields,
  declaredFromManualDetails,
  type ManualHlsDetails,
  sortChannels,
  groupChannelsBySource,
  channelHasPlayableStream,
  channelHasSchedule,
  MANUAL_STREAM_ADDON_ID,
  normalizeChannelGroup,
  resolveChannelGroup,
  parseStreamSourceKey,
  compareChannelScans,
  channelDiagnosticReport,
  sourceActions,
  matchesChannelFilters,
} from './utils';

export function ChannelsMenu() {
  const { userData, setUserData } = useUserData();
  const [search, setSearch] = React.useState('');
  const [groupFilter, setGroupFilter] = React.useState('');
  const [groupToMerge, setGroupToMerge] = React.useState('');
  const [groupToKeep, setGroupToKeep] = React.useState('');
  const groupMerges = userData.channelGroupMerges;
  const [countryFilter, setCountryFilter] = React.useState('');
  const [languageFilter, setLanguageFilter] = React.useState('');
  const [scanChanges, setScanChanges] = React.useState<ReturnType<
    typeof compareChannelScans
  > | null>(null);
  const [preferredSortMode, setSortMode] = React.useState<ChannelSortMode>();
  const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set());
  const [linkStreamTargets, setLinkStreamTargets] = React.useState<
    Record<string, string>
  >({});
  const [customizedIds, setCustomizedIds] = React.useState<Set<string>>(
    () =>
      new Set(
        (userData.channelMappings ?? [])
          .filter((mapping) => mapping.name || mapping.poster || mapping.group)
          .map((mapping) => mapping.id)
      )
  );
  const [mappingChannelId, setMappingChannelId] = React.useState<string | null>(
    null
  );
  const [editChannelId, setEditChannelId] = React.useState<string | null>(null);
  const [isMatchingStreams, setIsMatchingStreams] = React.useState(false);
  const [reviewFilter, setReviewFilter] =
    React.useState<ChannelReviewFilter>('all');
  const [channelsTab, setChannelsTab] = React.useState<'my' | 'removed'>('my');
  const mappingModal = useDisclosure(false);
  const editModal = useDisclosure(false);
  const manualHlsModal = useDisclosure(false);
  const [editingManualStream, setEditingManualStream] = React.useState<
    ChannelInfo['mappings'][number] | null
  >(null);
  const queryClient = useQueryClient();
  const userDataRef = React.useRef(userData);
  userDataRef.current = userData;
  const channelsConfigKey = React.useMemo(
    () =>
      JSON.stringify({
        presets: userData.presets,
        services: userData.services,
        parentConfig: userData.parentConfig,
      }),
    [userData.presets, userData.services, userData.parentConfig]
  );
  const queryOptions = channelsQuery(
    channelsConfigKey,
    () => userDataRef.current
  );
  const queryKey = queryOptions.queryKey;
  const query = useQuery(queryOptions);
  const [refreshError, setRefreshError] = React.useState<string | null>(null);
  const [sourceTest, setSourceTest] = React.useState<ChannelsResponse>();
  const [copyStatus, setCopyStatus] = React.useState('');
  const activeScan = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    setSourceTest(undefined);
    setRefreshError(null);
    setScanChanges(null);
    return () => activeScan.current?.abort();
  }, [channelsConfigKey]);
  const channelsResponse = React.useMemo(
    () => asChannelsResponse(query.data),
    [query.data]
  );
  const channels = channelsResponse.channels;
  const removedChannels = React.useMemo(
    () =>
      getRemovedChannels(
        userData.channelMappings,
        channelsResponse.removedChannels
      ),
    [userData.channelMappings, channelsResponse.removedChannels]
  );
  const isInitialLoading = query.isPending && channels.length === 0;
  const sourceProblems = React.useMemo(
    () =>
      channelsResponse.sources.filter(
        (source) => !source.ok || source.truncated
      ),
    [channelsResponse.sources]
  );
  const sourcesWithSkippedCatalogs = React.useMemo(
    () =>
      channelsResponse.sources.filter(
        (source) => (source.skippedCatalogs?.length ?? 0) > 0
      ),
    [channelsResponse.sources]
  );
  const unavailableBySource = React.useMemo(() => {
    const bySource = new Map<
      string,
      { addonId: string; addonName: string; count: number }
    >();
    for (const item of channelsResponse.unavailableStreams) {
      const current = bySource.get(item.addonId);
      if (current) {
        current.count += 1;
      } else {
        bySource.set(item.addonId, {
          addonId: item.addonId,
          addonName: item.addonName,
          count: 1,
        });
      }
    }
    return [...bySource.values()].sort((a, b) => b.count - a.count);
  }, [channelsResponse.unavailableStreams]);
  const failedSourceIds = React.useMemo(
    () => new Set(sourceProblems.map((source) => source.instanceId)),
    [sourceProblems]
  );
  // Streams missing from a source that already reported an error are covered
  // by the source warning; only surface the rest as a compact per-source note.
  const missingStreamsBySource = unavailableBySource.filter(
    (source) => !failedSourceIds.has(source.addonId)
  );
  const suggestionCount = React.useMemo(
    () => countSuggestions(channels),
    [channels]
  );
  const duplicateGroups = React.useMemo(
    () => findDuplicateGroups(channels),
    [channels]
  );
  const duplicateIds = React.useMemo(
    () => new Set(duplicateGroups.flatMap((group) => group.channelIds)),
    [duplicateGroups]
  );
  const noStreamCount = React.useMemo(
    () =>
      channels.filter(
        (channel) => channel.enabled && !channelHasPlayableStream(channel)
      ).length,
    [channels]
  );
  const noScheduleCount = React.useMemo(
    () =>
      channels.filter(
        (channel) => channel.enabled && !channelHasSchedule(channel)
      ).length,
    [channels]
  );

  const mappingProjectionCache = React.useRef<ChannelMappingProjectionCache>(
    new WeakMap()
  );
  const buildVisibleMappings = React.useCallback(
    (
      nextChannels: ChannelInfo[],
      currentMappings: typeof userData.channelMappings,
      extraCustomizedIds?: Iterable<string>
    ) => {
      const customized = new Set(customizedIds);
      for (const id of extraCustomizedIds ?? []) customized.add(id);

      return buildVisibleChannelMappings(
        nextChannels,
        currentMappings,
        customized,
        mappingProjectionCache.current
      );
    },
    [customizedIds]
  );

  const persistChannels = React.useCallback(
    (nextChannels: ChannelInfo[], extraCustomizedIds?: Iterable<string>) => {
      setUserData((current) => {
        const visibleMappings = buildVisibleMappings(
          nextChannels,
          current.channelMappings,
          extraCustomizedIds
        );
        const visibleIds = new Set(visibleMappings.map((item) => item.id));
        const hidden = (current.channelMappings ?? []).filter(
          (mapping) => mapping.hidden && !visibleIds.has(mapping.id)
        );
        const channelMappings = [...visibleMappings, ...hidden];
        if (
          (current.channelMappings ?? []).length === channelMappings.length &&
          channelMappings.every(
            (mapping, index) => mapping === current.channelMappings?.[index]
          )
        ) {
          return current;
        }
        return { ...current, channelMappings };
      });
    },
    [buildVisibleMappings, setUserData]
  );

  const refreshStreamMappings = React.useCallback(
    async (reset = false, refreshPresets?: string[], testOnly = false) => {
      if (activeScan.current) return;
      const controller = new AbortController();
      activeScan.current = controller;
      setIsMatchingStreams(true);
      setSourceTest(undefined);
      setRefreshError(null);
      try {
        await queryClient.cancelQueries({ queryKey });
        const previous = queryClient.getQueryData<ChannelsResponse>(queryKey);
        const current = userDataRef.current;
        const draft = reset
          ? {
              ...current,
              channelMappings: clearAutomaticChannelMappings(
                current.channelMappings
              ),
            }
          : current;
        const data = await fetchChannels(draft, {
          autoMatch: !testOnly,
          refresh: true,
          refreshPresets,
          inventoryId:
            refreshPresets && !testOnly
              ? previous?.scan?.inventoryId
              : undefined,
          testOnly,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (userDataRef.current !== current) {
          throw new Error(
            'Configuration changed during the scan. Refresh again to apply the latest draft.'
          );
        }
        if (testOnly) {
          setSourceTest(data);
          return;
        }
        if (previous) setScanChanges(compareChannelScans(previous, data));
        if (reset) {
          const visibleMappings = buildVisibleMappings(
            data.channels,
            draft.channelMappings
          );
          const visibleIds = new Set(
            visibleMappings.map((mapping) => mapping.id)
          );
          const hidden = (draft.channelMappings ?? []).filter(
            (mapping) => mapping.hidden && !visibleIds.has(mapping.id)
          );
          setUserData((latest) => ({
            ...latest,
            channelMappings: [...visibleMappings, ...hidden],
          }));
          setSelectedIds(new Set());
          setLinkStreamTargets({});
        }
        queryClient.setQueryData(queryKey, data);
        await queryClient.invalidateQueries({
          queryKey: ['channel-alternatives'],
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        // Keep the channels already on screen; just say why the refresh failed.
        setRefreshError(
          error instanceof Error ? error.message : 'Channel refresh failed'
        );
      } finally {
        activeScan.current = null;
        setIsMatchingStreams(false);
      }
    },
    [buildVisibleMappings, queryClient, queryKey, setUserData]
  );

  const resetMappingsConfirm = useConfirmationDialog({
    title: 'Clear mappings and rematch?',
    description:
      'Clear automatic mappings (including accepted suggestions) and previous rejections, then run matching again. Manual links, manual streams, channel customizations and removed channels are preserved. Changes stay in your draft until you click Save.',
    actionText: 'Clear and rematch',
    onConfirm: () => void refreshStreamMappings(true),
  });
  const failedPresets = [
    ...new Set(sourceProblems.flatMap((s) => (s.presetId ? [s.presetId] : []))),
  ];
  const retryFailed = useConfirmationDialog({
    title: 'Refresh failed sources?',
    description: `Refresh ${failedPresets.length} configured source(s): ${sourceProblems.map((s) => s.name).join(', ')}. Other sources reuse their inventory. Matching runs against your current draft.`,
    actionText: 'Refresh failed',
    onConfirm: () => void refreshStreamMappings(false, failedPresets),
  });

  const setChannels = (
    update: (channels: ChannelInfo[]) => ChannelInfo[],
    extraCustomizedIds?: Iterable<string>
  ) => {
    const current = asChannelsResponse(
      queryClient.getQueryData<ChannelsResponse>(queryKey)
    );
    const nextChannels = update(current.channels);
    queryClient.setQueryData(queryKey, {
      ...current,
      channels: nextChannels,
    });
    persistChannels(nextChannels, extraCustomizedIds);
  };

  const acceptSuggestion = (
    channelId: string,
    addonId: string,
    streamChannelId: string
  ) => {
    setChannels((current) =>
      current.map((channel) =>
        channel.id === channelId
          ? {
              ...channel,
              mappings: channel.mappings.map((mapping) =>
                mapping.addonId === addonId &&
                mapping.channelId === streamChannelId
                  ? { ...mapping, confidence: 1 }
                  : mapping
              ),
            }
          : channel
      )
    );
  };

  const rejectSuggestion = (
    channelId: string,
    addonId: string,
    streamChannelId: string
  ) => {
    setChannels((current) =>
      current.map((channel) => {
        if (channel.id !== channelId) return channel;
        const mapping = channel.mappings.find(
          (item) =>
            item.addonId === addonId && item.channelId === streamChannelId
        );
        if (!mapping) return channel;
        return {
          ...channel,
          mappings: channel.mappings.filter(
            (item) =>
              !(item.addonId === addonId && item.channelId === streamChannelId)
          ),
          rejectedStreams: [
            ...(channel.rejectedStreams ?? []),
            { addonId, channelId: mapping.channelId },
          ],
        };
      })
    );
  };

  const acceptAllSuggestions = (channelId: string) => {
    setChannels((current) =>
      current.map((channel) =>
        channel.id === channelId
          ? {
              ...channel,
              mappings: channel.mappings.map((mapping) =>
                isVisibleChannelSuggestion(mapping.confidence)
                  ? { ...mapping, confidence: 1 }
                  : mapping
              ),
            }
          : channel
      )
    );
  };

  const rejectAllSuggestions = (channelId: string) => {
    setChannels((current) =>
      current.map((channel) => {
        if (channel.id !== channelId) return channel;
        const suggestions = channel.mappings.filter((mapping) =>
          isVisibleChannelSuggestion(mapping.confidence)
        );
        if (suggestions.length === 0) return channel;
        const existing = new Set(
          (channel.rejectedStreams ?? []).map(
            (rejected) => `${rejected.addonId}\0${rejected.channelId}`
          )
        );
        const rejectedStreams = [
          ...(channel.rejectedStreams ?? []),
          ...suggestions
            .filter(
              (mapping) =>
                !existing.has(`${mapping.addonId}\0${mapping.channelId}`)
            )
            .map((mapping) => ({
              addonId: mapping.addonId,
              channelId: mapping.channelId,
            })),
        ];
        return {
          ...channel,
          mappings: channel.mappings.filter(
            (mapping) => !isVisibleChannelSuggestion(mapping.confidence)
          ),
          rejectedStreams,
        };
      })
    );
  };

  const splitMapping = (
    channelId: string,
    addonId: string,
    streamChannelId: string
  ) => {
    updateChannel(channelId, (channel) =>
      unlinkChannelStream(channel, addonId, streamChannelId)
    );
  };

  const linkStreamSource = (channelId: string) => {
    const sourceKey = linkStreamTargets[channelId];
    if (!sourceKey) return;
    const parsed = parseStreamSourceKey(sourceKey);
    if (!parsed) return;
    const { addonId, streamChannelId } = parsed;
    setChannels((current) =>
      current.map((channel) => {
        if (channel.id !== channelId) return channel;
        const source = mappingChannel?.availableStreamSources?.find(
          (item) =>
            item.addonId === addonId && item.channelId === streamChannelId
        );
        if (!source) return channel;
        return {
          ...channel,
          mappings: [
            ...channel.mappings,
            {
              id: source.channelId,
              addonId: source.addonId,
              addonName: source.addonName,
              channelId: source.channelId,
              name: source.name,
              poster: source.poster,
              confidence: 0,
              enabled: true,
              epgProvider: false,
              canStream: true,
            },
          ],
          rejectedStreams: channel.rejectedStreams?.filter(
            (item) =>
              !(item.addonId === addonId && item.channelId === streamChannelId)
          ),
          availableStreamSources: channel.availableStreamSources?.filter(
            (item) =>
              !(item.addonId === addonId && item.channelId === streamChannelId)
          ),
        };
      })
    );
    setLinkStreamTargets((current) => ({ ...current, [channelId]: '' }));
  };

  const saveManualStream = (
    channelId: string,
    details: ManualHlsDetails,
    previousChannelId?: string
  ) => {
    const streamChannelId = buildManualStreamChannelId(details.url);
    const fields = persistableManualStreamFields(details);
    setChannels((current) =>
      current.map((channel) => {
        if (channel.id !== channelId) return channel;
        const duplicate = channel.mappings.some(
          (mapping) =>
            isManualStreamMapping(mapping) &&
            mapping.url === details.url &&
            mapping.channelId !== previousChannelId
        );
        if (duplicate) return channel;
        const nextMapping = {
          id: streamChannelId,
          addonId: MANUAL_STREAM_ADDON_ID,
          addonName: 'Manual HLS',
          channelId: streamChannelId,
          poster: null as string | null,
          confidence: 0,
          enabled: true,
          epgProvider: false,
          canStream: true,
          ...fields,
          declared: declaredFromManualDetails(details),
        };
        if (previousChannelId) {
          return {
            ...channel,
            mappings: channel.mappings.map((mapping) =>
              mapping.channelId === previousChannelId
                ? {
                    ...nextMapping,
                    poster: mapping.poster ?? null,
                    enabled: mapping.enabled,
                  }
                : mapping
            ),
          };
        }
        return {
          ...channel,
          mappings: [...channel.mappings, nextMapping],
        };
      })
    );
  };

  const setCanonical = (channelId: string, addonId: string) => {
    setChannels((current) =>
      current.map((channel) => {
        if (channel.id !== channelId) return channel;
        const mapping = channel.mappings.find(
          (candidate) => candidate.addonId === addonId
        );
        return mapping
          ? {
              ...channel,
              id: mapping.channelId,
              name: mapping.name,
              poster: mapping.poster,
              canonicalAddonId: mapping.addonId,
            }
          : channel;
      })
    );
  };

  const updateChannel = (
    channelId: string,
    update: (channel: ChannelInfo) => ChannelInfo,
    extraCustomizedIds?: Iterable<string>
  ) => {
    setChannels(
      (current) =>
        current.map((channel) =>
          channel.id === channelId ? update(channel) : channel
        ),
      extraCustomizedIds
    );
  };

  const removeChannels = (channelIds: Iterable<string>) => {
    const ids = new Set(channelIds);
    const channelsById = new Map(
      channels.map((channel) => [channel.id, channel])
    );
    const nextChannels = channels.filter((channel) => !ids.has(channel.id));
    const currentResponse = asChannelsResponse(
      queryClient.getQueryData<ChannelsResponse>(queryKey)
    );
    queryClient.setQueryData(queryKey, {
      ...currentResponse,
      channels: nextChannels,
      removedChannels: [
        ...currentResponse.removedChannels.filter(
          (channel) => !ids.has(channel.id)
        ),
        ...[...ids].flatMap((id) => {
          const channel = channelsById.get(id);
          return channel
            ? [
                {
                  id,
                  name: channel.name,
                  poster: channel.poster ?? undefined,
                  sourceName: channel.sourceName,
                },
              ]
            : [];
        }),
      ],
    });
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
    setUserData((current) => {
      const mappingsById = new Map(
        (current.channelMappings ?? []).map((mapping) => [mapping.id, mapping])
      );
      const visibleMappings = buildVisibleMappings(
        nextChannels,
        current.channelMappings
      ).filter((mapping) => !ids.has(mapping.id));
      const hidden = [
        ...(current.channelMappings ?? []).filter(
          (mapping) => mapping.hidden && !ids.has(mapping.id)
        ),
        ...[...ids].map((id) => {
          const previous = mappingsById.get(id);
          const channel = channelsById.get(id);
          return {
            ...previous,
            id,
            hidden: true as const,
            enabled: false,
            name: channel?.name ?? previous?.name,
            poster: channel?.poster ?? previous?.poster ?? undefined,
            canonicalAddonId:
              channel?.canonicalAddonId ?? previous?.canonicalAddonId,
          };
        }),
      ];
      return { ...current, channelMappings: [...visibleMappings, ...hidden] };
    });
  };

  const restoreChannels = (channelIds: Iterable<string>) => {
    const ids = new Set(channelIds);
    const nextUserData = {
      ...userData,
      channelMappings: (userData.channelMappings ?? []).map((mapping) =>
        ids.has(mapping.id)
          ? { ...mapping, hidden: false, enabled: true }
          : mapping
      ),
    };
    userDataRef.current = nextUserData;
    setUserData(() => nextUserData);
    void queryClient.invalidateQueries({ queryKey });
  };

  const removeChannel = (channelId: string) => {
    removeChannels([channelId]);
  };

  const saveChannelEdit = (
    channelId: string,
    name: string,
    poster: string,
    group: string,
    epgSource?: ChannelInfo['epgSource'],
    epgMode?: ChannelInfo['epgMode'],
    epgFallbackSources?: ChannelInfo['epgFallbackSources']
  ) => {
    setCustomizedIds((current) => new Set(current).add(channelId));
    updateChannel(
      channelId,
      (channel) => ({
        ...channel,
        name,
        poster: poster || null,
        group: normalizeChannelGroup(group) || channel.sourceGroup,
        epgSource,
        epgMode,
        epgFallbackSources,
      }),
      [channelId]
    );
  };

  const reviewedChannels = React.useMemo(() => {
    const reviewed = filterChannelsByReview(
      channels,
      reviewFilter,
      duplicateIds
    );
    if (!groupMerges) return reviewed;
    return reviewed.map((channel) => {
      const group = resolveChannelGroup(channel.group, groupMerges);
      return group === channel.group ? channel : { ...channel, group };
    });
  }, [channels, reviewFilter, duplicateIds, groupMerges]);
  const knownGroups = React.useMemo(() => {
    const groups = new Set<string>();
    for (const channel of channels) {
      const group = resolveChannelGroup(channel.group, groupMerges);
      if (group) groups.add(group);
    }
    return [...groups].sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: 'base' })
    );
  }, [channels, groupMerges]);
  const groupOptions = knownGroups.map((group) => ({
    value: group,
    label: group,
  }));
  const groupMergeEntries = Object.entries(groupMerges ?? {});

  const updateGroupMerge = (from: string, to?: string) => {
    setUserData((current) => {
      const channelGroupMerges = { ...current.channelGroupMerges };
      if (to) channelGroupMerges[from] = to;
      else delete channelGroupMerges[from];
      return {
        ...current,
        channelGroupMerges: Object.keys(channelGroupMerges).length
          ? channelGroupMerges
          : undefined,
      };
    });
    setGroupFilter('');
    setGroupToMerge('');
    setGroupToKeep('');
  };
  const searchQuery = React.useDeferredValue(search.trim().toLowerCase());
  const knownCountries = React.useMemo(
    () =>
      [
        ...new Set(
          channels.flatMap((channel) =>
            channel.country ? [channel.country] : []
          )
        ),
      ].sort(),
    [channels]
  );
  const knownLanguages = React.useMemo(
    () =>
      [
        ...new Set(
          channels.flatMap((channel) =>
            channel.language ? [channel.language] : []
          )
        ),
      ].sort(),
    [channels]
  );
  const hasSourceNumbers = React.useMemo(
    () => channels.some((channel) => channel.channelNumber !== undefined),
    [channels]
  );
  const sortMode =
    preferredSortMode ??
    (userData.channelOrder?.length || hasSourceNumbers
      ? 'number'
      : 'alphabetical');
  const filteredChannels = React.useMemo(
    () =>
      sortChannels(
        reviewedChannels.filter((channel) => {
          if (
            searchQuery &&
            !channel.name.toLowerCase().includes(searchQuery)
          ) {
            return false;
          }
          return matchesChannelFilters(channel, {
            group: groupFilter,
            country: countryFilter,
            language: languageFilter,
          });
        }),
        sortMode,
        userData.channelOrder
      ),
    [
      reviewedChannels,
      searchQuery,
      groupFilter,
      countryFilter,
      languageFilter,
      sortMode,
      userData.channelOrder,
    ]
  );
  const groupedChannels = React.useMemo(
    () =>
      sortMode === 'source' ? groupChannelsBySource(filteredChannels) : null,
    [sortMode, filteredChannels]
  );

  const visibleIds = filteredChannels.map((channel) => channel.id);

  const moveChannel = (from: number, to: number) => {
    if (from === to) return;
    setUserData((current) => {
      const orderedIds = sortChannels(
        channels,
        'number',
        current.channelOrder
      ).map((channel) => channel.id);
      const channelOrder = [
        ...new Set([...(current.channelOrder ?? []), ...orderedIds]),
      ];
      return {
        ...current,
        channelOrder: moveChannelInOrder(channelOrder, visibleIds, from, to),
      };
    });
  };

  const isAllSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
  const hasSelection = selectedIds.size > 0;
  const selectedChannels = channels.filter((channel) =>
    selectedIds.has(channel.id)
  );
  const toggleWillEnable = selectedChannels.some((channel) => !channel.enabled);
  const selectedMappingChannel =
    channels.find((channel) => channel.id === mappingChannelId) ?? null;
  const alternativesQuery = useQuery({
    ...channelAlternativesQuery(
      channelsConfigKey,
      mappingChannelId,
      selectedMappingChannel?.canonicalAddonId,
      () => userDataRef.current
    ),
    enabled: Boolean(selectedMappingChannel && mappingModal.isOpen),
  });
  const mappingChannel = React.useMemo(() => {
    if (!selectedMappingChannel) return null;
    const used = new Set(
      selectedMappingChannel.mappings.map(
        (mapping) => `${mapping.addonId}\0${mapping.channelId}`
      )
    );
    const sources = new Map(
      [
        ...(alternativesQuery.data?.sources ?? []),
        ...(selectedMappingChannel.availableStreamSources ?? []),
      ].map((source) => [`${source.addonId}\0${source.channelId}`, source])
    );
    return {
      ...selectedMappingChannel,
      availableStreamSources: [...sources]
        .filter(([key]) => !used.has(key))
        .map(([, source]) => source),
    };
  }, [selectedMappingChannel, alternativesQuery.data]);
  const editChannel =
    channels.find((channel) => channel.id === editChannelId) ?? null;
  const editAlternativesQuery = useQuery({
    ...channelAlternativesQuery(
      channelsConfigKey,
      editChannelId,
      editChannel?.canonicalAddonId,
      () => userDataRef.current
    ),
    enabled: Boolean(editChannel && editModal.isOpen),
  });

  const toggleSelectAll = () => {
    if (isAllSelected) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(visibleIds));
  };

  const toggleSelection = (channelId: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(channelId)) next.delete(channelId);
      else next.add(channelId);
      return next;
    });
  };

  const batchToggleEnabled = () => {
    const nextValue = toggleWillEnable;
    setChannels((current) =>
      current.map((channel) =>
        selectedIds.has(channel.id)
          ? { ...channel, enabled: nextValue }
          : channel
      )
    );
  };

  const batchRemove = () => {
    removeChannels(selectedIds);
    setSelectedIds(new Set());
  };

  const openMappings = (channelId: string) => {
    setMappingChannelId(channelId);
    mappingModal.open();
  };

  const openEdit = (channelId: string) => {
    setEditChannelId(channelId);
    editModal.open();
  };

  const renderChannel = (
    channel: ChannelInfo,
    rowProps: ChannelListItemProps['rowProps'],
    sortableId?: string
  ) => (
    <ChannelListItem
      key={`${channel.canonicalAddonId}:${channel.id}`}
      rowProps={rowProps}
      channel={channel}
      sortableId={sortableId}
      isSelected={selectedIds.has(channel.id)}
      onToggleSelect={() => toggleSelection(channel.id)}
      onToggleEnabled={(enabled) => {
        updateChannel(channel.id, (item) => ({ ...item, enabled }));
      }}
      onOpenMappings={() => openMappings(channel.id)}
      onEdit={() => openEdit(channel.id)}
      onRemove={() => removeChannel(channel.id)}
    />
  );

  const report = React.useMemo(
    () => channelDiagnosticReport(sourceTest ?? channelsResponse),
    [channelsResponse, sourceTest]
  );
  const canRefreshSource =
    !!channelsResponse.scan?.inventoryId &&
    !isMatchingStreams &&
    !query.isFetching;
  return (
    <PageWrapper className="space-y-4 p-4 sm:p-8">
      <MergedCatalogsCard channels={channels} />
      <div className="flex w-full items-center">
        <div>
          <h2>Channels</h2>
          <p className="text-[--muted]">
            Channels load from your metadata provider. Use refresh to scan
            stream sources and generate mapping suggestions.
          </p>
        </div>
        <div className="hidden lg:ml-auto lg:block">
          <PageControls />
        </div>
      </div>

      <SettingsCard
        title="Channels"
        description={
          channelsTab === 'removed'
            ? 'These channels are hidden from the catalog. Restore one to put it back in My Channels.'
            : 'Manage channels, review mappings, and choose EPG guides.'
        }
        action={
          channelsTab === 'removed' ? (
            <Button
              size="sm"
              intent="primary-subtle"
              leftIcon={<BiUndo />}
              onClick={() =>
                restoreChannels(removedChannels.map((channel) => channel.id))
              }
              disabled={removedChannels.length === 0}
            >
              Restore all
            </Button>
          ) : (
            <div className="flex items-center gap-1 sm:gap-2">
              <IconButton
                className="h-8 w-8 sm:h-10 sm:w-10"
                rounded
                intent={sortMode === 'source' ? 'primary' : 'primary-subtle'}
                icon={<LuLayers className="h-5 w-5" />}
                onClick={() => setSortMode('source')}
                disabled={channels.length === 0}
                title="Group by source"
              />
              <IconButton
                className="h-8 w-8 sm:h-10 sm:w-10"
                rounded
                intent={
                  sortMode === 'alphabetical' ? 'primary' : 'primary-subtle'
                }
                icon={<LuArrowDownAZ className="h-5 w-5" />}
                onClick={() => setSortMode('alphabetical')}
                disabled={channels.length === 0}
                title="Sort alphabetically"
              />
              <IconButton
                className="h-8 w-8 sm:h-10 sm:w-10"
                rounded
                intent={sortMode === 'number' ? 'primary' : 'primary-subtle'}
                icon={<LuHash className="h-5 w-5" />}
                onClick={() => setSortMode('number')}
                disabled={channels.length === 0}
                title="Sort by channel number or custom order"
              />
              <IconButton
                className="h-8 w-8 sm:h-10 sm:w-10"
                rounded
                intent={isAllSelected ? 'primary' : 'primary-subtle'}
                icon={<LuSquareCheck className="h-5 w-5" />}
                onClick={toggleSelectAll}
                disabled={filteredChannels.length === 0}
                title={isAllSelected ? 'Deselect all' : 'Select all'}
              />
              <IconButton
                className="h-8 w-8 sm:h-10 sm:w-10"
                rounded
                intent="primary-subtle"
                icon={
                  <span className="flex h-5 w-5 items-center justify-center">
                    {isMatchingStreams ? (
                      <Spinner className="h-5 w-5 mr-0" />
                    ) : (
                      <BiRefresh className="h-5 w-5" />
                    )}
                  </span>
                }
                onClick={() => void refreshStreamMappings()}
                disabled={isMatchingStreams || isInitialLoading}
                title="Scan stream sources and match channels"
              />
              <IconButton
                className="h-8 w-8 sm:h-10 sm:w-10"
                rounded
                intent="alert-subtle"
                icon={<BiReset className="h-5 w-5" />}
                onClick={resetMappingsConfirm.open}
                disabled={isMatchingStreams || isInitialLoading}
                title="Clear mappings and rematch"
                aria-label="Clear mappings and rematch"
              />
            </div>
          )
        }
      >
        <StaticTabs
          className="mb-4 h-10 w-fit max-w-full rounded-full border"
          triggerClass="px-3 py-1 text-xs"
          items={[
            {
              name: `My Channels (${channels.length})`,
              isCurrent: channelsTab === 'my',
              onClick: () => setChannelsTab('my'),
            },
            {
              name: `Removed (${removedChannels.length})`,
              isCurrent: channelsTab === 'removed',
              onClick: () => setChannelsTab('removed'),
            },
          ]}
        />

        {channelsTab === 'removed' ? (
          <RemovedChannelsCard
            channels={removedChannels}
            onRestore={restoreChannels}
          />
        ) : (
          <>
            {isMatchingStreams && (
              <Button
                size="sm"
                intent="gray"
                onClick={() => activeScan.current?.abort()}
              >
                Cancel scan
              </Button>
            )}
            {channelsResponse.sources.length > 0 && (
              <details className="mb-4 rounded-md border px-3 py-2 text-sm">
                <summary className="cursor-pointer font-medium">
                  Sources ({channelsResponse.sources.length}) ·{' '}
                  {sourceProblems.length} failed or incomplete
                  {channelsResponse.scan &&
                    ` · ${channelsResponse.scan.durationMs} ms`}
                </summary>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {failedPresets.length > 0 && (
                    <Button
                      size="sm"
                      intent="primary-subtle"
                      disabled={!canRefreshSource}
                      onClick={retryFailed.open}
                    >
                      Retry failed ({failedPresets.length})
                    </Button>
                  )}
                  <Button
                    size="sm"
                    intent="gray"
                    disabled={isMatchingStreams || query.isFetching}
                    onClick={() => void refreshStreamMappings()}
                  >
                    Refresh all
                  </Button>
                  <Modal
                    title={
                      sourceTest ? 'Source test report' : 'Channel scan report'
                    }
                    description="Review the exact JSON before sharing. Names, URLs, IDs from your configuration, credentials and raw provider messages are excluded."
                    trigger={
                      <Button size="sm" intent="gray">
                        Preview diagnostics
                      </Button>
                    }
                    onOpenChange={() => setCopyStatus('')}
                  >
                    <pre className="max-h-80 overflow-auto rounded-md border p-3 text-xs">
                      {report}
                    </pre>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(report);
                            setCopyStatus('Copied');
                          } catch {
                            setCopyStatus(
                              'Clipboard unavailable. Select the text above or download it.'
                            );
                          }
                        }}
                      >
                        Copy report
                      </Button>
                      <Button
                        size="sm"
                        intent="gray"
                        onClick={() => {
                          const link = document.createElement('a');
                          link.href = URL.createObjectURL(
                            new Blob([report], { type: 'application/json' })
                          );
                          link.download = 'aiolivetv-diagnostics.json';
                          link.click();
                          setTimeout(
                            () => URL.revokeObjectURL(link.href),
                            1000
                          );
                        }}
                      >
                        Download JSON
                      </Button>
                      <span role="status">{copyStatus}</span>
                    </div>
                  </Modal>
                  <a
                    className="text-xs underline"
                    href={`${PRODUCT_DOCS_URL}/troubleshooting#source-diagnostics`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Troubleshooting
                  </a>
                </div>
                <p className="my-2 text-xs text-[--muted]">
                  Test checks one configured source without replacing channels.
                  Refresh updates all catalogs from that source and runs
                  matching again.
                  {!channelsResponse.scan?.inventoryId &&
                    ' Selective refresh is unavailable for this inventory. Use Refresh all.'}
                </p>
                {sourceTest && (
                  <div
                    role="status"
                    className="mb-2 rounded-md border p-2 text-xs"
                  >
                    {sourceTest.sources.length === 0 &&
                      'No scannable catalogs returned.'}
                    {sourceTest.sources.map((s) => (
                      <p key={s.instanceId}>
                        Test · {s.name}:{' '}
                        {s.ok && !s.truncated ? 'OK' : 'Failed'} ·{' '}
                        {s.channelCount} channels · {s.streamCount} streams ·{' '}
                        {s.durationMs} ms. {s.issue && sourceActions[s.issue]}
                      </p>
                    ))}
                    <Button
                      size="sm"
                      intent="gray"
                      onClick={() => setSourceTest(undefined)}
                    >
                      Dismiss test
                    </Button>
                  </div>
                )}
                {channelsResponse.sources.map((s, index) => (
                  <div
                    key={s.instanceId}
                    className="flex flex-wrap items-center justify-between gap-2 border-t py-3"
                  >
                    <div className="min-w-0 flex-1 basis-56 break-words">
                      <p className="font-medium">
                        {index + 1}. {s.name} ·{' '}
                        {s.truncated
                          ? 'Partial'
                          : !s.ok
                            ? 'Failed'
                            : s.issue === 'no_epg'
                              ? 'No EPG'
                              : 'OK'}
                        {s.cached && ' · Cached inventory'}
                      </p>
                      <p className="text-xs text-[--muted]">
                        {s.channelCount} channels · {s.streamCount} streams
                        {s.programCount !== undefined &&
                          ` · ${s.programCount} programmes`}{' '}
                        · {s.stage} · {s.durationMs} ms
                      </p>
                      <p className="text-xs text-[--muted]">
                        Last successful scan:{' '}
                        {s.lastSuccessAt
                          ? new Date(s.lastSuccessAt).toLocaleString()
                          : 'Not available'}
                      </p>
                      {s.issue && (
                        <p className="text-xs text-amber-400">
                          {sourceActions[s.issue]}
                        </p>
                      )}
                    </div>
                    {s.presetId && (
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          intent="gray"
                          disabled={isMatchingStreams || query.isFetching}
                          onClick={() =>
                            void refreshStreamMappings(
                              false,
                              [s.presetId!],
                              true
                            )
                          }
                        >
                          Test
                        </Button>
                        <Button
                          size="sm"
                          intent="primary-subtle"
                          disabled={!canRefreshSource}
                          onClick={() =>
                            void refreshStreamMappings(false, [s.presetId!])
                          }
                        >
                          Refresh
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </details>
            )}
            {channels.length > 0 ? (
              <div className="mb-4">
                <NeedsReviewCard
                  filter={reviewFilter}
                  onFilterChange={setReviewFilter}
                  channels={channels}
                  noStreamCount={noStreamCount}
                  duplicateGroups={duplicateGroups}
                  noScheduleCount={noScheduleCount}
                />
              </div>
            ) : null}
            {channels.length > 0 || groupMergeEntries.length > 0 ? (
              <div className="mb-4 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-[140px] flex-1">
                    <TextInput
                      value={search}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                        setSearch(e.target.value)
                      }
                      placeholder="Search channels..."
                      leftIcon={<SearchIcon className="h-4 w-4" />}
                      aria-label="Search channels"
                    />
                  </div>
                  {knownGroups.length > 0 ? (
                    <div className="w-full sm:w-56">
                      <Select
                        options={[
                          { value: 'all', label: 'All groups' },
                          ...groupOptions,
                        ]}
                        value={groupFilter || 'all'}
                        onValueChange={(value) =>
                          setGroupFilter(value === 'all' ? '' : value)
                        }
                        placeholder="Filter by group"
                        aria-label="Filter by group"
                      />
                    </div>
                  ) : null}
                  {knownGroups.length > 1 || groupMergeEntries.length > 0 ? (
                    <Modal
                      trigger={
                        <Button id="channelGroupMerges" size="sm" intent="gray">
                          Merge groups
                        </Button>
                      }
                      onOpenChange={(open) => {
                        if (!open) {
                          setGroupToMerge('');
                          setGroupToKeep('');
                        }
                      }}
                      title="Merge groups"
                      description="Choose which group name to keep in Channels and Stremio. Use Save to apply your changes."
                    >
                      <div className="space-y-4">
                        {knownGroups.length > 1 ? (
                          <>
                            <Select
                              label="Group to merge"
                              aria-label="Group to merge"
                              options={groupOptions}
                              value={groupToMerge}
                              onValueChange={(group) => {
                                setGroupToMerge(group);
                                if (group === groupToKeep) setGroupToKeep('');
                              }}
                              placeholder="Select a group"
                            />
                            <Select
                              label="Group to keep"
                              aria-label="Group to keep"
                              options={groupOptions.filter(
                                ({ value }) => value !== groupToMerge
                              )}
                              value={groupToKeep}
                              onValueChange={setGroupToKeep}
                              placeholder="Select a group"
                            />
                            <Button
                              disabled={
                                !knownGroups.includes(groupToMerge) ||
                                !knownGroups.includes(groupToKeep) ||
                                groupToMerge === groupToKeep
                              }
                              onClick={() =>
                                updateGroupMerge(groupToMerge, groupToKeep)
                              }
                            >
                              Merge
                            </Button>
                          </>
                        ) : null}
                        {groupMergeEntries.length > 0 ? (
                          <ul className="space-y-2" aria-label="Group merges">
                            {groupMergeEntries.map(([from, to]) => (
                              <li
                                key={from}
                                className="flex items-center justify-between gap-2"
                              >
                                <span className="min-w-0 break-words">
                                  {from} → {to}
                                </span>
                                <Button
                                  size="sm"
                                  intent="gray"
                                  aria-label={`Undo merge of ${from} into ${to}`}
                                  onClick={() => updateGroupMerge(from)}
                                >
                                  Undo
                                </Button>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    </Modal>
                  ) : null}
                  {[
                    {
                      label: 'country',
                      values: knownCountries,
                      value: countryFilter,
                      setValue: setCountryFilter,
                    },
                    {
                      label: 'language',
                      values: knownLanguages,
                      value: languageFilter,
                      setValue: setLanguageFilter,
                    },
                  ]
                    .filter((filter) => filter.values.length > 0)
                    .map((filter) => (
                      <div key={filter.label} className="w-full sm:w-44">
                        <Select
                          options={[
                            {
                              value: '__all__',
                              label: `All ${filter.label === 'country' ? 'countries' : 'languages'}`,
                            },
                            ...filter.values.map((value) => ({
                              value,
                              label: value,
                            })),
                          ]}
                          value={filter.value || '__all__'}
                          onValueChange={(value) =>
                            filter.setValue(value === '__all__' ? '' : value)
                          }
                          aria-label={`Filter by ${filter.label}`}
                        />
                      </div>
                    ))}
                  {hasSelection ? (
                    <div className="flex animate-in fade-in items-center gap-1.5 duration-150">
                      <span className="whitespace-nowrap text-xs font-semibold text-[--brand]">
                        {selectedIds.size} selected
                      </span>
                      <IconButton
                        size="sm"
                        rounded
                        intent="primary-subtle"
                        icon={
                          toggleWillEnable ? (
                            <LuPower className="h-3.5 w-3.5" />
                          ) : (
                            <LuPowerOff className="h-3.5 w-3.5" />
                          )
                        }
                        onClick={batchToggleEnabled}
                        title={
                          toggleWillEnable
                            ? 'Enable selected'
                            : 'Disable selected'
                        }
                      />
                      <IconButton
                        size="sm"
                        rounded
                        intent="alert-subtle"
                        icon={<LuTrash2 className="h-3.5 w-3.5" />}
                        onClick={batchRemove}
                        title="Remove selected"
                      />
                    </div>
                  ) : null}
                </div>
                {isMatchingStreams ? (
                  <p className="text-xs text-[--muted]">
                    Scanning stream sources and matching channels...
                  </p>
                ) : null}
                {suggestionCount > 0 ? (
                  <p className="text-xs text-amber-400">
                    {suggestionCount} mapping suggestion
                    {suggestionCount === 1 ? '' : 's'} pending review across all
                    channels.
                  </p>
                ) : null}
              </div>
            ) : null}

            {scanChanges ? (
              <details className="mb-4 rounded-md border border-[--border] px-3 py-2 text-sm">
                <summary>
                  Last refresh: {scanChanges.added.length} added,{' '}
                  {scanChanges.removed.length} missing,{' '}
                  {scanChanges.changed.length} changed
                </summary>
                {scanChanges.incomplete ? (
                  <p className="mt-2 text-[--muted]">
                    Some sources were incomplete. Missing channels from those
                    sources are not counted.
                  </p>
                ) : null}
                <p className="mt-2 text-[--muted]">
                  Your mappings and customizations are preserved. Changes stay
                  in the draft until Save.
                </p>
                {(['added', 'removed', 'changed'] as const).map((kind) =>
                  scanChanges[kind].length ? (
                    <p key={kind} className="mt-2 break-words">
                      {kind === 'removed'
                        ? 'Missing'
                        : kind === 'added'
                          ? 'Added'
                          : 'Changed'}
                      :{' '}
                      {scanChanges[kind]
                        .slice(0, 50)
                        .map((channel) => channel.name)
                        .join(', ')}
                      {scanChanges[kind].length > 50 ? '…' : ''}
                    </p>
                  ) : null
                )}
              </details>
            ) : null}
            {refreshError ? (
              <p className="rounded-md border border-red-500/40 px-3 py-2 text-sm text-red-400">
                Refresh failed: {refreshError}
              </p>
            ) : null}

            {!isInitialLoading &&
            (channelsResponse.scan?.truncated ||
              channelsResponse.scan?.matchingTruncated ||
              sourceProblems.length > 0 ||
              sourcesWithSkippedCatalogs.length > 0 ||
              unavailableBySource.length > 0) ? (
              <div className="space-y-1 rounded-md border border-amber-500/40 px-3 py-2 text-xs">
                {channelsResponse.scan?.truncated ? (
                  <p className="text-amber-400">
                    The scan reached a safety limit and returned partial results
                    after {Math.round(channelsResponse.scan.durationMs / 1000)}
                    s.
                  </p>
                ) : null}
                {channelsResponse.scan?.matchingTruncated ? (
                  <p className="text-amber-400">
                    Automatic matching reached a safety limit. Some channels
                    still need review; you can link their streams manually.
                  </p>
                ) : null}
                {sourceProblems.map((source) => {
                  const missing =
                    unavailableBySource.find(
                      (item) => item.addonId === source.instanceId
                    )?.count ?? 0;
                  return (
                    <p key={source.instanceId} className="text-amber-400">
                      <span className="font-semibold">{source.name}</span>
                      {missing > 0
                        ? ` — ${missing} mapped stream${missing === 1 ? '' : 's'} unavailable`
                        : ''}
                      {source.issue || source.truncated
                        ? `: ${source.issue ? sourceActions[source.issue] : 'stopped early'}`
                        : ''}
                    </p>
                  );
                })}
                {missingStreamsBySource.map((source) => (
                  <p key={source.addonId} className="text-amber-400/90">
                    <span className="font-semibold">{source.addonName}</span>:{' '}
                    {source.count} mapped stream
                    {source.count === 1 ? '' : 's'} were not returned in this
                    scan
                  </p>
                ))}
                {sourcesWithSkippedCatalogs.map((source) => (
                  <p
                    key={`${source.instanceId}-skipped`}
                    className="text-[--muted]"
                  >
                    {source.name}: skipped catalogs that need input the scan
                    cannot give — {source.skippedCatalogs?.join(', ')}
                  </p>
                ))}
              </div>
            ) : null}

            {isInitialLoading ? (
              <div className="flex flex-col items-center gap-3 py-16">
                <LoadingSpinner />
                <p className="text-xs text-[--muted]">
                  Scanning sources. This can take a few minutes with large
                  guides; it will stop on its own if a source is too slow.
                </p>
              </div>
            ) : query.error ? (
              <p className="py-8 text-center text-red-400">
                {query.error.message}
              </p>
            ) : filteredChannels.length === 0 ? (
              <p className="py-8 text-center text-[--muted]">
                {channels.length === 0
                  ? 'Add a Live TV addon, XMLTV guide, or M3U playlist on the Addons page.'
                  : reviewedChannels.length === 0
                    ? 'No channels in this review list.'
                    : 'No channels match your search.'}
              </p>
            ) : (
              <>
                {sortMode === 'number' && filteredChannels.length > 1 && (
                  <p className="mb-2 text-xs text-[--muted]">
                    Drag channels into order, then Save to apply it.
                  </p>
                )}
                <ChannelList
                  channels={filteredChannels}
                  groups={groupedChannels}
                  resetKey={`${searchQuery}\0${groupFilter}\0${reviewFilter}\0${sortMode}`}
                  renderChannel={renderChannel}
                  onReorder={
                    sortMode === 'number' && filteredChannels.length > 1
                      ? moveChannel
                      : undefined
                  }
                />
              </>
            )}
          </>
        )}
      </SettingsCard>

      <ConfirmationDialog {...resetMappingsConfirm} />
      <ConfirmationDialog {...retryFailed} />
      <ChannelMappingModal
        channel={mappingChannel}
        loadingSources={alternativesQuery.isFetching}
        sourcesError={alternativesQuery.error?.message}
        sourcesWarning={alternativesQuery.data?.warning}
        onRetrySources={() => void alternativesQuery.refetch()}
        open={mappingModal.isOpen}
        onOpenChange={(open) => {
          if (open) mappingModal.open();
          else {
            if (manualHlsModal.isOpen) return;
            mappingModal.close();
            setMappingChannelId(null);
          }
        }}
        linkStreamTarget={
          mappingChannelId ? (linkStreamTargets[mappingChannelId] ?? '') : ''
        }
        onLinkStreamTargetChange={(value) => {
          if (!mappingChannelId) return;
          setLinkStreamTargets((current) => ({
            ...current,
            [mappingChannelId]: value,
          }));
        }}
        onAcceptSuggestion={(addonId, streamChannelId) => {
          if (!mappingChannelId) return;
          acceptSuggestion(mappingChannelId, addonId, streamChannelId);
        }}
        onRejectSuggestion={(addonId, streamChannelId) => {
          if (!mappingChannelId) return;
          rejectSuggestion(mappingChannelId, addonId, streamChannelId);
        }}
        onAcceptAllSuggestions={() => {
          if (!mappingChannelId) return;
          acceptAllSuggestions(mappingChannelId);
        }}
        onRejectAllSuggestions={() => {
          if (!mappingChannelId) return;
          rejectAllSuggestions(mappingChannelId);
        }}
        onSplitMapping={(addonId, streamChannelId) => {
          if (!mappingChannelId) return;
          splitMapping(mappingChannelId, addonId, streamChannelId);
        }}
        onLinkStreamSource={() => {
          if (!mappingChannelId) return;
          linkStreamSource(mappingChannelId);
        }}
        onAddManualStream={() => {
          setEditingManualStream(null);
          manualHlsModal.open();
        }}
        onEditManualStream={(mapping) => {
          setEditingManualStream(mapping);
          manualHlsModal.open();
        }}
        preventDismiss={manualHlsModal.isOpen}
        onSetCanonical={(addonId) => {
          if (!mappingChannelId) return;
          setCanonical(mappingChannelId, addonId);
        }}
        onToggleStream={(addonId, enabled, streamChannelId) => {
          if (!mappingChannelId) return;
          updateChannel(mappingChannelId, (item) => ({
            ...item,
            mappings: item.mappings.map((candidate) =>
              candidate.addonId === addonId &&
              candidate.channelId === streamChannelId
                ? { ...candidate, enabled }
                : candidate
            ),
          }));
        }}
      />

      <ManualHlsModal
        open={manualHlsModal.isOpen}
        channelName={mappingChannel?.name}
        initial={editingManualStream}
        onOpenChange={(open) => {
          if (open) manualHlsModal.open();
          else {
            manualHlsModal.close();
            setEditingManualStream(null);
          }
        }}
        onSave={(details, previousChannelId) => {
          if (!mappingChannelId) return;
          saveManualStream(mappingChannelId, details, previousChannelId);
        }}
      />

      <ChannelEditModal
        channel={editChannel}
        groups={knownGroups}
        epgSources={editAlternativesQuery.data?.epgSources}
        loadingEpgSources={editAlternativesQuery.isFetching}
        epgSourcesError={editAlternativesQuery.error?.message}
        open={editModal.isOpen}
        onOpenChange={(open) => {
          if (open) editModal.open();
          else {
            editModal.close();
            setEditChannelId(null);
          }
        }}
        onSave={saveChannelEdit}
      />
    </PageWrapper>
  );
}
