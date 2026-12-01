import { fetchLatestWaWebVersion, type WAVersion } from "@whiskeysockets/baileys";

const refreshIntervalMs = 5 * 60_000;
const retryIntervalMs = 30_000;
const fetchTimeoutMs = 4_000;

type VersionCache = {
  version?: WAVersion;
  refreshAfter: number;
  pending?: Promise<WAVersion | undefined>;
};
const shared = globalThis as typeof globalThis & { doranWaWebVersion?: VersionCache };
const cache = shared.doranWaWebVersion ?? (shared.doranWaWebVersion = { refreshAfter: 0 });

export function getWaWebVersion(): Promise<WAVersion | undefined> {
  if (cache.pending) return cache.pending;
  if (Date.now() < cache.refreshAfter) return Promise.resolve(cache.version);

  cache.pending = fetchLatestWaWebVersion({ signal: AbortSignal.timeout(fetchTimeoutMs) })
    .then(result => {
      if (result.isLatest && result.version.every(part => Number.isSafeInteger(part) && part > 0)) {
        cache.version = result.version;
        cache.refreshAfter = Date.now() + refreshIntervalMs;
      } else {
        cache.refreshAfter = Date.now() + retryIntervalMs;
        console.warn("WA_WEB_VERSION_REFRESH_FAILED", cache.version ? "cached" : "bundled");
      }
      return cache.version;
    })
    .finally(() => { cache.pending = undefined; });
  return cache.pending;
}
