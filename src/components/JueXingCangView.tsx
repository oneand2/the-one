'use client';

import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useRouter, useSearchParams } from 'next/navigation';
import { checkSameOriginSession } from '@/utils/supabase/client';
import { InsufficientCoinsModal } from './InsufficientCoinsModal';
import { JueXingCangTipModal } from './JueXingCangTipModal';
import { CopperCoinIcon } from './CopperCoinIcon';
import { ImportData } from '@/types/import-data';
import { LiuYaoView } from './LiuYaoView';
import type { BaziInput } from '@/utils/baziLogic';
import { getCached, setCached, CACHE_KEYS, RECORDS_TTL_MS } from '@/utils/cache';
import { fetchWithRetry } from '@/utils/fetchWithRetry';
import { requestAppLogin, homeHref } from '@/utils/iosEmbed';
import { isVip } from '@/utils/vip';
import { personalityName } from '@/lib/baguaPersonality';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  isReasoning?: boolean;
  timestamp: Date;
}

interface ChatSession {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  is_favorite?: boolean;
}

// 导入数据类型定义
interface ImportedBaziData {
  type: 'bazi';
  name?: string;
  gender?: string;
  pillars: {
    year: { gan: string; zhi: string };
    month: { gan: string; zhi: string };
    day: { gan: string; zhi: string };
    hour: { gan: string; zhi: string };
  };
  strength?: string; // 强弱
  yongshen?: string; // 用神
  shishenRatios?: { [key: string]: number }; // 十神比例
  tianganRatios?: { [key: string]: number }; // 十天干比例
  relations?: any; // 八字合冲关系
  mbti?: string; // 八字推导的MBTI
  additionalInfo?: any; // 其他计算好的信息
}

interface ImportedMbtiData {
  type: 'mbti';
  mbtiType: string;
  functionScores?: { [key: string]: number }; // 八维功能分数
  shadowType?: string;
  additionalInfo?: any;
}

interface ImportedLiuyaoData {
  type: 'liuyao';
  question: string;
  hexagram: {
    main: string;
    transformed?: string;
    description?: string;
  };
  yaos?: any[];
  guaci?: string; // 卦辞
  yaoci?: string[]; // 爻辞
  additionalInfo?: any;
}

type ImportedData = ImportedBaziData | ImportedMbtiData | ImportedLiuyaoData;

interface JueXingCangViewProps {
  /** 嵌入主页 tab 时传 true，不渲染 logo/标题，由 page 统一渲染以实现瞬间切换 */
  hideHeader?: boolean;
  /** 在主页 tab 常驻挂载场景下，标记当前是否为激活态 */
  isActive?: boolean;
}

export const JueXingCangView: React.FC<JueXingCangViewProps> = ({ hideHeader = false, isActive = true }) => {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [mindMode, setMindMode] = useState<'none' | 'deep' | 'meditation'>('meditation');
  const [useSearch, setUseSearch] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sendingRef = useRef(false);
  const lastSendRef = useRef<{ content: string; at: number }>({ content: '', at: 0 });
  const skipTipModalRef = useRef(false);
  const idRef = useRef(0);
  const prefillAppliedRef = useRef(false);
  /** 用户是否在"跟读底部"（在底部附近未主动上滑），仅在为 true 时自动滚到底 */
  const userFollowsBottomRef = useRef(true);
  const [insuffOpen, setInsuffOpen] = useState(false);
  const [insuffNeed, setInsuffNeed] = useState(5);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  
  // 导入数据相关状态
  const [showImportModal, setShowImportModal] = useState(false);
  const [importData, setImportData] = useState<ImportData>({});
  const [showBaziImportedNotice, setShowBaziImportedNotice] = useState(false);
  const [showLiuyaoImportedNotice, setShowLiuyaoImportedNotice] = useState(false);
  const [showMeditationWarning, setShowMeditationWarning] = useState(false);
  const [showTipModal, setShowTipModal] = useState(false);
  const pendingImportKey = 'juexingcang-import-pending';
  const inputPresetKey = 'juexingcang-input-preset';
  const autoSendPendingKey = 'juexingcang-auto-send-pending';
  const tipModalDontShowKey = 'juexingcang-tip-dont-show';
  const liuyaoPendingQuestionKey = 'juexingcang-liuyao-pending-question';

  // 会话管理相关状态
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [showSessionList, setShowSessionList] = useState(false); // 移动端抽屉显示
  const [isLoadingSessions, setIsLoadingSessions] = useState(false);
  const [showDesktopSidebar, setShowDesktopSidebar] = useState(false); // 桌面端侧边栏显示状态
  const [searchQuery, setSearchQuery] = useState(''); // 搜索关键词
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [liuyaoMode, setLiuyaoMode] = useState(true);
  const [liuyaoQuestion, setLiuyaoQuestion] = useState<string | null>(null);
  const [skipCoins, setSkipCoins] = useState(false);
  const wasActiveRef = useRef(isActive);
  const meditationDefaultRef = useRef(true);

  useEffect(() => {
    const loadProfile = (applyModeDefault: boolean) => {
      fetch('/api/user/profile', { credentials: 'include' })
        .then((response) => (response.ok ? response.json() : null))
        .then((profile) => {
          setSkipCoins(isVip(profile?.vip_expires_at));
          const enabled = profile?.juexingcang_meditation_default ?? true;
          meditationDefaultRef.current = enabled;
          if (applyModeDefault) setMindMode(enabled ? 'meditation' : 'none');
        })
        .catch(() => undefined);
    };
    const refreshBalance = () => loadProfile(false);
    loadProfile(true);
    window.addEventListener('coins-should-refresh', refreshBalance);
    return () => window.removeEventListener('coins-should-refresh', refreshBalance);
  }, []);

  const normalizeSession = (session: any): ChatSession => {
    const fallbackTime = new Date().toISOString();
    return {
      id: String(session?.id ?? ''),
      title: typeof session?.title === 'string' && session.title.trim() ? session.title : '新对话',
      created_at: typeof session?.created_at === 'string' ? session.created_at : fallbackTime,
      updated_at: typeof session?.updated_at === 'string' ? session.updated_at : fallbackTime,
      is_favorite: session?.is_favorite ?? false,
    };
  };

  const formatSessionDate = (value?: string) => {
    if (!value) return '未知日期';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '未知日期';
    return date.toLocaleDateString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
    });
  };

  // 主页 tab 切走时重置到决行藏首页，避免回到上次对话
  useEffect(() => {
    if (wasActiveRef.current && !isActive) {
      setCurrentSessionId(null);
      setMessages([]);
      setInput('');
      setLiuyaoQuestion(null);
      setLiuyaoMode(true);
      setShowSessionList(false);
      setShowDesktopSidebar(false);
      setSearchQuery('');
      setMindMode(meditationDefaultRef.current ? 'meditation' : 'none');
    } else if (!wasActiveRef.current && isActive) {
      fetch('/api/user/profile', { credentials: 'include' })
        .then((response) => (response.ok ? response.json() : null))
        .then((profile) => {
          const enabled = profile?.juexingcang_meditation_default ?? true;
          meditationDefaultRef.current = enabled;
          setMindMode(enabled ? 'meditation' : 'none');
          setSkipCoins(isVip(profile?.vip_expires_at));
        })
        .catch(() => undefined);
    }
    wasActiveRef.current = isActive;
  }, [isActive]);

  const renderMessageContent = (content: string) => {
    const parts: React.ReactNode[] = [];
    let keySeq = 0;

    // 把纯文本中的 URL 渲染为可点击链接（占问前程的来源溯源需要）
    const pushTextWithLinks = (text: string) => {
      const urlRegex = /(https?:\/\/[^\s，。、；）)】\]》"']+)/g;
      let li = 0;
      let um: RegExpExecArray | null;
      while ((um = urlRegex.exec(text)) !== null) {
        if (um.index > li) parts.push(text.slice(li, um.index));
        const url = um[1];
        parts.push(
          <a
            key={`url-${keySeq++}`}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-stone-600 underline decoration-stone-300 underline-offset-2 break-all hover:text-amber-700 transition-colors"
          >
            {url}
          </a>
        );
        li = um.index + url.length;
      }
      if (li < text.length) parts.push(text.slice(li));
    };

    const regex = /\*\*([\s\S]+?)\*\*/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      if (match.index > lastIndex) {
        pushTextWithLinks(content.slice(lastIndex, match.index));
      }
      parts.push(
        <strong key={`bold-${keySeq++}`} className="font-semibold">
          {match[1]}
        </strong>
      );
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < content.length) {
      pushTextWithLinks(content.slice(lastIndex));
    }

    return parts;
  };

  const normalizeImportData = (data: Partial<ImportData> | null | undefined): ImportData => ({
    bazi: Array.isArray(data?.bazi) ? data?.bazi : data?.bazi ? [data.bazi] : undefined,
    mbti: Array.isArray(data?.mbti) ? data?.mbti : data?.mbti ? [data.mbti] : undefined,
    liuyao: Array.isArray(data?.liuyao) ? data?.liuyao : data?.liuyao ? [data.liuyao] : undefined,
  });

  const mergeImportData = (base: ImportData, incoming: ImportData): ImportData => ({
    bazi: [...(base.bazi ?? []), ...(incoming.bazi ?? [])],
    mbti: [...(base.mbti ?? []), ...(incoming.mbti ?? [])],
    liuyao: [...(base.liuyao ?? []), ...(incoming.liuyao ?? [])],
  });

  const getImportCount = (data: ImportData) =>
    (data.bazi?.length ?? 0) + (data.mbti?.length ?? 0) + (data.liuyao?.length ?? 0);

  const nextId = () => `msg-${Date.now()}-${++idRef.current}`;

  const SCROLL_BOTTOM_THRESHOLD = 80;

  // 加载会话列表（未登录 401 属正常，一律静默、不刷控制台）
  const loadSessions = async () => {
    setIsLoadingSessions(true);
    try {
      const response = await fetchWithRetry('/api/chat-sessions', { credentials: 'include' });
      const status = response.status;
      if (status === 401) {
        setSessions([]);
        return;
      }
      if (response.ok) {
        const data = await response.json();
        // 确保会话字段可用（兼容线上旧数据/脏数据）
        const sessionsWithFavorite = (data || []).map((session: any) => normalizeSession(session));
        setSessions(sessionsWithFavorite);
      } else {
        // 非 401 错误时记录日志以便调试
        const errorData = await response.json().catch(() => ({}));
        console.error('加载会话列表失败:', status, errorData);
        setSessions([]);
      }
    } catch (error) {
      // 部分环境会把 401 当异常抛，不再用 console.error 刷屏
      console.error('加载会话列表异常:', error);
      setSessions([]);
    } finally {
      setIsLoadingSessions(false);
    }
  };

  // 创建新会话
  const createNewSession = async (title?: string, resetMessages: boolean = true) => {
    try {
      const sessionTitle = title || '新对话';
      const response = await fetchWithRetry('/api/chat-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ title: sessionTitle }),
      });
      
      if (response.ok) {
        const newSessionRaw = await response.json();
        const newSession = normalizeSession(newSessionRaw);
        setSessions(prev => [newSession, ...prev]);
        setCurrentSessionId(newSession.id);
        if (resetMessages) {
          setMessages([]);
        }
        return newSession;
      } else {
        const errorData = await response.json().catch(() => ({}));
        console.error('创建会话失败:', response.status, errorData);
      }
    } catch (error) {
      console.error('创建会话失败:', error);
    }
    return null;
  };

  // 加载会话消息
  const loadSessionMessages = async (sessionId: string) => {
    try {
      const response = await fetchWithRetry(`/api/chat-sessions/${sessionId}`);
      if (response.ok) {
        const data = await response.json();
        const loadedMessages: Message[] = data.map((msg: any) => ({
          id: msg.id,
          role: msg.role,
          content: msg.content,
          isReasoning: msg.is_reasoning,
          timestamp: new Date(msg.created_at),
        }));
        setMessages(loadedMessages);
      }
    } catch (error) {
      console.error('加载消息失败:', error);
    }
  };

  // 切换会话
  const switchSession = async (sessionId: string) => {
    setCurrentSessionId(sessionId);
    await loadSessionMessages(sessionId);
    setShowSessionList(false);
  };

  // 删除会话
  const deleteSession = async (sessionId: string) => {
    try {
      const response = await fetchWithRetry(`/api/chat-sessions?id=${sessionId}`, {
        method: 'DELETE',
      });
      
      if (response.ok) {
        setSessions(prev => prev.filter(s => s.id !== sessionId));
        if (currentSessionId === sessionId) {
          setCurrentSessionId(null);
          setMessages([]);
        }
      }
    } catch (error) {
      console.error('删除会话失败:', error);
    }
  };

  // 保存消息到当前会话
  const saveMessagesToSession = async (sessionId: string, newMessages: Message[]) => {
    try {
      const response = await fetchWithRetry(`/api/chat-sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: newMessages.map(msg => ({
            role: msg.role,
            content: msg.content,
            isReasoning: msg.isReasoning,
          })),
        }),
      });
      
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('保存消息失败:', response.status, errorData);
        throw new Error(`保存消息失败: ${response.status}`);
      }
      
      const result = await response.json();
      return result;
    } catch (error) {
      console.error('保存消息失败:', error);
      throw error;
    }
  };

  // 更新会话标题
  const updateSessionTitle = async (sessionId: string, title: string) => {
    try {
      await fetchWithRetry(`/api/chat-sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      // 更新本地状态
      setSessions(prev => prev.map(s => 
        s.id === sessionId ? { ...s, title } : s
      ));
    } catch (error) {
      console.error('更新会话标题失败:', error);
    }
  };

  // 切换收藏状态 - 乐观更新，立即响应
  const toggleFavorite = async (sessionId: string) => {
    const session = sessions.find(s => s.id === sessionId);
    if (!session) return;
    
    const newFavoriteStatus = !session.is_favorite;
    const previousStatus = session.is_favorite;
    
    // 乐观更新：立即更新UI，无需等待服务器响应
    setSessions(prev => prev.map(s => 
      s.id === sessionId ? { ...s, is_favorite: newFavoriteStatus } : s
    ));
    
    // 后台同步到服务器
    try {
      const response = await fetchWithRetry(`/api/chat-sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_favorite: newFavoriteStatus }),
      });
      
      if (!response.ok) {
        throw new Error('更新收藏状态失败');
      }
    } catch (error) {
      // 如果请求失败，回滚到之前的状态
      console.error('切换收藏状态失败:', error);
      setSessions(prev => prev.map(s => 
        s.id === sessionId ? { ...s, is_favorite: previousStatus } : s
      ));
      // 可选：显示错误提示
      alert('收藏操作失败，请稍后重试');
    }
  };

  // 开始编辑会话标题
  const startEditingTitle = (sessionId: string, currentTitle: string) => {
    setEditingSessionId(sessionId);
    setEditingTitle(currentTitle);
  };

  // 保存编辑的标题
  const saveEditingTitle = async (sessionId: string) => {
    if (editingTitle.trim() && editingTitle !== sessions.find(s => s.id === sessionId)?.title) {
      await updateSessionTitle(sessionId, editingTitle.trim());
    }
    setEditingSessionId(null);
    setEditingTitle('');
  };

  // 取消编辑
  const cancelEditingTitle = () => {
    setEditingSessionId(null);
    setEditingTitle('');
  };

  // 过滤会话列表
  const filteredSessions = sessions.filter(session =>
    (session.title ?? '').toLowerCase().includes(searchQuery.toLowerCase())
  );

  // 仅当用户处于"跟读底部"时，把滚动容器滚到底（不碰外层页面）
  const scrollToBottomIfFollowing = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (!userFollowsBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  };

  useEffect(() => {
    scrollToBottomIfFollowing();
  }, [messages]);

  // 当决行藏 tab 激活时也检查 pending：从八字页跳转时组件可能早已挂载，仅 mount 时跑一次会漏掉
  useEffect(() => {
    if (!isActive) return;
    const cleanupTimers: number[] = [];
    const initializeWithImportData = async () => {
      try {
        const cached = localStorage.getItem(pendingImportKey);
        if (!cached) {
          localStorage.removeItem(autoSendPendingKey);
          return;
        }
        const preset = localStorage.getItem(inputPresetKey);
        const shouldAutoSend = localStorage.getItem(autoSendPendingKey) === 'true';
        
        // 检测到新的导入数据时，清空当前会话和消息，以便创建新会话
        setCurrentSessionId(null);
        setMessages([]);
        
        // Remove immediately to avoid duplicate imports on double-run effects.
        localStorage.removeItem(pendingImportKey);
        localStorage.removeItem(autoSendPendingKey);
        const normalized = normalizeImportData(JSON.parse(cached) as ImportData);
        if (getImportCount(normalized) > 0) {
          // 从八字界面「解析该八字」进入时，默认关闭六爻
          if (preset === '请帮我解析该八字') {
            setLiuyaoMode(false);
          }
          // 使用新的导入数据，替换之前的导入数据
          setImportData(normalized);
          // 先立刻显示「已将数据导入」提示，再在后台创建会话，避免提示被 createNewSession 延迟
          if ((normalized.bazi?.length ?? 0) > 0) {
            setShowBaziImportedNotice(true);
            const timer = window.setTimeout(() => {
              setShowBaziImportedNotice(false);
            }, 4000);
            cleanupTimers.push(timer);
          }
          if ((normalized.liuyao?.length ?? 0) > 0) {
            setShowLiuyaoImportedNotice(true);
            const timer = window.setTimeout(() => {
              setShowLiuyaoImportedNotice(false);
            }, 4000);
            cleanupTimers.push(timer);
          }
          
          // 如果有六爻数据，使用第一个六爻的问题作为会话标题
          let sessionTitle: string | undefined;
          if (normalized.liuyao && normalized.liuyao.length > 0 && normalized.liuyao[0].question) {
            const question = normalized.liuyao[0].question;
            // 限制标题长度，最多20个字符
            sessionTitle = question.length > 20 ? question.slice(0, 20) + '...' : question;
          }

          // 「解析该八字」表示用户已经确认提问：导入后直接发送，省去再次点击箭头。
          // 三个 pending 值在发送前同步消费，React Strict Mode 重跑也不会重复扣币/提问。
          if (shouldAutoSend && preset?.trim()) {
            localStorage.removeItem(inputPresetKey);
            skipTipModalRef.current = true;
            setShowTipModal(false);
            void handleSend(preset, normalized);
            return;
          }
          
          const newSession = await createNewSession(sessionTitle);
          if (!newSession) {
            console.warn('自动创建会话失败，对话可能不会被保存');
          }
        }
      } catch (error) {
        console.warn('读取导入缓存失败:', error);
      }
    };

    initializeWithImportData();
    return () => {
      cleanupTimers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [pendingImportKey, inputPresetKey, autoSendPendingKey, isActive]);

  // 初始化时加载会话列表
  useEffect(() => {
    loadSessions();
  }, []);

  // 检查是否需要显示提示窗口
  useEffect(() => {
    try {
      const dontShow = localStorage.getItem(tipModalDontShowKey);
      if (!dontShow) {
        // 延迟一下显示，让页面先渲染完成
        const timer = setTimeout(() => {
          if (!skipTipModalRef.current) setShowTipModal(true);
        }, 300);
        return () => clearTimeout(timer);
      }
    } catch (error) {
      console.warn('检查提示窗口设置失败:', error);
    }
  }, []);

  // 从见天地「占问今日休咎」跳转过来时，URL 含 liuyao_question，自动进入六爻流程
  useEffect(() => {
    const liuyaoQ = searchParams?.get('liuyao_question');
    if (!liuyaoQ) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('liuyao_question');
    window.history.replaceState(null, '', url.toString());

    void (async () => {
      const session = await checkSameOriginSession();
      if (session.status === 'unauthenticated') {
        rememberPendingLiuYaoQuestion(liuyaoQ);
        goToLogin();
        return;
      }
      if (session.status !== 'authenticated') {
        rememberPendingLiuYaoQuestion(liuyaoQ);
        setInput((prev) => (prev.trim() ? prev : liuyaoQ));
        return;
      }
      setLiuyaoMode(true);
      setLiuyaoQuestion(liuyaoQ);
    })();
  }, [searchParams]);

  useEffect(() => {
    if (!isActive) return;
    void resumePendingLiuYao();
  }, [isActive]);

  useEffect(() => {
    const onAuthChanged = () => {
      // iOS 容器可能先以 guest 身份挂载网页，再异步恢复原生登录态。
      // 首次会话请求此时会得到 401；登录 Cookie 同步完成后必须重新拉取，
      // 否则历史列表会一直停留在空数组，看起来像聊天记录丢失。
      void loadSessions();
      void resumePendingLiuYao();
    };
    window.addEventListener('theone:auth-changed', onAuthChanged);
    return () => window.removeEventListener('theone:auth-changed', onAuthChanged);
  }, []);

  const handleDontShowTipAgain = () => {
    try {
      localStorage.setItem(tipModalDontShowKey, 'true');
    } catch (error) {
      console.warn('保存提示设置失败:', error);
    }
  };

  const goToLogin = () => {
    if (!requestAppLogin()) {
      router.push(`/login?next=${encodeURIComponent(homeHref('juexingcang'))}`);
    }
  };

  const rememberPendingLiuYaoQuestion = (question: string) => {
    try {
      localStorage.setItem(liuyaoPendingQuestionKey, question);
    } catch {
      // 忽略本地缓存失败，登录后用户可重新输入
    }
  };

  const resumePendingLiuYao = async () => {
    try {
      const pending = localStorage.getItem(liuyaoPendingQuestionKey)?.trim();
      if (!pending) return;
      const session = await checkSameOriginSession();
      if (session.status !== 'authenticated') {
        setInput((prev) => (prev.trim() ? prev : pending));
        return;
      }
      localStorage.removeItem(liuyaoPendingQuestionKey);
      setLiuyaoMode(true);
      setLiuyaoQuestion(pending);
      setInput('');
    } catch {
      // 忽略恢复失败
    }
  };

  useEffect(() => {
    try {
      const preset = localStorage.getItem(inputPresetKey);
      if (!preset) {
        return;
      }
      // 检测到新的预设输入时，如果输入框为空则设置
      // 每次检测到新的预设输入都会处理，因为处理完后会立即移除 localStorage 中的值
      if (!input.trim()) {
        setInput(preset);
        localStorage.removeItem(inputPresetKey);
      }
    } catch (error) {
      console.warn('读取输入预填失败:', error);
    }
  }, [input, inputPresetKey]);

  const handleScrollContainerScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_BOTTOM_THRESHOLD;
    userFollowsBottomRef.current = atBottom;
  };

  // 自动调整文本框高度
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${textareaRef.current.scrollHeight}px`;
    }
  }, [input]);

  // 发送消息
  const handleSend = async (overrideContent?: string, overrideImportData?: ImportData) => {
    const content = (overrideContent ?? input).trim();
    if (!content || isLoading || sendingRef.current) return;

    // 六爻模式：拦截用户输入，进入起卦流程（摇卦前必须已登录）
    if (liuyaoMode && !liuyaoQuestion && !overrideContent) {
      const session = await checkSameOriginSession();
      if (session.status === 'unauthenticated') {
        rememberPendingLiuYaoQuestion(content);
        goToLogin();
        return;
      }
      if (session.status !== 'authenticated') {
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            role: 'assistant',
            content: '网络暂时不稳定，请稍后重试。问题已保留，无需重新登录。',
            timestamp: new Date(),
          },
        ]);
        return;
      }
      setLiuyaoQuestion(content);
      setInput('');
      return;
    }
    const now = Date.now();
    if (lastSendRef.current.content === content && now - lastSendRef.current.at < 800) {
      return;
    }
    sendingRef.current = true;
    lastSendRef.current = { content, at: now };
    let effectiveImportData = overrideImportData ?? importData;

    // 从八字页「解析该八字」跳转时，pending 可能尚未写入 state，发送前从 localStorage 兜底读取，避免请求不带导入数据
    if (getImportCount(effectiveImportData) === 0) {
      try {
        const pending = typeof window !== 'undefined' ? window.localStorage.getItem(pendingImportKey) : null;
        if (pending) {
          const parsed = JSON.parse(pending) as ImportData;
          const normalized = normalizeImportData(parsed);
          if (getImportCount(normalized) > 0) {
            effectiveImportData = normalized;
            setImportData(normalized);
            window.localStorage.removeItem(pendingImportKey);
          }
        }
      } catch (_) {
        // 忽略解析错误，继续用当前 effectiveImportData
      }
    }

    // 优先更新前端 UI：立即展示用户消息与思忖中状态，再去做登录校验、建会话和请求接口
    const userMessage: Message = {
      id: nextId(),
      role: 'user',
      content,
      timestamp: new Date(),
    };
    const updatedMessages = [...messages, userMessage];
    setMessages(updatedMessages);
    if (!overrideContent) setInput('');
    setIsLoading(true);
    userFollowsBottomRef.current = true;
    // 一旦进入聊天流程，自动关闭六爻模式，避免追问时再次起卦
    setLiuyaoMode(false);
    setLiuyaoQuestion(null);

    try {
      // 聊天接口使用本站 Cookie 在服务端鉴权。浏览器直连认证服务失败时，
      // getUser 也可能返回空用户；据此跳登录页会被有效的服务端会话重定向
      // 回首页，清空当前问题，看起来像提交后闪退。

      // 如果没有当前会话，创建新会话
      let sessionId = currentSessionId;
      if (!sessionId) {
        let sessionTitle: string | undefined;
        if (effectiveImportData.liuyao && effectiveImportData.liuyao.length > 0 && effectiveImportData.liuyao[0].question) {
          const question = effectiveImportData.liuyao[0].question;
          sessionTitle = question.length > 20 ? question.slice(0, 20) + '...' : question;
        }
        const newSession = await createNewSession(sessionTitle, false);
        if (newSession) {
          sessionId = newSession.id;
        } else {
          console.error('创建新会话失败，对话将不会被保存到历史记录');
          console.error('可能的原因：未登录、网络错误或数据库问题');
          // 继续对话，但不会保存到历史记录
        }
      }

      const response = await fetchWithRetry('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: updatedMessages.map(m => ({
            role: m.role,
            content: m.content,
          })),
          useReasoning: mindMode === 'deep',
          useMeditation: mindMode === 'meditation',
          useSearch,
          importData: (getImportCount(effectiveImportData) > 0 || effectiveImportData?.qiancheng) ? effectiveImportData : undefined,
        }),
        timeoutMs: mindMode === 'meditation' ? 90000 : 60000,
        // A timed-out generation may still be running upstream; do not submit it again.
        retries: 0,
      });

      if (!response.ok) {
        if (response.status === 401) {
          // 只有本站接口明确拒绝登录态才提示重新登录；保留现场，不自动跳页。
          if (!overrideContent) setInput(content);
          throw new Error('请先登录后再发送。问题已保留，请登录后重试。');
        }
        if (response.status === 402) {
          const data = await response.json().catch(() => ({}));
          const need = (data?.need_coins ?? 5) as number;
          setIsLoading(false);
          setInsuffNeed(need);
          setInsuffOpen(true);
          window.dispatchEvent(new CustomEvent('coins-should-refresh'));
          return;
        }
        const data = await response.json().catch(() => ({}));
        const serverMessage =
          (data?.details as string | undefined) ||
          (data?.error as string | undefined) ||
          `请求失败（${response.status}）`;
        throw new Error(serverMessage);
      }

      const reader = response.body?.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: false });
      const receivedChunks: Uint8Array[] = [];
      let totalBytes = 0;

      if (!reader) throw new Error('无法读取响应');

      let assistantMessage: Message = {
        id: nextId(),
        role: 'assistant',
        content: '',
        isReasoning: mindMode === 'deep',
        timestamp: new Date(),
      };

      setMessages(prev => [...prev, assistantMessage]);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        if (value) {
          receivedChunks.push(value);
          totalBytes += value.length;
        }
        const chunk = decoder.decode(value, { stream: true });
        assistantMessage.content += chunk;

        setMessages(prev => {
          const newMessages = [...prev];
          newMessages[newMessages.length - 1] = { ...assistantMessage };
          return newMessages;
        });
      }

      const tail = decoder.decode();
      if (tail) {
        assistantMessage.content += tail;
        setMessages(prev => {
          const newMessages = [...prev];
          newMessages[newMessages.length - 1] = { ...assistantMessage };
          return newMessages;
        });
      }

      // 以完整原始字节重新解码，确保分片边界下的中文不丢字、不乱码
      if (totalBytes > 0) {
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const part of receivedChunks) {
          merged.set(part, offset);
          offset += part.length;
        }
        const finalContent = new TextDecoder('utf-8', { fatal: false }).decode(merged);
        if (finalContent && finalContent !== assistantMessage.content) {
          assistantMessage.content = finalContent;
        }
        setMessages(prev => {
          const newMessages = [...prev];
          newMessages[newMessages.length - 1] = { ...assistantMessage };
          return newMessages;
        });
      }

      // 服务端在关闭响应流前完成扣币；立即刷新，避免等待历史记录保存。
      window.dispatchEvent(new CustomEvent('coins-should-refresh'));

      // 保存消息到数据库
      if (sessionId) {
        try {
          await saveMessagesToSession(sessionId, [userMessage, assistantMessage]);
          
          // 如果是第一条消息,自动生成会话标题
          const currentSession = sessions.find(s => s.id === sessionId);
          if (currentSession && (currentSession.title === '新对话' || currentSession.title === '请帮我解卦') && userMessage.content) {
            // 如果用户消息是"请帮我解卦"且有六爻导入数据，使用六爻问题作为标题
            let titleText: string;
            if (userMessage.content === '请帮我解卦' && effectiveImportData.liuyao && effectiveImportData.liuyao.length > 0 && effectiveImportData.liuyao[0].question) {
              const question = effectiveImportData.liuyao[0].question;
              titleText = question.length > 20 ? question.slice(0, 20) + '...' : question;
            } else {
              titleText = userMessage.content.slice(0, 20) + (userMessage.content.length > 20 ? '...' : '');
            }
            await updateSessionTitle(sessionId, titleText);
          }
          
          // 更新会话列表的 updated_at
          await loadSessions();
        } catch (saveError) {
          console.error('保存对话失败，但对话将继续:', saveError);
          // 不阻断用户体验，但记录错误
        }
      } else {
        console.warn('没有会话ID，对话未保存到历史记录');
      }
    } catch (error) {
      // 响应中断时也重新读取余额，避免已扣费但仍显示旧值。
      window.dispatchEvent(new CustomEvent('coins-should-refresh'));
      console.error('发送消息失败:', error);
      const raw = error instanceof Error ? error.message : '未知错误';
      const isNetwork =
        /^(network error|failed to fetch|load failed|网络请求超时|网络连接异常)/i.test(raw) ||
        raw.includes('网络') ||
        raw.includes('重试或切换网络');
      const display = isNetwork
        ? '网络连接异常，请重试或切换网络（如改用流量）后再试。'
        : raw;
      const errorMessage: Message = {
        id: nextId(),
        role: 'assistant',
        content: `抱歉，对话出现了问题：${display}`,
        timestamp: new Date(),
      };
      setMessages(prev => [...prev, errorMessage]);
    } finally {
      setIsLoading(false);
      sendingRef.current = false;
    }
  };

  // 新建对话：仅重置本地状态，会话在用户发送第一条消息时懒创建，避免产生空白记录
  const handleNewConversation = () => {
    setMessages([]);
    setCurrentSessionId(null);
    setImportData({});
    setLiuyaoQuestion(null);
    setInput('');
    setMindMode(meditationDefaultRef.current ? 'meditation' : 'none');
  };

  const handleCopyMessage = (messageId: string, content: string) => {
    navigator.clipboard.writeText(content).then(() => {
      setCopiedMessageId(messageId);
      setTimeout(() => setCopiedMessageId(null), 2000);
    });
  };

  // 六爻解卦完成后的回调：导入卦象数据并自动发送解卦请求
  const handleLiuyaoInterpret = async (liuyaoImportData: ImportData, _question: string) => {
    const session = await checkSameOriginSession();
    if (session.status === 'unauthenticated') {
      goToLogin();
      return;
    }
    if (session.status !== 'authenticated') {
      setMessages((prev) => [
        ...prev,
        {
          id: nextId(),
          role: 'assistant',
          content: '网络暂时不稳定，请稍后重试解卦。',
          timestamp: new Date(),
        },
      ]);
      return;
    }
    setLiuyaoQuestion(null);
    const newImportData = mergeImportData(importData, liuyaoImportData);
    setImportData(newImportData);
    handleSend('请帮我解卦', newImportData);
  };

  // 从见天地「占问前程」跳转过来：读取暂存载荷，自动发起一次前程占问。
  // 用「消费 localStorage 载荷」做去重（严格模式双跑/重复占问都安全），不要用会被
  // cleanup 清掉的 setTimeout，否则在开发环境严格模式下发送会被取消、界面停在空白。
  useEffect(() => {
    if (!isActive) return;
    if (searchParams?.get('qiancheng') == null) return;

    let payload: import('@/types/import-data').QianchengImportData | null = null;
    try {
      const raw = localStorage.getItem('juexingcang-qiancheng-pending');
      if (raw) {
        payload = JSON.parse(raw);
        localStorage.removeItem('juexingcang-qiancheng-pending'); // 立即消费，防重复
      }
    } catch { /* 忽略 */ }

    // 清掉 URL 上的 qiancheng 参数，避免刷新重复触发
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('qiancheng');
      window.history.replaceState(null, '', url.toString());
    } catch { /* 忽略 */ }

    if (!payload || payload.type !== 'qiancheng' || !payload.question?.trim()) return;

    // 占问前程不走六爻起卦；开新会话后立即发送（handleSend 会同步插入用户消息并进入加载态）
    setLiuyaoMode(false);
    setLiuyaoQuestion(null);
    setCurrentSessionId(null);
    setMessages([]);
    const qcImport: ImportData = { qiancheng: payload };
    setImportData(qcImport);
    handleSend(payload.question.trim(), qcImport);
  }, [isActive, searchParams]);

  const isDeep = mindMode === 'deep';
  const isMeditation = mindMode === 'meditation';

  return (
    <>
      {/* 桌面端遮罩层 */}
      {showDesktopSidebar && (
        <div 
          className="hidden md:block fixed inset-0 z-20"
          onClick={() => setShowDesktopSidebar(false)}
        />
      )}

      {/* 桌面端侧边栏 - 无边框漂浮设计 */}
      {showDesktopSidebar && (
        <motion.div
          initial={{ opacity: 0, x: -20 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -20 }}
          transition={{ duration: 0.2, ease: 'easeOut' }}
          className="hidden md:flex fixed left-[max(15.0rem,calc(50vw-46.5rem))] top-32 bottom-6 w-[300px] flex-col bg-[#fbf9f4] z-30"
        >
          {/* 侧边栏内容容器 */}
          <div className="flex flex-col h-full">
            {/* 侧边栏头部 */}
            <div className="flex-shrink-0 px-5 pt-6 pb-4">
              {/* 新建对话按钮 */}
              <button
                onClick={() => createNewSession()}
                className="w-full px-4 py-2.5 bg-stone-900 text-white text-[13px] rounded-lg hover:bg-stone-800 transition-colors flex items-center justify-center gap-2 font-medium"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                </svg>
                新建对话
              </button>
            </div>

            {/* 搜索框 */}
            <div className="px-5 pb-3">
              <div className="relative">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索对话..."
                  className="w-full pl-9 pr-3 py-2 text-[13px] bg-stone-100/50 border-0 rounded-lg focus:outline-none focus:bg-stone-100 transition-colors placeholder:text-stone-400"
                />
                <svg 
                  className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-stone-400"
                  fill="none" 
                  stroke="currentColor" 
                  viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </div>
            </div>

            {/* 会话列表 */}
            <div className="flex-1 overflow-y-auto px-3 custom-scrollbar">
              {isLoadingSessions ? (
                <div className="flex flex-col items-center justify-center py-20">
                  <div className="w-8 h-8 border-2 border-stone-300 border-t-stone-900 rounded-full animate-spin"></div>
                </div>
              ) : filteredSessions.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-20 px-6">
                  <div className="text-[13px] text-stone-400 text-center">
                    {searchQuery ? '无匹配结果' : '暂无对话'}
                  </div>
                </div>
              ) : (
                <div className="space-y-1 pb-3">
                  {filteredSessions.map((session) => (
                    <div
                      key={session.id}
                      onClick={() => {
                        switchSession(session.id);
                        setShowDesktopSidebar(false);
                      }}
                      className={`
                        group relative px-3 py-2.5 rounded-lg cursor-pointer transition-colors duration-150
                        ${currentSessionId === session.id
                          ? 'bg-stone-200/60'
                          : 'hover:bg-stone-100/50'
                        }
                      `}
                    >
                      {editingSessionId === session.id ? (
                        <input
                          type="text"
                          value={editingTitle}
                          onChange={(e) => setEditingTitle(e.target.value)}
                          onBlur={() => saveEditingTitle(session.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              saveEditingTitle(session.id);
                            } else if (e.key === 'Escape') {
                              cancelEditingTitle();
                            }
                          }}
                          autoFocus
                          className="w-full px-2 py-1.5 text-[13px] text-stone-900 bg-white border border-stone-300 rounded focus:outline-none focus:border-stone-900"
                          onClick={(e) => e.stopPropagation()}
                        />
                      ) : (
                        <>
                          <div className="text-[13px] text-stone-900 truncate pr-20 leading-snug font-medium flex items-center gap-1.5">
                            {session.is_favorite && (
                              <svg className="w-3 h-3 text-amber-500 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                                <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                              </svg>
                            )}
                            <span className="truncate">{session.title}</span>
                          </div>
                          <div className="text-[11px] text-stone-400 mt-1">
                            {formatSessionDate(session.updated_at)}
                          </div>
                        </>
                      )}
                      
                      {/* 操作按钮 - 桌面端悬停时显示（收藏、编辑、删除） */}
                      {editingSessionId !== session.id && (
                        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex gap-0.5 items-center z-10 opacity-0 group-hover:opacity-100 transition-opacity">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleFavorite(session.id);
                            }}
                            className={`p-1.5 rounded hover:bg-stone-200 transition-all duration-150 active:scale-95 ${
                              session.is_favorite 
                                ? 'text-amber-500' 
                                : 'text-stone-500'
                            }`}
                            title={session.is_favorite ? '取消收藏' : '收藏'}
                          >
                            <svg className="w-3.5 h-3.5" fill={session.is_favorite ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24" strokeWidth={session.is_favorite ? 0 : 2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
                            </svg>
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              startEditingTitle(session.id, session.title);
                            }}
                            className="p-1.5 rounded hover:bg-stone-200 transition-colors text-stone-500"
                            title="编辑"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                            </svg>
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              if (confirm('确定要删除这个对话吗？')) {
                                deleteSession(session.id);
                              }
                            }}
                            className="p-1.5 rounded hover:bg-red-50 transition-colors text-stone-500 hover:text-red-600"
                            title="删除"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                            </svg>
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 底部统计信息 */}
            {sessions.length > 0 && (
              <div className="flex-shrink-0 px-5 py-3 border-t border-stone-200/50">
                <div className="text-[11px] text-stone-400">
                  {filteredSessions.length} 个对话
                </div>
              </div>
            )}
          </div>
        </motion.div>
      )}

      {/* 移动端历史抽屉 */}
      <AnimatePresence>
        {showSessionList && (
          <>
            {/* 遮罩层 */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowSessionList(false)}
              className="fixed inset-0 bg-black/30 backdrop-blur-sm z-40 md:hidden"
            />
            
            {/* 移动端侧边栏 */}
            <motion.div
              initial={{ x: -320 }}
              animate={{ x: 0 }}
              exit={{ x: -320 }}
              transition={{ type: 'spring', damping: 25, stiffness: 300 }}
              className="fixed left-0 top-0 h-full w-80 bg-[#fbf9f4] border-r border-stone-200 shadow-2xl z-50 flex flex-col md:hidden"
            >
              {/* 移动端头部 */}
              <div className="px-4 pt-6 pb-4">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-xs font-sans text-stone-500 tracking-[0.2em] uppercase">
                    History
                  </h3>
                  <button
                    onClick={() => setShowSessionList(false)}
                    className="p-1.5 rounded text-stone-400 hover:text-stone-600 hover:bg-stone-100 transition-colors"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
                
                <button
                  onClick={async () => {
                    await createNewSession();
                    setShowSessionList(false);
                  }}
                  className="w-full px-3 py-2.5 bg-stone-800 text-white text-xs rounded-lg hover:bg-stone-900 transition-colors flex items-center justify-center gap-2 tracking-wide"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                  </svg>
                  新建对话
                </button>
              </div>

              {/* 移动端搜索框 */}
              <div className="px-4 pb-3">
                <div className="relative">
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索..."
                    className="w-full pl-8 pr-3 py-2 text-xs bg-stone-50 border-0 rounded-lg focus:outline-none focus:bg-white focus:ring-1 focus:ring-stone-300 transition-all placeholder:text-stone-400"
                  />
                  <svg 
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-stone-400"
                    fill="none" 
                    stroke="currentColor" 
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                </div>
              </div>

              {/* 移动端会话列表 */}
              <div className="flex-1 overflow-y-auto px-2 custom-scrollbar">
                {isLoadingSessions ? (
                  <div className="text-center py-12 text-stone-400 text-xs">
                    加载中...
                  </div>
                ) : filteredSessions.length === 0 ? (
                  <div className="text-center py-12 text-stone-400 text-xs">
                    {searchQuery ? '未找到匹配的对话' : '暂无对话记录'}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {filteredSessions.map((session) => (
                      <div
                        key={session.id}
                        onClick={() => {
                          switchSession(session.id);
                          setShowSessionList(false);
                        }}
                        className={`
                          group relative px-3 py-2.5 rounded-lg cursor-pointer transition-all
                          ${currentSessionId === session.id
                            ? 'bg-stone-100'
                            : 'hover:bg-stone-50'
                          }
                        `}
                      >
                        <div className="text-xs text-stone-700 truncate pr-20 leading-relaxed flex items-center gap-1.5">
                          {session.is_favorite && (
                            <svg className="w-3 h-3 text-amber-500 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                              <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                            </svg>
                          )}
                          <span className="truncate">{session.title}</span>
                        </div>
                        <div className="text-[10px] text-stone-400 mt-1">
                          {formatSessionDate(session.updated_at)}
                        </div>
                        
                        <div className="absolute right-2 top-2 flex gap-1 items-center">
                          {/* 收藏按钮 - 始终可见 */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleFavorite(session.id);
                            }}
                            className={`p-1.5 rounded transition-all duration-150 active:scale-95 ${
                              session.is_favorite 
                                ? 'text-amber-500 hover:bg-amber-50' 
                                : 'text-stone-500 hover:text-amber-500 hover:bg-stone-50'
                            }`}
                            title={session.is_favorite ? '取消收藏' : '收藏'}
                          >
                            <svg className="w-3.5 h-3.5" fill={session.is_favorite ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24" strokeWidth={session.is_favorite ? 0 : 2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
                            </svg>
                          </button>
                          
                          {/* 删除按钮 */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              if (confirm('确定要删除这个对话吗？')) {
                                deleteSession(session.id);
                              }
                            }}
                            className="p-1.5 rounded text-stone-500 hover:text-red-500 hover:bg-red-50 transition-colors"
                            title="删除"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      <div className="w-full flex flex-col relative bg-[#fbf9f4]">
      {/* 背景纹理层 - 宣纸质感 */}
      <div className="absolute inset-0 pointer-events-none opacity-[0.015]" 
        style={{
          backgroundImage: `url("data:image/svg+xml,%3Csvg width='100' height='100' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noise'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' /%3E%3C/filter%3E%3Crect width='100' height='100' filter='url(%23noise)' opacity='0.4'/%3E%3C/svg%3E")`,
        }}
      />

      {/* 水墨渐变装饰 */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        <motion.div 
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 2 }}
          className="absolute top-20 right-10 w-[500px] h-[500px] rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(230,220,205,0.10) 0%, transparent 70%)',
            filter: 'blur(60px)',
          }}
        />
        <motion.div 
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 2, delay: 0.3 }}
          className="absolute bottom-20 left-10 w-[400px] h-[400px] rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(220,210,195,0.08) 0%, transparent 70%)',
            filter: 'blur(50px)',
          }}
        />
      </div>

      {/* 主内容区 */}
      <div className="relative z-10 flex flex-col h-full min-h-0 max-w-4xl mx-auto w-full px-6">
        
        {/* 顶部标题区 - hideHeader 时由 page 统一渲染 logo/标题，此处仅保留工具栏 */}
        <motion.div
          initial={hideHeader ? false : { opacity: 0, y: -30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: hideHeader ? 0.3 : 1.2, ease: [0.16, 1, 0.3, 1] }}
          className={hideHeader ? 'pt-2 pb-4 sm:pb-5' : 'pt-16 pb-4 sm:pb-5'}
        >
          {!hideHeader && (
            <div className="max-w-md mx-auto text-center space-y-4 mb-6 sm:mb-8">
              <motion.div
                initial={{ scale: 0.8 }}
                animate={{ scale: 1 }}
                transition={{ duration: 0.6, delay: 0.2 }}
              >
                <svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" fill="currentColor" preserveAspectRatio="xMidYMid meet" className="w-8 h-8 mx-auto mb-4 text-[#2c2c2c]">
                  <rect x="0" y="20" width="100" height="20" />
                  <rect x="0" y="60" width="100" height="20" />
                </svg>
              </motion.div>
              <h1 className="text-3xl font-serif text-[#333333] leading-tight">
                决行藏
              </h1>
              <p className="text-sm text-stone-600 font-sans text-center">
                用之则行，舍之则藏
              </p>
            </div>
          )}

          {/* 移动端顶部工具栏 */}
          <div className="md:hidden flex items-center justify-between mb-4 px-4">
            <button
              onClick={() => setShowSessionList(true)}
              className="flex items-center gap-2 px-2 py-1.5 text-stone-500 hover:text-stone-700 transition-colors duration-200"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16" />
              </svg>
              <span className="text-xs">历史对话</span>
            </button>

            <button
              onClick={handleNewConversation}
              className="flex items-center gap-2 px-2 py-1.5 group transition-colors duration-200
                text-stone-500 hover:text-stone-700"
            >
              <svg
                className="w-4 h-4 transition-transform duration-300 group-hover:rotate-90"
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              <span className="text-xs">新建对话</span>
            </button>
          </div>

          {/* 桌面端顶部工具栏 */}
          <div className="hidden md:flex items-center justify-between mb-4 px-4">
            <button
              onClick={() => setShowDesktopSidebar(!showDesktopSidebar)}
              className="flex items-center gap-2 px-2 py-1.5 text-stone-500 hover:text-stone-700 transition-colors duration-200"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16" />
              </svg>
              <span className="text-xs">历史对话</span>
            </button>

            <button
              onClick={handleNewConversation}
              className="flex items-center gap-2 px-2 py-1.5 group transition-colors duration-200
                text-stone-500 hover:text-stone-700"
            >
              <svg
                className="w-4 h-4 transition-transform duration-300 group-hover:rotate-90"
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              <span className="text-xs">新建对话</span>
            </button>
          </div>

          {/* 按钮组 */}
          <div className="flex items-center justify-center gap-4 sm:gap-5 mb-4 sm:mb-5">
            {/* 宗师模式提示 */}
            <AnimatePresence>
              {showMeditationWarning && (
                <motion.div
                  initial={{ opacity: 0, y: -10, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -10, scale: 0.95 }}
                  transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                  className="absolute top-20 left-1/2 -translate-x-1/2 z-50"
                >
                  <div className="relative px-6 py-3.5 rounded-xl bg-white/95 backdrop-blur-md border border-stone-200 shadow-lg shadow-stone-900/10">
                    {/* 装饰角 */}
                    <div className="absolute top-0 left-0 w-2.5 h-2.5 border-t border-l border-stone-300 rounded-tl-lg" />
                    <div className="absolute top-0 right-0 w-2.5 h-2.5 border-t border-r border-stone-300 rounded-tr-lg" />
                    <div className="absolute bottom-0 left-0 w-2.5 h-2.5 border-b border-l border-stone-300 rounded-bl-lg" />
                    <div className="absolute bottom-0 right-0 w-2.5 h-2.5 border-b border-r border-stone-300 rounded-br-lg" />
                    
                    <div className="flex items-center gap-3">
                      {/* 呼吸动画的圆点 */}
                      <motion.div
                        animate={{ 
                          scale: [1, 1.2, 1],
                          opacity: [0.5, 0.8, 0.5]
                        }}
                        transition={{ 
                          duration: 2, 
                          repeat: Infinity,
                          ease: "easeInOut"
                        }}
                        className="w-1.5 h-1.5 rounded-full bg-amber-500"
                      />
                      
                      <span className="text-[13px] text-stone-700 tracking-[0.15em] font-light">
                        宗师模式不可以使用深思功能哦
                      </span>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* 深思按钮 */}
            <button
              onClick={() => {
                if (isMeditation) {
                  setShowMeditationWarning(true);
                  setTimeout(() => setShowMeditationWarning(false), 3000);
                  return;
                }
                setMindMode(isDeep ? 'none' : 'deep');
              }}
              className="group relative"
            >
              <div className={`
                flex items-center gap-2.5 px-6 py-2 rounded-full
                transition-all duration-700 ease-out
                ${isDeep 
                  ? 'bg-[#2c2c2c] text-white shadow-md shadow-stone-900/10' 
                  : 'bg-[#f5f2ed] text-stone-700 hover:bg-[#ebe7e0] hover:shadow-sm'
                }
              `}>
                <div className={`
                  w-1.5 h-1.5 rounded-full transition-colors duration-700
                  ${isDeep ? 'bg-white' : 'bg-stone-500'}
                `} />
                <span className="text-[11px] tracking-[0.2em] font-light">
                  深思
                </span>
                {!skipCoins && (
                <span className={`flex items-center gap-0.5 ml-1 ${
                  isDeep ? 'text-white/70' : 'text-amber-700/75'
                }`}>
                  <CopperCoinIcon className={`w-2.5 h-2.5 ${
                    isDeep ? 'text-white/70' : 'text-amber-700/75'
                  }`} />
                  <span className="text-[9px] tracking-wider font-light">2</span>
                </span>
                )}
              </div>
            </button>

            {/* 联网按钮 */}
            <button
              onClick={() => setUseSearch((v) => !v)}
              className="group relative"
            >
              <div className={`
                flex items-center gap-2.5 px-6 py-2 rounded-full
                transition-all duration-700 ease-out
                ${useSearch 
                  ? 'bg-[#2c2c2c] text-white shadow-md shadow-stone-900/10' 
                  : 'bg-[#f5f2ed] text-stone-700 hover:bg-[#ebe7e0] hover:shadow-sm'
                }
              `}>
                <div className={`
                  w-1.5 h-1.5 rounded-full transition-colors duration-700
                  ${useSearch ? 'bg-white' : 'bg-stone-500'}
                `} />
                <span className="text-[11px] tracking-[0.2em] font-light">
                  联网
                </span>
                {!skipCoins && (
                <span className={`flex items-center gap-0.5 ml-1 ${
                  useSearch ? 'text-white/70' : 'text-amber-700/75'
                }`}>
                  <CopperCoinIcon className={`w-2.5 h-2.5 ${
                    useSearch ? 'text-white/70' : 'text-amber-700/75'
                  }`} />
                  <span className="text-[9px] tracking-wider font-light">2</span>
                </span>
                )}
              </div>
            </button>
          </div>

          {/* 分隔线 */}
          <div className="w-full h-px bg-gradient-to-r from-transparent via-stone-200 to-transparent" />

          {/* 底部提示区域 */}
          <div className="mt-4 sm:mt-5 flex flex-col items-center gap-2">
            <span className="text-[10px] sm:text-[10.5px] text-stone-500 tracking-[0.18em] font-light">
              {skipCoins ? 'VIP 使用全部功能不消耗铜币' : <>每问基础消耗 <span className="text-amber-700/80 font-normal">2</span> 铜币</>}
            </span>
            
            {/* 宗师模式提示 */}
            <motion.div
              initial={{ opacity: 0, y: -5 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.5, duration: 0.8 }}
              className="flex items-center gap-1.5"
            >
              <span className="text-[9px] text-stone-400 tracking-[0.15em] font-light">
                {isMeditation ? (
                  <>
                    点击中心圆球可
                    <span className="mx-1 text-amber-700/80">
                      关闭
                    </span>
                    宗师模式
                  </>
                ) : (
                  <>
                    点击中心圆球可
                    <span className="mx-1 text-amber-700/80">
                      开启
                    </span>
                    宗师模式
                  </>
                )}
              </span>
              {!skipCoins && (
              <span className="flex items-center gap-1 text-[9px] text-amber-700/70 tracking-[0.15em] font-light">
                宗师模式
                <CopperCoinIcon className="w-2.5 h-2.5 text-amber-700/70" />
                <span>20</span>
              </span>
              )}
            </motion.div>
          </div>
        </motion.div>

        {/* 六爻起卦流程 */}
        {liuyaoQuestion ? (
          <div className="py-6 flex-1">
            <LiuYaoView
              embedded
              externalQuestion={liuyaoQuestion}
              onInterpret={handleLiuyaoInterpret}
              onCancel={() => setLiuyaoQuestion(null)}
            />
          </div>
        ) : (
        <>
        {/* 消息区域 */}
        <div
          ref={scrollContainerRef}
          onScroll={handleScrollContainerScroll}
          className="py-10 space-y-10"
        >
          <AnimatePresence mode="popLayout">
            {messages.length === 0 ? (
              // 空状态 - 禅意插画
              <motion.div
                initial={hideHeader ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 1.5, ease: [0.16, 1, 0.3, 1] }}
                className="flex flex-col items-center justify-center h-full min-h-[400px]"
              >
              {/* 禅意图形 - 三个同心圆（可点击进入宗师模式）*/}
                <button
                  onClick={() => setMindMode(isMeditation ? 'none' : 'meditation')}
                  className="relative w-32 h-32 mb-12 group cursor-pointer"
                >
                  {/* 外圆 */}
                  <motion.div
                    animate={{ 
                      scale: [1, 1.08, 1],
                      opacity: isMeditation ? [0.3, 0.5, 0.3] : [0.15, 0.3, 0.15]
                    }}
                    transition={{ 
                      duration: 5, 
                      repeat: Infinity,
                      ease: "easeInOut"
                    }}
                    className={`absolute inset-0 rounded-full border transition-colors duration-700 ${
                      isMeditation ? 'border-amber-400/60' : 'border-stone-300 group-hover:border-stone-400'
                    }`}
                  />
                  
                  {/* 中圆 */}
                  <motion.div
                    animate={{ 
                      scale: [1, 1.05, 1],
                      opacity: isMeditation ? [0.35, 0.55, 0.35] : [0.2, 0.35, 0.2]
                    }}
                    transition={{ 
                      duration: 4, 
                      repeat: Infinity,
                      ease: "easeInOut",
                      delay: 0.5
                    }}
                    className={`absolute inset-4 rounded-full border transition-colors duration-700 ${
                      isMeditation ? 'border-amber-400/70' : 'border-stone-300 group-hover:border-stone-400'
                    }`}
                  />

                  {/* 内圆 */}
                  <motion.div
                    animate={{ 
                      scale: [1, 1.03, 1],
                      opacity: isMeditation ? [0.4, 0.65, 0.4] : [0.25, 0.45, 0.25]
                    }}
                    transition={{ 
                      duration: 3.5, 
                      repeat: Infinity,
                      ease: "easeInOut",
                      delay: 1
                    }}
                    className={`absolute inset-8 rounded-full border transition-colors duration-700 ${
                      isMeditation ? 'border-amber-500/80' : 'border-stone-400 group-hover:border-stone-500'
                    }`}
                  />

                  {/* 中心点 */}
                  <motion.div 
                    initial={hideHeader ? false : { scale: 0 }}
                    animate={{ 
                      scale: 1,
                      boxShadow: isMeditation 
                        ? ['0 0 0px rgba(251, 191, 36, 0)', '0 0 20px rgba(251, 191, 36, 0.4)', '0 0 0px rgba(251, 191, 36, 0)']
                        : '0 0 0px transparent'
                    }}
                    transition={{ 
                      scale: { delay: 0.5, duration: 1.2, ease: [0.16, 1, 0.3, 1] },
                      boxShadow: { duration: 3, repeat: Infinity, ease: "easeInOut" }
                    }}
                    className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 
                      w-3 h-3 rounded-full transition-all duration-700 ${
                        isMeditation 
                          ? 'bg-amber-500 scale-110' 
                          : 'bg-stone-400 group-hover:bg-stone-500 group-hover:scale-110'
                      }`}
                  />

                  {/* 水墨晕染 */}
                  <motion.div
                    animate={{ 
                      scale: [1, 1.8, 1],
                      opacity: isMeditation ? [0, 0.15, 0] : [0, 0.08, 0]
                    }}
                    transition={{ 
                      duration: 4.5, 
                      repeat: Infinity,
                      ease: "easeInOut"
                    }}
                    className={`absolute inset-0 rounded-full blur-2xl transition-colors duration-700 ${
                      isMeditation ? 'bg-amber-300' : 'bg-stone-300'
                    }`}
                  />

                  {/* Hover 提示 */}
                  <motion.div
                    initial={{ opacity: 0 }}
                    whileHover={{ opacity: 1 }}
                    className="absolute -bottom-8 left-1/2 -translate-x-1/2 whitespace-nowrap"
                  >
                    <span className="text-[10px] text-stone-400 tracking-[0.2em] font-light">
                      {isMeditation ? '退出宗师模式' : '开启宗师模式'}
                    </span>
                  </motion.div>
                </button>

                {/* 标题文字 */}
                <motion.div
                  initial={hideHeader ? false : { opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.6, duration: 1, ease: [0.16, 1, 0.3, 1] }}
                  className="text-center space-y-5"
                >
                  <h2 className="text-[16px] text-[#333333] tracking-[0.4em] font-light">
                    {isMeditation ? '天人合演' : '怀虚待问'}
                  </h2>
                  
                  <p className="text-[12px] text-stone-500 tracking-[0.15em] 
                    font-light leading-loose max-w-sm">
                    {isMeditation ? (
                      <>
                        知天之所为，知人之所为<br/>
                        {!skipCoins && (
                        <span className="flex items-center justify-center gap-1 text-[10px] text-amber-700/80">
                          宗师模式
                          <CopperCoinIcon className="w-3 h-3 text-amber-700/80" />
                          <span>20</span>
                        </span>
                        )}
                      </>
                    ) : (
                      <>
                        心有所惑，不妨问之<br/>
                        因果澄明，未来自现
                      </>
                    )}
                  </p>
                </motion.div>

                {/* 装饰线 */}
                <motion.div
                  initial={hideHeader ? false : { scaleX: 0 }}
                  animate={{ scaleX: 1 }}
                  transition={{ delay: 1, duration: 1.5, ease: [0.16, 1, 0.3, 1] }}
                  className="mt-12 w-24 h-px bg-gradient-to-r from-transparent via-stone-300 to-transparent"
                />
              </motion.div>
            ) : (
              // 消息列表
              messages.map((message, index) => (
                <motion.div
                  key={message.id}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ 
                    duration: 0.8, 
                    ease: [0.16, 1, 0.3, 1],
                    delay: index * 0.05
                  }}
                  className="flex flex-col"
                >
                  {/* 消息角色标识 */}
                  <div className={`
                    mb-3 flex items-center gap-3
                    ${message.role === 'user' ? 'justify-end' : 'justify-start'}
                  `}>
                    <div className="flex items-center gap-2">
                      {/* 角色标记点 */}
                      <div className={`
                        w-1.5 h-1.5 rounded-full
                        ${message.role === 'user' ? 'bg-stone-500' : 'bg-stone-500'}
                      `} />
                      <span className="text-[10px] tracking-[0.3em] text-stone-500 font-light">
                        {message.role === 'user' ? '问' : '答'}
                      </span>
                    </div>
                    
                    {/* 时间 */}
                    <span className="text-[9px] text-stone-400 tracking-wider font-light">
                      {message.timestamp.toLocaleTimeString('zh-CN', { 
                        hour: '2-digit', 
                        minute: '2-digit' 
                      })}
                    </span>
                  </div>

                  {/* 消息内容卡片 */}
                  <div className={`
                    ${message.role === 'user' ? 'ml-12' : 'mr-12'}
                  `}>
                    <div
                      className={`
                        relative px-8 py-6 rounded-2xl
                        ${message.role === 'user'
                          ? 'bg-white/70 border border-stone-200'
                          : 'bg-white/90 border border-stone-200'
                        }
                        backdrop-blur-sm shadow-sm shadow-stone-200/30
                      `}
                    >
                      {/* 深思模式标记 */}
                      {message.isReasoning && message.role === 'assistant' && (
                        <motion.div 
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          className="flex items-center gap-2 mb-4 pb-4 border-b border-stone-200"
                        >
                          <div className="w-1 h-1 rounded-full bg-stone-400" />
                          <span className="text-[9px] text-stone-500 tracking-[0.25em] font-light">
                            深度推演
                          </span>
                        </motion.div>
                      )}
                      
                      {/* 消息文本 */}
                      <p className="text-[14px] leading-loose text-[#333333] 
                        whitespace-pre-wrap font-light tracking-wide">
                        {renderMessageContent(message.content)}
                      </p>

                      {/* 复制按钮 - 仅助手消息显示 */}
                      {message.role === 'assistant' && (
                        <button
                          onClick={() => handleCopyMessage(message.id, message.content)}
                          className="absolute bottom-3 right-3 p-1.5 rounded-md
                            text-stone-400 hover:text-stone-600 hover:bg-stone-100
                            transition-all duration-200 group"
                          title="复制"
                        >
                          {copiedMessageId === message.id ? (
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-stone-500">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                        </button>
                      )}

                      {/* 装饰角 - 无印良品风格 */}
                      <div className={`
                        absolute top-0 w-3 h-3 border-stone-300
                        ${message.role === 'user' 
                          ? 'right-0 border-t border-r rounded-tr-lg' 
                          : 'left-0 border-t border-l rounded-tl-lg'
                        }
                      `} />
                    </div>
                  </div>
                </motion.div>
              ))
            )}
          </AnimatePresence>
          
          {/* 加载状态：仅思考模式且助理尚未开始输出时显示；一旦有内容则仅在上方流式展示 */}
          {(() => {
            const last = messages[messages.length - 1];
            const assistantAlreadyStreaming = last?.role === 'assistant' && (last?.content?.length ?? 0) > 0;
            return isLoading && !assistantAlreadyStreaming;
          })() && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="flex flex-col"
            >
              <div className="mb-3 flex items-center gap-3">
                <div className="flex items-center gap-2">
                  <div className="w-1.5 h-1.5 rounded-full bg-stone-500" />
                  <span className="text-[10px] tracking-[0.3em] text-stone-500 font-light">
                    答
                  </span>
                </div>
              </div>

              <div className="mr-12">
                <div className="px-8 py-6 rounded-2xl bg-white/90 border border-stone-200 
                  backdrop-blur-sm shadow-sm shadow-stone-200/30">
                  <div className="flex items-center gap-3">
                    {/* 禅意加载动画 - 三个点 */}
                    <div className="flex gap-1.5">
                      {[0, 1, 2].map((i) => (
                        <motion.div
                          key={i}
                          animate={{ 
                            scale: [1, 1.3, 1],
                            opacity: [0.3, 0.7, 0.3]
                          }}
                          transition={{
                            duration: 1.5,
                            repeat: Infinity,
                            delay: i * 0.2,
                            ease: "easeInOut"
                          }}
                          className="w-1.5 h-1.5 rounded-full bg-stone-400"
                        />
                      ))}
                    </div>
                    <span className="text-[13px] text-stone-500 tracking-[0.15em] font-light">
                      思忖中
                    </span>
                  </div>
                </div>
              </div>
            </motion.div>
          )}
          
          <div ref={messagesEndRef} />
        </div>

        {/* 输入区域 - 极简设计；移动端加大底部留白，避免被底部导航挡住 */}
        <motion.div
          initial={hideHeader ? false : { opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4, duration: 1, ease: [0.16, 1, 0.3, 1] }}
          className={`pt-6 border-t border-stone-200 ${hideHeader ? 'pb-0' : 'juexingcang-input-bottom md:!pb-8'}`}
        >
          <AnimatePresence>
            {showBaziImportedNotice && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.25 }}
                className="mb-3"
              >
                <div className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-emerald-200/70 bg-emerald-50/60">
                  <div className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  <span className="text-[11px] tracking-[0.2em] text-emerald-700 font-light">
                    已导入该八字
                  </span>
                </div>
              </motion.div>
            )}
            {showLiuyaoImportedNotice && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.25 }}
                className="mb-3"
              >
                <div className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-emerald-200/70 bg-emerald-50/60">
                  <div className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  <span className="text-[11px] tracking-[0.2em] text-emerald-700 font-light">
                    已将六爻数据导入
                  </span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          {/* 导入数据区域 - 低调简洁 */}
          <AnimatePresence mode="wait">
            {getImportCount(importData) > 0 ? (
              <motion.div
                key="imported"
                initial={{ opacity: 0, y: -5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -5 }}
                transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                className="mb-3"
              >
                <div className="flex items-center justify-between py-2 px-1">
                  <div className="flex items-center gap-2.5">
                    <div className="flex items-center gap-1.5">
                      <div className="w-1 h-1 rounded-full bg-stone-400" />
                      <span className="text-[10px] tracking-[0.15em] text-stone-600 font-light">
                        {importData.bazi?.length ? `八字×${importData.bazi.length}` : ''}
                        {importData.bazi?.length && importData.mbti?.length ? '　' : ''}
                        {importData.mbti?.length ? `八卦人格×${importData.mbti.length}` : ''}
                        {(importData.bazi?.length || importData.mbti?.length) && importData.liuyao?.length ? '　' : ''}
                        {importData.liuyao?.length ? `六爻×${importData.liuyao.length}` : ''}
                      </span>
                    </div>
                  </div>
                  
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setShowImportModal(true)}
                      className="text-[10px] text-stone-500 hover:text-stone-700 font-light tracking-wider 
                        transition-colors duration-300"
                    >
                      更改
                    </button>
                    <div className="w-px h-2.5 bg-stone-300" />
                    <button
                      onClick={() => setImportData({})}
                      className="text-[10px] text-stone-500 hover:text-stone-700 font-light tracking-wider 
                        transition-colors duration-300"
                    >
                      清空
                    </button>
                  </div>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="empty"
                initial={{ opacity: 0, y: -5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -5 }}
                transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                className="mb-3"
              >
                <div className="flex items-center justify-between">
                  <button
                    onClick={() => setShowImportModal(true)}
                    className="group"
                  >
                    <div className="flex items-center gap-2.5 px-3 py-2 rounded-lg
                      border border-stone-200 bg-white/50
                      hover:border-stone-400 hover:bg-stone-50
                      active:border-stone-500 active:bg-stone-100
                      transition-all duration-300">
                      <div className="flex gap-1">
                        <motion.div
                          animate={{ opacity: [0.4, 0.8, 0.4] }}
                          transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
                          className="w-1 h-1 rounded-full bg-stone-500"
                        />
                        <motion.div
                          animate={{ opacity: [0.4, 0.8, 0.4] }}
                          transition={{ duration: 2, repeat: Infinity, ease: "easeInOut", delay: 0.3 }}
                          className="w-1 h-1 rounded-full bg-stone-500"
                        />
                        <motion.div
                          animate={{ opacity: [0.4, 0.8, 0.4] }}
                          transition={{ duration: 2, repeat: Infinity, ease: "easeInOut", delay: 0.6 }}
                          className="w-1 h-1 rounded-full bg-stone-500"
                        />
                      </div>
                      <span className="text-[11px] text-stone-600 font-light tracking-[0.15em]
                        group-hover:text-stone-800 group-active:text-stone-900
                        transition-colors duration-300">
                        导入测算数据
                      </span>
                    </div>
                  </button>
                  <span className="text-[10px] text-stone-400 font-light tracking-wider px-1">
                    八字·八卦人格·六爻
                  </span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          
          <div className="relative">
            {/* 输入框容器 */}
            <div className="bg-white/80 backdrop-blur-md rounded-2xl 
              border border-stone-200 overflow-hidden
              transition-all duration-500 ease-out
              hover:border-stone-300 hover:shadow-lg hover:shadow-stone-200/20
              focus-within:border-stone-400 focus-within:shadow-xl focus-within:shadow-stone-200/25">
              
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
                placeholder="请输入问题… 例：我要不要离职？"
                className="w-full px-7 pt-5 pb-3 bg-transparent border-none outline-none 
                  resize-none text-[14px] text-[#333333] placeholder-stone-400 
                  font-light tracking-wide leading-loose max-h-40"
                rows={1}
                disabled={isLoading}
              />

              {/* 底部操作栏 */}
              <div className="flex items-center justify-between px-4 pb-3 pt-1">
                {/* 六爻模式切换 */}
                <button
                  type="button"
                  aria-pressed={liuyaoMode}
                  onClick={() => {
                    const newMode = !liuyaoMode;
                    setLiuyaoMode(newMode);
                    if (!newMode) setLiuyaoQuestion(null);
                  }}
                  className="flex items-center gap-2 group"
                >
                  <div className={`
                    relative w-7 h-[15px] rounded-full transition-all duration-500 ease-out flex-shrink-0
                    ${liuyaoMode ? 'bg-stone-700' : 'bg-stone-300'}
                  `}>
                    <div className={`
                      absolute top-[2px] w-[11px] h-[11px] rounded-full bg-white shadow-sm
                      transition-all duration-500 ease-out
                      ${liuyaoMode ? 'left-[14px]' : 'left-[2px]'}
                    `} />
                  </div>
                  <span className={`
                    text-[10px] tracking-[0.2em] font-light transition-colors duration-300
                    ${liuyaoMode ? 'text-stone-600' : 'text-stone-400 group-hover:text-stone-500'}
                  `}>
                    起卦
                  </span>
                </button>

                {/* 发送按钮 */}
                <button
                  onClick={() => handleSend()}
                  disabled={!input.trim() || isLoading}
                  className={`
                    w-8 h-8 rounded-full flex items-center justify-center
                    transition-all duration-500 ease-out flex-shrink-0
                    ${input.trim() && !isLoading
                      ? 'bg-[#2c2c2c] text-white hover:bg-[#1a1a1a] hover:scale-110 active:scale-95'
                      : 'bg-stone-200 text-stone-400 cursor-not-allowed'
                    }
                  `}
                >
                  <svg 
                    width="13" 
                    height="13" 
                    viewBox="0 0 24 24" 
                    fill="none" 
                    stroke="currentColor" 
                    strokeWidth="2.5" 
                    strokeLinecap="round" 
                    strokeLinejoin="round"
                    className="translate-x-[1px]"
                  >
                    <line x1="5" y1="12" x2="19" y2="12" />
                    <polyline points="12 5 19 12 12 19" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </motion.div>
        </>
        )}
      </div>
      <InsufficientCoinsModal
        open={insuffOpen}
        needCoins={insuffNeed}
        onClose={() => setInsuffOpen(false)}
      />
      
      {/* 使用提示模态框 */}
      <JueXingCangTipModal
        open={showTipModal}
        onClose={() => setShowTipModal(false)}
        onDontShowAgain={handleDontShowTipAgain}
        skipCoins={skipCoins}
      />
      
      {/* 导入数据模态框 */}
      <ImportModal
        open={showImportModal}
        onClose={() => setShowImportModal(false)}
        onImport={(data) => {
          setImportData(data);
          setShowImportModal(false);
        }}
        currentImportData={importData}
      />
    </div>
    </>
  );
};

const parseNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

const parseDateParts = (dateValue: unknown): { year: number; month: number; day: number } | null => {
  if (typeof dateValue !== 'string') return null;
  const match = dateValue.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return { year, month, day };
};

const getDateCandidate = (params: Record<string, unknown>) => {
  const candidates = [
    params.birthDate,
    params.birthdate,
    params.birthday,
    params.birth,
    params.birth_date,
    params.solarDate,
    params.solar_date,
    params.solarDateString,
    params.solar_date_string,
    params.lunarDate,
    params.lunar_date,
    params.lunarDateString,
    params.lunar_date_string,
    params.date,
    params.dateStr,
    params.dateString,
    params.dateText,
    params.datetime,
    params.birth_time,
    params.birthTime,
    params.time,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate;
    }
  }
  return undefined;
};

const getBirthDateString = (params: Record<string, unknown>): string | undefined => {
  const year = parseNumber(params.year) ?? parseNumber(params.birthYear) ?? parseNumber(params.solarYear);
  const month = parseNumber(params.month) ?? parseNumber(params.birthMonth) ?? parseNumber(params.solarMonth);
  const day = parseNumber(params.day) ?? parseNumber(params.birthDay) ?? parseNumber(params.solarDay);
  if (year && month && day) return `${year}/${month}/${day}`;
  const candidate = getDateCandidate(params);
  if (candidate) {
    const parsed = parseDateParts(candidate);
    if (parsed) return `${parsed.year}/${parsed.month}/${parsed.day}`;
    return undefined;
  }
  return undefined;
};

const getBaziText = (params: Record<string, unknown>): string | undefined => {
  const gans = String(params.gans ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const zhis = String(params.zhis ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (gans.length === 4 && zhis.length === 4) {
    return `${gans.join('')}${zhis.join('')}`;
  }
  return undefined;
};

const buildBaziInputFromParams = (params: Record<string, unknown>): BaziInput | null => {
  const mode = typeof params.mode === 'string' ? params.mode : undefined;
  const hasDirectBazi = mode === 'bazi' || (params.gans && params.zhis);

  if (hasDirectBazi) {
    const gans = String(params.gans ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const zhis = String(params.zhis ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (gans.length === 4 && zhis.length === 4) {
      return {
        year: 2000,
        month: 1,
        day: 1,
        hour: 0,
        minute: 0,
        directBazi: { gans, zhis },
      };
    }
    return null;
  }

  const parsedDate = parseDateParts(getDateCandidate(params));
  const year = parseNumber(params.year) ?? parseNumber(params.birthYear) ?? parseNumber(params.solarYear) ?? parsedDate?.year;
  const month = parseNumber(params.month) ?? parseNumber(params.birthMonth) ?? parseNumber(params.solarMonth) ?? parsedDate?.month;
  const day = parseNumber(params.day) ?? parseNumber(params.birthDay) ?? parseNumber(params.solarDay) ?? parsedDate?.day;
  const hour = parseNumber(params.hour) ?? 12;
  const minute = parseNumber(params.minute) ?? 0;

  if (!year || !month || !day) return null;

  let location: BaziInput['location'] | undefined;
  if (params.province && params.city) {
    const longitude = parseNumber(params.longitude) ?? 116.4;
    location = {
      province: String(params.province),
      city: String(params.city),
      longitude,
    };
  }

  return {
    year,
    month,
    day,
    hour,
    minute,
    location,
  };
};

// 导入模态框组件
interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  onImport: (data: ImportData) => void;
  currentImportData: ImportData;
}

const ImportModal: React.FC<ImportModalProps> = ({ open, onClose, onImport, currentImportData }) => {
  const [loading, setLoading] = useState(false);
  const [baziRecords, setBaziRecords] = useState<any[]>([]);
  const [mbtiRecords, setMbtiRecords] = useState<any[]>([]);
  const [liuyaoRecords, setLiuyaoRecords] = useState<any[]>([]);
  const [selectedBazi, setSelectedBazi] = useState<string[]>([]);
  const [selectedMbti, setSelectedMbti] = useState<string[]>([]);
  const [selectedLiuyao, setSelectedLiuyao] = useState<string[]>([]);

  // 加载记录
  useEffect(() => {
    if (open) {
      loadRecords();
    }
  }, [open]);

  const loadRecords = async () => {
    setLoading(true);
    const cachedBazi = getCached<unknown[]>(CACHE_KEYS.RECORDS_CLASSICAL);
    const cachedMbti = getCached<unknown[]>(CACHE_KEYS.RECORDS_MBTI);
    const cachedLiuyao = getCached<unknown[]>(CACHE_KEYS.RECORDS_LIUYAO);
    if (Array.isArray(cachedBazi)) setBaziRecords(cachedBazi);
    if (Array.isArray(cachedMbti)) setMbtiRecords(cachedMbti);
    if (Array.isArray(cachedLiuyao)) setLiuyaoRecords(cachedLiuyao);
    try {
      const [baziRes, mbtiRes, liuyaoRes] = await Promise.all([
        fetch('/api/records/classical', { credentials: 'include' }),
        fetch('/api/records/mbti', { credentials: 'include' }),
        fetch('/api/records/liuyao', { credentials: 'include' }),
      ]);

      if (baziRes.ok) {
        const data = await baziRes.json();
        setBaziRecords(data);
        setCached(CACHE_KEYS.RECORDS_CLASSICAL, data, RECORDS_TTL_MS);
      }
      if (mbtiRes.ok) {
        const data = await mbtiRes.json();
        setMbtiRecords(data);
        setCached(CACHE_KEYS.RECORDS_MBTI, data, RECORDS_TTL_MS);
      }
      if (liuyaoRes.ok) {
        const data = await liuyaoRes.json();
        setLiuyaoRecords(data);
        setCached(CACHE_KEYS.RECORDS_LIUYAO, data, RECORDS_TTL_MS);
      }
    } catch (error) {
      console.error('加载记录失败:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleImport = async () => {
    const newImportData: ImportData = {};

    // 导入八字数据
    if (selectedBazi.length > 0) {
      const baziImports: ImportData['bazi'] = [];
      for (const id of selectedBazi) {
        const record = baziRecords.find(r => r.id === id);
        if (!record?.params) continue;
        try {
          const { analyzeBazi, generateClassicalBaziData, calculateEnergyProfile } = await import('@/utils/baziLogic');
          const input = buildBaziInputFromParams(record.params);
          if (!input) {
            throw new Error('八字导入参数不完整');
          }
          const result = analyzeBazi(input);
          const classicalData = generateClassicalBaziData(input);
          const energyProfile = calculateEnergyProfile(classicalData);

          const shishenRatio: Record<string, number> = {};
          if (result.ssDistribution) {
            const total = Object.values(result.ssDistribution).reduce((sum: number, val: any) => sum + (typeof val === 'number' ? val : 0), 0);
            if (total > 0) {
              Object.entries(result.ssDistribution).forEach(([key, val]) => {
                if (typeof val === 'number') {
                  shishenRatio[key] = val / total;
                }
              });
            }
          }

          const ganRatio: Record<string, number> = {};
          const gans = [result.pillars.year.gan, result.pillars.month.gan, result.pillars.day.gan, result.pillars.hour.gan];
          gans.forEach(gan => {
            ganRatio[gan] = (ganRatio[gan] || 0) + 0.25;
          });

          // 不导入八字能量分布/八维与MBTI，避免决行藏分析八字推导的MBTI
          baziImports.push({
            type: 'bazi',
            pillars: result.pillars,
            strength: result.strength,
            strengthPercent: result.peerEnergyPercent,
            favorable: [result.climateGod, result.trueGod].filter(Boolean),
            unfavorable: [],
            shishenRatio,
            ganRatio,
            relationships: {},
            name: record.params.name,
            gender: record.params.gender,
            birthDate: getBirthDateString(record.params),
          });
        } catch (error) {
          console.error('八字数据解析失败:', error);
        }
      }
      if (baziImports.length > 0) {
        newImportData.bazi = baziImports;
      }
    }

    // 导入八维数据
    if (selectedMbti.length > 0) {
      const mbtiImports = selectedMbti
        .map(id => mbtiRecords.find(r => r.id === id))
        .filter(Boolean)
        .map((record: any) => ({
          type: 'mbti' as const,
          mbtiType: record.type,
          functionScores: record.function_scores,
          testDate: record.created_at,
        }));
      if (mbtiImports.length > 0) {
        newImportData.mbti = mbtiImports;
      }
    }

    // 导入六爻数据
    if (selectedLiuyao.length > 0) {
      const liuyaoImports = selectedLiuyao
        .map(id => liuyaoRecords.find(r => r.id === id))
        .filter(Boolean)
        .map((record: any) => ({
          type: 'liuyao' as const,
          question: record.question,
          yaos: record.hexagram_info?.yaos || [],
          mainHexagram: {
            title: record.hexagram_info?.mainHexagram || '',
            description: record.hexagram_info?.mainDescription || record.hexagram_info?.mainHexagram?.description || '',
          },
          transformedHexagram: record.hexagram_info?.transformedHexagram ? {
            title: record.hexagram_info.transformedHexagram,
            description: record.hexagram_info?.transformedDescription || record.hexagram_info?.transformedHexagram?.description || '',
          } : undefined,
          hasMovingLines: record.hexagram_info?.hasMovingLines || false,
          movingLineTexts: record.hexagram_info?.movingLineTexts || [],
          interpretation: record.hexagram_info?.interpretation || undefined,
          aiResult: record.ai_result,
          divineDate: record.date,
        }));
      if (liuyaoImports.length > 0) {
        newImportData.liuyao = liuyaoImports;
      }
    }

    onImport(newImportData);
  };

  const formatDate = (dateStr?: string) => {
    if (!dateStr) return '未知日期';
    try {
      return new Date(dateStr).toLocaleDateString('zh-CN');
    } catch {
      return dateStr;
    }
  };

  if (!open) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm"
        onClick={onClose}
      >
        <motion.div
          initial={{ scale: 0.9, opacity: 0, y: 20 }}
          animate={{ scale: 1, opacity: 1, y: 0 }}
          exit={{ scale: 0.9, opacity: 0, y: 20 }}
          transition={{ type: 'spring', damping: 25, stiffness: 300 }}
          className="bg-[#FBF9F4] rounded-2xl shadow-2xl max-w-2xl w-full max-h-[80vh] overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* 模态框头部 */}
          <div className="bg-gradient-to-b from-stone-100/50 to-transparent px-8 py-6 border-b border-stone-200">
            <div className="flex items-center justify-between">
              <h3 className="text-2xl font-serif text-stone-800 tracking-wider">
                导入测算数据
              </h3>
              <button
                onClick={onClose}
                className="text-stone-400 hover:text-stone-700 transition-colors"
              >
                <svg
                  className="w-6 h-6"
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <p className="text-sm text-stone-500 font-serif mt-3">
              选择您想要导入的测算记录，以便决行藏更好地理解您的情况
            </p>
          </div>

          {/* 模态框内容 */}
          <div className="px-8 py-6 overflow-y-auto max-h-[50vh] space-y-6">
            {loading ? (
              <div className="text-center py-8 text-stone-500">
                <span className="inline-flex items-center gap-2">
                  <span className="animate-pulse">加载中</span>
                  <span className="animate-pulse" style={{ animationDelay: '0.2s' }}>...</span>
                </span>
              </div>
            ) : (
              <>
                {/* 八字记录 */}
                <div>
                  <h4 className="text-sm font-serif text-stone-700 mb-3 flex items-center gap-2">
                    <span className="w-1 h-1 rounded-full bg-stone-500" />
                    八字古典排盘
                  </h4>
                  {baziRecords.length === 0 ? (
                    <p className="text-xs text-stone-400 pl-4">暂无记录</p>
                  ) : (
                    <div className="space-y-2">
                      {baziRecords.map((record) => {
                        const birthDate = getBirthDateString(record.params);
                        const baziText = getBaziText(record.params);
                        const mainText = birthDate && baziText
                          ? `${birthDate} · ${baziText}`
                          : (birthDate || baziText || '未知日期');
                        return (
                        <label
                          key={record.id}
                          className={`
                            flex items-center gap-3 p-3 rounded-lg cursor-pointer transition-all
                            ${selectedBazi.includes(record.id) 
                              ? 'bg-stone-200 border border-stone-300' 
                              : 'bg-stone-50 hover:bg-stone-100 border border-transparent'
                            }
                          `}
                        >
                          <input
                            type="checkbox"
                            checked={selectedBazi.includes(record.id)}
                            onChange={(e) => {
                              setSelectedBazi((prev) => (
                                e.target.checked
                                  ? [...prev, record.id]
                                  : prev.filter((id) => id !== record.id)
                              ));
                            }}
                            className="w-4 h-4"
                          />
                          <div className="flex-1 text-sm">
                            <div className="text-stone-700 font-serif">
                              {record.params?.name ? `${record.params.name} · ` : ''}{record.params?.gender || '未知'} · {mainText}
                            </div>
                            <div className="text-xs text-stone-500 mt-1">
                              {birthDate ? formatDate(birthDate) : '未提供出生日期'}
                            </div>
                          </div>
                        </label>
                      );
                      })}
                    </div>
                  )}
                </div>

                {/* 八维测试记录 */}
                <div>
                  <h4 className="text-sm font-serif text-stone-700 mb-3 flex items-center gap-2">
                    <span className="w-1 h-1 rounded-full bg-stone-500" />
                    八卦人格测试
                  </h4>
                  {mbtiRecords.length === 0 ? (
                    <p className="text-xs text-stone-400 pl-4">暂无记录</p>
                  ) : (
                    <div className="space-y-2">
                      {mbtiRecords.map((record) => (
                        <label
                          key={record.id}
                          className={`
                            flex items-center gap-3 p-3 rounded-lg cursor-pointer transition-all
                            ${selectedMbti.includes(record.id) 
                              ? 'bg-stone-200 border border-stone-300' 
                              : 'bg-stone-50 hover:bg-stone-100 border border-transparent'
                            }
                          `}
                        >
                          <input
                            type="checkbox"
                            checked={selectedMbti.includes(record.id)}
                            onChange={(e) => {
                              setSelectedMbti((prev) => (
                                e.target.checked
                                  ? [...prev, record.id]
                                  : prev.filter((id) => id !== record.id)
                              ));
                            }}
                            className="w-4 h-4"
                          />
                          <div className="flex-1 text-sm">
                            <div className="text-stone-700 font-serif">
                              {personalityName(record.type)}
                            </div>
                            <div className="text-xs text-stone-500 mt-1">
                              {formatDate(record.created_at)}
                            </div>
                          </div>
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                {/* 六爻记录 */}
                <div>
                  <h4 className="text-sm font-serif text-stone-700 mb-3 flex items-center gap-2">
                    <span className="w-1 h-1 rounded-full bg-stone-500" />
                    六爻占卜
                  </h4>
                  {liuyaoRecords.length === 0 ? (
                    <p className="text-xs text-stone-400 pl-4">暂无记录</p>
                  ) : (
                    <div className="space-y-2">
                      {liuyaoRecords.map((record) => (
                        <label
                          key={record.id}
                          className={`
                            flex items-center gap-3 p-3 rounded-lg cursor-pointer transition-all
                            ${selectedLiuyao.includes(record.id) 
                              ? 'bg-stone-200 border border-stone-300' 
                              : 'bg-stone-50 hover:bg-stone-100 border border-transparent'
                            }
                          `}
                        >
                          <input
                            type="checkbox"
                            checked={selectedLiuyao.includes(record.id)}
                            onChange={(e) => {
                              setSelectedLiuyao((prev) => (
                                e.target.checked
                                  ? [...prev, record.id]
                                  : prev.filter((id) => id !== record.id)
                              ));
                            }}
                            className="w-4 h-4"
                          />
                          <div className="flex-1 text-sm">
                            <div className="text-stone-700 font-serif">
                              {record.question?.slice(0, 30) || '未知问题'}
                              {(record.question?.length || 0) > 30 ? '...' : ''}
                            </div>
                            <div className="text-xs text-stone-500 mt-1">
                              {formatDate(record.created_at)}
                            </div>
                          </div>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* 模态框底部 */}
          <div className="bg-gradient-to-t from-stone-100/50 to-transparent px-8 py-6 border-t border-stone-200 flex justify-between items-center gap-4">
            <div className="text-xs text-stone-500">
              已选择: {selectedBazi.length + selectedMbti.length + selectedLiuyao.length} 项
            </div>
            <div className="flex gap-3">
              <button
                onClick={() => {
                  setSelectedBazi([]);
                  setSelectedMbti([]);
                  setSelectedLiuyao([]);
                  onImport({});
                  onClose();
                }}
                className="px-6 py-2.5 bg-stone-200 text-stone-700 font-sans text-sm rounded-lg hover:bg-stone-300 transition-colors"
              >
                清空导入
              </button>
              <button
                onClick={handleImport}
                disabled={selectedBazi.length === 0 && selectedMbti.length === 0 && selectedLiuyao.length === 0}
                className="px-6 py-2.5 bg-stone-700 text-white font-sans text-sm rounded-lg hover:bg-stone-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                确认导入
              </button>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
};
