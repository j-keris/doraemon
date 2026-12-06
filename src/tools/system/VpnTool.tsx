import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CloudUpload,
  Info,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { Button, NativeOnlyNotice } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import {
  MAX_VPN_FILE_BYTES,
  MAX_VPN_FILES,
  encodeBytesBase64,
  getVpnErrorMessage,
  mergeIncomingVpnList,
  mergeVpnTraffic,
} from "@/lib/vpnUtils";
import { useAppStore } from "@/store/useAppStore";
import { VpnCard } from "@/tools/system/vpn/VpnCard";
import type { VpnConnection, VpnFile, VpnHelperStatus, VpnInput, VpnTrafficUpdate } from "@/types/tools";

const VpnEditorModal = lazy(() =>
  import("@/tools/system/vpn/VpnEditorModal").then((m) => ({ default: m.VpnEditorModal })),
);
const VpnLogsModal = lazy(() =>
  import("@/tools/system/vpn/VpnLogsModal").then((m) => ({ default: m.VpnLogsModal })),
);

type StatusFilter = "all" | "active" | "inactive";

export default function VpnTool() {
  const isDark = useAppStore((s) => s.resolvedTheme === "dark");
  const globalAutoConnect = useAppStore((s) => s.settings.autoConnectVpn);
  const platformOs = useAppStore((s) => s.platformInfo?.os);
  const toast = useAppStore((s) => s.toast);

  const isMac = platformOs
    ? platformOs === "macos"
    : typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
  const native = isTauri();

  const [items, setItems] = useState<VpnConnection[]>([]);
  const [editor, setEditor] = useState<VpnInput | null>(null);
  const [files, setFiles] = useState<VpnFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [logId, setLogId] = useState<string>();
  const [searchKeyword, setSearchKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [helper, setHelper] = useState<VpnHelperStatus | null>(null);
  const [editorMounted, setEditorMounted] = useState(false);
  const [logsMounted, setLogsMounted] = useState(false);

  const mountedRef = useRef(true);
  const itemsRef = useRef(items);
  const snapshotRevision = useRef(0);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const filesRef = useRef(files);
  filesRef.current = files;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (editor && !editorMounted) setEditorMounted(true);
  }, [editor, editorMounted]);

  useEffect(() => {
    if (logId && !logsMounted) setLogsMounted(true);
  }, [logId, logsMounted]);

  useEffect(() => {
    if (!native || !isMac) {
      setHelper(null);
      return;
    }
    let active = true;
    api
      .vpnHelper("status")
      .then((st) => {
        if (active) setHelper(st);
      })
      .catch(() => {
        if (active) setHelper(null);
      });
    return () => {
      active = false;
    };
  }, [native, isMac]);

  const replaceItems = useCallback((next: VpnConnection[]) => {
    if (next === itemsRef.current) return;
    itemsRef.current = next;
    setItems(next);
  }, []);

  const refresh = useCallback(async (isCurrent = () => mountedRef.current) => {
    if (!native) return;
    const revision = ++snapshotRevision.current;
    try {
      const list = await api.vpnList({ includeLogs: false });
      if (isCurrent() && revision === snapshotRevision.current) {
        replaceItems(mergeIncomingVpnList(itemsRef.current, list));
      }
    } catch (e) {
      if (isCurrent() && revision === snapshotRevision.current) setError(getVpnErrorMessage(e));
    }
  }, [native, replaceItems]);

  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let pending = false;
    let refreshQueued = false;
    const unlisteners: (() => void)[] = [];

    const fetchList = async () => {
      if (disposed) return;
      if (pending) {
        refreshQueued = true;
        return;
      }
      pending = true;
      try {
        await refresh(() => !disposed);
      } finally {
        pending = false;
        if (refreshQueued) {
          refreshQueued = false;
          void fetchList();
        }
      }
    };

    const register = (unlisten: () => void) => {
      if (disposed) unlisten();
      else unlisteners.push(unlisten);
    };

    const bind = async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        if (disposed) return;
        await Promise.all([
          listen<VpnConnection[]>("doraemon://vpn-state-changed", ({ payload }) => {
            if (!disposed && Array.isArray(payload)) {
              snapshotRevision.current += 1;
              replaceItems(mergeIncomingVpnList(itemsRef.current, payload));
            }
          }).then(register),
          listen<VpnTrafficUpdate[]>("doraemon://vpn-traffic", ({ payload }) => {
            if (disposed || !Array.isArray(payload)) return;
            const { items: next, needsSnapshot } = mergeVpnTraffic(itemsRef.current, payload);
            replaceItems(next);
            if (needsSnapshot) void fetchList();
          }).then(register),
        ]);
      } catch (e) {
        if (!disposed) setError(getVpnErrorMessage(e));
      }
      void fetchList();
    };
    void bind();

    const handleVisibility = () => {
      if (!document.hidden) void fetchList();
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [native, refresh, replaceItems]);

  const run = useCallback(
    async (task: () => Promise<unknown>) => {
      setBusy(true);
      setError("");
      try {
        const result = await task();
        if (mountedRef.current && Array.isArray(result) && result.length > 0) {
          setError(result.join("\n"));
        }
        await refresh();
      } catch (e) {
        if (mountedRef.current) setError(getVpnErrorMessage(e));
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [refresh],
  );

  const helperAction = useCallback(
    (action: "install" | "uninstall") =>
      run(async () => {
        if (
          itemsRef.current.some(
            ({ status }) => status !== "disconnected" && status !== "error",
          )
        ) {
          toast("将先断开全部 VPN", "info");
        }
        const nextHelper = await api.vpnHelper(action);
        if (mountedRef.current) setHelper(nextHelper);
        toast(
          action === "install" ? "VPN 服务已安装，之后连接无需再输入密码" : "VPN 服务已卸载",
          "success",
        );
      }),
    [run, toast],
  );

  const openEditor = useCallback(
    async (p?: VpnConnection) => {
      const saved = p && native ? await api.vpnEdit(p.id) : null;
      if (!mountedRef.current) return;
      setError("");
      setEditor(
        p
          ? {
              id: p.id,
              name: p.name,
              routes: p.routes,
              autoReconnect: p.autoReconnect,
              autoConnect: p.autoConnect !== false,
              username: saved?.username ?? "",
              password: "",
            }
          : {
              name: "",
              routes: [],
              autoReconnect: true,
              autoConnect: true,
              username: "",
              password: "",
            },
      );
      setFiles(saved?.files || []);
    },
    [native],
  );

  const handleToggleAutoConnect = useCallback(
    (p: VpnConnection, enabled: boolean) => {
      void run(async () => {
        await api.vpnSetAutoConnect(p.id, enabled);
        toast(
          enabled ? `已开启「${p.name}」跟随自启` : `已将「${p.name}」设为不跟随自启`,
          "success",
        );
      });
    },
    [run, toast],
  );

  const handleToggleCard = useCallback(
    (p: VpnConnection) => {
      const active = !["disconnected", "error"].includes(p.status);
      void run(() => api.vpnAction(active ? "disconnect" : "connect", p.id));
    },
    [run],
  );

  const handleReconnectCard = useCallback(
    (p: VpnConnection) => {
      void run(() => api.vpnAction("reconnect", p.id));
    },
    [run],
  );

  const handleShowLogs = useCallback((p: VpnConnection) => {
    setLogId(p.id);
  }, []);

  const handleCloseLogs = useCallback(() => {
    setLogId(undefined);
  }, []);

  const handleCloseEditor = useCallback(() => {
    setEditor(null);
    setFiles([]);
    setError("");
  }, []);

  const handleSaveEditor = useCallback(() => {
    void run(async () => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;
      await api.vpnSave({ ...currentEditor, files: filesRef.current, routes: [] });
      if (!mountedRef.current) return;
      setEditor(null);
      setFiles([]);
      toast("VPN 已安全保存", "success");
    });
  }, [run, toast]);

  const handleEditCard = useCallback(
    (p: VpnConnection) => {
      void run(() => openEditor(p));
    },
    [openEditor, run],
  );

  const handleDeleteCard = useCallback(
    (p: VpnConnection) => {
      void run(async () => {
        await api.vpnDelete(p.id);
        toast(`已删除「${p.name}」`, "success");
      });
    },
    [run, toast],
  );

  const loadFiles = useCallback(async (selected: FileList | File[] | null) => {
    if (!selected) return;
    setError("");
    try {
      const list = Array.from(selected);
      if (!list.length) return;
      if (list.length > MAX_VPN_FILES || list.some((f) => f.size > MAX_VPN_FILE_BYTES)) {
        throw new Error("最多 20 个文件，单文件不超过 1 MB");
      }
      const next = await Promise.all(
        list.map(async (f) => ({
          name: f.name,
          content: encodeBytesBase64(new Uint8Array(await f.arrayBuffer())),
        })),
      );
      if (!mountedRef.current) return;
      setFiles((previous) => [
        ...previous.filter((p) => !next.some((n) => n.name === p.name)),
        ...next,
      ]);
      setEditor((prev) => {
        if (!prev) return null;
        if (!prev.name) {
          const ovpn = next.find((f) => /\.ovpn$/i.test(f.name));
          if (ovpn) return { ...prev, name: ovpn.name.replace(/\.ovpn$/i, "") };
        }
        return prev;
      });
    } catch (e) {
      if (mountedRef.current) setError(getVpnErrorMessage(e));
    }
  }, []);

  const connectedCount = useMemo(
    () => items.filter((p) => p.status === "connected").length,
    [items],
  );

  const filteredItems = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase();
    return items.filter((p) => {
      const connected = p.status === "connected";
      if (statusFilter === "active" && !connected) return false;
      if (statusFilter === "inactive" && connected) return false;
      if (kw) {
        const matchesName = p.name.toLowerCase().includes(kw);
        const matchesRoutes = [...p.routes, ...p.discoveredRoutes].some((r) =>
          r.toLowerCase().includes(kw),
        );
        const matchesStatus = p.status.toLowerCase().includes(kw);
        if (!matchesName && !matchesRoutes && !matchesStatus) return false;
      }
      return true;
    });
  }, [items, searchKeyword, statusFilter]);

  const activeLogVpn = useMemo(() => items.find((p) => p.id === logId), [items, logId]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-app)]">
      {/* Header Bar */}
      <div
        data-tauri-drag-region
        className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-[var(--border-color)] bg-[var(--bg-app)] px-6 py-3"
      >
        <div className="min-w-0 select-none" data-tauri-drag-region>
          <div className="flex items-center gap-2.5" data-tauri-drag-region>
            <h1
              data-tauri-drag-region
              className="m-0 truncate text-[16px] font-medium tracking-[-0.015em] text-[var(--text-primary)]"
            >
              VPN 网络
            </h1>
            {connectedCount > 0 && (
              <span className="cindy-status-neutral inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium">
                <span className="cindy-dot-neutral h-1.5 w-1.5 rounded-full" />
                <span>{connectedCount} 隧道活跃</span>
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate text-[12px] text-[var(--text-muted)]" data-tauri-drag-region>
            独立隧道 · 内网分流 · Management Interface 实时流量
            {helper?.installed && !helper.outdated && (
              <>
                {" · VPN 服务已安装 "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void helperAction("uninstall")}
                  className="cursor-pointer text-[#417CDD] underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-45"
                >
                  卸载
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={!native || busy || !items.length}
            onClick={() => void run(() => api.vpnAction("connectAll"))}
          >
            连接全部
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!native || busy || !items.length}
            onClick={() => void run(() => api.vpnAction("disconnectAll"))}
          >
            断开全部
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!native || busy}
            onClick={() => void run(() => openEditor())}
          >
            <CloudUpload className="h-3.5 w-3.5" />
            <span>导入 VPN</span>
          </Button>
        </div>
      </div>

      {/* Main Content */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 select-text">
        <div className="mx-auto flex w-full max-w-[1540px] flex-col gap-4">
          <NativeOnlyNotice message="本机 VPN 隧道依赖 macOS OpenVPN 与特权守护服务，请在桌面端使用。" />

          {native && !isMac && (
            <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-[12px] text-amber-800 dark:text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>当前本机 OpenVPN 连接与免密守护服务仅支持 macOS；你仍可导入并管理加密配置。</span>
            </div>
          )}

          {/* Privileged helper install / upgrade banner */}
          {native && isMac && helper && (!helper.installed || helper.outdated) && (
            <div
              className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
                helper.outdated
                  ? "border-amber-500/28 bg-amber-500/10 text-amber-900 dark:text-amber-100"
                  : "border-[#417CDD]/22 bg-[#417CDD]/8 text-[var(--text-primary)] dark:border-[#417CDD]/30 dark:bg-[#417CDD]/12"
              }`}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {helper.outdated ? (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                ) : (
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#417CDD]" />
                )}
                <div className="min-w-0">
                  <div className="text-[13px] font-medium">
                    {helper.outdated ? "VPN 服务版本已过期" : "每次连接都需要输入管理员密码？"}
                  </div>
                  <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                    {helper.outdated
                      ? "重新安装以更新 VPN 服务（需输入一次管理员密码，会先断开全部 VPN）。"
                      : "安装 VPN 服务后只需授权一次，之后连接、重连都不再弹出密码框。服务以 root 运行，仅接受当前用户的连接，并会校验每份配置。"}
                  </div>
                </div>
              </div>
              <Button
                size="xs"
                variant="primary"
                disabled={busy}
                onClick={() => void helperAction("install")}
                className="h-[30px] shrink-0 px-3.5 text-[12px]"
              >
                {helper.outdated ? "重新安装" : "安装 VPN 服务"}
              </Button>
            </div>
          )}

          {/* Global Error Banner (hidden while editor modal shows inline error) */}
          {error && !editor && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/25 bg-rose-500/8 px-4 py-3 text-[12.5px] text-rose-700 dark:bg-rose-500/12 dark:text-rose-300">
              <div className="flex min-w-0 items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="break-all whitespace-pre-wrap">{error}</span>
              </div>
              <button
                type="button"
                aria-label="关闭错误提示"
                onClick={() => setError("")}
                className="shrink-0 cursor-pointer opacity-60 transition hover:opacity-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* Toolbar: Search and Filter */}
          {items.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
              <div className="flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-black/[0.03] p-1 text-[12px] font-medium dark:bg-white/[0.03]">
                {(
                  [
                    { key: "all", label: `全部 (${items.length})` },
                    { key: "active", label: `已连接 (${connectedCount})` },
                    { key: "inactive", label: `未在线 (${items.length - connectedCount})` },
                  ] as const
                ).map(({ key, label }) => {
                  const active = statusFilter === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setStatusFilter(key)}
                      className={`cursor-pointer rounded-full px-3.5 py-1 text-[12px] font-medium transition-colors ${
                        active
                          ? "bg-[#FDFDF8] text-black/88 shadow-2xs dark:bg-white/[0.12] dark:text-white/95 dark:shadow-none"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={searchKeyword}
                    onChange={(e) => setSearchKeyword(e.target.value)}
                    placeholder="过滤 VPN 名称或分流路由..."
                    className="h-8 w-[240px] border border-[var(--border-color)] bg-black/[0.03] pr-7 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] dark:bg-white/[0.04]"
                  />
                  {searchKeyword && (
                    <button
                      type="button"
                      aria-label="清空过滤词"
                      onClick={() => setSearchKeyword("")}
                      className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  title="刷新 VPN 状态"
                  aria-label="刷新 VPN 状态"
                  disabled={!native}
                  onClick={() => void refresh()}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-color)] bg-black/[0.03] text-[var(--text-secondary)] transition hover:border-[var(--cindy-border-strong)] hover:bg-black/[0.06] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white/[0.04] dark:hover:bg-white/[0.08]"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
                </button>
              </div>
            </div>
          )}

          {/* Empty State */}
          {!items.length && (
            <div className="cindy-settings-card my-4 flex flex-col items-center justify-center rounded-2xl border p-12 text-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] text-[var(--text-secondary)]">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <h3 className="m-0 mb-1.5 text-[15px] font-medium text-[var(--text-primary)]">
                暂无已配置的 VPN 隧道
              </h3>
              <p className="mb-5 max-w-[440px] text-[12px] leading-relaxed text-[var(--text-muted)]">
                导入完整 .ovpn，支持同时选择引用的 PEM 证书文件。配置文件及访问凭据将通过本机 AES-256-GCM 独立密钥文件安全加密保存。
              </p>
              <Button
                size="md"
                variant="primary"
                disabled={!native || busy}
                onClick={() => void run(() => openEditor())}
              >
                <CloudUpload className="h-4 w-4" />
                <span>立即导入 VPN 配置</span>
              </Button>
            </div>
          )}

          {/* VPN Cards Grid */}
          {filteredItems.length > 0 && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {filteredItems.map((p) => (
                <VpnCard
                  key={p.id}
                  connection={p}
                  busy={busy}
                  isDark={isDark}
                  showAutoConnectToggle={globalAutoConnect}
                  onToggle={handleToggleCard}
                  onReconnect={handleReconnectCard}
                  onShowLogs={handleShowLogs}
                  onEdit={handleEditCard}
                  onDelete={handleDeleteCard}
                  onToggleAutoConnect={handleToggleAutoConnect}
                />
              ))}
            </div>
          )}

          {/* Filtered empty */}
          {items.length > 0 && filteredItems.length === 0 && (
            <div className="flex flex-col items-center justify-center py-12 text-center text-[var(--text-muted)]">
              <Search className="mb-2 h-7 w-7 opacity-45" />
              <p className="m-0 text-[13px]">未找到符合当前筛选条件的 VPN 连接</p>
            </div>
          )}
        </div>
      </div>

      {/* Editor Modal */}
      {editorMounted && (
        <Suspense fallback={null}>
          <VpnEditorModal
            editor={editor}
            files={files}
            busy={busy}
            error={error}
            open={Boolean(editor)}
            onClose={handleCloseEditor}
            onSave={handleSaveEditor}
            onLoadFiles={loadFiles}
            setFiles={setFiles}
            setEditor={setEditor}
          />
        </Suspense>
      )}

      {/* Logs Modal */}
      {logsMounted && (
        <Suspense fallback={null}>
          <VpnLogsModal vpn={activeLogVpn} open={Boolean(logId)} onClose={handleCloseLogs} />
        </Suspense>
      )}
    </div>
  );
}
