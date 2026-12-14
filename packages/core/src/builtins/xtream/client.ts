import { Xtream } from '@iptv/xtream-api';
import { standardizedSerializer } from '@iptv/xtream-api/standardized';
import type { StandardXtreamChannel } from '@iptv/xtream-api/standardized';
import type { XtreamConfig } from './config.js';
import { APIError, ErrorCode } from '../../utils/constants.js';
import { makeRequest } from '../../utils/http.js';

export { compileCategoryNameRegex, parseCategoryIds } from './config.js';

export function normalizeXtreamUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function createXtreamClient(
  config: XtreamConfig
): Xtream<typeof standardizedSerializer.serializers> {
  return new Xtream({
    url: normalizeXtreamUrl(config.url),
    username: config.username,
    password: config.password,
    preferredFormat: config.preferredFormat,
    serializer: standardizedSerializer,
  });
}

const CATEGORY_FETCH_CONCURRENCY = 5;

function upstreamError(message: string, status = 502) {
  return new APIError(
    ErrorCode.INTERNAL_SERVER_ERROR,
    status,
    `Xtream: ${message}`
  );
}

// The SDK iterates get_live_streams before its serializer runs, and discards
// HTTP status codes. Validate at the transport boundary instead.
async function requestXtream(
  config: XtreamConfig,
  action: 'get_profile' | 'get_live_streams',
  categoryId?: string
): Promise<unknown> {
  const url = new URL(`${normalizeXtreamUrl(config.url)}/player_api.php`);
  url.searchParams.set('username', config.username.trim());
  url.searchParams.set('password', config.password.trim());
  url.searchParams.set('action', action);
  if (categoryId) url.searchParams.set('category_id', categoryId);
  try {
    const res = await makeRequest(url.toString(), { timeout: config.timeout });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if ([401, 403].includes(res.status))
        throw upstreamError('access denied; check credentials');
      if (res.status === 404) throw upstreamError('HTTP 404; check server URL');
      if (res.status === 429)
        throw upstreamError('provider rate limited requests', 503);
      throw upstreamError(`provider returned HTTP ${res.status}`);
    }
    return await res.json();
  } catch (error) {
    if (error instanceof APIError) throw error;
    if (error instanceof SyntaxError)
      throw upstreamError('invalid JSON response');
    if (
      error instanceof Error &&
      /timeout|timed out/i.test(error.name + error.message)
    ) {
      throw upstreamError('provider timed out', 504);
    }
    throw upstreamError('provider unavailable');
  }
}

// Xtream's get_live_streams accepts a single category_id, so fetch per category and merge.
export async function loadXtreamChannels(
  config: XtreamConfig,
  categoryIds?: string[]
): Promise<{ channels: StandardXtreamChannel[]; failedCategories: number }> {
  if (categoryIds?.length === 0) return { channels: [], failedCategories: 0 };
  const client = createXtreamClient(config);
  const profile = (await requestXtream(config, 'get_profile')) as {
    user_info?: typeof client.userProfile;
  };
  const info = profile?.user_info;
  if (String(info?.auth) === '0')
    throw upstreamError('access denied; check credentials');
  if (info && Array.isArray(info.allowed_output_formats))
    client.userProfile = info;

  const serialize = standardizedSerializer.serializers.channels;
  const load = async (id?: string) => {
    const raw = await requestXtream(config, 'get_live_streams', id);
    if (
      !Array.isArray(raw) ||
      raw.some(
        (item) =>
          !item ||
          !['number', 'string'].includes(typeof item.stream_id) ||
          typeof item.name !== 'string'
      )
    )
      throw upstreamError('invalid channel list');
    try {
      return serialize(
        raw.map((channel) => ({
          ...channel,
          category_ids: Array.isArray(channel.category_ids)
            ? channel.category_ids
            : channel.category_id != null
              ? [channel.category_id]
              : [],
          url: client.generateStreamUrl({
            type: 'channel',
            streamId: channel.stream_id,
            extension: config.preferredFormat,
          }),
        }))
      );
    } catch {
      throw upstreamError('invalid channel data');
    }
  };
  if (!categoryIds) return { channels: await load(), failedCategories: 0 };
  const byId = new Map<string, StandardXtreamChannel>();
  let failedCategories = 0;
  let firstError: unknown;
  for (let i = 0; i < categoryIds.length; i += CATEGORY_FETCH_CONCURRENCY) {
    const batches = await Promise.allSettled(
      categoryIds.slice(i, i + CATEGORY_FETCH_CONCURRENCY).map(load)
    );
    for (const batch of batches) {
      if (batch.status === 'rejected') {
        failedCategories++;
        firstError ??= batch.reason;
        continue;
      }
      for (const channel of batch.value) {
        if (!byId.has(channel.id)) byId.set(channel.id, channel);
      }
    }
  }
  if (failedCategories && !byId.size) throw firstError;
  return { channels: [...byId.values()], failedCategories };
}

export function streamExtension(
  preferredFormat: XtreamConfig['preferredFormat']
): string {
  switch (preferredFormat) {
    case 'm3u8':
      return 'm3u8';
    case 'rtmp':
      return 'rtmp';
    default:
      return 'ts';
  }
}
