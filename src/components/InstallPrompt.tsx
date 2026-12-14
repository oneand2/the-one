"use client";
import { useState, useEffect } from "react";
import { usePathname } from 'next/navigation';
import Image from "next/image";
import { ArrowUpRight, X } from "lucide-react";
import styles from "./InstallPrompt.module.css";
import { APP_STORE_URL } from "@/lib/appDownload";
import { isIOSEmbed } from "@/utils/iosEmbed";

function isIPhoneSafari() {
  const ua = navigator.userAgent;
  if (!/iPhone/i.test(ua)) return false;
  // 其它 iOS 浏览器也可能包含 Safari，必须同时匹配 Safari 的版本和结尾格式。
  const isSafari = /Version\/[\d.]+(?: Mobile\/\S+)? Safari\/[\d.]+$/i.test(ua)
    && !/CriOS|FxiOS|EdgiOS|OPiOS|Chrome|Chromium|DuckDuckGo|GSA\/|YaBrowser|UCBrowser|Quark|MQQBrowser|MicroMessenger|QQ\/|Weibo|AlipayClient|DingTalk|baiduboxapp/i.test(ua);
  return isSafari;
}

export default function InstallPrompt() {
  const [isVisible, setIsVisible] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    // 下载页已提供 App Store 和网页版说明，不再叠加安装教程。
    if (pathname === '/download') return;
    // 已经运行在 SwiftUI App 内，不再展示浏览器的下载提醒。
    if (isIOSEmbed()) return;

    // 只在 iPhone Safari 展示，其它浏览器和电脑网页端不弹安装提醒。
    if (!isIPhoneSafari()) return;

    // 1. 检查是否已经是 APP 模式 (Standalone)
    const standalone = window.matchMedia("(display-mode: standalone)").matches
      || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (standalone) return;

    // 2. 检查用户以前是否关闭过 (避免每次都弹，烦人)
    const lastDismissed = localStorage.getItem("appStorePromptDismissed");
    if (lastDismissed && Date.now() - parseInt(lastDismissed) < 7 * 24 * 60 * 60 * 1000) {
      return;
    }

    // 3. Safari 中延迟显示下载提醒
    const timeout = window.setTimeout(() => setIsVisible(true), 3000);
    return () => window.clearTimeout(timeout);
  }, [pathname]);

  // 前往商店或关闭提醒后，七天内不再显示。
  const rememberDismissal = () => {
    localStorage.setItem("appStorePromptDismissed", Date.now().toString());
  };

  if (!isVisible || pathname === '/download') return null;

  return (
    <aside
      aria-label="下载「二」"
      style={{ bottom: "calc(104px + env(safe-area-inset-bottom, 0px))" }}
      className="theone-install-prompt fixed left-4 right-4 z-50 mx-auto flex max-w-md items-center rounded-2xl border border-black/[0.07] bg-[#FBF9F4] py-3 pl-3 pr-1 font-normal shadow-[0_1px_3px_rgba(0,0,0,0.04)]"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 pr-2">
        <Image
          src="/icon-192.png"
          alt=""
          width={44}
          height={44}
          unoptimized
          className={`${styles.icon} shrink-0 rounded-xl ring-1 ring-black/[0.07]`}
        />
        <div>
          <p className="text-base leading-6 text-stone-900">二 · iPhone 版</p>
          <p className="text-xs leading-5 text-stone-500">App Store</p>
        </div>
      </div>
      <a
        aria-label="立即下载，前往 App Store"
        href={APP_STORE_URL}
        onClick={rememberDismissal}
        className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-full bg-stone-800 px-3 text-sm text-[#FBF9F4] transition-colors active:bg-stone-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-700"
      >
        立即下载
        <ArrowUpRight size={16} strokeWidth={1.6} aria-hidden="true" />
      </a>
      <button
        type="button"
        aria-label="关闭下载提醒"
        onClick={() => {
          setIsVisible(false);
          rememberDismissal();
        }}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-stone-500 hover:text-stone-800"
      >
        <X size={18} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </aside>
  );
}
