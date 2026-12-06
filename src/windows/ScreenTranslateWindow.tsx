import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  GripVertical,
  Languages,
  List,
  Loader2,
  Pin,
  RefreshCw,
  Settings,
  X,
} from "lucide-react";
import {
  JsonlTranslationParser,
  SCREEN_TRANSLATE_LANGS,
  SCREEN_TRANSLATE_OCR_LANGUAGES,
  buildLineFallbackClusters,
  buildTranslationBatches,
  buildTranslationMessages,
  clusterOcrBlocks,
  estimateBlockFontSize,
  sampleClusterColors,
  type ClusterColors,
  type ScreenTranslateLang,
  type TranslateCluster,
} from "@/lib/screenTranslate";
import { api, copyText, isTauri, pickSavePath } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { AiStreamEvent, OcrResult, ScreenTranslateItem } from "@/types/tools";

const MAX_BATCH_CONCURRENCY = 3;
const SAMPLE_MAX_WIDTH = 1440;
const LAST_LANG_KEY = "doraemon.screenTranslate.targetLang";

type Phase = "loading" | "ocr" | "translating" | "partial" | "done" | "error";

interface ActiveStreamEntry {
  parser: JsonlTranslationParser;
  resolve: (err?: string) => void;
  settled: boolean;
}

function loadSavedLang(): ScreenTranslateLang {
  try {
    const raw = localStorage.getItem(LAST_LANG_KEY);
    if (SCREEN_TRANSLATE_LANGS.some((l) => l.code === raw)) {
      return raw as ScreenTranslateLang;
    }
  } catch {
    // ignore storage failures
  }
  return "auto";
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let cur = "";
    for (const ch of para) {
      const next = cur + ch;
      if (cur && ctx.measureText(next).width > maxWidth) {
        lines.push(cur);
        cur = ch === " " ? "" : ch;
      } else {
        cur = next;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines.length > 0 ? lines : [text];
}

export default function ScreenTranslateWindow({ itemId }: { itemId: string }) {
  const isDark = useAppStore((s) => s.resolvedTheme === "dark");
  const native = isTauri();

  const [item, setItem] = useState<ScreenTranslateItem | null>(null);
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [winSize, setWinSize] = useState<{ w: number; h: number }>({
    w: window.innerWidth,
    h: window.innerHeight,
  });
  const [frameSize, setFrameSize] = useState<{ w: number; h: number }>({
    w: window.innerWidth,
    h: window.innerHeight,
  });
  const [targetLang, setTargetLang] = useState<ScreenTranslateLang>(loadSavedLang);
  const [effectiveTarget, setEffectiveTarget] =
    useState<Exclude<ScreenTranslateLang, "auto">>("zh-CN");
  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [missingCount, setMissingCount] = useState(0);
  const [clusters, setClusters] = useState<TranslateCluster[]>([]);
  const [colorsMap, setColorsMap] = useState<Record<number, ClusterColors>>({});
  const [translations, setTranslations] = useState<Record<number, string>>({});
  const [showOriginalToggle, setShowOriginalToggle] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [viewMode, setViewMode] = useState<"overlay" | "list">("overlay");
  const [hasBoxes, setHasBoxes] = useState(true);
  const [toolbarAtBottom, setToolbarAtBottom] = useState(false);
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedBlockId, setCopiedBlockId] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: "info" | "success" | "error" } | null>(
    null,
  );

  const imgRef = useRef<HTMLImageElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const sampleBufRef = useRef<{ rgba: Uint8ClampedArray; w: number; h: number } | null>(null);
  const ocrCacheRef = useRef<OcrResult | null>(null);
  const runGenRef = useRef(0);
  const streamsRef = useRef<Map<string, ActiveStreamEntry>>(new Map());
  const listenerReadyRef = useRef<Promise<unknown>>(Promise.resolve(null));
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showOriginal = showOriginalToggle || spaceHeld;
  const activeClusters = useMemo(() => clusters.filter((c) => !c.skip), [clusters]);
  const translatedCount = useMemo(
    () => activeClusters.reduce((acc, c) => acc + (translations[c.id] ? 1 : 0), 0),
    [activeClusters, translations],
  );
  const needsAiConfig = Boolean(
    errorMsg && (errorMsg.includes("API Key") || errorMsg.includes("模型名称")),
  );

  const flashNotice = useCallback(
    (text: string, tone: "info" | "success" | "error" = "info", ms = 1600) => {
      setNotice({ text, tone });
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = setTimeout(() => setNotice(null), ms);
    },
    [],
  );

  const cancelAllStreams = useCallback(async () => {
    const entries = Array.from(streamsRef.current.entries());
    streamsRef.current.clear();
    for (const [reqId, entry] of entries) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve();
      }
      if (native) {
        void api.cancelAiStream(reqId).catch(() => false);
      }
    }
  }, [native]);

  const closeOverlay = useCallback(async () => {
    runGenRef.current += 1;
    await cancelAllStreams();
    if (!native) return;
    try {
      await api.closeScreenTranslateWindow(itemId);
    } catch {
      await getCurrentWindow()
        .close()
        .catch(() => {});
    }
  }, [cancelAllStreams, itemId, native]);

  // Subscribe once to window-scoped AI stream events and dispatch by requestId.
  useEffect(() => {
    if (!native) {
      listenerReadyRef.current = Promise.resolve(null);
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listenerReadyRef.current = import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const u = await listen<AiStreamEvent>("doraemon://ai-stream", (ev) => {
          if (disposed) return;
          const p = ev.payload;
          if (!p?.requestId) return;
          const entry = streamsRef.current.get(p.requestId);
          if (!entry || entry.settled) return;

          if (p.kind === "delta" && p.text) {
            const parsed = entry.parser.push(p.text);
            if (parsed.length > 0) {
              setTranslations((prev) => {
                const next = { ...prev };
                for (const row of parsed) next[row.id] = row.text;
                return next;
              });
            }
          } else if (p.kind === "done") {
            const rest = entry.parser.flush();
            if (rest.length > 0) {
              setTranslations((prev) => {
                const next = { ...prev };
                for (const row of rest) next[row.id] = row.text;
                return next;
              });
            }
            entry.settled = true;
            streamsRef.current.delete(p.requestId);
            entry.resolve();
          } else if (p.kind === "error") {
            entry.settled = true;
            streamsRef.current.delete(p.requestId);
            entry.resolve(p.error || "AI 翻译请求失败");
          } else if (p.kind === "aborted") {
            entry.settled = true;
            streamsRef.current.delete(p.requestId);
            entry.resolve();
          }
        });
        if (disposed) u();
        else unlisten = u;
        return null;
      })
      .catch((err) => {
        console.warn("[screen-translate] failed to register stream listener:", err);
        return err;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [native]);

  // Load screenshot payload once by id.
  useEffect(() => {
    ocrCacheRef.current = null;
    sampleBufRef.current = null;
    setImgSize(null);
    if (!itemId) {
      setPhase("error");
      setErrorMsg("缺少翻译截图 ID");
      return;
    }
    if (!native) {
      setPhase("error");
      setErrorMsg("原位截屏翻译需要在桌面端运行");
      return;
    }
    let cancelled = false;
    void api
      .getScreenTranslateItem(itemId)
      .then((found) => {
        if (cancelled) return;
        if (!found) {
          setPhase("error");
          setErrorMsg("翻译截图已过期或不存在");
          return;
        }
        setItem(found);
      })
      .catch((e) => {
        if (!cancelled) {
          setPhase("error");
          setErrorMsg(`加载截图失败: ${String(e)}`);
        }
      });
    return () => {
      cancelled = true;
      runGenRef.current += 1;
      void cancelAllStreams();
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, [cancelAllStreams, itemId, native]);

  // Track window viewport dimensions so the aspect-ratio frame reflows on manual resize.
  useEffect(() => {
    const onResize = () => setWinSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Track rendered image frame box so font sizes stay crisp when resized.
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const sync = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setFrameSize({ w: r.width, h: r.height });
      }
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [imgSize]);

  const runPipeline = useCallback(
    async (
      currentItem: ScreenTranslateItem,
      natural: { w: number; h: number },
      requested: ScreenTranslateLang,
      forceOcr = false,
    ) => {
      const gen = ++runGenRef.current;
      await cancelAllStreams();
      setErrorMsg(null);
      setMissingCount(0);
      setTranslations({});

      try {
        let ocr = forceOcr ? null : ocrCacheRef.current;
        if (!ocr) {
          setPhase("ocr");
          ocr = await api.runOcr({
            screenTranslateId: currentItem.id,
            languages: SCREEN_TRANSLATE_OCR_LANGUAGES,
          });
          if (runGenRef.current !== gen) return;
          ocrCacheRef.current = ocr;
        }

        const rawBlocks = Array.isArray(ocr.blocks) ? ocr.blocks : [];
        const boxesAvailable = rawBlocks.length > 0;
        setHasBoxes(boxesAvailable);

        const grouped = boxesAvailable
          ? clusterOcrBlocks(rawBlocks, {
              aspectRatio: natural.w / Math.max(1, natural.h),
              requestedLang: requested,
            })
          : buildLineFallbackClusters(ocr.lines, requested);

        if (!boxesAvailable && grouped.clusters.length > 0) {
          setViewMode("list");
        }

        setEffectiveTarget(grouped.effectiveTarget);
        setClusters(grouped.clusters);

        const buf = sampleBufRef.current;
        if (boxesAvailable && buf) {
          const nextColors: Record<number, ClusterColors> = {};
          for (const c of grouped.clusters) {
            if (!c.skip) {
              nextColors[c.id] = sampleClusterColors(buf.rgba, buf.w, buf.h, c);
            }
          }
          setColorsMap(nextColors);
        } else {
          setColorsMap({});
        }

        const batches = buildTranslationBatches(grouped.clusters);
        if (batches.length === 0) {
          setPhase("done");
          return;
        }

        const listenErr = await listenerReadyRef.current;
        if (runGenRef.current !== gen) return;
        if (listenErr) {
          throw new Error(`初始化流式监听失败: ${String(listenErr)}`);
        }

        setPhase("translating");
        let cursor = 0;
        let firstError: string | null = null;
        let fatalConfigError = false;
        const missingIdSet = new Set<number>();

        const runBatch = async (batchIdx: number) => {
          const batch = batches[batchIdx];
          const reqId = `st-${itemId.slice(0, 8)}-${gen}-${batchIdx}-${Date.now()}`;
          const parser = new JsonlTranslationParser(batch.map((c) => c.id));
          const messages = buildTranslationMessages(batch, grouped.effectiveTarget);

          const batchErr = await new Promise<string | undefined>((resolve) => {
            streamsRef.current.set(reqId, { parser, resolve, settled: false });
            void api.startAiChatStream(reqId, messages, 0.2).catch((err) => {
              const entry = streamsRef.current.get(reqId);
              if (entry && !entry.settled) {
                entry.settled = true;
                streamsRef.current.delete(reqId);
                resolve(String(err));
              }
            });
          });

          if (runGenRef.current !== gen) return;
          if (batchErr) {
            if (!firstError) {
              firstError = batchErr;
              if (batchErr.includes("API Key") || batchErr.includes("模型名称")) {
                fatalConfigError = true;
              }
            }
          } else {
            for (const id of parser.getMissingIds()) missingIdSet.add(id);
          }
        };

        const workerCount = Math.min(MAX_BATCH_CONCURRENCY, batches.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (runGenRef.current === gen && !fatalConfigError) {
              const idx = cursor++;
              if (idx >= batches.length) break;
              await runBatch(idx);
            }
          }),
        );

        if (runGenRef.current !== gen) return;
        if (firstError) {
          setMissingCount(missingIdSet.size);
          setErrorMsg(firstError);
          setPhase("error");
        } else if (missingIdSet.size > 0) {
          const totalActive = batches.reduce((sum, b) => sum + b.length, 0);
          setMissingCount(missingIdSet.size);
          if (missingIdSet.size >= totalActive) {
            setErrorMsg(`未返回有效译文（缺失 ${missingIdSet.size} 段）`);
            setPhase("error");
          } else {
            setPhase("partial");
            flashNotice(
              `已保留 ${totalActive - missingIdSet.size}/${totalActive} 段译文，缺失 ${missingIdSet.size} 段，可点击重新翻译`,
              "error",
              3600,
            );
          }
        } else {
          setPhase("done");
        }
      } catch (e) {
        if (runGenRef.current !== gen) return;
        setErrorMsg(String(e));
        setPhase("error");
      }
    },
    [cancelAllStreams, flashNotice, itemId],
  );

  // Sample image pixels when the screenshot finishes decoding, then launch OCR + AI translation.
  const handleImageLoad = useCallback(
    (e: React.SyntheticEvent<HTMLImageElement>) => {
      const img = e.currentTarget;
      const w = img.naturalWidth || 1;
      const h = img.naturalHeight || 1;
      const scale = w > SAMPLE_MAX_WIDTH ? SAMPLE_MAX_WIDTH / w : 1;
      const sw = Math.max(1, Math.round(w * scale));
      const sh = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement("canvas");
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(img, 0, 0, sw, sh);
        sampleBufRef.current = {
          rgba: ctx.getImageData(0, 0, sw, sh).data,
          w: sw,
          h: sh,
        };
      }
      setImgSize({ w, h });
    },
    [],
  );

  useEffect(() => {
    if (!item || !imgSize) return;
    void runPipeline(item, imgSize, targetLang, false);
  }, [item, imgSize, targetLang, runPipeline]);

  const handleLangChange = (next: ScreenTranslateLang) => {
    setTargetLang(next);
    try {
      localStorage.setItem(LAST_LANG_KEY, next);
    } catch {
      // ignore storage failures
    }
  };

  const renderCompositedDataUrl = useCallback((): string | null => {
    const img = imgRef.current;
    if (!img || !imgSize) return null;
    const canvas = document.createElement("canvas");
    canvas.width = imgSize.w;
    canvas.height = imgSize.h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, imgSize.w, imgSize.h);

    if (hasBoxes) {
      const scaleX = imgSize.w / Math.max(1, frameSize.w);
      const scaleY = imgSize.h / Math.max(1, frameSize.h);
      for (const c of activeClusters) {
        const text = translations[c.id];
        if (!text) continue;
        const colors = colorsMap[c.id] ?? {
          bg: "rgba(255, 255, 255, 0.96)",
          fg: "#171716",
          isDark: false,
        };
        const padX = Math.max(2, Math.round(2 * scaleX));
        const padY = Math.max(2, Math.round(1.5 * scaleY));
        const bx = Math.max(0, c.x * imgSize.w - padX);
        const by = Math.max(0, c.y * imgSize.h - padY);
        const bw = Math.min(imgSize.w - bx, c.width * imgSize.w + padX * 2);
        const bh = Math.min(imgSize.h - by, c.height * imgSize.h + padY * 2);

        const fit = estimateBlockFontSize({
          text,
          boxWidthPx: c.width * frameSize.w,
          boxHeightPx: c.height * frameSize.h,
          avgLineHeightPx: c.avgLineHeight * frameSize.h,
          lineCount: c.lineCount,
        });
        const pxFont = Math.max(10, fit.fontSize * ((scaleX + scaleY) * 0.5));
        const lineH = pxFont * 1.24;
        ctx.font = `500 ${pxFont}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif`;
        const lines = wrapCanvasText(ctx, text, Math.max(12, bw - padX * 2));
        const drawH = Math.max(bh, lines.length * lineH + padY * 2);

        ctx.fillStyle = colors.bg;
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, Math.min(imgSize.h - by, drawH), Math.max(3, 3 * scaleX));
        ctx.fill();

        ctx.fillStyle = colors.fg;
        ctx.textBaseline = "top";
        const textStartY = by + Math.max(padY, (Math.min(imgSize.h - by, drawH) - lines.length * lineH) * 0.5);
        for (let i = 0; i < lines.length; i++) {
          ctx.fillText(lines[i], bx + padX, textStartY + i * lineH);
        }
      }
    }
    return canvas.toDataURL("image/png");
  }, [activeClusters, colorsMap, frameSize.h, frameSize.w, hasBoxes, imgSize, translations]);

  const handleCopyAll = useCallback(async () => {
    const text = activeClusters
      .map((c) => translations[c.id])
      .filter((t): t is string => Boolean(t))
      .join("\n\n");
    if (!text) {
      flashNotice("暂无可复制的译文", "info");
      return;
    }
    try {
      await copyText(text);
      setCopiedAll(true);
      flashNotice(`已复制 ${translatedCount} 段译文`, "success");
      setTimeout(() => setCopiedAll(false), 1400);
    } catch (e) {
      flashNotice(`复制失败: ${String(e)}`, "error");
    }
  }, [activeClusters, flashNotice, translatedCount, translations]);

  const handleCopyBlock = useCallback(
    async (c: TranslateCluster, bilingual: boolean) => {
      const t = translations[c.id];
      if (!t) return;
      try {
        await copyText(bilingual ? `${c.text}\n${t}` : t);
        setCopiedBlockId(c.id);
        flashNotice(bilingual ? "已复制双语对照" : "已复制该块译文", "success", 1200);
        setTimeout(() => {
          setCopiedBlockId((prev) => (prev === c.id ? null : prev));
        }, 1000);
      } catch (e) {
        flashNotice(`复制失败: ${String(e)}`, "error");
      }
    },
    [flashNotice, translations],
  );

  const handleSaveImage = useCallback(async () => {
    const dataUrl = renderCompositedDataUrl();
    if (!dataUrl || !native) return;
    const path = await pickSavePath({
      title: "保存翻译结果图片",
      defaultPath: `doraemon-translated-${Date.now()}.png`,
      filters: [{ name: "PNG 图片", extensions: ["png"] }],
    });
    if (!path) return;
    try {
      await api.saveDataUrlImage(dataUrl, path);
      flashNotice("已保存翻译图片", "success");
    } catch (e) {
      flashNotice(`保存失败: ${String(e)}`, "error");
    }
  }, [flashNotice, native, renderCompositedDataUrl]);

  const handlePinImage = useCallback(async () => {
    const dataUrl = renderCompositedDataUrl();
    if (!dataUrl || !native) return;
    try {
      await api.createPinWindow({
        imageDataUrl: dataUrl,
        title: "翻译贴图",
        width: Math.round(frameSize.w),
        height: Math.round(frameSize.h),
      });
      flashNotice("已钉为悬浮贴图", "success");
    } catch (e) {
      flashNotice(`贴图失败: ${String(e)}`, "error");
    }
  }, [flashNotice, frameSize.h, frameSize.w, native, renderCompositedDataUrl]);

  const startWindowDrag = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 || e.detail !== 1 || !native) return;
      void getCurrentWindow()
        .startDragging()
        .catch(() => {});
    },
    [native],
  );

  // Global keyboard shortcuts inside the overlay window.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void closeOverlay();
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA") return;

      if (e.key === " " && !e.repeat) {
        e.preventDefault();
        setSpaceHeld(true);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        const sel = window.getSelection()?.toString();
        if (!sel) {
          e.preventDefault();
          void handleCopyAll();
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveImage();
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        setViewMode((v) => (v === "overlay" ? "list" : hasBoxes ? "overlay" : "list"));
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [closeOverlay, handleCopyAll, handleSaveImage, hasBoxes]);

  const effectiveLabel =
    SCREEN_TRANSLATE_LANGS.find((l) => l.code === effectiveTarget)?.label ?? effectiveTarget;

  const barSurface = isDark
    ? "border-white/15 bg-[#1E1E1E]/92 text-white/90"
    : "border-black/12 bg-[#FCFBF7]/94 text-black/85";

  const iconBtn = isDark
    ? "rounded-lg p-1.5 text-white/75 transition hover:bg-white/12 hover:text-white disabled:opacity-35"
    : "rounded-lg p-1.5 text-black/68 transition hover:bg-black/[0.07] hover:text-black disabled:opacity-35";

  return (
    <div className="relative flex h-screen w-screen select-none items-center justify-center overflow-hidden bg-transparent">
      {/* Keep screenshot hidden (opacity-0) so only translated overlays float over the live page; img stays mounted for color sampling & PNG export */}
      {item && (
        <div
          ref={frameRef}
          className="relative max-h-full max-w-full overflow-hidden bg-transparent"
          style={
            imgSize
              ? {
                  aspectRatio: `${imgSize.w} / ${imgSize.h}`,
                  width:
                    winSize.w / Math.max(1, winSize.h) > imgSize.w / imgSize.h ? "auto" : "100%",
                  height:
                    winSize.w / Math.max(1, winSize.h) > imgSize.w / imgSize.h ? "100%" : "auto",
                }
              : { width: "100%", height: "100%" }
          }
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) {
              startWindowDrag(e);
            }
          }}
        >
          <img
            ref={imgRef}
            src={item.dataUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            onLoad={handleImageLoad}
            onError={() => {
              setPhase("error");
              setErrorMsg("截图解码失败");
            }}
            className="pointer-events-none block h-full w-full object-contain opacity-0"
          />

          {/* In-place translated block overlays */}
          {viewMode === "overlay" && hasBoxes && !showOriginal && (
            <div className="pointer-events-none absolute inset-0">
              {activeClusters.map((c) => {
                const translated = translations[c.id];
                const isHovered = hoveredId === c.id;
                const isCopied = copiedBlockId === c.id;
                const boxW = c.width * frameSize.w;
                const boxH = c.height * frameSize.h;

                if (!translated) {
                  if (phase === "translating") {
                    return (
                      <div
                        key={c.id}
                        style={{
                          left: `${c.x * 100}%`,
                          top: `${c.y * 100}%`,
                          width: `${c.width * 100}%`,
                          height: `${c.height * 100}%`,
                        }}
                        className="absolute animate-pulse rounded-[3px] border border-[#417CDD]/35 bg-[#417CDD]/10"
                      />
                    );
                  }
                  if (phase === "partial" || phase === "error") {
                    return (
                      <div
                        key={c.id}
                        title="该段未返回译文，请点击重新翻译"
                        style={{
                          left: `${c.x * 100}%`,
                          top: `${c.y * 100}%`,
                          width: `${c.width * 100}%`,
                          height: `${c.height * 100}%`,
                        }}
                        className="pointer-events-auto absolute rounded-[3px] border border-dashed border-amber-500/75 bg-amber-500/10"
                      />
                    );
                  }
                  return null;
                }

                const colors = colorsMap[c.id] ?? {
                  bg: "rgba(255, 255, 255, 0.96)",
                  fg: "#171716",
                  isDark: false,
                };
                const fit = estimateBlockFontSize({
                  text: translated,
                  boxWidthPx: boxW,
                  boxHeightPx: boxH,
                  avgLineHeightPx: c.avgLineHeight * frameSize.h,
                  lineCount: c.lineCount,
                });

                return (
                  <button
                    key={c.id}
                    type="button"
                    title={`原文：${c.text}\n单击复制译文 · Shift+单击复制双语`}
                    onMouseEnter={() => setHoveredId(c.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === c.id ? null : prev))}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCopyBlock(c, e.shiftKey);
                    }}
                    style={{
                      left: `calc(${c.x * 100}% - 1.5px)`,
                      top: `calc(${c.y * 100}% - 1.5px)`,
                      width: `calc(${c.width * 100}% + 3px)`,
                      minHeight: `calc(${c.height * 100}% + 3px)`,
                      maxHeight: isHovered ? "none" : fit.overflows ? `calc(${c.height * 100}% + 10px)` : "none",
                      backgroundColor: colors.bg,
                      color: colors.fg,
                      fontSize: `${fit.fontSize}px`,
                      lineHeight: 1.24,
                    }}
                    className={`pointer-events-auto absolute flex cursor-pointer items-center rounded-[3px] px-[2px] py-[1px] text-left font-medium transition-shadow ${
                      isHovered
                        ? "z-30 overflow-visible shadow-lg ring-1 ring-[#417CDD]"
                        : "z-10 overflow-hidden"
                    } ${isCopied ? "ring-2 ring-emerald-500" : ""}`}
                  >
                    <span className="block w-full whitespace-pre-wrap break-words">
                      {translated}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Hover source tooltip anchored near bottom-left so original phrasing is always inspectable */}
          {viewMode === "overlay" && !showOriginal && hoveredId !== null && (
            (() => {
              const hovered = activeClusters.find((c) => c.id === hoveredId);
              if (!hovered) return null;
              return (
                <div
                  className={`pointer-events-none absolute bottom-3 left-3 z-40 max-w-[min(460px,80%)] rounded-xl border px-3 py-1.5 text-[11.5px] leading-snug shadow-lg backdrop-blur-md ${barSurface}`}
                >
                  <span className="mr-1.5 opacity-55">原文</span>
                  <span className="select-text break-words">{hovered.text}</span>
                </div>
              );
            })()
          )}
        </div>
      )}

      {/* Bilingual comparison list view (manual toggle or fallback when OCR lacks bounding boxes) */}
      {viewMode === "list" && (
        <div
          className={`absolute inset-0 z-20 overflow-y-auto rounded-2xl border px-5 pb-8 pt-16 backdrop-blur-xl ${
            isDark
              ? "border-white/12 bg-[#161616]/82 text-white/90"
              : "border-black/10 bg-[#FBFBF8]/86 text-black/88"
          }`}
        >
          <div className="mx-auto flex max-w-3xl flex-col gap-2.5">
            {!hasBoxes && activeClusters.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[12px] text-amber-600 dark:text-amber-300">
                当前 OCR 引擎未返回文字坐标，已自动切换为双语对照列表。
              </div>
            )}
            {activeClusters.length === 0 ? (
              <div className="py-12 text-center text-[13px] opacity-60">
                {phase === "ocr" ? "正在识别文字..." : "未识别到需要翻译的文本"}
              </div>
            ) : (
              activeClusters.map((c) => {
                const t = translations[c.id];
                return (
                  <div
                    key={c.id}
                    onClick={() => void handleCopyBlock(c, false)}
                    className={`group cursor-pointer rounded-xl border p-3 transition ${
                      isDark
                        ? "border-white/10 bg-white/[0.04] hover:border-[#417CDD]/60"
                        : "border-black/[0.08] bg-white hover:border-[#417CDD]/60"
                    }`}
                  >
                    <div className="select-text text-[12px] leading-relaxed opacity-60">
                      {c.text}
                    </div>
                    <div className="mt-1 select-text text-[13.5px] font-medium leading-relaxed">
                      {t ??
                        (phase === "translating" || phase === "ocr" || phase === "loading" ? (
                          <span className="inline-flex items-center gap-1.5 text-[12px] opacity-50">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            翻译中...
                          </span>
                        ) : (
                          <span className="text-[12px] text-amber-600 dark:text-amber-400">
                            未返回译文（请点击重新翻译）
                          </span>
                        ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Floating capsule toolbar (double-click grip toggles top / bottom so it never hides text) */}
      <div
        className={`absolute left-1/2 z-40 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full border px-2 py-1 shadow-xl backdrop-blur-md transition-all ${
          toolbarAtBottom ? "bottom-3" : "top-3"
        } ${barSurface}`}
      >
        <div
          title="拖动移动窗口 · 双击切换顶部/底部停靠"
          onPointerDown={startWindowDrag}
          onDoubleClick={() => setToolbarAtBottom((v) => !v)}
          className="flex cursor-grab items-center px-0.5 opacity-55 hover:opacity-100 active:cursor-grabbing"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </div>

        {/* Status indicator */}
        <div className="flex shrink-0 items-center gap-1.5 px-1 text-[11.5px] font-medium whitespace-nowrap">
          {phase === "loading" || phase === "ocr" ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#417CDD]" />
              <span>{phase === "ocr" ? "识别中..." : "加载中..."}</span>
            </>
          ) : phase === "translating" ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#417CDD]" />
              <span>
                {translatedCount}/{activeClusters.length}
              </span>
            </>
          ) : phase === "error" ? (
            <span className="max-w-[180px] truncate text-rose-500" title={errorMsg ?? undefined}>
              {errorMsg || "翻译失败"}
            </span>
          ) : phase === "partial" ? (
            <span
              className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400"
              title={`共 ${activeClusters.length} 段，已译 ${translatedCount} 段，缺失 ${missingCount} 段；可点击重新翻译`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
              <span>
                {translatedCount}/{activeClusters.length} 处 · 缺 {missingCount} 段
              </span>
            </span>
          ) : activeClusters.length === 0 ? (
            <span className="opacity-65">无需翻译</span>
          ) : (
            <>
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              <span>
                {translatedCount} 处 · {effectiveLabel}
              </span>
            </>
          )}
        </div>

        {needsAiConfig && native && (
          <button
            type="button"
            onClick={() => void api.openAiSettings().catch(() => {})}
            className="flex shrink-0 items-center gap-1 rounded-full bg-[#417CDD] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#356bc6]"
          >
            <Settings className="h-3 w-3" />
            AI 设置
          </button>
        )}

        <div className={`mx-0.5 h-3.5 w-px shrink-0 ${isDark ? "bg-white/12" : "bg-black/10"}`} />

        {/* Target language selector */}
        <label className="flex shrink-0 items-center gap-1 text-[11.5px]">
          <Languages className="h-3.5 w-3.5 opacity-60" />
          <select
            aria-label="目标语言"
            value={targetLang}
            onChange={(e) => handleLangChange(e.target.value as ScreenTranslateLang)}
            className={`cursor-pointer rounded-md border-0 bg-transparent pr-1 text-[11.5px] font-medium outline-none ${
              isDark ? "text-white [&>option]:bg-[#1E1E1E]" : "text-black [&>option]:bg-white"
            }`}
          >
            {SCREEN_TRANSLATE_LANGS.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>

        {hasBoxes && (
          <button
            type="button"
            title="显示 / 隐藏译文（也可按住 Space 瞬切）"
            onClick={() => setShowOriginalToggle((v) => !v)}
            className={`${iconBtn} ${showOriginal ? "bg-[#417CDD]/20 text-[#417CDD]" : ""}`}
          >
            {showOriginal ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        )}

        <button
          type="button"
          title="切换原位覆盖 / 双语列表 (L)"
          disabled={!hasBoxes && viewMode === "list"}
          onClick={() => setViewMode((v) => (v === "overlay" ? "list" : "overlay"))}
          className={`${iconBtn} ${viewMode === "list" ? "bg-[#417CDD]/20 text-[#417CDD]" : ""}`}
        >
          <List className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title="复制全部译文 (⌘/Ctrl+C)"
          disabled={translatedCount === 0}
          onClick={() => void handleCopyAll()}
          className={iconBtn}
        >
          {copiedAll ? (
            <Check className="h-3.5 w-3.5 text-emerald-500" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>

        <button
          type="button"
          title="钉为悬浮贴图"
          disabled={!imgSize || translatedCount === 0}
          onClick={() => void handlePinImage()}
          className={iconBtn}
        >
          <Pin className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title="保存翻译结果 PNG (⌘/Ctrl+S)"
          disabled={!imgSize || translatedCount === 0}
          onClick={() => void handleSaveImage()}
          className={iconBtn}
        >
          <Download className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title="重新翻译"
          disabled={!item || !imgSize}
          onClick={() => {
            if (item && imgSize) void runPipeline(item, imgSize, targetLang, false);
          }}
          className={iconBtn}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>

        <div className={`mx-0.5 h-3.5 w-px shrink-0 ${isDark ? "bg-white/12" : "bg-black/10"}`} />

        <button
          type="button"
          title="关闭 (Esc)"
          onClick={() => void closeOverlay()}
          className={`${iconBtn} hover:bg-rose-500/15 hover:text-rose-500`}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Hold-Space indicator */}
      {spaceHeld && viewMode === "overlay" && (
        <div
          className={`pointer-events-none absolute bottom-3 right-3 z-40 rounded-full border px-2.5 py-0.5 text-[11px] shadow-md backdrop-blur-md ${barSurface}`}
        >
          已隐藏译文 · 松开恢复译文
        </div>
      )}

      {/* Ephemeral micro-toast */}
      {notice && (
        <div
          role="status"
          aria-live="polite"
          className={`pointer-events-none absolute left-1/2 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] shadow-lg backdrop-blur-md ${
            toolbarAtBottom ? "top-4" : "bottom-4"
          } ${barSurface}`}
        >
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              notice.tone === "success"
                ? "bg-emerald-500"
                : notice.tone === "error"
                  ? "bg-rose-500"
                  : "bg-[#417CDD]"
            }`}
          />
          <span className="whitespace-nowrap">{notice.text}</span>
        </div>
      )}
    </div>
  );
}
