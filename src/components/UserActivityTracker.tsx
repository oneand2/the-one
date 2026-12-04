'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { createClient } from '@/utils/supabase/client';
import { isIOSEmbed } from '@/utils/iosEmbed';

// Foreground visits and interactions only. No IP, URL, or content is collected.
export function UserActivityTracker() {
  const pathname = usePathname();
  useEffect(() => {
    if (pathname.startsWith('/admin') || pathname.startsWith('/login')) return;
    let disposed = false;
    let userId: string | null = null;
    let lastSuccess = 0;
    let lastDay = '';
    let retryAfter = 0;
    let busy = false;
    const events = ['pointerdown', 'keydown', 'scroll', 'visibilitychange'];

    if (isIOSEmbed()) {
      // iOS 嵌入页避免在 WebView 里初始化 browser GoTrueClient 抢刷 token；
      // 仅按同源接口上报活跃，若明确未登录（401）则静默暂停至下次登录态变化。
      let unauthenticated = false;
      const sendEmbedded = async () => {
        const now = Date.now();
        const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
        if (disposed || busy || unauthenticated || document.visibilityState !== 'visible' || now < retryAfter || (day === lastDay && now - lastSuccess < 300000)) return;
        busy = true;
        try {
          const response = await fetch('/api/user/activity', { method: 'POST', cache: 'no-store', credentials: 'same-origin' });
          if (response.ok) { lastSuccess = now; lastDay = day; }
          else if (response.status === 401) { unauthenticated = true; }
          else retryAfter = now + 60000;
        } catch { retryAfter = now + 60000; }
        finally { busy = false; }
      };
      const onAuthChanged = () => {
        unauthenticated = false;
        lastSuccess = 0;
        lastDay = '';
        retryAfter = 0;
        void sendEmbedded();
      };
      const interact = (event: Event) => { if (event.isTrusted) void sendEmbedded(); };
      events.forEach(event => document.addEventListener(event, interact, { passive: true }));
      window.addEventListener('theone:auth-changed', onAuthChanged);
      void sendEmbedded();
      return () => {
        disposed = true;
        events.forEach(event => document.removeEventListener(event, interact));
        window.removeEventListener('theone:auth-changed', onAuthChanged);
      };
    }

    let client: ReturnType<typeof createClient>;
    try { client = createClient(); } catch { return; }
    const send = async () => {
      const now = Date.now();
      const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
      if (disposed || busy || !userId || document.visibilityState !== 'visible' || now < retryAfter || (day === lastDay && now - lastSuccess < 300000)) return;
      busy = true;
      try {
        const response = await fetch('/api/user/activity', { method: 'POST', cache: 'no-store', credentials: 'same-origin' });
        if (response.ok) { lastSuccess = now; lastDay = day; }
        else retryAfter = now + 60000;
      } catch { retryAfter = now + 60000; }
      finally { busy = false; }
    };
    // Session is only a hint to avoid anonymous requests; the server verifies it.
    void client.auth.getSession().then(({ data }) => {
      if (disposed) return;
      userId = data.session?.user.id || null;
      void send();
    }).catch(() => {});
    const { data: listener } = client.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'SIGNED_OUT') {
        const next = session?.user.id || null;
        if (next !== userId) { lastSuccess = 0; lastDay = ''; }
        userId = next;
        if (event !== 'SIGNED_OUT') void send();
      }
    });
    const interact = (event: Event) => { if (event.isTrusted) void send(); };
    events.forEach(event => document.addEventListener(event, interact, { passive: true }));
    return () => {
      disposed = true;
      listener.subscription.unsubscribe();
      events.forEach(event => document.removeEventListener(event, interact));
    };
  }, [pathname]);
  return null;
}
