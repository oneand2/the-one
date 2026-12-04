import { createBrowserClient } from '@supabase/ssr';
import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js';
import { isIOSEmbed } from '@/utils/iosEmbed';

let cachedIOSEmbedAnonClient: SupabaseClient | null = null;

/**
 * 浏览器端 Supabase 客户端
 * 用于客户端组件和客户端操作。
 *
 * 在 iOS 原生壳内嵌的 WKWebView（embed=ios）中，认证会话完全由原生壳与服务端
 * Cookie 管理；此处返回禁用会话持久化与自动刷新的匿名客户端，彻底避免浏览器端
 * GoTrueClient 抢刷一次性 refresh_token 或通过 document.cookie 触发 WebKit 7 天上限。
 */
export function createClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) {
    throw new Error(
      '缺少 Supabase 环境变量：请在项目根目录 .env.local 中配置 NEXT_PUBLIC_SUPABASE_URL 和 NEXT_PUBLIC_SUPABASE_ANON_KEY'
    );
  }
  if (typeof window !== 'undefined' && isIOSEmbed()) {
    if (!cachedIOSEmbedAnonClient) {
      cachedIOSEmbedAnonClient = createSupabaseClient(url, key, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });
    }
    return cachedIOSEmbedAnonClient;
  }
  try {
    return createBrowserClient(url, key);
  } catch (e) {
    // Chrome 等浏览器在无痕/隐私模式下 localStorage 可能不可用，导致 createBrowserClient 抛错
    if (typeof window !== 'undefined' && e instanceof Error && (e.name === 'SecurityError' || e.name === 'QuotaExceededError')) {
      throw new Error('BROWSER_STORAGE_UNAVAILABLE');
    }
    throw e;
  }
}

export type SameOriginSessionCheck =
  | { status: 'authenticated'; user: { id: string; email: string; nickname: string } }
  | { status: 'unauthenticated' }
  | { status: 'error' };

/**
 * 通过本站同源 /api/mobile/auth 校验当前登录态，避免前端直连海外 supabase.co
 * 因网络波动或代理问题被误判为未登录，并明确区分 401（未登录）与网络/5xx 故障。
 */
export async function checkSameOriginSession(): Promise<SameOriginSessionCheck> {
  try {
    const response = await fetch('/api/mobile/auth', {
      credentials: 'include',
      cache: 'no-store',
    });
    if (response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        authenticated?: boolean;
        user?: { id?: string; email?: string; nickname?: string };
      } | null;
      if (payload?.authenticated && payload.user?.id) {
        return {
          status: 'authenticated',
          user: {
            id: payload.user.id,
            email: payload.user.email ?? '',
            nickname: payload.user.nickname ?? '',
          },
        };
      }
      return { status: 'error' };
    }
    if (response.status === 401) {
      return { status: 'unauthenticated' };
    }
    return { status: 'error' };
  } catch {
    return { status: 'error' };
  }
}
