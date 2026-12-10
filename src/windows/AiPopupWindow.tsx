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
  ArrowLeftRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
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
  detectTranslateTarget,
  getAiActionPreset,
  isAiActionId,
  isLocalEndpointUrl,
  type AiActionId,
  type TranslateTargetLang,
} from "@/lib/aiPresets";
import { renderSafeMarkdown } from "@/lib/safeMarkdown";
import { api, copyText, isTauri, openExternalUrl } from "@/lib/tauri";
import { registerTauriListeners } from "@/lib/useTauriEvents";
import { useWindowReveal } from "@/lib/useWindowReveal";
import { useAppStore } from "@/store/useAppStore";
import type { AiChatMessage, AiPopupOpenedPayload, AiStreamEvent } from "@/types/tools";

type PopupMode = "bar" | "panel";

interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  displayLabel?: string;
  translateTarget?: TranslateTargetLang;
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

function splitMarkdownBlocks(content: string): string[] {
  if (!content) return [];
  const lines = content.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      buf.push(line);
      continue;
    }

    if (!inFence && line.trim() === "") {
      if (buf.length > 0) {
        blocks.push(buf.join("\n"));
        buf = [];
      }
      continue;
    }

    buf.push(line);
  }

  if (buf.length > 0) {
    blocks.push(buf.join("\n"));
  }
  return blocks;
}

const MarkdownBlock = React.memo(function MarkdownBlock({ block }: { block: string }) {
  const html = useMemo(() => renderSafeMarkdown(block, { blockRemoteImages: true }), [block]);
  return <div style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: html }} />;
});

const AssistantMarkdown = React.memo(function AssistantMarkdown({
  content,
  isStreaming,
  onClick,
}: {
  content: string;
  isStreaming: boolean;
  onClick: (e: ReactMouseEvent<HTMLDivElement>) => void;
}) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);
  return (
    <div
      onClick={onClick}
      className={`ai-md text-[12.5px] leading-[1.65] break-words ${
        isStreaming ? "ai-md-streaming" : ""
      }`}
    >
      {blocks.map((block, idx) => (
        <MarkdownBlock key={idx} block={block} />
      ))}
    </div>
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
  const aiConfig = useAppStore((s) => s.settings.ai);
  const isDark = resolvedTheme === "dark";

  const [mode, setMode] = useState<PopupMode>("bar");
  const [sourceText, setSourceText] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [sourceApp, setSourceApp] = useState("");
  const [sourceExpanded, setSourceExpanded] = useState(false);
  const [editingSource, setEditingSource] = useState(false);

  const [hasApiKey, setHasApiKey] = useState(false);
  const [isLocalEndpoint, setIsLocalEndpoint] = useState(() =>
    isLocalEndpointUrl(aiConfig.baseUrl),
  );
  const [modelName, setModelName] = useState(() => aiConfig.model || "gpt-4o-mini");
  const [isPinned, setIsPinned] = useState(false);
  const [hasTargetApp, setHasTargetApp] = useState(false);

  const [activeAction, setActiveAction] = useState<AiActionId | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [followUp, setFollowUp] = useState("");
  const [streamingReqId, setStreamingReqId] = useState<string | null>(null);
  const [openReasoningIds, setOpenReasoningIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [renderedSeq, setRenderedSeq] = useState<number>(0);

  const lastSeqRef = useRef<number>(0);
  const streamGenRef = useRef<number>(0);
  const modeRef = useRef<PopupMode>(mode);
  modeRef.current = mode;
  const activeReqIdRef = useRef<string | null>(null);
  const activeAssistantIdRef = useRef<string | null>(null);
  const streamBufferRef = useRef<{ asstId: string | null; delta: string; reasoning: string }>({
    asstId: null,
    delta: "",
    reasoning: "",
  });
  const streamFlushRafRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const lastMessagesRef = useRef<{
    messages: AiChatMessage[];
    action: AiActionId | null;
    label: string;
    translateTarget?: TranslateTargetLang;
  } | null>(null);
  const turnsRef = useRef<ChatTurn[]>(turns);
  turnsRef.current = turns;
  const sourceTextRef = useRef(sourceText);
  sourceTextRef.current = sourceText;
  const scrollRef = useRef<HTMLDivElement>(null);
  const shouldStickBottomRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const autoRunTimerRef = useRef<number | null>(null);
  const focusTimerRef = useRef<number | null>(null);

  // Sync model & endpoint automatically from Zustand store (updated via App's single settings-changed listener)
  useEffect(() => {
    if (aiConfig.model) setModelName(aiConfig.model);
    if (aiConfig.baseUrl) setIsLocalEndpoint(isLocalEndpointUrl(aiConfig.baseUrl));
  }, [aiConfig.baseUrl, aiConfig.model]);

  const flushStreamBuffer = useCallback(() => {
    if (streamFlushRafRef.current !== null) {
      cancelAnimationFrame(streamFlushRafRef.current);
      streamFlushRafRef.current = null;
    }
    const buf = streamBufferRef.current;
    const asstId = buf.asstId;
    const delta = buf.delta;
    const reasoning = buf.reasoning;
    if (!asstId || (!delta && !reasoning)) return;
    buf.delta = "";
    buf.reasoning = "";
    setTurns((prev) =>
      prev.map((t) =>
        t.id === asstId
          ? {
              ...t,
              content: delta ? t.content + delta : t.content,
              apiContent: delta ? t.apiContent + delta : t.apiContent,
              reasoning: reasoning ? (t.reasoning ?? "") + reasoning : t.reasoning,
            }
          : t,
      ),
    );
  }, []);

  const clearStreamBuffer = useCallback(() => {
    if (streamFlushRafRef.current !== null) {
      cancelAnimationFrame(streamFlushRafRef.current);
      streamFlushRafRef.current = null;
    }
    streamBufferRef.current = { asstId: null, delta: "", reasoning: "" };
  }, []);

  const flashToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastMsg(null);
    }, 1600);
  }, []);

  const flashCopied = useCallback(
    async (value: string, id: string, label = "已复制") => {
      if (!value) return;
      try {
        await copyText(value);
        setCopiedId(id);
        flashToast(label);
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => {
          copiedTimerRef.current = null;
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
      flushStreamBuffer();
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
    [flushStreamBuffer, native],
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
        translateTarget?: TranslateTargetLang;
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
        translateTarget: opts.translateTarget,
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
        translateTarget: opts.translateTarget,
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
        const temperature = opts.action === "translate" ? 0.2 : 0.3;
        await api.startAiChatStream(reqId, messages, temperature);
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
    async (
      actionId: AiActionId,
      overrideText?: string,
      translateTargetOverride?: TranslateTargetLang,
    ) => {
      const gen = ++streamGenRef.current;
      const text = (overrideText ?? sourceTextRef.current).trim();
      setActiveAction(actionId);
      setEditingSource(false);

      if (modeRef.current !== "panel") {
        modeRef.current = "panel";
        setMode("panel");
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
      const translateTarget =
        actionId === "translate"
          ? (translateTargetOverride ?? detectTranslateTarget(text))
          : undefined;
      const messages = buildPresetMessages(
        actionId,
        text,
        translateTarget ? { translateTarget } : undefined,
      );
      const displayLabel =
        translateTarget === "zh-CN"
          ? `${preset.label} · 译为中文`
          : translateTarget === "en"
            ? `${preset.label} · 译为英文`
            : preset.label;
      await startStream(messages, {
        action: actionId,
        resetHistory: true,
        userDisplayLabel: displayLabel,
        userApiContent: messages[messages.length - 1].content,
        translateTarget,
      });
    },
    [flashToast, native, startStream],
  );

  const expandToAsk = useCallback(async () => {
    setMode("panel");
    if (native) {
      await api.setAiPopupMode("panel").catch(() => false);
    }
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      inputRef.current?.focus();
    }, 60);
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
      translateTarget: last.translateTarget,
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
      clearStreamBuffer();
      setTurns([]);
      setFollowUp("");
      setActiveAction(null);
      setOpenReasoningIds({});
      lastMessagesRef.current = null;
      setRenderedSeq(payload.seq);

      if (native) {
        const openedSeq = payload.seq;
        void api
          .getAiKeyStatus()
          .then((st) => {
            if (st && openedSeq === lastSeqRef.current) setHasApiKey(st.hasKey);
          })
          .catch(() => {});
      }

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
          window.focus();
          inputRef.current?.focus();
        }, 60);
      }
    },
    [clearStreamBuffer, native, runPresetAction, stopActiveStream],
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
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
        clearStreamBuffer();
      };
    }

    let disposed = false;

    const scheduleStreamFlush = () => {
      if (streamFlushRafRef.current !== null) return;
      streamFlushRafRef.current = requestAnimationFrame(() => {
        streamFlushRafRef.current = null;
        if (!disposed) flushStreamBuffer();
      });
    };

    const stopListening = registerTauriListeners(async (bind) => {
      await bind<AiPopupOpenedPayload>("doraemon://ai-popup-opened", (payload) => {
        applyOpenedPayloadRef.current(payload);
      });
      await bind<AiStreamEvent>("doraemon://ai-stream", (data) => {
        if (data.requestId !== activeReqIdRef.current) return;
        const asstId = activeAssistantIdRef.current;
        if (!asstId) return;

        if (data.kind === "delta" && data.text) {
          const buf = streamBufferRef.current;
          if (buf.asstId && buf.asstId !== asstId) flushStreamBuffer();
          buf.asstId = asstId;
          buf.delta += data.text;
          scheduleStreamFlush();
        } else if (data.kind === "reasoning" && data.text) {
          const buf = streamBufferRef.current;
          if (buf.asstId && buf.asstId !== asstId) flushStreamBuffer();
          buf.asstId = asstId;
          buf.reasoning += data.text;
          scheduleStreamFlush();
        } else if (data.kind === "done") {
          flushStreamBuffer();
          activeReqIdRef.current = null;
          setStreamingReqId(null);
          setTurns((prev) =>
            prev.map((t) => (t.id === asstId ? { ...t, status: "done" } : t)),
          );
        } else if (data.kind === "aborted") {
          flushStreamBuffer();
          activeReqIdRef.current = null;
          setStreamingReqId(null);
          setTurns((prev) =>
            prev.map((t) => (t.id === asstId ? { ...t, status: "aborted" } : t)),
          );
        } else if (data.kind === "error") {
          flushStreamBuffer();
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
    });

    void api
      .getAiPopupState()
      .then((initial) => {
        if (!disposed && initial) {
          applyOpenedPayloadRef.current(initial);
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      stopListening();
      clearStreamBuffer();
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
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [clearStreamBuffer, flushStreamBuffer, native]);

  // Auto-scroll stream smoothly inside rAF while user stays near bottom (avoids sync layout reflow).
  useEffect(() => {
    if (!shouldStickBottomRef.current || !scrollRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (el && shouldStickBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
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
        if (modeRef.current === "bar" && e.key.toLowerCase() === "c") {
          const text = sourceTextRef.current;
          if (text) {
            e.preventDefault();
            void copyText(text)
              .catch(() => {})
              .finally(() => {
                void hideWindow(true);
              });
          }
          return;
        }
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

  // Reveal the cold-booted native window only after the first transparent frame has committed.
  useWindowReveal({
    ready: renderedSeq > 0,
    seq: renderedSeq,
  });

  const missingKey = !hasApiKey && !isLocalEndpoint;
  const charCount = sourceText.trim().length;

  // Avoid painting an uninitialized frame before the first backend payload settles.
  if (native && renderedSeq === 0) {
    return null;
  }

  // Compact PopClip-style mini toolbar mode
  if (mode === "bar") {
    return (
      <div className="clip-dock-shell flex h-dvh w-full items-center justify-center overflow-hidden bg-transparent p-2 select-none">
        <div
          className="clip-dock-animate flex h-[38px] items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-glass)] px-1.5 text-[var(--text-primary)] [box-shadow:var(--floating-panel-shadow)] backdrop-blur-xl"
        >
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--accent)]">
            <Sparkles className="h-3.5 w-3.5" />
          </span>

          {AI_ACTION_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => void runPresetAction(preset.id)}
              title={`${preset.label} (⌘${preset.shortcutNum})`}
              className="inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-chip)]"
            >
              {preset.shortLabel}
            </button>
          ))}

          <button
            type="button"
            onClick={() => void expandToAsk()}
            title="打开自由提问面板"
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--accent-text)] transition-colors hover:bg-[var(--accent)]/18"
          >
            <MessageSquare className="h-3 w-3" />
            提问
          </button>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--border-color)]" />

          <button
            type="button"
            onClick={() => void flashCopied(sourceText, "bar-copy", "已复制")}
            title="复制选中文本"
            aria-label="复制选中文本"
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copiedId === "bar-copy" ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => void hideWindow(true)}
            title="关闭 (Esc)"
            aria-label="关闭浮条"
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    );
  }

  // Expanded AI analysis & multi-turn follow-up panel
  return (
    <div className="clip-dock-shell box-border flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-transparent px-2.5 pt-2 pb-3 select-none">
      <div
        className="clip-dock-animate relative isolate flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[rgba(242,242,237,0.96)] text-[var(--text-primary)] [box-shadow:var(--floating-panel-shadow)] backdrop-blur-xl dark:bg-[rgba(24,24,24,0.96)]"
      >
        {/* Top Header + Action buttons */}
        <div className="flex shrink-0 flex-col gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-glass)] px-3.5 pt-2.5 pb-2.5">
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
              <span className="inline-flex items-center gap-1 text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                AI 划词分析
              </span>
              {sourceApp && (
                <span className="max-w-[100px] truncate rounded-full bg-[var(--bg-chip)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                  {sourceApp}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                title={`当前模型: ${modelName}（点击修改）`}
                className="max-w-[118px] cursor-pointer truncate rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] [box-shadow:var(--btn-secondary-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)]"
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
                  className="inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Trash2 className="h-[12.5px] w-[12.5px]" />
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                title="AI 模型设置"
                aria-label="AI 模型设置"
                className="inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                    ? "border-[var(--cta-bg)] bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                    : "border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Pin className={`h-[12px] w-[12px] ${isPinned ? "fill-current" : ""}`} />
              </button>
            </div>
          </div>

          {/* Preset action switcher */}
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
            {AI_ACTION_PRESETS.map((preset) => {
              const active = activeAction === preset.id;
              const isExplain = preset.id === "explain";
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => void runPresetAction(preset.id)}
                  title={`${preset.label} (⌘${preset.shortcutNum})`}
                  className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-all ${
                    active
                      ? isExplain
                        ? "bg-[var(--cta-bg)] font-semibold text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                        : "font-semibold ring-1 ring-inset ring-black/8 dark:ring-white/14"
                      : "bg-[var(--bg-chip)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                  style={
                    active && !isExplain
                      ? {
                          backgroundColor: isDark ? preset.badgeBgDark : preset.badgeBgLight,
                          color: isDark ? preset.badgeTextDark : preset.badgeTextLight,
                        }
                      : undefined
                  }
                >
                  <span>{preset.label}</span>
                  <span className="font-mono text-[9.5px] opacity-60">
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
            <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-200">
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                尚未配置 API Key（本地 Ollama/代理可留空）
              </span>
              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                className="shrink-0 cursor-pointer rounded-full bg-[var(--cta-bg)] px-3 py-1 text-[11px] font-medium text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)] transition hover:bg-[var(--cta-bg-hover)]"
              >
                去配置
              </button>
            </div>
          )}

          {/* Source snippet card */}
          <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-2.5 [box-shadow:var(--card-shadow)]">
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[10.5px] font-medium text-[var(--text-muted)]">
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
                    className="inline-flex h-5.5 cursor-pointer items-center gap-0.5 rounded-full px-1.5 text-[10.5px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                      ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Pencil className="h-3 w-3" />
                </button>
                {!editingSource && charCount > 80 && (
                  <button
                    type="button"
                    onClick={() => setSourceExpanded((v) => !v)}
                    title={sourceExpanded ? "收起原文" : "展开原文"}
                    aria-label={sourceExpanded ? "收起原文" : "展开原文"}
                    className="inline-flex h-5.5 cursor-pointer items-center rounded-full px-1 text-[10.5px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
              />
            ) : (
              <p
                className={`m-0 text-[12px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-secondary)] ${
                  sourceExpanded ? "max-h-48 overflow-y-auto" : "line-clamp-3"
                }`}
              >
                {sourceText.trim() || "未检测到选中文本，点右上角编辑图标或直接在下方输入问题。"}
              </p>
            )}
          </div>

          {/* Empty state hint before first action */}
          {turns.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
              <div className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]">
                <Sparkles className="h-5 w-5" />
              </div>
              <p className="text-[13px] font-medium text-[var(--text-primary)]">
                选择一个动作开始分析，或在下方自由提问
              </p>
              <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                支持 ⌘1–⌘5 快捷切换动作 · 流式输出 · Esc 停止/关闭
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {turns.map((turn, idx) => {
                if (turn.role === "user") {
                  return (
                    <div key={turn.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-xl rounded-br-[4px] bg-[var(--cta-bg)] px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]">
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
                    className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2.5 [box-shadow:var(--card-shadow)]"
                  >
                    {turn.displayLabel && (
                      <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-medium text-[var(--text-muted)]">
                        <span>{turn.displayLabel}</span>
                        {isStreaming && <span className="text-[var(--accent)]">生成中…</span>}
                        {turn.status === "aborted" && <span>已停止</span>}
                      </div>
                    )}

                    {/* Collapsible reasoning content for thinking models */}
                    {turn.reasoning && (
                      <div className="mb-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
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
                      <div className="flex items-center gap-1.5 py-1 text-[12px] text-[var(--text-muted)]">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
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
                      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-subtle)] pt-2">
                        {turn.content && (
                          <button
                            type="button"
                            onClick={() => void flashCopied(turn.content, turn.id, "已复制回答")}
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)]"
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
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 text-[11px] font-medium text-[var(--accent-text)] transition-colors hover:bg-[var(--accent)]/20"
                          >
                            <Send className="h-2.5 w-2.5" />
                            粘贴替换
                          </button>
                        )}
                        {isLast && turn.translateTarget && (
                          <button
                            type="button"
                            onClick={() =>
                              void runPresetAction(
                                "translate",
                                undefined,
                                turn.translateTarget === "zh-CN" ? "en" : "zh-CN",
                              )
                            }
                            title={
                              turn.translateTarget === "zh-CN"
                                ? "切换为译成英文"
                                : "切换为译成中文"
                            }
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)]"
                          >
                            <ArrowLeftRight className="h-2.5 w-2.5" />
                            {turn.translateTarget === "zh-CN" ? "译为英文" : "译为中文"}
                          </button>
                        )}
                        {isLast && (
                          <button
                            type="button"
                            onClick={() => void handleRetryLast()}
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
        <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/75 px-3.5 py-2.5">
          <div className="flex items-end gap-2 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1.5 transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--accent)] focus-within:shadow-[0_0_0_2px_var(--accent-soft)]">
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
              className="max-h-24 min-h-[24px] flex-1 resize-none border-none bg-transparent py-0.5 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            {streamingReqId ? (
              <button
                type="button"
                onClick={() => void stopActiveStream()}
                title="停止生成 (Esc)"
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-rose-500 px-3 text-[11px] font-medium text-white transition hover:bg-rose-600"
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
                className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)] transition hover:bg-[var(--cta-bg-hover)] active:bg-[var(--cta-bg-active)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>

        {/* Inline transient toast */}
        {toastMsg && (
          <div className="pointer-events-none absolute right-0 bottom-14 left-0 flex justify-center">
            <span className="rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)]/95 px-3 py-1 text-[11px] font-medium text-[var(--text-primary)] [box-shadow:var(--panel-shadow)] backdrop-blur-md">
              {toastMsg}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
