import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { createAdminClient } from '@/utils/supabase/admin';
import { isSameOrigin } from '@/lib/admin/policy';
import { revokeAllMobileDeviceSessions } from '@/lib/mobileDeviceSession';

export const dynamic = 'force-dynamic';

/**
 * Called immediately after a browser-side password update (e.g. /reset-password)
 * so all persistent mobile device sessions and Supabase sessions are revoked.
 */
export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: '请求来源无效' }, { status: 403 });
  }

  const supabase = await createClient({ allowCookieClear: true });
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: '未登录' }, { status: 401 });
  }

  await revokeAllMobileDeviceSessions(createAdminClient(), user.id, 'password_changed');
  await supabase.auth.signOut({ scope: 'global' }).catch(() => {});

  return NextResponse.json({ ok: true });
}
