import { describe, expect, it, vi } from "vitest";
import { scheduleWindowReveal } from "@/lib/useWindowReveal";

describe("scheduleWindowReveal", () => {
  it("triggers once on double-rAF and suppresses the fallback timer", () => {
    vi.useFakeTimers();
    try {
      const rafQueue = new Map<number, FrameRequestCallback>();
      let nextId = 1;
      const trigger = vi.fn();

      scheduleWindowReveal(trigger, 32, {
        requestAnimationFrameFn: (cb) => {
          const id = nextId++;
          rafQueue.set(id, cb);
          return id;
        },
        cancelAnimationFrameFn: (id) => {
          rafQueue.delete(id);
        },
      });

      expect(trigger).not.toHaveBeenCalled();

      // First animation frame queues the second frame, does not reveal yet.
      const first = [...rafQueue.entries()][0];
      expect(first).toBeDefined();
      rafQueue.delete(first[0]);
      first[1](16);
      expect(trigger).not.toHaveBeenCalled();

      // Second animation frame commits reveal once.
      const second = [...rafQueue.entries()][0];
      expect(second).toBeDefined();
      rafQueue.delete(second[0]);
      second[1](32);
      expect(trigger).toHaveBeenCalledTimes(1);

      // Advancing past fallback timer does not double-trigger.
      vi.advanceTimersByTime(100);
      expect(trigger).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to timer when occluded WKWebView pauses rAF and ignores late frames", () => {
    vi.useFakeTimers();
    try {
      const rafQueue = new Map<number, FrameRequestCallback>();
      let nextId = 1;
      const trigger = vi.fn();

      scheduleWindowReveal(trigger, 32, {
        requestAnimationFrameFn: (cb) => {
          const id = nextId++;
          rafQueue.set(id, cb);
          return id;
        },
        cancelAnimationFrameFn: (id) => {
          rafQueue.delete(id);
        },
      });

      vi.advanceTimersByTime(31);
      expect(trigger).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(rafQueue.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels both pending timer and rAFs cleanly on unmount/StrictMode cleanup", () => {
    vi.useFakeTimers();
    try {
      const rafQueue = new Map<number, FrameRequestCallback>();
      let nextId = 1;
      const trigger = vi.fn();

      const cancel = scheduleWindowReveal(trigger, 32, {
        requestAnimationFrameFn: (cb) => {
          const id = nextId++;
          rafQueue.set(id, cb);
          return id;
        },
        cancelAnimationFrameFn: (id) => {
          rafQueue.delete(id);
        },
      });

      cancel();
      expect(rafQueue.size).toBe(0);
      vi.advanceTimersByTime(100);
      expect(trigger).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
