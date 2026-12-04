import { scheduleUserActivity } from '@/lib/userActivity';
import { NextRequest } from 'next/server';
import { createAdminClient } from '@/utils/supabase/admin';
import { createEphemeralMobileSessionClient, createMobileAuthClient } from '@/lib/mobileAuth';
import {
  MOBILE_DEVICE_ID_HEADER,
  MOBILE_DEVICE_TOKEN_HEADER,
  issueMobileDeviceSession,
  resumeMobileDeviceSession,
  revokeAllMobileDeviceSessions,
  revokeMobileDeviceSessionByToken,
  sanitizeDeviceId,
  touchMobileDeviceSession,
  verifyMobileDeviceSession,
} from '@/lib/mobileDeviceSession';
import { requestSignupOtp } from '@/utils/authOtp';

export const dynamic = 'force-dynamic';

const PROFILE_TABLE = 'user_profiles';
const NO_EMAIL_SUFFIX = '@no-email.app';

type AuthBody = {
  action?: 'login' | 'signup' | 'verify-signup' | 'apple' | 'resume' | 'logout';
  email?: string;
  password?: string;
  token?: string;
  nickname?: string;
  inviteCode?: string;
  identityToken?: string;
  nonce?: string;
  deviceToken?: string;
  deviceId?: string;
};

function normalizedEmail(value: string) {
  const email = value.trim();
  return email && !email.includes('@') ? `${email}${NO_EMAIL_SUFFIX}` : email;
}

function isMissingRelation(error: { code?: string; message?: string }) {
  const message = (error.message ?? '').toLowerCase();
  return error.code === '42P01' || error.code === 'PGRST205' ||
    message.includes('does not exist') || message.includes('could not find the table');
}

function readDeviceToken(request: NextRequest, body?: AuthBody): string | null {
  const fromHeader = request.headers.get(MOBILE_DEVICE_TOKEN_HEADER)?.trim();
  if (fromHeader) return fromHeader;
  const fromBody = body?.deviceToken?.trim();
  return fromBody || null;
}

function readDeviceId(request: NextRequest, body?: AuthBody): string | null {
  return sanitizeDeviceId(request.headers.get(MOBILE_DEVICE_ID_HEADER) ?? body?.deviceId);
}

function isNativeMobileClient(request: NextRequest, body?: AuthBody): boolean {
  const clientHeader = (request.headers.get('x-theone-client') ?? '').toLowerCase();
  if (clientHeader.startsWith('ios-native/')) return true;
  return Boolean(readDeviceToken(request, body) || readDeviceId(request, body));
}

async function ensureProfile(
  supabase: ReturnType<typeof createMobileAuthClient>['supabase'],
  userId: string,
  nickname = '',
) {
  await supabase.from(PROFILE_TABLE).upsert(
    {
      user_id: userId,
      nickname: nickname.trim().slice(0, 50),
    },
    { onConflict: 'user_id', ignoreDuplicates: true },
  );
}

export async function GET(request: NextRequest) {
  const { supabase, json } = createMobileAuthClient(request);
  const deviceToken = readDeviceToken(request);
  const deviceId = readDeviceId(request);
  const nativeClient = isNativeMobileClient(request);

  const {
    data: { user }, error,
  } = await supabase.auth.getUser();

  if (user && !error) {
    if (deviceToken) {
      const admin = createAdminClient();
      const verification = await verifyMobileDeviceSession(admin, deviceToken);
      if (verification.status === 'revoked' || (verification.status === 'valid' && verification.userId !== user.id)) {
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
        return json({ authenticated: false, deviceRevoked: true }, { status: 401 }, { clearCookies: true });
      }
      if (verification.status === 'valid') {
        touchMobileDeviceSession(admin, verification.sessionId);
      }
    }

    let issuedDeviceToken: string | null = null;
    if (!deviceToken && nativeClient) {
      issuedDeviceToken = await issueMobileDeviceSession(createAdminClient(), user.id, { deviceId });
    }

    scheduleUserActivity(user.id);
    return json({
      authenticated: true,
      user: {
        id: user.id,
        email: user.email ?? '',
        nickname: (user.user_metadata?.nickname as string | undefined) ?? '',
      },
      ...(issuedDeviceToken ? { deviceToken: issuedDeviceToken } : {}),
    });
  }

  if (deviceToken) {
    const admin = createAdminClient();
    const resumed = await resumeMobileDeviceSession(admin, deviceToken, createEphemeralMobileSessionClient);
    if (resumed.status === 'ok') {
      scheduleUserActivity(resumed.user.id);
      return json(
        {
          authenticated: true,
          resumed: true,
          user: resumed.user,
        },
        undefined,
        { overrideCookies: resumed.cookies },
      );
    }
    if (resumed.status === 'revoked') {
      return json({ authenticated: false, deviceRevoked: true }, { status: 401 }, { clearCookies: true });
    }
    return json({ error: '登录服务暂时不可用，请稍后重试' }, { status: 503 });
  }

  if (error) {
    const status = 'status' in error && typeof error.status === 'number' ? error.status : 0;
    const definitiveRejection = status === 400 || status === 401 || status === 403 || error.name === 'AuthSessionMissingError';
    if (!definitiveRejection) {
      console.error('native session check temporarily unavailable:', { name: error.name, status });
      return json({ error: '登录服务暂时不可用，请稍后重试' }, { status: 503 });
    }
    return json({ authenticated: false }, { status: 401 });
  }
  return json({ authenticated: false }, { status: 401 });
}

export async function POST(request: NextRequest) {
  const { supabase, json } = createMobileAuthClient(request);
  let body: AuthBody;
  try {
    body = (await request.json()) as AuthBody;
  } catch {
    return json({ error: '请求格式无效' }, { status: 400 });
  }

  const deviceId = readDeviceId(request, body);
  const deviceToken = readDeviceToken(request, body);
  const nativeClient = isNativeMobileClient(request, body);

  if (body.action === 'login') {
    const email = normalizedEmail(body.email ?? '');
    if (!email || !body.password) return json({ error: '请输入账号和密码' }, { status: 400 });

    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password: body.password,
    });
    if (error || !data.user) return json({ error: '登录失败，请检查账号和密码' }, { status: 401 });
    await ensureProfile(supabase, data.user.id, (data.user.user_metadata?.nickname as string) ?? '');
    const issuedDeviceToken = nativeClient
      ? await issueMobileDeviceSession(createAdminClient(), data.user.id, { deviceId })
      : null;
    return json({
      authenticated: true,
      user: { id: data.user.id, email: data.user.email ?? '', nickname: data.user.user_metadata?.nickname ?? '' },
      ...(issuedDeviceToken ? { deviceToken: issuedDeviceToken } : {}),
    });
  }

  if (body.action === 'signup') {
    const email = normalizedEmail(body.email ?? '');
    if (!email.includes('@') || !body.password || body.password.length < 6) {
      return json({ error: '请输入有效邮箱，密码至少 6 位' }, { status: 400 });
    }
    const nickname = (body.nickname ?? '').trim().slice(0, 50);
    const inviteCode = (body.inviteCode ?? '').trim().toUpperCase().slice(0, 32);
    const result = await requestSignupOtp(supabase, {
      email,
      password: body.password,
      nickname,
      inviteCode,
    });
    if ('error' in result) return json({ error: result.error }, { status: 400 });
    if ('sessionUserId' in result) {
      await ensureProfile(supabase, result.sessionUserId, nickname);
      const issuedDeviceToken = nativeClient
        ? await issueMobileDeviceSession(createAdminClient(), result.sessionUserId, { deviceId })
        : null;
      return json({
        authenticated: true,
        needsVerification: false,
        user: { id: result.sessionUserId, email, nickname },
        ...(issuedDeviceToken ? { deviceToken: issuedDeviceToken } : {}),
      });
    }
    return json({ needsVerification: true, email });
  }

  if (body.action === 'verify-signup') {
    const email = normalizedEmail(body.email ?? '');
    if (!email || !body.token) return json({ error: '请输入邮箱验证码' }, { status: 400 });
    const { data, error } = await supabase.auth.verifyOtp({ email, token: body.token.trim(), type: 'signup' });
    if (error || !data.user) return json({ error: '验证码错误或已过期' }, { status: 400 });
    await ensureProfile(supabase, data.user.id, body.nickname ?? '');
    const issuedDeviceToken = nativeClient
      ? await issueMobileDeviceSession(createAdminClient(), data.user.id, { deviceId })
      : null;
    return json({
      authenticated: true,
      user: { id: data.user.id, email: data.user.email ?? '', nickname: data.user.user_metadata?.nickname ?? '' },
      ...(issuedDeviceToken ? { deviceToken: issuedDeviceToken } : {}),
    });
  }

  if (body.action === 'apple') {
    if (!body.identityToken || !body.nonce) {
      return json({ error: 'Apple 登录凭据不完整' }, { status: 400 });
    }
    const { data, error } = await supabase.auth.signInWithIdToken({
      provider: 'apple',
      token: body.identityToken,
      nonce: body.nonce,
    });
    if (error || !data.user) {
      console.error('native Apple sign-in failed:', error);
      return json({ error: 'Apple 登录失败，请稍后重试' }, { status: 401 });
    }
    const nickname = (body.nickname ?? data.user.user_metadata?.full_name ?? '').toString();
    await ensureProfile(supabase, data.user.id, nickname);
    const issuedDeviceToken = await issueMobileDeviceSession(createAdminClient(), data.user.id, { deviceId });
    return json({
      authenticated: true,
      user: { id: data.user.id, email: data.user.email ?? '', nickname },
      ...(issuedDeviceToken ? { deviceToken: issuedDeviceToken } : {}),
    });
  }

  if (body.action === 'resume') {
    if (!deviceToken) {
      return json({ authenticated: false, deviceRevoked: true }, { status: 401 }, { clearCookies: true });
    }
    const admin = createAdminClient();
    const resumed = await resumeMobileDeviceSession(admin, deviceToken, createEphemeralMobileSessionClient);
    if (resumed.status === 'ok') {
      scheduleUserActivity(resumed.user.id);
      return json(
        {
          authenticated: true,
          resumed: true,
          user: resumed.user,
        },
        undefined,
        { overrideCookies: resumed.cookies },
      );
    }
    if (resumed.status === 'revoked') {
      return json({ authenticated: false, deviceRevoked: true }, { status: 401 }, { clearCookies: true });
    }
    return json({ error: '登录服务暂时不可用，请稍后重试' }, { status: 503 });
  }

  if (body.action === 'logout') {
    if (deviceToken) {
      await revokeMobileDeviceSessionByToken(createAdminClient(), deviceToken, 'logout');
    }
    await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    return json({ ok: true }, undefined, { clearCookies: true });
  }

  return json({ error: '不支持的认证操作' }, { status: 400 });
}

export async function DELETE(request: NextRequest) {
  const { supabase, json } = createMobileAuthClient(request);
  const admin = createAdminClient();
  const deviceToken = readDeviceToken(request);

  const {
    data: { user },
  } = await supabase.auth.getUser();

  let userId = user?.id ?? null;
  if (!userId && deviceToken) {
    const verification = await verifyMobileDeviceSession(admin, deviceToken);
    if (verification.status === 'valid') {
      userId = verification.userId;
    } else if (verification.status === 'unavailable') {
      return json({ error: '服务暂时不可用，请稍后重试' }, { status: 503 });
    }
  }
  if (!userId) return json({ error: '未登录' }, { status: 401 });

  await revokeAllMobileDeviceSessions(admin, userId, 'account_deleted');

  // Deleting chat_sessions also removes chat_messages through the existing FK cascade.
  const scopedTables = ['mobile_device_sessions', 'wechat_identities', 'chat_sessions', 'daoyoushuju', PROFILE_TABLE];
  for (const table of scopedTables) {
    const { error } = await admin.from(table).delete().eq('user_id', userId);
    if (error && !isMissingRelation(error)) {
      console.error(`account deletion failed for ${table}:`, error);
      return json({ error: '删除账户数据失败，请稍后重试' }, { status: 500 });
    }
  }

  // Keep the minimum transaction record required for refunds/accounting, but
  // sever the link to the deleted account.
  const { error: anonymizePurchaseError } = await admin
    .from('apple_iap_transactions')
    .update({ user_id: null })
    .eq('user_id', userId);
  if (
    anonymizePurchaseError &&
    !isMissingRelation(anonymizePurchaseError)
  ) {
    console.error('anonymize Apple purchases failed:', anonymizePurchaseError);
    return json({ error: '处理交易留存记录失败，请联系客服' }, { status: 500 });
  }

  const { error: deleteError } = await admin.auth.admin.deleteUser(userId);
  if (deleteError) {
    console.error('delete auth user failed:', deleteError);
    return json({ error: '注销账户失败，请联系客服' }, { status: 500 });
  }
  await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
  return json({ ok: true }, undefined, { clearCookies: true });
}
