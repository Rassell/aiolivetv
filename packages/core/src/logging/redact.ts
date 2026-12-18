import { config as appConfig } from '../config/index.js';

const REDACT_CENSOR = '<redacted>';
// Applied to serialized records, including free-form messages and stacks.
const URL_PARAM_PATTERN =
  /([?&](?:apikey|api_key|access_token|token|secret|username|password|auth|key)=)([^&\s'"\\]+)/gi;
const UUID_PATTERN = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/gi;
const PRIVATE_PATH =
  /(\/(?:stremio|live|timeshift)\/)[^/\s'"\\?#]+\/[^/\s'"\\?#]+(?=\/)/gi;
const BUILTIN_PATH = /(\/builtins\/live-tv\/[^/\s'"\\?#]+\/)[^/\s'"\\?#]+/gi;
const PRIVATE_FIELD =
  /("(?:authorization|proxy-authorization|cookie|set-cookie|password|encryptedPassword|secret|token|apiKey|api_key|access_token|tmdbApiKey|sourceUrl|playlistUrl|x-api-key)"\s*:\s*")(?:[^"\\]|\\.)*"/gi;
const URL_CREDENTIAL_PATTERN = /([a-z][a-z\d+.-]*:\/\/)[^/\s'"\\?#]+@/gi;

export function redactUrlParams(s: string): string {
  return s
    .replace(PRIVATE_FIELD, `$1${REDACT_CENSOR}"`)
    .replace(BUILTIN_PATH, `$1${REDACT_CENSOR}`)
    .replace(PRIVATE_PATH, `$1${REDACT_CENSOR}`)
    .replace(UUID_PATTERN, REDACT_CENSOR)
    .replace(URL_CREDENTIAL_PATTERN, `$1${REDACT_CENSOR}@`)
    .replace(URL_PARAM_PATTERN, `$1${REDACT_CENSOR}`);
}

/**
 * Mask a value to `<redacted>` unless `LOG_SENSITIVE_INFO` is set.
 */
export function maskSensitiveInfo(message: string): string {
  if (appConfig.logging.logSensitiveInfo) {
    return message;
  }
  return REDACT_CENSOR;
}
