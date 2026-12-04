import { createHash, randomBytes } from 'node:crypto';
import type { CookieOptions } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { createAdminClient } from '@/utils/supabase/admin';

export const MOBILE_DEVICE_TOKEN_HEADER = 'x-theone-device-token';
export const MOBILE_DEVICE_ID_HEADER = 'x-theone-device-id';

const TABLE_NAME = 'mobile_device_sessions';
const DEVICE_TOKEN_PREFIX = 'th1_';
const RESUME_COALESCE_TTL_MS = 5_000;
const MAX_RESUME_CACHE_ENTRIES = 200;

export type DeviceSessionVerification =
  | { status: 'valid'; sessionId: string; userId: string }
  | { status: 'revoked' }
  | { status: 'unavailable' };

export type MintedUserSummary = {
  id: string;
  email: string;
  nickname: string;
};

export type MintedSessionCookie = {
  name: string;
  value: string;
  options: CookieOptions;
};

export type MintedSessionResult =
  | { status: 'ok'; user: MintedUserSummary; cookies: MintedSessionCookie[] }
  | { status: 'revoked' }
  | { status: 'unavailable' };

type CachedResumeEntry = {
  promise: Promise<MintedSessionResult>;
  result?: MintedSessionResult;
  expiresAt: number;
};

const resumeCache = new Map<string, CachedResumeEntry>();

function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const message = (error.message ?? '').toLowerCase();
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    message.includes('does not exist') ||
    message.includes('could not find the table')
  );
}

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isPlausibleDeviceToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith(DEVICE_TOKEN_PREFIX)) return false;
  if (trimmed.length < 36 || trimmed.length > 160) return false;
  return /^th1_[A-Za-z0-9_-]+$/.test(trimmed);
}

export function sanitizeDeviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return /^[A-Za-z0-9._:-]+$/.test(trimmed) ? trimmed : null;
}

export function generateDeviceToken(): string {
  return `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export async function issueMobileDeviceSession(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
  options?: { deviceId?: string | null; platform?: string },
): Promise<string | null> {
  const token = generateDeviceToken();
  const tokenHash = hashDeviceToken(token);
  const deviceId = sanitizeDeviceId(options?.deviceId);
  const platform = (options?.platform ?? 'ios').trim().slice(0, 32) || 'ios';

  try {
    if (deviceId) {
      const { error: replaceError } = await admin
        .from(TABLE_NAME)
        .update({ revoked_at: new Date().toISOString(), revoke_reason: 'replaced' })
        .eq('user_id', userId)
        .eq('device_id', deviceId)
        .is('revoked_at', null);

      if (replaceError && !isMissingRelation(replaceError)) {
        console.error('failed to replace existing mobile device session:', replaceError);
      }
    }

    const { error } = await admin.from(TABLE_NAME).insert({
      user_id: userId,
      token_hash: tokenHash,
      client_platform: platform,
      device_id: deviceId,
    });

    if (error) {
      if (isMissingRelation(error)) {
        console.warn('mobile_device_sessions table not migrated yet; skipping persistent device token issuance');
        return null;
      }
      console.error('failed to insert mobile device session:', error);
      return null;
    }

    return token;
  } catch (error) {
    console.error('unexpected error issuing mobile device session:', error);
    return null;
  }
}

export async function verifyMobileDeviceSession(
  admin: ReturnType<typeof createAdminClient>,
  rawToken: string,
): Promise<DeviceSessionVerification> {
  if (!isPlausibleDeviceToken(rawToken)) {
    return { status: 'revoked' };
  }

  const tokenHash = hashDeviceToken(rawToken.trim());
  try {
    const { data, error } = await admin
      .from(TABLE_NAME)
      .select('id, user_id, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (error) {
      if (isMissingRelation(error)) {
        return { status: 'unavailable' };
      }
      console.error('failed to verify mobile device session:', error);
      return { status: 'unavailable' };
    }

    if (!data || data.revoked_at) {
      return { status: 'revoked' };
    }

    return {
      status: 'valid',
      sessionId: data.id as string,
      userId: data.user_id as string,
    };
  } catch (error) {
    console.error('unexpected error verifying mobile device session:', error);
    return { status: 'unavailable' };
  }
}

export function touchMobileDeviceSession(
  admin: ReturnType<typeof createAdminClient>,
  sessionId: string,
): void {
  void Promise.resolve(
    admin
      .from(TABLE_NAME)
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', sessionId)
      .is('revoked_at', null),
  ).catch(() => {});
}

export async function revokeMobileDeviceSessionByToken(
  admin: ReturnType<typeof createAdminClient>,
  rawToken: string | null | undefined,
  reason = 'logout',
): Promise<void> {
  if (!isPlausibleDeviceToken(rawToken)) return;
  const tokenHash = hashDeviceToken(rawToken.trim());
  resumeCache.delete(tokenHash);
  try {
    const { error } = await admin
      .from(TABLE_NAME)
      .update({ revoked_at: new Date().toISOString(), revoke_reason: reason })
      .eq('token_hash', tokenHash)
      .is('revoked_at', null);

    if (error && !isMissingRelation(error)) {
      console.error('failed to revoke mobile device session by token:', error);
    }
  } catch (error) {
    console.error('unexpected error revoking mobile device session:', error);
  }
}

export async function revokeAllMobileDeviceSessions(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
  reason: string,
): Promise<void> {
  if (!userId) return;
  resumeCache.clear();
  try {
    const { error } = await admin
      .from(TABLE_NAME)
      .update({ revoked_at: new Date().toISOString(), revoke_reason: reason })
      .eq('user_id', userId)
      .is('revoked_at', null);

    if (error && !isMissingRelation(error)) {
      console.error(`failed to revoke all mobile device sessions (${reason}):`, error);
    }
  } catch (error) {
    console.error(`unexpected error revoking all mobile device sessions (${reason}):`, error);
  }
}

function isUserBanned(bannedUntil: string | null | undefined): boolean {
  if (!bannedUntil) return false;
  const ms = Date.parse(bannedUntil);
  return Number.isFinite(ms) && ms > Date.now();
}

function isDefinitiveMissingUserError(error: { status?: number; code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.status === 404 || error.code === 'user_not_found') return true;
  return /user not found/i.test(error.message ?? '');
}

async function mintSupabaseSession(
  createSessionClient: () => { supabase: SupabaseClient; getCapturedCookies: () => MintedSessionCookie[] },
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
): Promise<MintedSessionResult> {
  try {
    const authUserResult = await admin.auth.admin.getUserById(userId);
    const authUser = authUserResult.data?.user;
    if (authUserResult.error) {
      if (isDefinitiveMissingUserError(authUserResult.error)) {
        return { status: 'revoked' };
      }
      console.error('failed to load user for mobile device session resume:', authUserResult.error);
      return { status: 'unavailable' };
    }
    if (!authUser) {
      return { status: 'revoked' };
    }
    if (isUserBanned((authUser as { banned_until?: string | null }).banned_until)) {
      return { status: 'revoked' };
    }
    const email = authUser.email?.trim();
    if (!email) {
      console.error('mobile device session user has no email identifier:', userId);
      return { status: 'unavailable' };
    }

    const generated = await admin.auth.admin.generateLink({ type: 'magiclink', email });
    const tokenHash = generated.data?.properties?.hashed_token;
    if (generated.error || !tokenHash) {
      console.error('failed to generate magiclink for mobile session resume:', generated.error);
      return { status: 'unavailable' };
    }

    const { supabase, getCapturedCookies } = createSessionClient();
    const verified = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
    if (verified.error || !verified.data?.session) {
      console.error('failed to verifyOtp for mobile session resume:', verified.error);
      return { status: 'unavailable' };
    }

    const cookies = getCapturedCookies();
    if (cookies.length === 0) {
      console.error('verifyOtp succeeded during mobile session resume but produced no auth cookies');
      return { status: 'unavailable' };
    }

    const activeUser = verified.data.user ?? authUser;
    return {
      status: 'ok',
      user: {
        id: activeUser.id,
        email: activeUser.email ?? email,
        nickname: ((activeUser.user_metadata?.nickname as string | undefined) ?? '').trim(),
      },
      cookies,
    };
  } catch (error) {
    console.error('unexpected error minting Supabase session for mobile device:', error);
    return { status: 'unavailable' };
  }
}

function pruneResumeCache(now: number) {
  for (const [key, entry] of resumeCache) {
    if (entry.result && entry.expiresAt <= now) {
      resumeCache.delete(key);
    }
  }
  while (resumeCache.size > MAX_RESUME_CACHE_ENTRIES) {
    const oldest = resumeCache.keys().next().value;
    if (!oldest) break;
    resumeCache.delete(oldest);
  }
}

/**
 * Verifies a persistent device token and mints a fresh Supabase session.
 * Concurrent requests presenting the same device token share a single mint
 * operation and receive the exact same Set-Cookie payload.
 */
export async function resumeMobileDeviceSession(
  admin: ReturnType<typeof createAdminClient>,
  rawToken: string,
  createSessionClient: () => { supabase: SupabaseClient; getCapturedCookies: () => MintedSessionCookie[] },
): Promise<MintedSessionResult> {
  if (!isPlausibleDeviceToken(rawToken)) {
    return { status: 'revoked' };
  }

  const trimmed = rawToken.trim();
  const tokenHash = hashDeviceToken(trimmed);
  const now = Date.now();
  pruneResumeCache(now);

  const existing = resumeCache.get(tokenHash);
  if (existing) {
    if (existing.result && existing.expiresAt > now) {
      return existing.result;
    }
    if (!existing.result) {
      return existing.promise;
    }
  }

  const entry: CachedResumeEntry = {
    expiresAt: now + RESUME_COALESCE_TTL_MS,
    promise: (async () => {
      const verification = await verifyMobileDeviceSession(admin, trimmed);
      if (verification.status !== 'valid') {
        return verification;
      }

      const minted = await mintSupabaseSession(createSessionClient, admin, verification.userId);
      if (minted.status === 'ok') {
        touchMobileDeviceSession(admin, verification.sessionId);
      } else if (minted.status === 'revoked') {
        await revokeMobileDeviceSessionByToken(admin, trimmed, 'user_unavailable');
      }
      return minted;
    })(),
  };

  resumeCache.set(tokenHash, entry);
  try {
    const result = await entry.promise;
    if (result.status === 'ok') {
      entry.result = result;
      entry.expiresAt = Date.now() + RESUME_COALESCE_TTL_MS;
    } else {
      resumeCache.delete(tokenHash);
    }
    return result;
  } catch (error) {
    resumeCache.delete(tokenHash);
    throw error;
  }
}

export function __resetResumeCacheForTests() {
  resumeCache.clear();
}
