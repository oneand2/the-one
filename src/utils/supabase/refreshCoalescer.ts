/**
 * Runtime-agnostic (Edge + Node.js) Supabase refresh-token coalescer and
 * cookie-removal filter.
 *
 * When a user's 1-hour Supabase access token expires, parallel requests (native
 * shell + embedded WebView APIs) often send the exact same single-use refresh
 * token within milliseconds. Coalescing in-flight and recent (10s) successful
 * refresh responses per refresh-token SHA-256 prevents redundant rotation calls
 * and refresh-token reuse revocation.
 */

type CachedRefreshResponse = {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: string;
  expiresAt: number;
};

type RefreshEntry = {
  promise: Promise<CachedRefreshResponse | null>;
  cached?: CachedRefreshResponse;
};

const REFRESH_CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 500;
const refreshEntries = new Map<string, RefreshEntry>();

export function isCookieRemoval(value: string, options?: { maxAge?: number; expires?: Date | number }): boolean {
  if (!value) return true;
  if (typeof options?.maxAge === 'number' && options.maxAge <= 0) return true;
  if (options?.expires !== undefined) {
    const ms = options.expires instanceof Date ? options.expires.getTime() : options.expires;
    if (Number.isFinite(ms) && ms <= Date.now()) return true;
  }
  return false;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function resolveRequestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input !== 'string' && !(input instanceof URL) && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function extractRefreshToken(input: RequestInfo | URL, init?: RequestInit): string | null {
  if (resolveRequestMethod(input, init) !== 'POST') return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(resolveRequestUrl(input));
  } catch {
    return null;
  }
  if (!parsedUrl.pathname.endsWith('/auth/v1/token')) return null;
  if (parsedUrl.searchParams.get('grant_type') !== 'refresh_token') return null;
  if (typeof init?.body !== 'string') return null;

  try {
    const payload = JSON.parse(init.body) as { refresh_token?: unknown };
    return typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0
      ? payload.refresh_token
      : null;
  } catch {
    return null;
  }
}

function pruneRefreshEntries(now: number) {
  if (refreshEntries.size <= MAX_CACHE_ENTRIES) {
    for (const [key, entry] of refreshEntries) {
      if (entry.cached && entry.cached.expiresAt <= now) {
        refreshEntries.delete(key);
      }
    }
    return;
  }
  for (const [key, entry] of refreshEntries) {
    if (entry.cached && entry.cached.expiresAt <= now) {
      refreshEntries.delete(key);
    }
  }
  while (refreshEntries.size > MAX_CACHE_ENTRIES) {
    const oldestKey = refreshEntries.keys().next().value;
    if (!oldestKey) break;
    refreshEntries.delete(oldestKey);
  }
}

function toResponse(cached: CachedRefreshResponse): Response {
  return new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers: new Headers(cached.headers),
  });
}

export function createCoalescedSupabaseFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const refreshToken = extractRefreshToken(input, init);
    if (!refreshToken) {
      return baseFetch(input, init);
    }

    const now = Date.now();
    pruneRefreshEntries(now);
    const key = await sha256Hex(refreshToken);

    const existing = refreshEntries.get(key);
    if (existing) {
      if (existing.cached && existing.cached.expiresAt > now) {
        return toResponse(existing.cached);
      }
      if (!existing.cached) {
        const shared = await existing.promise;
        if (shared) {
          return toResponse(shared);
        }
        // In-flight refresh did not succeed; fall through to perform a fresh attempt.
      }
    }

    let resolvedResponse: Response | null = null;
    const promise = (async (): Promise<CachedRefreshResponse | null> => {
      const response = await baseFetch(input, init);
      resolvedResponse = response;
      if (!response.ok) {
        return null;
      }
      const body = await response.clone().text();
      return {
        status: response.status,
        statusText: response.statusText,
        headers: Array.from(response.headers.entries()),
        body,
        expiresAt: Date.now() + REFRESH_CACHE_TTL_MS,
      };
    })();

    const entry: RefreshEntry = { promise };
    refreshEntries.set(key, entry);
    try {
      const cached = await promise;
      if (cached) {
        entry.cached = cached;
        return toResponse(cached);
      }
      refreshEntries.delete(key);
      if (resolvedResponse) {
        return resolvedResponse;
      }
      return baseFetch(input, init);
    } catch (error) {
      refreshEntries.delete(key);
      throw error;
    }
  };
}

export const coalescedSupabaseFetch: typeof fetch = createCoalescedSupabaseFetch();

export function __resetRefreshCoalescerForTests() {
  refreshEntries.clear();
}
