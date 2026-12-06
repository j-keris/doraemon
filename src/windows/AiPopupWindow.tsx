import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Languages,
  MessageSquare,
  Pencil,
  Pin,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  AI_ACTION_PRESETS,
  buildFollowUpMessages,
  buildPresetMessages,
  getAiActionPreset,
  isAiActionId,
  isLocalEndpointUrl,
  type AiActionId,
} from "@/lib/aiPresets";
import { renderSafeMarkdown } from "@/lib/safeMarkdown";
import { api, copyText, isTauri, openExternalUrl } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { AiChatMessage, AiPopupOpenedPayload, AiStreamEvent } from "@/types/tools";

type PopupMode = "bar" | "panel";

interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  displayLabel?: string;
  content: string;
  reasoning?: string;
  status?: "streaming" | "done" | "error" | "aborted";
  error?: string;
  /** Exact wire content sent to the OpenAI-compatible API when preserving follow-up context. */
  apiContent: string;
}

function makeRequestId(): string {
  return `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const AssistantMarkdown = React.memo(function AssistantMarkdown({
  content,
  isStreaming,
  onClick,
}: {
  content: string;
  isStreaming: boolean;
  onClick: (e: ReactMouseEvent<HTMLDivElement>) => void;
}) {
  const html = useMemo(
    () => renderSafeMarkdown(content, { blockRemoteImages: true }),
    [content],
  );
  return (
    <div
      onClick={onClick}
      className={`ai-md text-[12.5px] leading-[1.65] break-words ${
        isStreaming ? "ai-md-streaming" : ""
      }`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function createPreviewPayload(): AiPopupOpenedPayload {
  return {
    seq: 1,
    mode: "panel",
    text: "const debounced = (fn, ms = 160) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };",
    truncated: false,
    sourceApp: "预览示例",
    action: null,
    hasApiKey: false,
    isLocalEndpoint: false,
    model: "gpt-4o-mini",
    baseUrl: "https://api.openai.com/v1",
    pinned: false,
    hasTargetApp: false,
    accessibilityTrusted: true,
    openedAt: Date.now(),
  };
}

export default function AiPopupWindow() {
  const native = isTauri();
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const isDark = resolvedTheme === "dark";

  const [mode, setMode] = useState<PopupMode>("bar");
  const [openAnimKey, setOpenAnimKey] = useState(0);
  const [sourceText, setSourceText] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [sourceApp, setSourceApp] = useState("");
  const [sourceExpanded, setSourceExpanded] = useState(false);
  const [editingSource, setEditingSource] = useState(false);

  const [hasApiKey, setHasApiKey] = useState(false);
  const [isLocalEndpoint, setIsLocalEndpoint] = useState(false);
  const [modelName, setModelName] = useState("gpt-4o-mini");
  const [isPinned, setIsPinned] = useState(false);
  const [hasTargetApp, setHasTargetApp] = useState(false);

  const [activeAction, setActiveAction] = useState<AiActionId | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [followUp, setFollowUp] = useState("");
  const [streamingReqId, setStreamingReqId] = useState<string | null>(null);
  const [openReasoningIds, setOpenReasoningIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const lastSeqRef = useRef<number>(0);
  const streamGenRef = useRef<number>(0);
  const modeRef = useRef<PopupMode>(mode);
  modeRef.current = mode;
  const activeReqIdRef = useRef<string | null>(null);
  const activeAssistantIdRef = useRef<string | null>(null);
  const lastMessagesRef = useRef<{
    messages: AiChatMessage[];
    action: AiActionId | null;
    label: string;
  } | null>(null);
  const turnsRef = useRef<ChatTurn[]>(turns);
  turnsRef.current = turns;
  const sourceTextRef = useRef(sourceText);
  sourceTextRef.current = sourceText;
  const scrollRef = useRef<HTMLDivElement>(null);
  const shouldStickBottomRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const autoRunTimerRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);

  const flashToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 1600);
  }, []);

  const flashCopied = useCallback(
    async (value: string, id: string, label = "已复制") => {
      if (!value) return;
      try {
        await copyText(value);
        setCopiedId(id);
        flashToast(label);
        window.setTimeout(() => {
          setCopiedId((prev) => (prev === id ? null : prev));
        }, 1300);
      } catch (err) {
        flashToast(`复制失败: ${String(err)}`);
      }
    },
    [flashToast],
  );

  const stopActiveStream = useCallback(
    async (invalidate = true) => {
      if (invalidate) streamGenRef.current += 1;
      const reqId = activeReqIdRef.current;
      if (!reqId) return;
      activeReqIdRef.current = null;
      setStreamingReqId(null);
      if (native) {
        await api.cancelAiStream(reqId).catch(() => false);
      }
      const assistantId = activeAssistantIdRef.current;
      if (assistantId) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId && t.status === "streaming"
              ? { ...t, status: "aborted" }
              : t,
          ),
        );
      }
    },
    [native],
  );

  const hideWindow = useCallback(
    async (restoreFocus: boolean) => {
      await stopActiveStream();
      if (native) {
        await api.hideAiPopup(restoreFocus).catch(() => {});
      }
    },
    [native, stopActiveStream],
  );

  const startStream = useCallback(
    async (
      messages: AiChatMessage[],
      opts: {
        action: AiActionId | null;
        resetHistory: boolean;
        userDisplayText?: string;
        userDisplayLabel?: string;
        userApiContent: string;
      },
    ) => {
      const gen = ++streamGenRef.current;
      await stopActiveStream(false);
      if (streamGenRef.current !== gen) return;

      const reqId = makeRequestId();
      const assistantId = `asst-${reqId}`;
      activeReqIdRef.current = reqId;
      activeAssistantIdRef.current = assistantId;
      setStreamingReqId(reqId);
      shouldStickBottomRef.current = true;
      lastMessagesRef.current = {
        messages,
        action: opts.action,
        label: opts.userDisplayLabel ?? "",
      };

      const userTurn: ChatTurn | null = opts.userDisplayText
        ? {
            id: `usr-${reqId}`,
            role: "user",
            displayLabel: opts.userDisplayLabel,
            content: opts.userDisplayText,
            apiContent: opts.userApiContent,
          }
        : null;

      const assistantTurn: ChatTurn = {
        id: assistantId,
        role: "assistant",
        displayLabel: opts.userDisplayLabel,
        content: "",
        reasoning: "",
        status: "streaming",
        apiContent: "",
      };

      setTurns((prev) => {
        const base = opts.resetHistory ? [] : prev;
        return userTurn ? [...base, userTurn, assistantTurn] : [...base, assistantTurn];
      });

      if (!native) {
        activeReqIdRef.current = null;
        setStreamingReqId(null);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? {
                  ...t,
                  status: "error",
                  error: "当前为浏览器预览模式，请通过桌面端发起 AI 流式请求。",
                }
              : t,
          ),
        );
        return;
      }

      try {
        await api.startAiChatStream(reqId, messages, 0.3);
        if (streamGenRef.current !== gen) {
          void api.cancelAiStream(reqId).catch(() => false);
          return;
        }
      } catch (err) {
        if (activeReqIdRef.current === reqId) {
          activeReqIdRef.current = null;
          setStreamingReqId(null);
        }
        if (streamGenRef.current !== gen) return;
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? {
                  ...t,
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                }
              : t,
          ),
        );
      }
    },
    [native, stopActiveStream],
  );

  const runPresetAction = useCallback(
    async (actionId: AiActionId, overrideText?: string) => {
      const gen = ++streamGenRef.current;
      const text = (overrideText ?? sourceTextRef.current).trim();
      setActiveAction(actionId);
      setEditingSource(false);

      if (modeRef.current !== "panel") {
        modeRef.current = "panel";
        setMode("panel");
        setOpenAnimKey((k) => k + 1);
        if (native) {
          await api.setAiPopupMode("panel").catch(() => false);
          if (streamGenRef.current !== gen) return;
        }
      }

      if (!text) {
        setEditingSource(true);
        flashToast("请先输入或粘贴要分析的文本");
        return;
      }

      const preset = getAiActionPreset(actionId);
      const messages = buildPresetMessages(actionId, text);
      await startStream(messages, {
        action: actionId,
        resetHistory: true,
        userDisplayLabel: preset.label,
        userApiContent: messages[messages.length - 1].content,
      });
    },
    [flashToast, native, startStream],
  );

  const expandToAsk = useCallback(async () => {
    setMode("panel");
    setOpenAnimKey((k) => k + 1);
    if (native) {
      await api.setAiPopupMode("panel").catch(() => false);
    }
    window.setTimeout(() => inputRef.current?.focus(), 60);
  }, [native]);

  const handleSendFollowUp = useCallback(async () => {
    const q = followUp.trim();
    if (!q || streamingReqId) return;
    setFollowUp("");
    setEditingSource(false);

    // Preserve prior turn context cleanly (including initial preset prompt when present).
    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const turn of turnsRef.current) {
      if (turn.role === "user") {
        history.push({ role: "user", content: turn.apiContent });
      } else if (turn.role === "assistant" && turn.content.trim()) {
        if (history.length === 0 && lastMessagesRef.current?.messages) {
          const initialUser = lastMessagesRef.current.messages.find((m) => m.role === "user");
          if (initialUser) {
            history.push({ role: "user", content: initialUser.content });
          }
        }
        history.push({ role: "assistant", content: turn.content });
      }
    }

    const messages = buildFollowUpMessages(sourceTextRef.current.trim(), history, q);
    const wireUser = messages[messages.length - 1].content;
    await startStream(messages, {
      action: activeAction,
      resetHistory: false,
      userDisplayText: q,
      userApiContent: wireUser,
    });
  }, [activeAction, followUp, startStream, streamingReqId]);

  const handleRetryLast = useCallback(async () => {
    const last = lastMessagesRef.current;
    if (!last || streamingReqId) return;
    const prevTurns = turnsRef.current;
    // Drop the trailing assistant turn so retry replaces it in place.
    const trimmed =
      prevTurns.length > 0 && prevTurns[prevTurns.length - 1].role === "assistant"
        ? prevTurns.slice(0, -1)
        : prevTurns;
    setTurns(trimmed);
    const lastUser = [...last.messages].reverse().find((m) => m.role === "user");
    await startStream(last.messages, {
      action: last.action,
      resetHistory: trimmed.length === 0,
      userDisplayLabel: last.label || undefined,
      userApiContent: lastUser?.content ?? "",
    });
  }, [startStream, streamingReqId]);

  const applyOpenedPayload = useCallback(
    (payload: AiPopupOpenedPayload) => {
      if (payload.seq <= lastSeqRef.current) return;
      lastSeqRef.current = payload.seq;
      void stopActiveStream();

      if (autoRunTimerRef.current !== null) {
        window.clearTimeout(autoRunTimerRef.current);
        autoRunTimerRef.current = null;
      }
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
      const nextMode: PopupMode = payload.mode === "panel" ? "panel" : "bar";
      modeRef.current = nextMode;
      setMode(nextMode);
      setOpenAnimKey((k) => k + 1);
      setSourceText(payload.text);
      sourceTextRef.current = payload.text;
      setTruncated(payload.truncated);
      setSourceApp(payload.sourceApp || "");
      setSourceExpanded(false);
      setEditingSource(nextMode === "panel" && !payload.text.trim());
      setHasApiKey(payload.hasApiKey);
      setIsLocalEndpoint(payload.isLocalEndpoint);
      setModelName(payload.model || "gpt-4o-mini");
      setIsPinned(payload.pinned);
      setHasTargetApp(payload.hasTargetApp);
      setTurns([]);
      setFollowUp("");
      setActiveAction(null);
      setOpenReasoningIds({});
      lastMessagesRef.current = null;

      if (nextMode === "panel" && isAiActionId(payload.action) && payload.text.trim()) {
        const chosen = payload.action;
        const openedSeq = payload.seq;
        autoRunTimerRef.current = window.setTimeout(() => {
          autoRunTimerRef.current = null;
          if (openedSeq !== lastSeqRef.current) return;
          void runPresetAction(chosen, payload.text);
        }, 0);
      } else if (nextMode === "panel") {
        focusTimerRef.current = window.setTimeout(() => {
          focusTimerRef.current = null;
          inputRef.current?.focus();
        }, 60);
      }
    },
    [runPresetAction, stopActiveStream],
  );

  const applyOpenedPayloadRef = useRef(applyOpenedPayload);
  applyOpenedPayloadRef.current = applyOpenedPayload;

  // Listen to backend open & SSE stream events + pull initial state on mount (prevents cold-boot race).
  useEffect(() => {
    if (!native) {
      applyOpenedPayloadRef.current(createPreviewPayload());
      return () => {
        if (autoRunTimerRef.current !== null) window.clearTimeout(autoRunTimerRef.current);
        if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
        if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      };
    }

    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        if (disposed) return;

        const bind = async <T,>(
          event: string,
          handler: (ev: { payload: T }) => void | Promise<void>,
        ) => {
          const unlisten = await listen<T>(event, (ev) => {
            if (disposed) return;
            void handler(ev);
          });
          if (disposed) {
            unlisten();
          } else {
            unlisteners.push(unlisten);
          }
        };

        await bind<AiPopupOpenedPayload>("doraemon://ai-popup-opened", (ev) => {
          applyOpenedPayloadRef.current(ev.payload);
        });
        await bind<AiStreamEvent>("doraemon://ai-stream", (ev) => {
          const data = ev.payload;
          if (data.requestId !== activeReqIdRef.current) return;
          const asstId = activeAssistantIdRef.current;
          if (!asstId) return;

          if (data.kind === "delta" && data.text) {
            const piece = data.text;
            setTurns((prev) =>
              prev.map((t) =>
                t.id === asstId
                  ? { ...t, content: t.content + piece, apiContent: t.apiContent + piece }
                  : t,
              ),
            );
          } else if (data.kind === "reasoning" && data.text) {
            const piece = data.text;
            setTurns((prev) =>
              prev.map((t) =>
                t.id === asstId ? { ...t, reasoning: (t.reasoning ?? "") + piece } : t,
              ),
            );
          } else if (data.kind === "done") {
            activeReqIdRef.current = null;
            setStreamingReqId(null);
            setTurns((prev) =>
              prev.map((t) => (t.id === asstId ? { ...t, status: "done" } : t)),
            );
          } else if (data.kind === "aborted") {
            activeReqIdRef.current = null;
            setStreamingReqId(null);
            setTurns((prev) =>
              prev.map((t) => (t.id === asstId ? { ...t, status: "aborted" } : t)),
            );
          } else if (data.kind === "error") {
            activeReqIdRef.current = null;
            setStreamingReqId(null);
            setTurns((prev) =>
              prev.map((t) =>
                t.id === asstId
                  ? { ...t, status: "error", error: data.error || "请求失败" }
                  : t,
              ),
            );
          }
        });
        await bind("doraemon://settings-changed", async () => {
          const [st, s] = await Promise.all([
            api.getAiKeyStatus().catch(() => null),
            api.getSettings().catch(() => null),
          ]);
          if (disposed) return;
          if (st) setHasApiKey(st.hasKey);
          if (s?.ai) {
            setModelName(s.ai.model || "gpt-4o-mini");
            setIsLocalEndpoint(isLocalEndpointUrl(s.ai.baseUrl));
          }
        });
      } catch (err) {
        console.warn("[ai-popup] failed to register event listeners:", err);
      }

      if (disposed) return;

      const initial = await api.getAiPopupState().catch(() => null);
      if (!disposed && initial) {
        applyOpenedPayloadRef.current(initial);
      }
    })();

    return () => {
      disposed = true;
      if (autoRunTimerRef.current !== null) {
        window.clearTimeout(autoRunTimerRef.current);
        autoRunTimerRef.current = null;
      }
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      for (const u of unlisteners) u();
    };
  }, [native]);

  // Auto-scroll stream smoothly while user stays near bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !shouldStickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns]);

  // Keyboard shortcuts: Esc, Cmd+1..5
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (activeReqIdRef.current) {
          void stopActiveStream();
        } else {
          void hideWindow(true);
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        const num = Number(e.key);
        if (num >= 1 && num <= AI_ACTION_PRESETS.length) {
          const preset = AI_ACTION_PRESETS[num - 1];
          if (preset && sourceTextRef.current.trim()) {
            e.preventDefault();
            void runPresetAction(preset.id);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [hideWindow, runPresetAction, stopActiveStream]);

  const handleDragMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!native || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, textarea, a")) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow().startDragging().catch(() => {}),
    );
  };

  const handleTogglePin = async () => {
    const next = !isPinned;
    setIsPinned(next);
    if (native) {
      await api.setAiPopupPinned(next).catch(() => {});
    }
    flashToast(next ? "已固定浮窗" : "已取消固定");
  };

  const handleOpenSettings = async () => {
    if (!native) {
      flashToast("请在桌面端「偏好设置 → AI 模型」配置");
      return;
    }
    await api.openAiSettings().catch(() => {});
  };

  const handleScreenTranslate = async () => {
    if (!native) {
      flashToast("整页截屏翻译需要在桌面端运行");
      return;
    }
    await stopActiveStream();
    try {
      await api.quickScreenTranslate();
    } catch (err) {
      flashToast(`打开整页翻译失败: ${String(err)}`);
    }
  };

  const handlePasteReplace = async (text: string) => {
    if (!text) return;
    if (!native) {
      await flashCopied(text, "paste", "已复制到剪贴板");
      return;
    }
    try {
      const posted = await api.pasteAiResult(text);
      if (!posted) {
        flashToast("已复制结果（自动粘贴需在偏好设置 → 系统权限开启「辅助功能」）");
      }
    } catch (err) {
      flashToast(`粘贴失败: ${String(err)}`);
    }
  };

  const handleComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSendFollowUp();
    }
  };

  const handleMarkdownClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    e.preventDefault();
    if (/^(https?:|mailto:)/i.test(href)) {
      void openExternalUrl(href).catch(() => {});
    }
  }, []);

  const missingKey = !hasApiKey && !isLocalEndpoint;
  const charCount = sourceText.trim().length;

  // Compact PopClip-style mini toolbar mode
  if (mode === "bar") {
    return (
      <div className="clip-dock-shell flex h-dvh w-full items-center justify-center overflow-hidden bg-transparent p-2 select-none">
        <div
          key={`bar-${openAnimKey}`}
          className={`clip-dock-animate flex h-[38px] items-center gap-0.5 rounded-full border px-1.5 backdrop-blur-[28px] backdrop-saturate-[160%] ${
            isDark
              ? "border-white/14 bg-[rgba(28,28,28,0.95)] text-white/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_10px_28px_rgba(0,0,0,0.52)]"
              : "border-black/10 bg-[rgba(253,253,248,0.97)] text-black/88 shadow-[0_10px_26px_rgba(0,0,0,0.16),0_2px_6px_rgba(0,0,0,0.06)]"
          }`}
        >
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[#417CDD]">
            <Sparkles className="h-3.5 w-3.5" />
          </span>

          {AI_ACTION_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => void runPresetAction(preset.id)}
              title={`${preset.label} (⌘${preset.shortcutNum})`}
              className={`inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors ${
                isDark
                  ? "text-white/85 hover:bg-white/[0.11] hover:text-white active:bg-white/[0.16]"
                  : "text-black/82 hover:bg-black/[0.065] hover:text-black active:bg-black/[0.10]"
              }`}
            >
              {preset.shortLabel}
            </button>
          ))}

          <button
            type="button"
            onClick={() => void handleScreenTranslate()}
            title="自动截取当前屏并透明原位翻译"
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-emerald-500/14 px-2.5 text-[11.5px] font-medium whitespace-nowrap text-emerald-700 transition-colors hover:bg-emerald-500/22 dark:bg-emerald-500/22 dark:text-emerald-300 dark:hover:bg-emerald-500/32"
          >
            <Languages className="h-3 w-3" />
            整页翻
          </button>

          <button
            type="button"
            onClick={() => void expandToAsk()}
            title="打开自由提问面板"
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[#417CDD]/14 px-2.5 text-[11.5px] font-medium whitespace-nowrap text-[#2B59A8] transition-colors hover:bg-[#417CDD]/22 dark:bg-[#417CDD]/24 dark:text-[#7CA8F0] dark:hover:bg-[#417CDD]/32"
          >
            <MessageSquare className="h-3 w-3" />
            提问
          </button>

          <span
            className={`mx-0.5 h-3.5 w-px shrink-0 ${
              isDark ? "bg-white/12" : "bg-black/10"
            }`}
          />

          <button
            type="button"
            onClick={() => void flashCopied(sourceText, "bar-copy", "已复制")}
            title="复制选中文本"
            aria-label="复制选中文本"
            className={`inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
              isDark
                ? "text-white/60 hover:bg-white/[0.10] hover:text-white"
                : "text-black/55 hover:bg-black/[0.06] hover:text-black"
            }`}
          >
            {copiedId === "bar-copy" ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => void hideWindow(false)}
            title="关闭 (Esc)"
            aria-label="关闭浮条"
            className={`inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
              isDark
                ? "text-white/45 hover:bg-white/[0.10] hover:text-white/90"
                : "text-black/42 hover:bg-black/[0.06] hover:text-black/85"
            }`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    );
  }

  // Expanded Cindy analysis & multi-turn follow-up panel
  return (
    <div className="clip-dock-shell box-border flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-transparent p-2 select-none">
      <div
        key={`panel-${openAnimKey}`}
        className={`clip-dock-animate relative isolate flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-[20px] border backdrop-blur-[32px] backdrop-saturate-[160%] ${
          isDark
            ? "border-white/10 bg-[rgba(24,24,24,0.96)] text-white/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_24px_60px_-15px_rgba(0,0,0,0.65),0_6px_20px_rgba(0,0,0,0.40)]"
            : "border-black/[0.08] bg-[#F2F2ED] text-black/88 shadow-[0_24px_60px_-15px_rgba(0,0,0,0.24),0_6px_20px_rgba(0,0,0,0.08)]"
        }`}
      >
        {/* Top Header + Action pills */}
        <div
          className={`flex shrink-0 flex-col gap-2 border-b px-3.5 pt-2.5 pb-2.5 ${
            isDark ? "border-white/[0.08]" : "border-black/[0.08]"
          }`}
        >
          <div
            onMouseDown={handleDragMouseDown}
            className="flex h-7 cursor-default items-center justify-between gap-2"
          >
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex shrink-0 items-center gap-1.5 pl-0.5">
                <button
                  type="button"
                  onClick={() => void hideWindow(true)}
                  title="关闭 (Esc)"
                  aria-label="关闭"
                  className="h-3 w-3 cursor-pointer rounded-full border-none bg-[#FF5F56] p-0 shadow-xs transition-all hover:brightness-85"
                />
                <button
                  type="button"
                  onClick={() => void hideWindow(false)}
                  title="收起"
                  aria-label="收起"
                  className="h-3 w-3 cursor-pointer rounded-full border-none bg-[#FFBD2E] p-0 shadow-xs transition-all hover:brightness-85"
                />
              </div>
              <span className="inline-flex items-center gap-1 text-[12.5px] font-semibold tracking-[-0.01em]">
                <Sparkles className="h-3.5 w-3.5 text-[#417CDD]" />
                AI 划词分析
              </span>
              {sourceApp && (
                <span
                  className={`max-w-[100px] truncate rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    isDark ? "bg-white/[0.07] text-white/55" : "bg-black/[0.055] text-black/52"
                  }`}
                >
                  {sourceApp}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                title={`当前模型: ${modelName}（点击修改）`}
                className={`max-w-[118px] cursor-pointer truncate rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                  isDark
                    ? "border-white/10 bg-white/[0.05] text-white/65 hover:border-white/20 hover:text-white/90"
                    : "border-black/[0.08] bg-[#FDFDF8] text-black/62 hover:border-black/18 hover:text-black/88"
                }`}
              >
                {modelName}
              </button>

              {turns.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    void stopActiveStream();
                    setTurns([]);
                    setActiveAction(null);
                    lastMessagesRef.current = null;
                  }}
                  title="清空对话"
                  aria-label="清空对话"
                  className={`inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full transition-colors ${
                    isDark
                      ? "text-white/52 hover:bg-white/[0.08] hover:text-white/90"
                      : "text-black/52 hover:bg-black/[0.06] hover:text-black/88"
                  }`}
                >
                  <Trash2 className="h-[12.5px] w-[12.5px]" />
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                title="AI 模型设置"
                aria-label="AI 模型设置"
                className={`inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full transition-colors ${
                  isDark
                    ? "text-white/52 hover:bg-white/[0.08] hover:text-white/90"
                    : "text-black/52 hover:bg-black/[0.06] hover:text-black/88"
                }`}
              >
                <Settings className="h-[12.5px] w-[12.5px]" />
              </button>

              <button
                type="button"
                onClick={() => void handleTogglePin()}
                title={isPinned ? "已固定（失焦不自动隐藏）" : "固定浮窗"}
                aria-label="固定浮窗"
                aria-pressed={isPinned}
                className={`inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full border transition-colors ${
                  isPinned
                    ? "border-[#417CDD] bg-[#417CDD] text-white shadow-xs"
                    : isDark
                      ? "border-transparent text-white/52 hover:bg-white/[0.08] hover:text-white/90"
                      : "border-transparent text-black/52 hover:bg-black/[0.06] hover:text-black/88"
                }`}
              >
                <Pin className={`h-[12px] w-[12px] ${isPinned ? "fill-current" : ""}`} />
              </button>
            </div>
          </div>

          {/* Preset action pills */}
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
            {AI_ACTION_PRESETS.map((preset) => {
              const active = activeAction === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => void runPresetAction(preset.id)}
                  title={`${preset.label} (⌘${preset.shortcutNum})`}
                  className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 text-[11.5px] font-semibold whitespace-nowrap transition-all ${
                    active
                      ? isDark
                        ? "shadow-xs ring-1 ring-white/15"
                        : "shadow-xs ring-1 ring-black/10"
                      : "opacity-88 hover:opacity-100"
                  }`}
                  style={{
                    backgroundColor: active
                      ? isDark
                        ? preset.badgeBgDark
                        : preset.badgeBgLight
                      : isDark
                        ? "rgba(255, 255, 255, 0.06)"
                        : "rgba(0, 0, 0, 0.048)",
                    color: active
                      ? isDark
                        ? preset.badgeTextDark
                        : preset.badgeTextLight
                      : isDark
                        ? "rgba(255, 255, 255, 0.72)"
                        : "rgba(0, 0, 0, 0.68)",
                  }}
                >
                  <span>{preset.label}</span>
                  <span className="font-mono text-[9.5px] opacity-55">
                    ⌘{preset.shortcutNum}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Body */}
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            shouldStickBottomRef.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
          className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3 select-text"
        >
          {/* Missing API key notice */}
          {missingKey && (
            <div
              className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11.5px] ${
                isDark
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                  : "border-amber-500/30 bg-amber-500/10 text-amber-800"
              }`}
            >
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                尚未配置 API Key（本地 Ollama/代理可留空）
              </span>
              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                className="shrink-0 cursor-pointer rounded-full bg-[#417CDD] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#5289E3]"
              >
                去配置
              </button>
            </div>
          )}

          {/* Source snippet card */}
          <div
            className={`rounded-[14px] border px-3 py-2.5 ${
              isDark
                ? "border-white/[0.08] bg-[#1F1F1F]"
                : "border-black/[0.08] bg-[#FDFDF8] shadow-2xs"
            }`}
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[10.5px] font-medium opacity-55">
                <span>选中文本</span>
                {charCount > 0 && <span className="font-mono tabular-nums">{charCount} 字</span>}
                {truncated && <span className="text-amber-500">· 已截断</span>}
              </div>
              <div className="flex items-center gap-1">
                {charCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void flashCopied(sourceText, "src", "已复制原文")}
                    title="复制原文"
                    className={`inline-flex h-5.5 cursor-pointer items-center gap-0.5 rounded-full px-1.5 text-[10.5px] transition-colors ${
                      isDark
                        ? "text-white/55 hover:bg-white/[0.08] hover:text-white/90"
                        : "text-black/52 hover:bg-black/[0.05] hover:text-black/85"
                    }`}
                  >
                    {copiedId === "src" ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setEditingSource((v) => !v)}
                  title={editingSource ? "完成编辑" : "编辑原文"}
                  className={`inline-flex h-5.5 cursor-pointer items-center gap-0.5 rounded-full px-1.5 text-[10.5px] transition-colors ${
                    editingSource
                      ? "bg-[#417CDD]/18 text-[#417CDD] dark:text-[#7CA8F0]"
                      : isDark
                        ? "text-white/55 hover:bg-white/[0.08] hover:text-white/90"
                        : "text-black/52 hover:bg-black/[0.05] hover:text-black/85"
                  }`}
                >
                  <Pencil className="h-3 w-3" />
                </button>
                {!editingSource && charCount > 80 && (
                  <button
                    type="button"
                    onClick={() => setSourceExpanded((v) => !v)}
                    className={`inline-flex h-5.5 cursor-pointer items-center rounded-full px-1 text-[10.5px] transition-colors ${
                      isDark
                        ? "text-white/55 hover:bg-white/[0.08] hover:text-white/90"
                        : "text-black/52 hover:bg-black/[0.05] hover:text-black/85"
                    }`}
                  >
                    {sourceExpanded ? (
                      <ChevronUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>

            {editingSource ? (
              <textarea
                value={sourceText}
                onChange={(e) => {
                  setSourceText(e.target.value);
                  sourceTextRef.current = e.target.value;
                }}
                rows={3}
                placeholder="粘贴或输入待分析的文本，然后点上方动作（⌘1–5）或直接下方提问…"
                className={`w-full resize-y rounded-lg border px-2.5 py-2 text-[12px] leading-relaxed outline-none ${
                  isDark
                    ? "border-white/10 bg-[#181818] text-white/90 placeholder:text-white/35 focus:border-[#417CDD]"
                    : "border-black/[0.08] bg-[#FAFAF5] text-black/88 placeholder:text-black/38 focus:border-[#417CDD]"
                }`}
              />
            ) : (
              <p
                className={`m-0 text-[12px] leading-relaxed whitespace-pre-wrap break-words ${
                  sourceExpanded ? "max-h-48 overflow-y-auto" : "line-clamp-3"
                } ${isDark ? "text-white/76" : "text-black/74"}`}
              >
                {sourceText.trim() || "未检测到选中文本，点右上角编辑图标或直接在下方输入问题。"}
              </p>
            )}
          </div>

          {/* Empty state hint before first action */}
          {turns.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
              <div
                className={`mb-2.5 flex h-10 w-10 items-center justify-center rounded-full ${
                  isDark ? "bg-white/[0.06] text-[#7CA8F0]" : "bg-[#417CDD]/10 text-[#417CDD]"
                }`}
              >
                <Sparkles className="h-5 w-5" />
              </div>
              <p className={`text-[13px] font-medium ${isDark ? "text-white/84" : "text-black/82"}`}>
                选择一个动作开始分析，或在下方自由提问
              </p>
              <p className={`mt-1 text-[11.5px] ${isDark ? "text-white/44" : "text-black/46"}`}>
                支持 ⌘1–⌘5 快捷切换动作 · 流式输出 · Esc 停止/关闭
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {turns.map((turn, idx) => {
                if (turn.role === "user") {
                  return (
                    <div key={turn.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-[14px] rounded-br-[5px] bg-[#417CDD] px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words text-white shadow-2xs">
                        {turn.content}
                      </div>
                    </div>
                  );
                }

                const isLast = idx === turns.length - 1;
                const isStreaming = turn.status === "streaming";
                const reasoningOpen = Boolean(openReasoningIds[turn.id]);

                return (
                  <div
                    key={turn.id}
                    className={`rounded-[14px] border px-3.5 py-2.5 ${
                      isDark
                        ? "border-white/[0.09] bg-[#1F1F1F]"
                        : "border-black/[0.08] bg-[#FDFDF8] shadow-2xs"
                    }`}
                  >
                    {turn.displayLabel && (
                      <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-medium opacity-55">
                        <span>{turn.displayLabel}</span>
                        {isStreaming && <span className="text-[#417CDD]">生成中…</span>}
                        {turn.status === "aborted" && <span>已停止</span>}
                      </div>
                    )}

                    {/* Collapsible reasoning content for thinking models */}
                    {turn.reasoning && (
                      <div
                        className={`mb-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                          isDark
                            ? "border-white/[0.07] bg-white/[0.03] text-white/55"
                            : "border-black/[0.06] bg-black/[0.025] text-black/55"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setOpenReasoningIds((prev) => ({
                              ...prev,
                              [turn.id]: !prev[turn.id],
                            }))
                          }
                          className="flex w-full cursor-pointer items-center justify-between text-left font-medium"
                        >
                          <span>思考过程（{turn.reasoning.length} 字）</span>
                          {reasoningOpen ? (
                            <ChevronUp className="h-3 w-3" />
                          ) : (
                            <ChevronDown className="h-3 w-3" />
                          )}
                        </button>
                        {reasoningOpen && (
                          <div className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">
                            {turn.reasoning}
                          </div>
                        )}
                      </div>
                    )}

                    {turn.content ? (
                      <AssistantMarkdown
                        content={turn.content}
                        isStreaming={isStreaming}
                        onClick={handleMarkdownClick}
                      />
                    ) : isStreaming ? (
                      <div className="flex items-center gap-1.5 py-1 text-[12px] opacity-55">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#417CDD]" />
                        <span>正在思考…</span>
                      </div>
                    ) : null}

                    {turn.status === "error" && (
                      <div className="mt-1.5 flex items-start gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-600 dark:text-rose-300">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="break-all">{turn.error}</span>
                      </div>
                    )}

                    {/* Per-reply action bar */}
                    {!isStreaming && (turn.content || turn.status === "error") && (
                      <div
                        className={`mt-2 flex flex-wrap items-center justify-end gap-1 border-t pt-2 ${
                          isDark ? "border-white/[0.06]" : "border-black/[0.05]"
                        }`}
                      >
                        {turn.content && (
                          <button
                            type="button"
                            onClick={() => void flashCopied(turn.content, turn.id, "已复制回答")}
                            className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                              isDark
                                ? "bg-white/[0.06] text-white/75 hover:bg-white/[0.11] hover:text-white"
                                : "bg-black/[0.045] text-black/72 hover:bg-black/[0.08] hover:text-black"
                            }`}
                          >
                            {copiedId === turn.id ? (
                              <Check className="h-3 w-3 text-emerald-500" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            {copiedId === turn.id ? "已复制" : "复制"}
                          </button>
                        )}
                        {turn.content && native && hasTargetApp && (
                          <button
                            type="button"
                            onClick={() => void handlePasteReplace(turn.content)}
                            title="粘贴到刚才的应用（若仍处于选中状态则直接替换）"
                            className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                              isDark
                                ? "bg-[#417CDD]/20 text-[#7CA8F0] hover:bg-[#417CDD]/30"
                                : "bg-[#417CDD]/12 text-[#2B59A8] hover:bg-[#417CDD]/20"
                            }`}
                          >
                            <Send className="h-2.5 w-2.5" />
                            粘贴替换
                          </button>
                        )}
                        {isLast && (
                          <button
                            type="button"
                            onClick={() => void handleRetryLast()}
                            className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                              isDark
                                ? "text-white/55 hover:bg-white/[0.08] hover:text-white/90"
                                : "text-black/52 hover:bg-black/[0.06] hover:text-black/85"
                            }`}
                          >
                            <RotateCcw className="h-2.5 w-2.5" />
                            重试
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Bottom follow-up composer */}
        <div
          className={`shrink-0 border-t px-3.5 py-2.5 ${
            isDark ? "border-white/[0.08] bg-[#181818]/90" : "border-black/[0.08] bg-[#EAEAE4]/65"
          }`}
        >
          <div
            className={`flex items-end gap-2 rounded-[16px] border px-3 py-1.5 transition-colors ${
              isDark
                ? "border-white/[0.11] bg-[#1F1F1F] focus-within:border-[#417CDD]"
                : "border-black/[0.09] bg-[#FDFDF8] focus-within:border-[#417CDD]"
            }`}
          >
            <textarea
              ref={inputRef}
              value={followUp}
              onChange={(e) => setFollowUp(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              rows={1}
              placeholder={
                turns.length > 0
                  ? "继续追问… (Enter 发送 / Shift+Enter 换行)"
                  : "输入自定义问题… (Enter 发送)"
              }
              className={`max-h-24 min-h-[24px] flex-1 resize-none border-none bg-transparent py-0.5 text-[12.5px] leading-relaxed outline-none ${
                isDark
                  ? "text-white/90 placeholder:text-white/38"
                  : "text-black/88 placeholder:text-black/40"
              }`}
            />
            {streamingReqId ? (
              <button
                type="button"
                onClick={() => void stopActiveStream()}
                title="停止生成 (Esc)"
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-rose-500 px-2.5 text-[11px] font-medium text-white transition hover:bg-rose-600"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                停止
              </button>
            ) : (
              <button
                type="button"
                disabled={!followUp.trim()}
                onClick={() => void handleSendFollowUp()}
                title="发送 (Enter)"
                aria-label="发送"
                className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#417CDD] text-white transition hover:bg-[#5289E3] active:bg-[#356CC7] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>

        {/* Inline transient toast */}
        {toastMsg && (
          <div className="pointer-events-none absolute right-0 bottom-14 left-0 flex justify-center">
            <span className="rounded-full border border-white/12 bg-[#1F1F1F]/95 px-3 py-1 text-[11px] font-medium text-white/92 shadow-lg backdrop-blur-md">
              {toastMsg}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
