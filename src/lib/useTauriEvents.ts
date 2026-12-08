import { useEffect, useRef } from "react";
import { isTauri } from "@/lib/tauri";

export type TauriEventBinder = <T = unknown>(
  event: string,
  handler: (payload: T) => void,
) => Promise<void>;

/**
 * Safely registers one or more Tauri event listeners with full disposal guards
 * after dynamic import, at every `bind` entry, and immediately after `listen()`.
 */
export function registerTauriListeners(
  setup: (bind: TauriEventBinder) => Promise<void> | void,
): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  const unlisteners: Array<() => void> = [];

  const run = async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      if (disposed) return;

      const bind: TauriEventBinder = async <T = unknown>(
        event: string,
        handler: (payload: T) => void,
      ) => {
        if (disposed) return;
        const unlisten = await listen<T>(event, (e) => {
          if (!disposed) handler(e.payload);
        });
        if (disposed) {
          unlisten();
        } else {
          unlisteners.push(unlisten);
        }
      };

      await setup(bind);
    } catch {
      // Ignore event registration errors when native host tears down.
    }
  };

  void run();

  return () => {
    disposed = true;
    while (unlisteners.length > 0) {
      const fn = unlisteners.pop();
      try {
        fn?.();
      } catch {
        // ignore teardown unlisten errors
      }
    }
  };
}

/**
 * Subscribes to a single Tauri event using a ref-stabilized handler so listener
 * registration does not churn when callback identities change.
 */
export function useTauriEvent<T = unknown>(
  event: string,
  handler: (payload: T) => void,
  enabled = true,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;
    return registerTauriListeners(async (bind) => {
      await bind<T>(event, (payload) => handlerRef.current(payload));
    });
  }, [event, enabled]);
}
