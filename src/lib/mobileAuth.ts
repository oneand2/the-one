import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextRequest, NextResponse } from 'next/server';
import { coalescedSupabaseFetch, isCookieRemoval } from '@/utils/supabase/refreshCoalescer';

export type PendingCookie = {
  name: string;
  value: string;
  options: CookieOptions;
};

export type MobileJsonCookieOptions = {
  /** Only allow Set-Cookie maxAge=0 deletions on explicit logout, deletion, or confirmed device revocation. */
  clearCookies?: boolean;
  /** Replace pendingCookies with freshly minted session cookies (e.g. from device-token resume). */
  overrideCookies?: PendingCookie[];
};

function isSupabaseAuthCookieName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('sb-') && lower.includes('-auth-token');
}

/**
 * Isolated server client used when minting a brand-new Supabase session from a
 * verified persistent device token. Starts with no incoming cookies so stale
 * tokens cannot interfere with verifyOtp.
 */
export function createEphemeralMobileSessionClient() {
  const capturedCookies: PendingCookie[] = [];

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        fetch: coalescedSupabaseFetch,
      },
      cookies: {
        getAll() {
          return [];
        },
        setAll(cookiesToSet) {
          capturedCookies.push(...cookiesToSet);
        },
      },
    },
  );

  return {
    supabase,
    getCapturedCookies: () => capturedCookies.filter(({ value, options }) => !isCookieRemoval(value, options)),
  };
}

/**
 * Supabase auth client for native apps.
 *
 * Unlike the regular server helper, this explicitly forwards refreshed auth
 * cookies to the HTTP response so URLSession can keep a durable native session,
 * while suppressing accidental Max-Age=0 deletions on passive 401 checks.
 */
export function createMobileAuthClient(request: NextRequest) {
  const pendingCookies: PendingCookie[] = [];

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        fetch: coalescedSupabaseFetch,
      },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          pendingCookies.push(...cookiesToSet);
        },
      },
    },
  );

  function json(body: unknown, init?: ResponseInit, cookieOptions?: MobileJsonCookieOptions) {
    const response = NextResponse.json(body, init);
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('Pragma', 'no-cache');

    const allowClear = cookieOptions?.clearCookies === true;
    const cookiesToEmit = cookieOptions?.overrideCookies ?? pendingCookies;
    const emittedNames = new Set<string>();

    cookiesToEmit.forEach(({ name, value, options }) => {
      if (!allowClear && isCookieRemoval(value, options)) {
        return;
      }
      emittedNames.add(name);
      response.cookies.set(name, value, options);
    });

    if (allowClear) {
      for (const existing of request.cookies.getAll()) {
        if (!isSupabaseAuthCookieName(existing.name) || emittedNames.has(existing.name)) continue;
        response.cookies.set(existing.name, '', { path: '/', maxAge: 0, sameSite: 'lax' });
      }
    }

    return response;
  }

  return { supabase, json };
}
