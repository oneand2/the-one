import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';
import {
  __resetRefreshCoalescerForTests,
  createCoalescedSupabaseFetch,
  isCookieRemoval,
} from '../src/utils/supabase/refreshCoalescer';
import * as mobileDeviceSession from '../src/lib/mobileDeviceSession';
import {
  __resetResumeCacheForTests,
  hashDeviceToken,
  isPlausibleDeviceToken,
  issueMobileDeviceSession,
  MOBILE_DEVICE_ID_HEADER,
  MOBILE_DEVICE_TOKEN_HEADER,
  resumeMobileDeviceSession,
  revokeAllMobileDeviceSessions,
  revokeMobileDeviceSessionByToken,
  verifyMobileDeviceSession,
} from '../src/lib/mobileDeviceSession';

const requireReal = createRequire(`${process.cwd()}/package.json`);

function loadModule(path: string, dependencies: Record<string, unknown>) {
  const exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  new Function('require', 'exports', code)(
    (name: string) => dependencies[name] ?? requireReal(name),
    exports,
  );
  return exports;
}

type StoredRow = {
  id: string;
  user_id: string;
  token_hash: string;
  client_platform: string;
  device_id: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  last_used_at: string;
};

function createFakeAdmin() {
  const rows: StoredRow[] = [];
  let seq = 0;
  let dbUnavailable = false;
  let bannedUntil: string | null = null;
  let userMissing = false;
  let generateLinkCalls = 0;

  const admin = {
    from(table: string) {
      assert.equal(table, 'mobile_device_sessions');
      const eqFilters: Array<[keyof StoredRow, unknown]> = [];
      let onlyNullRevoked = false;
      let updatePayload: Partial<StoredRow> | null = null;
      let insertPayload: Record<string, unknown> | null = null;

      const matches = (row: StoredRow) =>
        eqFilters.every(([k, v]) => row[k] === v) && (!onlyNullRevoked || row.revoked_at === null);

      const builder = {
        select() { return builder; },
        eq(col: keyof StoredRow, val: unknown) { eqFilters.push([col, val]); return builder; },
        is(col: keyof StoredRow, val: unknown) {
          if (col === 'revoked_at' && val === null) onlyNullRevoked = true;
          return builder;
        },
        update(payload: Partial<StoredRow>) { updatePayload = payload; return builder; },
        insert(payload: Record<string, unknown>) { insertPayload = payload; return builder; },
        delete() {
          return {
            eq: async (col: keyof StoredRow, val: unknown) => {
              for (let i = rows.length - 1; i >= 0; i -= 1) {
                if (rows[i][col] === val) rows.splice(i, 1);
              }
              return { error: null };
            },
          };
        },
        async maybeSingle() {
          if (dbUnavailable) return { data: null, error: { message: 'connection refused' } };
          const found = rows.find(matches) ?? null;
          return { data: found ? { ...found } : null, error: null };
        },
        then(onFulfilled: (val: { error: unknown }) => unknown, onRejected?: (err: unknown) => unknown) {
          return (async () => {
            if (dbUnavailable) return { error: { message: 'connection refused' } };
            if (insertPayload) {
              rows.push({
                id: `sess-${++seq}`,
                user_id: String(insertPayload.user_id),
                token_hash: String(insertPayload.token_hash),
                client_platform: String(insertPayload.client_platform ?? 'ios'),
                device_id: (insertPayload.device_id as string | null) ?? null,
                revoked_at: null,
                revoke_reason: null,
                last_used_at: new Date().toISOString(),
              });
            } else if (updatePayload) {
              for (const row of rows) {
                if (matches(row)) Object.assign(row, updatePayload);
              }
            }
            return { error: null };
          })().then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    auth: {
      admin: {
        async getUserById(userId: string) {
          if (dbUnavailable) return { data: { user: null }, error: { status: 500, message: 'down' } };
          if (userMissing) return { data: { user: null }, error: { status: 404, code: 'user_not_found' } };
          return {
            data: {
              user: {
                id: userId,
                email: 'tester@example.com',
                user_metadata: { nickname: '测试用户' },
                banned_until: bannedUntil,
              },
            },
            error: null,
          };
        },
        async generateLink() {
          generateLinkCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return {
            data: { properties: { hashed_token: `hash-otp-${generateLinkCalls}` } },
            error: null,
          };
        },
      },
    },
  };

  return {
    admin: admin as unknown as ReturnType<typeof import('../src/utils/supabase/admin').createAdminClient>,
    rows,
    setDbUnavailable: (v: boolean) => { dbUnavailable = v; },
    setBannedUntil: (v: string | null) => { bannedUntil = v; },
    setUserMissing: (v: boolean) => { userMissing = v; },
    getGenerateLinkCalls: () => generateLinkCalls,
  };
}

test('refresh coalescer deduplicates concurrent and 10s-window token refreshes without caching errors', async () => {
  __resetRefreshCoalescerForTests();
  let calls = 0;
  let shouldFail = false;

  const fakeFetch: typeof fetch = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    if (shouldFail) {
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }
    return new Response(JSON.stringify({ access_token: `at-${calls}`, refresh_token: `rt-${calls}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const coalesced = createCoalescedSupabaseFetch(fakeFetch);
  const url = 'https://example.supabase.co/auth/v1/token?grant_type=refresh_token';
  const init: RequestInit = { method: 'POST', body: JSON.stringify({ refresh_token: 'rt-initial' }) };

  const [r1, r2, r3] = await Promise.all([coalesced(url, init), coalesced(url, init), coalesced(url, init)]);
  assert.equal(calls, 1);
  assert.equal((await r1.json()).refresh_token, 'rt-1');
  assert.equal((await r2.json()).refresh_token, 'rt-1');
  assert.equal((await r3.json()).refresh_token, 'rt-1');

  // Repeat call within TTL also hits cache
  const r4 = await coalesced(url, init);
  assert.equal(calls, 1);
  assert.equal((await r4.json()).refresh_token, 'rt-1');

  // Errors are never cached
  shouldFail = true;
  const badInit: RequestInit = { method: 'POST', body: JSON.stringify({ refresh_token: 'rt-bad' }) };
  const bad1 = await coalesced(url, badInit);
  assert.equal(bad1.status, 400);
  const bad2 = await coalesced(url, badInit);
  assert.equal(bad2.status, 400);
  assert.equal(calls, 3);
});

test('isCookieRemoval distinguishes cookie deletions from durable auth cookies', () => {
  assert.equal(isCookieRemoval('', { maxAge: 34560000 }), true);
  assert.equal(isCookieRemoval('base64-abc', { maxAge: 0 }), true);
  assert.equal(isCookieRemoval('base64-abc', { maxAge: -10 }), true);
  assert.equal(isCookieRemoval('base64-abc', { expires: new Date(Date.now() - 1000) }), true);
  assert.equal(isCookieRemoval('base64-abc', { maxAge: 400 * 86400 }), false);
});

test('persistent device session lifecycle: issue, hash-only storage, replace per device, coalesce resume, revoke on password change', async () => {
  __resetResumeCacheForTests();
  const fake = createFakeAdmin();

  const token1 = await issueMobileDeviceSession(fake.admin, 'user-1', { deviceId: 'iphone-a' });
  assert.ok(token1 && isPlausibleDeviceToken(token1));
  assert.equal(fake.rows.length, 1);
  assert.equal(fake.rows[0].token_hash, hashDeviceToken(token1));
  assert.notEqual(fake.rows[0].token_hash, token1);

  // Re-login on same device revokes old token for that device
  const token2 = await issueMobileDeviceSession(fake.admin, 'user-1', { deviceId: 'iphone-a' });
  assert.ok(token2 && token2 !== token1);
  assert.equal(fake.rows[0].revoke_reason, 'replaced');
  assert.equal((await verifyMobileDeviceSession(fake.admin, token1)).status, 'revoked');
  assert.equal((await verifyMobileDeviceSession(fake.admin, token2)).status, 'valid');

  // Concurrent resumes coalesce into a single session mint
  const makeSessionClient = () => {
    const cookies = [{ name: 'sb-proj-auth-token', value: 'base64-fresh', options: { path: '/', maxAge: 34560000 } }];
    return {
      supabase: {
        auth: {
          async verifyOtp() {
            return {
              data: {
                session: { access_token: 'fresh-at', refresh_token: 'fresh-rt' },
                user: { id: 'user-1', email: 'tester@example.com', user_metadata: { nickname: '道友' } },
              },
              error: null,
            };
          },
        },
      } as unknown as SupabaseClient,
      getCapturedCookies: () => cookies,
    };
  };

  const [resA, resB] = await Promise.all([
    resumeMobileDeviceSession(fake.admin, token2, makeSessionClient),
    resumeMobileDeviceSession(fake.admin, token2, makeSessionClient),
  ]);
  assert.equal(resA.status, 'ok');
  assert.equal(resB.status, 'ok');
  assert.equal(fake.getGenerateLinkCalls(), 1);

  // Transient DB failure reports unavailable (never revoked!)
  __resetResumeCacheForTests();
  fake.setDbUnavailable(true);
  assert.equal((await verifyMobileDeviceSession(fake.admin, token2)).status, 'unavailable');
  fake.setDbUnavailable(false);

  // Password change revokes every device token for the user
  await revokeAllMobileDeviceSessions(fake.admin, 'user-1', 'password_changed');
  assert.equal((await verifyMobileDeviceSession(fake.admin, token2)).status, 'revoked');
  assert.equal(fake.rows[1].revoke_reason, 'password_changed');

  // Single-device logout only revokes that token
  const tokenOther = await issueMobileDeviceSession(fake.admin, 'user-1', { deviceId: 'iphone-b' });
  const tokenKeep = await issueMobileDeviceSession(fake.admin, 'user-1', { deviceId: 'ipad-c' });
  assert.ok(tokenOther && tokenKeep);
  await revokeMobileDeviceSessionByToken(fake.admin, tokenOther, 'logout');
  assert.equal((await verifyMobileDeviceSession(fake.admin, tokenOther)).status, 'revoked');
  assert.equal((await verifyMobileDeviceSession(fake.admin, tokenKeep)).status, 'valid');
});

test('/api/mobile/auth route: auto-upgrades 1.0.1 users, silently resumes, kicks on revoked device, suppresses Max-Age=0 on passive 401', async () => {
  __resetResumeCacheForTests();
  const fake = createFakeAdmin();
  let getUserMode: 'ok' | 'expired' = 'ok';
  const signOutScopes: Array<string | undefined> = [];

  const mockMobileAuth = {
    createEphemeralMobileSessionClient: () => ({
      supabase: {
        auth: {
          async verifyOtp() {
            return {
              data: {
                session: { access_token: 'fresh-at', refresh_token: 'fresh-rt' },
                user: { id: 'user-1', email: 'tester@example.com', user_metadata: { nickname: '测试' } },
              },
              error: null,
            };
          },
        },
      },
      getCapturedCookies: () => [{ name: 'sb-proj-auth-token', value: 'base64-minted', options: { path: '/', maxAge: 34560000 } }],
    }),
    createMobileAuthClient: (request: NextRequest) => {
      const pending: Array<{ name: string; value: string; options: { maxAge?: number; path?: string } }> = [];
      return {
        supabase: {
          auth: {
            async getUser() {
              if (getUserMode === 'ok') {
                return {
                  data: { user: { id: 'user-1', email: 'tester@example.com', user_metadata: { nickname: '测试' } } },
                  error: null,
                };
              }
              // Simulate GoTrue emitting Max-Age=0 on failed refresh
              pending.push({ name: 'sb-proj-auth-token', value: '', options: { maxAge: 0, path: '/' } });
              return { data: { user: null }, error: { name: 'AuthApiError', status: 400 } };
            },
            async signOut(opts?: { scope?: string }) {
              signOutScopes.push(opts?.scope);
              pending.push({ name: 'sb-proj-auth-token', value: '', options: { maxAge: 0, path: '/' } });
              return { error: null };
            },
          },
          from: () => ({ upsert: async () => ({ error: null }) }),
        },
        json(
          body: unknown,
          init?: ResponseInit,
          cookieOptions?: { clearCookies?: boolean; overrideCookies?: typeof pending },
        ) {
          const response = NextResponse.json(body, init);
          const allowClear = cookieOptions?.clearCookies === true;
          const list = cookieOptions?.overrideCookies ?? pending;
          for (const item of list) {
            if (!allowClear && isCookieRemoval(item.value, item.options)) continue;
            response.cookies.set(item.name, item.value, item.options);
          }
          if (allowClear) {
            for (const c of request.cookies.getAll()) {
              if (c.name.startsWith('sb-')) response.cookies.set(c.name, '', { path: '/', maxAge: 0 });
            }
          }
          return response;
        },
      };
    },
  };

  const route = loadModule('src/app/api/mobile/auth/route.ts', {
    '@/lib/userActivity': { scheduleUserActivity: () => {} },
    '@/utils/supabase/admin': { createAdminClient: () => fake.admin },
    '@/lib/mobileAuth': mockMobileAuth,
    '@/lib/mobileDeviceSession': mobileDeviceSession,
    '@/utils/authOtp': { requestSignupOtp: async () => ({ error: 'unused' }) },
  }) as {
    GET: (req: NextRequest) => Promise<NextResponse>;
    POST: (req: NextRequest) => Promise<NextResponse>;
  };

  // 1. Existing 1.0.1 user upgrading to 1.0.2 gets auto-issued deviceToken
  getUserMode = 'ok';
  const upgradeRes = await route.GET(new NextRequest('https://www.the-one-and-the-two.com/api/mobile/auth', {
    headers: { 'x-theone-client': 'ios-native/1.0', [MOBILE_DEVICE_ID_HEADER]: 'iphone-upgrade' },
  }));
  assert.equal(upgradeRes.status, 200);
  const upgradeBody = await upgradeRes.json();
  assert.equal(upgradeBody.authenticated, true);
  assert.ok(isPlausibleDeviceToken(upgradeBody.deviceToken));
  const issuedToken: string = upgradeBody.deviceToken;

  // 2. Expired cookie + valid deviceToken silently resumes and sets fresh cookie
  getUserMode = 'expired';
  const resumeRes = await route.GET(new NextRequest('https://www.the-one-and-the-two.com/api/mobile/auth', {
    headers: {
      'x-theone-client': 'ios-native/1.0',
      [MOBILE_DEVICE_TOKEN_HEADER]: issuedToken,
    },
  }));
  assert.equal(resumeRes.status, 200);
  const resumeBody = await resumeRes.json();
  assert.equal(resumeBody.authenticated, true);
  assert.equal(resumeBody.resumed, true);
  assert.match(resumeRes.headers.get('set-cookie') ?? '', /sb-proj-auth-token=base64-minted/);

  // 3. Legacy 1.0.1 passive 401 does NOT emit Max-Age=0 cookie clearing
  const legacyRes = await route.GET(new NextRequest('https://www.the-one-and-the-two.com/api/mobile/auth', {
    headers: { 'x-theone-client': 'ios-native/1.0' },
  }));
  assert.equal(legacyRes.status, 401);
  assert.equal(legacyRes.headers.get('set-cookie'), null);

  // 4. Password change revokes device token -> even with a still-valid cookie, GET rejects with deviceRevoked=true and clears cookies
  await revokeAllMobileDeviceSessions(fake.admin, 'user-1', 'password_changed');
  getUserMode = 'ok';
  const kickedRes = await route.GET(new NextRequest('https://www.the-one-and-the-two.com/api/mobile/auth', {
    headers: {
      'x-theone-client': 'ios-native/1.0',
      [MOBILE_DEVICE_TOKEN_HEADER]: issuedToken,
      cookie: 'sb-proj-auth-token=stale-jwt',
    },
  }));
  assert.equal(kickedRes.status, 401);
  const kickedBody = await kickedRes.json();
  assert.equal(kickedBody.deviceRevoked, true);
  assert.match(kickedRes.headers.get('set-cookie') ?? '', /Max-Age=0/);

  // 5. Explicit logout uses scope:'local' and clears cookies
  const logoutRes = await route.POST(new NextRequest('https://www.the-one-and-the-two.com/api/mobile/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'logout', deviceToken: issuedToken }),
  }));
  assert.equal(logoutRes.status, 200);
  assert.equal(signOutScopes.at(-1), 'local');
  assert.match(logoutRes.headers.get('set-cookie') ?? '', /Max-Age=0/);
});
