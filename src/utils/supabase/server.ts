import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { coalescedSupabaseFetch, isCookieRemoval } from './refreshCoalescer';

type CreateServerClientOptions = {
  /** Only true for explicit sign-out / account-deletion flows. */
  allowCookieClear?: boolean;
};

/**
 * 服务端 Supabase 客户端
 * 用于 Server Components、Server Actions、Route Handlers
 */
export async function createClient(options?: CreateServerClientOptions) {
  const cookieStore = await cookies();
  const allowCookieClear = options?.allowCookieClear === true;

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        fetch: coalescedSupabaseFetch,
      },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options: cookieOptions }) => {
              if (!allowCookieClear && isCookieRemoval(value, cookieOptions)) {
                return;
              }
              cookieStore.set(name, value, cookieOptions);
            });
          } catch {
            // 在 Server Component 中 set 可能失败，可以忽略
            // 因为 middleware 会处理 cookie 设置
          }
        },
      },
    }
  );
}
