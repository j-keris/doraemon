import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CloudUpload,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  NativeOnlyNotice,
  SearchInput,
  SegmentedControl,
  ToolShell,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import {
  MAX_VPN_FILE_BYTES,
  MAX_VPN_FILES,
  type VpnEditorFile,
  createVpnEditorFileFromBase64,
  createVpnEditorFileFromBytes,
  getVpnErrorMessage,
  getVpnTextByteLength,
  materializeVpnFilesForSave,
  mergeIncomingVpnList,
  mergeVpnEditorFiles,
  mergeVpnTraffic,
} from "@/lib/vpnUtils";
import { useAppStore } from "@/store/useAppStore";
import { VpnCard } from "@/tools/system/vpn/VpnCard";
import type { VpnConnection, VpnHelperStatus, VpnInput, VpnTrafficUpdate } from "@/types/tools";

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
  const [files, setFiles] = useState<VpnEditorFile[]>([]);
  const [loadingFilesCount, setLoadingFilesCount] = useState(0);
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
  const editorSessionRef = useRef(0);
  const uploadBatchSeqRef = useRef(0);
  const loadingFilesCountRef = useRef(0);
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

  const resetEditorSession = useCallback(() => {
    editorSessionRef.current += 1;
    uploadBatchSeqRef.current = 0;
    loadingFilesCountRef.current = 0;
    setLoadingFilesCount(0);
    return editorSessionRef.current;
  }, []);

  const openEditor = useCallback(
    async (p?: VpnConnection) => {
      const sessionId = resetEditorSession();
      const saved = p && native ? await api.vpnEdit(p.id) : null;
      if (!mountedRef.current || editorSessionRef.current !== sessionId) return;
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
      const nextFiles = (saved?.files || []).map(createVpnEditorFileFromBase64);
      filesRef.current = nextFiles;
      setFiles(nextFiles);
    },
    [native, resetEditorSession],
  );

  const handleToggleAutoConnect = useCallback(
    (p: VpnConnection, enabled: boolean) => {
      void run(async () => {
        await api.vpnSetAutoConnect(p.id, enabled);
        const autoConnectEnabledGlobally = useAppStore.getState().settings.autoConnectVpn;
        toast(
          enabled
            ? autoConnectEnabledGlobally
              ? `已开启「${p.name}」开机自启`
              : `已开启「${p.name}」开机自启（需在设置中开启「自动连接 VPN」后生效）`
            : `已关闭「${p.name}」开机自启`,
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
    resetEditorSession();
    setEditor(null);
    filesRef.current = [];
    setFiles([]);
    setError("");
  }, [resetEditorSession]);

  const handleUpdateFileText = useCallback((name: string, nextText: string) => {
    const next = filesRef.current.map((file) =>
      file.name === name && file.editable
        ? {
            ...file,
            draftText: nextText,
            byteLength:
              nextText === file.baseText
                ? file.baseByteLength
                : getVpnTextByteLength(nextText, file.format),
          }
        : file,
    );
    filesRef.current = next;
    setFiles(next);
  }, []);

  const handleRevertFile = useCallback((name: string) => {
    const next = filesRef.current.map((file) =>
      file.name === name && file.editable
        ? {
            ...file,
            draftText: file.baseText,
            byteLength: file.baseByteLength,
          }
        : file,
    );
    filesRef.current = next;
    setFiles(next);
  }, []);

  const handleRemoveFile = useCallback((name: string) => {
    const next = filesRef.current.filter((file) => file.name !== name);
    filesRef.current = next;
    setFiles(next);
  }, []);

  const handleSaveEditor = useCallback(() => {
    if (loadingFilesCountRef.current > 0) return;
    void run(async () => {
      const currentEditor = editorRef.current;
      if (!currentEditor || loadingFilesCountRef.current > 0) return;
      const sessionId = editorSessionRef.current;
      const materialized = materializeVpnFilesForSave(filesRef.current);
      if (!materialized.ok) {
        throw new Error(materialized.error);
      }
      await api.vpnSave({ ...currentEditor, files: materialized.files, routes: [] });
      if (!mountedRef.current || editorSessionRef.current !== sessionId) return;
      resetEditorSession();
      setEditor(null);
      filesRef.current = [];
      setFiles([]);
      toast("VPN 已安全保存", "success");
    });
  }, [resetEditorSession, run, toast]);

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
    if (!selected || !editorRef.current) return;
    const list = Array.from(selected);
    if (!list.length) return;
    const sessionId = editorSessionRef.current;
    const batchSeq = ++uploadBatchSeqRef.current;
    setError("");
    loadingFilesCountRef.current += 1;
    setLoadingFilesCount(loadingFilesCountRef.current);
    try {
      if (list.length > MAX_VPN_FILES || list.some((f) => f.size > MAX_VPN_FILE_BYTES)) {
        throw new Error("最多 20 个文件，单文件不超过 1 MB");
      }
      const next = await Promise.all(
        list.map(async (f) =>
          createVpnEditorFileFromBytes(f.name, new Uint8Array(await f.arrayBuffer()), batchSeq),
        ),
      );
      if (!mountedRef.current || editorSessionRef.current !== sessionId) return;
      const mergedResult = mergeVpnEditorFiles(filesRef.current, next);
      if (!mergedResult.ok) {
        throw new Error(mergedResult.error);
      }
      filesRef.current = mergedResult.files;
      setFiles(mergedResult.files);
      setEditor((prev) => {
        if (!prev) return null;
        if (!prev.name) {
          const ovpn = next.find((f) => /\.ovpn$/i.test(f.name));
          if (ovpn) return { ...prev, name: ovpn.name.replace(/\.ovpn$/i, "") };
        }
        return prev;
      });
    } catch (e) {
      if (mountedRef.current && editorSessionRef.current === sessionId) {
        setError(getVpnErrorMessage(e));
      }
    } finally {
      if (mountedRef.current && editorSessionRef.current === sessionId) {
        loadingFilesCountRef.current = Math.max(0, loadingFilesCountRef.current - 1);
        setLoadingFilesCount(loadingFilesCountRef.current);
      }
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
    <ToolShell
      title="VPN 网络"
      description="独立隧道 · 内网分流 · Management Interface 实时流量"
      fullHeight
      badge={
        connectedCount > 0 || (helper?.installed && !helper.outdated) ? (
          <div className="flex items-center gap-1.5">
            {connectedCount > 0 && (
              <Badge tone="green" className="gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                <span>{connectedCount} 隧道活跃</span>
              </Badge>
            )}
            {helper?.installed && !helper.outdated && (
              <Badge tone="neutral" className="gap-1.5">
                <span>VPN 服务已安装</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void helperAction("uninstall")}
                  className="cursor-pointer text-[var(--accent-text)] underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-45"
                >
                  卸载
                </button>
              </Badge>
            )}
          </div>
        ) : undefined
      }
      actions={
        <>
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
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3.5 select-text">
        {!native && (
          <div className="shrink-0 [&>div]:mb-0">
            <NativeOnlyNotice message="本机 VPN 隧道依赖 macOS OpenVPN 与特权守护服务，请在桌面端使用。" />
          </div>
        )}

        {native && !isMac && (
          <AlertBanner tone="warning" className="shrink-0">
            当前本机 OpenVPN 连接与免密守护服务仅支持 macOS；你仍可导入并管理加密配置。
          </AlertBanner>
        )}

        {/* Privileged helper install / upgrade banner */}
        {native && isMac && helper && (!helper.installed || helper.outdated) && (
          <AlertBanner
            tone={helper.outdated ? "warning" : "info"}
            className="shrink-0"
            title={helper.outdated ? "VPN 服务版本已过期" : "每次连接都需要输入管理员密码？"}
            action={
              <Button
                size="xs"
                variant="primary"
                disabled={busy}
                onClick={() => void helperAction("install")}
              >
                {helper.outdated ? "重新安装" : "安装 VPN 服务"}
              </Button>
            }
          >
            {helper.outdated
              ? "重新安装以更新 VPN 服务（需输入一次管理员密码，会先断开全部 VPN）。"
              : "安装 VPN 服务后只需授权一次，之后连接、重连都不再弹出密码框。服务以 root 运行，仅接受当前用户的连接，并会校验每份配置。"}
          </AlertBanner>
        )}

        {/* Global Error Banner (hidden while editor modal shows inline error) */}
        {error && !editor && (
          <AlertBanner tone="error" className="shrink-0" onDismiss={() => setError("")}>
            <span className="break-all whitespace-pre-wrap">{error}</span>
          </AlertBanner>
        )}

        {/* Toolbar: Search and Filter */}
        {items.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
            <SegmentedControl<StatusFilter>
              size="sm"
              ariaLabel="按连接状态筛选 VPN"
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { value: "all", label: `全部 (${items.length})` },
                { value: "active", label: `已连接 (${connectedCount})` },
                { value: "inactive", label: `未在线 (${items.length - connectedCount})` },
              ]}
            />

            <div className="flex items-center gap-2">
              <SearchInput
                value={searchKeyword}
                onChange={setSearchKeyword}
                placeholder="过滤 VPN 名称或分流路由..."
                size="sm"
                className="w-[240px]"
              />
              <Button
                size="sm"
                variant="secondary"
                title="刷新 VPN 状态"
                aria-label="刷新 VPN 状态"
                disabled={!native}
                onClick={() => void refresh()}
                className="w-8 px-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
              </Button>
            </div>
          </div>
        )}

        {/* Scrollable Full-Height Content Area */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Empty State */}
          {!items.length && (
            <div className="flex h-full min-h-[260px] flex-col">
              <EmptyState
                icon={<ShieldCheck className="h-5 w-5" />}
                title="暂无已配置的 VPN 隧道"
                description="导入完整 .ovpn，支持同时选择引用的 PEM 证书文件。配置文件及访问凭据将通过本机 AES-256-GCM 独立密钥文件安全加密保存。"
                className="flex-1 justify-center"
                action={
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!native || busy}
                    onClick={() => void run(() => openEditor())}
                  >
                    <CloudUpload className="h-3.5 w-3.5" />
                    <span>立即导入 VPN 配置</span>
                  </Button>
                }
              />
            </div>
          )}

          {/* VPN Cards Grid */}
          {filteredItems.length > 0 && (
            <div className="grid grid-cols-1 gap-4 pb-1 md:grid-cols-2">
              {filteredItems.map((p) => (
                <VpnCard
                  key={p.id}
                  connection={p}
                  busy={busy}
                  isDark={isDark}
                  globalAutoConnect={globalAutoConnect}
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
            <div className="flex h-full min-h-[220px] flex-col">
              <EmptyState
                compact
                icon={<Search className="h-5 w-5" />}
                title="未找到符合当前筛选条件的 VPN 连接"
                description="尝试调整筛选条件或清空搜索关键字"
                className="flex-1 justify-center"
              />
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
            loadingFiles={loadingFilesCount > 0}
            error={error}
            open={Boolean(editor)}
            onClose={handleCloseEditor}
            onSave={handleSaveEditor}
            onLoadFiles={loadFiles}
            onUpdateFileText={handleUpdateFileText}
            onRevertFile={handleRevertFile}
            onRemoveFile={handleRemoveFile}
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
    </ToolShell>
  );
}
