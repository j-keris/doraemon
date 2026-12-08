import { useEffect, useRef } from "react";
import { api, isTauri } from "@/lib/tauri";

const DEFAULT_ONCE_KEY = "__doraemon_once__";

export interface RevealScheduleDrivers {
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  requestAnimationFrameFn?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrameFn?: (id: number) => void;
}

/**
 * Pure frame-commit scheduler that races double-rAF against a fallback timer (default 32ms)
 * because hidden/occluded macOS WKWebViews can pause `requestAnimationFrame`.
 * Returns a cancellation function safe to call from React 19 StrictMode cleanups.
 */
export function scheduleWindowReveal(
  onTrigger: () => void,
  delayMs = 32,
  drivers: RevealScheduleDrivers = {},
): () => void {
  const setTimer = drivers.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimer = drivers.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const raf =
    drivers.requestAnimationFrameFn ??
    (typeof globalThis.requestAnimationFrame === "function"
      ? (cb) => globalThis.requestAnimationFrame(cb)
      : null);
  const cancelRaf =
    drivers.cancelAnimationFrameFn ??
    (typeof globalThis.cancelAnimationFrame === "function"
      ? (id) => globalThis.cancelAnimationFrame(id)
      : null);

  let settled = false;
  let raf1 = 0;
  let raf2 = 0;

  const fire = () => {
    if (settled) return;
    settled = true;
    clearTimer(timer);
    if (raf1 && cancelRaf) cancelRaf(raf1);
    if (raf2 && cancelRaf) cancelRaf(raf2);
    onTrigger();
  };

  const timer = setTimer(fire, delayMs);
  if (raf) {
    raf1 = raf(() => {
      if (settled) return;
      raf2 = raf(fire);
    });
  }

  return () => {
    settled = true;
    clearTimer(timer);
    if (raf1 && cancelRaf) cancelRaf(raf1);
    if (raf2 && cancelRaf) cancelRaf(raf2);
  };
}

export interface UseWindowRevealOptions {
  /** Whether the window has committed the state/frame required before first show. */
  ready: boolean;
  /** Optional monotonic backend open sequence for seq-gated windows (`ai-popup`, `clipboard`, `ibar`). */
  seq?: number | null;
  /**
   * Deduplication key for seq-less windows that re-reveal across opens (e.g. capture snapshot ID).
   * One-shot cold-reveal windows (`palette`, `menubar`, `pin-*`, `note-*`) may omit this.
   */
  triggerKey?: string | number | null;
  /** Fallback delay (ms) racing double-rAF because occluded macOS WKWebViews may pause rAF. */
  delayMs?: number;
  /** Optional callback invoked after `reveal_transparent_window` resolves (skipped if unmounted). */
  onRevealed?: (revealed: boolean) => void;
}

/**
 * Shared first-paint reveal hook for every transparent secondary window.
 * Races double-rAF against a short timer so hidden macOS WKWebViews never stall, then calls the
 * unified `reveal_transparent_window` command to order the native window front without black flash.
 */
export function useWindowReveal({
  ready,
  seq,
  triggerKey,
  delayMs = 32,
  onRevealed,
}: UseWindowRevealOptions): void {
  const mountedRef = useRef(true);
  const lastSeqRef = useRef(0);
  const lastTriggerKeyRef = useRef<string | number | null>(null);
  const onRevealedRef = useRef(onRevealed);
  onRevealedRef.current = onRevealed;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasSeq = typeof seq === "number" && seq > 0;
  const resolvedTriggerKey = hasSeq ? null : (triggerKey ?? DEFAULT_ONCE_KEY);

  useEffect(() => {
    if (!isTauri() || !ready) return;

    if (hasSeq) {
      if (lastSeqRef.current >= seq) return;
    } else if (lastTriggerKeyRef.current === resolvedTriggerKey) {
      return;
    }

    return scheduleWindowReveal(() => {
      if (hasSeq) {
        lastSeqRef.current = seq;
      } else {
        lastTriggerKeyRef.current = resolvedTriggerKey;
      }

      void api
        .revealTransparentWindow(hasSeq ? seq : null)
        .then((revealed) => {
          if (mountedRef.current) {
            onRevealedRef.current?.(revealed);
          }
        })
        .catch(() => {});
    }, delayMs);
  }, [delayMs, hasSeq, ready, resolvedTriggerKey, seq]);
}
