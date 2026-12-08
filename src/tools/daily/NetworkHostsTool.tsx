import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  FileCode2,
  Globe,
  Loader2,
  Network,
  Plus,
  Radio,
  RefreshCw,
  Save,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  Modal,
  NativeOnlyNotice,
  SearchInput,
  SectionCard,
  SegmentedControl,
  Toggle,
  ToolShell,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { HostsPayload, HostsProfile, NetworkInfo, PortInfo } from "@/types/tools";

type ActiveTab = "ports" | "hosts" | "network";
type HostsView = "profile" | "system" | "merged";

const MANAGED_START = "# >>> Doraemon Hosts Profiles START >>>";
const MANAGED_END = "# <<< Doraemon Hosts Profiles END <<<";

function stripManagedBlock(systemContent: string): string {
  const startIdx = systemContent.indexOf(MANAGED_START);
  const endIdx = systemContent.indexOf(MANAGED_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return systemContent.trimEnd();
  }
  const before = systemContent.slice(0, startIdx).trimEnd();
  const after = systemContent.slice(endIdx + MANAGED_END.length).trimStart();
  return [before, after].filter(Boolean).join("\n\n");
}

function buildMergedHosts(baseSystemContent: string, profiles: HostsProfile[]): string {
  const cleanBase = stripManagedBlock(baseSystemContent);
  const enabled = profiles.filter((p) => p.enabled && p.content.trim().length > 0);
  if (enabled.length === 0) {
    return `${cleanBase}\n`;
  }
  const blocks = enabled
    .map((p) => `# [Profile] ${p.name}\n${p.content.trim()}`)
    .join("\n\n");
  return `${cleanBase}\n\n${MANAGED_START}\n${blocks}\n${MANAGED_END}\n`;
}

export default function NetworkHostsTool() {
  const toast = useAppStore((s) => s.toast);
  const [tab, setTab] = useState<ActiveTab>("ports");

  // Ports state
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [portsLoading, setPortsLoading] = useState(false);
  const [portQuery, setPortQuery] = useState("");
  const [killTarget, setKillTarget] = useState<PortInfo | null>(null);
  const [killForce, setKillForce] = useState(false);
  const [killing, setKilling] = useState(false);

  // Hosts state
  const [hostsPath, setHostsPath] = useState("/etc/hosts");
  const [systemHosts, setSystemHosts] = useState("");
  const [systemEditable, setSystemEditable] = useState(false);
  const [profiles, setProfiles] = useState<HostsProfile[]>([]);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [profileNameDraft, setProfileNameDraft] = useState("");
  const [profileContentDraft, setProfileContentDraft] = useState("");
  const [profileEnabledDraft, setProfileEnabledDraft] = useState(true);
  const [hostsView, setHostsView] = useState<HostsView>("profile");
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [applyingHosts, setApplyingHosts] = useState(false);
  const [confirmDeleteProfileId, setConfirmDeleteProfileId] = useState<string | null>(null);
  const selectedProfileIdRef = useRef(selectedProfileId);
  selectedProfileIdRef.current = selectedProfileId;
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;

  // Network info state
  const [netInfo, setNetInfo] = useState<NetworkInfo | null>(null);
  const [netLoading, setNetLoading] = useState(false);
  const [publicIpLoading, setPublicIpLoading] = useState(false);

  const mountedRef = useRef(true);
  const portsSeqRef = useRef(0);
  const hostsSeqRef = useRef(0);
  const netSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPorts = useCallback(async () => {
    if (!isTauri()) return;
    const seq = ++portsSeqRef.current;
    setPortsLoading(true);
    try {
      const list = await api.listListeningPorts();
      if (!mountedRef.current || seq !== portsSeqRef.current) return;
      setPorts(list);
    } catch (e) {
      if (!mountedRef.current || seq !== portsSeqRef.current) return;
      toast(`获取监听端口失败: ${String(e)}`, "error");
    } finally {
      if (mountedRef.current && seq === portsSeqRef.current) {
        setPortsLoading(false);
      }
    }
  }, [toast]);

  const loadHosts = useCallback(async () => {
    if (!isTauri()) return;
    const seq = ++hostsSeqRef.current;
    setHostsLoading(true);
    try {
      const payload: HostsPayload = await api.readSystemHosts();
      if (!mountedRef.current || seq !== hostsSeqRef.current) return;
      setHostsPath(payload.hostsPath || "/etc/hosts");
      setSystemHosts(payload.systemContent);
      setProfiles(payload.profiles);
      const match =
        payload.profiles.find((p) => p.id === selectedProfileIdRef.current) ??
        payload.profiles[0] ??
        null;
      setSelectedProfileId(match?.id ?? null);
      if (match) {
        setProfileNameDraft(match.name);
        setProfileContentDraft(match.content);
        setProfileEnabledDraft(match.enabled);
      }
    } catch (e) {
      if (!mountedRef.current || seq !== hostsSeqRef.current) return;
      toast(`读取 Hosts 失败: ${String(e)}`, "error");
    } finally {
      if (mountedRef.current && seq === hostsSeqRef.current) {
        setHostsLoading(false);
      }
    }
  }, [toast]);

  const loadNetwork = useCallback(
    async (fetchPublicIp = false) => {
      if (!isTauri()) return;
      const seq = ++netSeqRef.current;
      if (fetchPublicIp) setPublicIpLoading(true);
      else setNetLoading(true);
      try {
        const info = await api.getNetworkInfo(fetchPublicIp);
        if (!mountedRef.current || seq !== netSeqRef.current) return;
        setNetInfo(info);
        if (fetchPublicIp) {
          toast(info.publicIp ? `公网 IP: ${info.publicIp}` : "未能获取公网 IP", "info");
        }
      } catch (e) {
        if (!mountedRef.current || seq !== netSeqRef.current) return;
        toast(`获取网络信息失败: ${String(e)}`, "error");
      } finally {
        if (mountedRef.current && seq === netSeqRef.current) {
          setNetLoading(false);
          setPublicIpLoading(false);
        }
      }
    },
    [toast],
  );

  useEffect(() => {
    if (!isTauri()) return;
    if (tab === "ports" && ports.length === 0) void loadPorts();
    if (tab === "hosts" && !systemHosts && profiles.length === 0) void loadHosts();
    if (tab === "network" && !netInfo) void loadNetwork(false);
  }, [tab, ports.length, systemHosts, profiles.length, netInfo, loadPorts, loadHosts, loadNetwork]);

  const filteredPorts = useMemo(() => {
    const q = portQuery.trim().toLowerCase();
    if (!q) return ports;
    return ports.filter(
      (p) =>
        String(p.port).includes(q) ||
        String(p.pid).includes(q) ||
        p.processName.toLowerCase().includes(q) ||
        p.address.toLowerCase().includes(q) ||
        p.protocol.toLowerCase().includes(q) ||
        p.user.toLowerCase().includes(q),
    );
  }, [ports, portQuery]);

  const handleConfirmKill = async () => {
    if (!killTarget) return;
    setKilling(true);
    try {
      await api.killProcessByPid(killTarget.pid, killForce);
      toast(
        `已${killForce ? "强制 " : ""}终止进程 ${killTarget.processName} (PID ${killTarget.pid})`,
        "success",
      );
      setKillTarget(null);
      setKillForce(false);
      void loadPorts();
    } catch (e) {
      toast(`终止进程失败: ${String(e)}`, "error");
    } finally {
      setKilling(false);
    }
  };

  const selectProfile = (profile: HostsProfile) => {
    setSelectedProfileId(profile.id);
    setProfileNameDraft(profile.name);
    setProfileContentDraft(profile.content);
    setProfileEnabledDraft(profile.enabled);
    setHostsView("profile");
    setConfirmDeleteProfileId(null);
  };

  const handleCreateProfile = async () => {
    const baseName = `新方案 ${profiles.length + 1}`;
    const defaultContent = "# 示例映射\n# 127.0.0.1 dev.local\n";
    if (!isTauri()) {
      const mock: HostsProfile = {
        id: `local-${Date.now()}`,
        name: baseName,
        content: defaultContent,
        enabled: true,
        updatedAt: Date.now(),
      };
      setProfiles((prev) => [...prev, mock]);
      selectProfile(mock);
      return;
    }
    try {
      const created = await api.saveHostsProfile({
        id: null,
        name: baseName,
        content: defaultContent,
        enabled: true,
      });
      setProfiles((prev) => [...prev, created]);
      selectProfile(created);
      toast("已新建 Hosts 方案", "success");
    } catch (e) {
      toast(`创建方案失败: ${String(e)}`, "error");
    }
  };

  const handleSaveProfile = async () => {
    if (!selectedProfileId) return;
    const name = profileNameDraft.trim() || "未命名方案";
    if (!isTauri()) {
      setProfiles((prev) =>
        prev.map((p) =>
          p.id === selectedProfileId
            ? { ...p, name, content: profileContentDraft, enabled: profileEnabledDraft, updatedAt: Date.now() }
            : p,
        ),
      );
      toast("已在预览模式暂存方案", "info");
      return;
    }
    try {
      const saved = await api.saveHostsProfile({
        id: selectedProfileId,
        name,
        content: profileContentDraft,
        enabled: profileEnabledDraft,
      });
      setProfiles((prev) => prev.map((p) => (p.id === saved.id ? saved : p)));
      toast("方案已保存到本地数据库", "success");
    } catch (e) {
      toast(`保存方案失败: ${String(e)}`, "error");
    }
  };

  const handleToggleProfileEnabled = async (profile: HostsProfile) => {
    const nextEnabled = !profile.enabled;
    if (selectedProfileId === profile.id) {
      setProfileEnabledDraft(nextEnabled);
    }
    if (!isTauri()) {
      setProfiles((prev) =>
        prev.map((p) => (p.id === profile.id ? { ...p, enabled: nextEnabled } : p)),
      );
      return;
    }
    try {
      const saved = await api.saveHostsProfile({
        id: profile.id,
        name: selectedProfileId === profile.id ? profileNameDraft.trim() || profile.name : profile.name,
        content: selectedProfileId === profile.id ? profileContentDraft : profile.content,
        enabled: nextEnabled,
      });
      setProfiles((prev) => prev.map((p) => (p.id === saved.id ? saved : p)));
    } catch (e) {
      toast(`切换方案状态失败: ${String(e)}`, "error");
    }
  };

  const handleDeleteProfile = async (id: string) => {
    try {
      if (isTauri()) {
        await api.deleteHostsProfile(id);
      }
      const next = profilesRef.current.filter((p) => p.id !== id);
      profilesRef.current = next;
      setProfiles(next);
      if (selectedProfileIdRef.current === id) {
        const fallback = next[0] ?? null;
        setSelectedProfileId(fallback?.id ?? null);
        setProfileNameDraft(fallback?.name ?? "");
        setProfileContentDraft(fallback?.content ?? "");
        setProfileEnabledDraft(fallback?.enabled ?? true);
      }
      setConfirmDeleteProfileId(null);
      toast("已删除方案", "success");
    } catch (e) {
      toast(`删除方案失败: ${String(e)}`, "error");
    }
  };

  const needsMergedHosts = hostsView === "merged" || confirmApplyOpen;

  // Use live draft for selected profile only when merged preview or apply confirm modal is active
  const effectiveProfiles = useMemo(() => {
    if (!needsMergedHosts) return profiles;
    return profiles.map((p) =>
      p.id === selectedProfileId
        ? { ...p, name: profileNameDraft || p.name, content: profileContentDraft, enabled: profileEnabledDraft }
        : p,
    );
  }, [
    needsMergedHosts,
    profiles,
    selectedProfileId,
    profileNameDraft,
    profileContentDraft,
    profileEnabledDraft,
  ]);

  const mergedHosts = useMemo(() => {
    if (!needsMergedHosts) return "";
    return buildMergedHosts(systemHosts || "127.0.0.1 localhost\n::1 localhost", effectiveProfiles);
  }, [needsMergedHosts, systemHosts, effectiveProfiles]);

  const handleApplyHosts = async () => {
    if (!isTauri()) {
      toast("写入系统 Hosts 需在桌面端执行", "info");
      setConfirmApplyOpen(false);
      return;
    }
    setApplyingHosts(true);
    try {
      const msg = await api.applySystemHosts(mergedHosts);
      toast(msg || "已成功应用到系统 Hosts", "success");
      setConfirmApplyOpen(false);
      await loadHosts();
    } catch (e) {
      toast(`应用 Hosts 失败: ${String(e)}`, "error");
    } finally {
      setApplyingHosts(false);
    }
  };

  return (
    <ToolShell
      title="网络与 Hosts 管理"
      description="本机监听端口排查与进程终止、多方案 Hosts 切换、网卡 IP 与 DNS 查看"
      fullHeight
      actions={
        <SegmentedControl
          ariaLabel="网络与 Hosts 功能切换"
          size="sm"
          value={tab}
          onChange={setTab}
          options={[
            { value: "ports", label: "端口占用", icon: <Radio className="h-3.5 w-3.5" /> },
            { value: "hosts", label: "Hosts 管理", icon: <FileCode2 className="h-3.5 w-3.5" /> },
            { value: "network", label: "本机网络", icon: <Network className="h-3.5 w-3.5" /> },
          ]}
        />
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3.5">
        {!isTauri() && (
          <div className="shrink-0 [&>div]:mb-0">
            <NativeOnlyNotice message="当前运行在浏览器预览模式，端口扫描、进程终止、系统 /etc/hosts 读写与网卡检测需通过 pnpm tauri dev 在桌面端使用。" />
          </div>
        )}

        {/* TAB 1: Ports */}
        {tab === "ports" && (
          <SectionCard
            title={`监听端口 (${filteredPorts.length}/${ports.length})`}
            className="flex min-h-0 flex-1 flex-col"
            bodyClassName="flex min-h-0 flex-1 flex-col gap-3"
            extra={
              <Button
                size="xs"
                variant="secondary"
                disabled={portsLoading || !isTauri()}
                onClick={() => void loadPorts()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${portsLoading ? "animate-spin" : ""}`} />
                刷新
              </Button>
            }
          >
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <SearchInput
                value={portQuery}
                onChange={setPortQuery}
                placeholder="过滤端口、进程名、PID、地址或用户…"
                className="max-w-sm flex-1"
              />
              <div className="hidden items-center gap-1.5 sm:flex">
                {["3000", "5173", "8080", "1420", "node"].map((quick) => {
                  const active = portQuery.trim().toLowerCase() === quick;
                  return (
                    <button
                      key={quick}
                      type="button"
                      onClick={() => setPortQuery(active ? "" : quick)}
                      className={`h-7 cursor-pointer rounded-full border px-3 font-mono text-[11px] font-medium transition ${
                        active
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {quick}
                    </button>
                  );
                })}
              </div>
            </div>

            {portsLoading && ports.length === 0 ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-[12.5px] text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在扫描本机监听端口...
              </div>
            ) : filteredPorts.length === 0 ? (
              <EmptyState
                className="flex-1"
                icon={<Radio className="h-6 w-6" />}
                title={isTauri() ? "没有匹配的监听端口" : "桌面端可查看实时监听端口"}
                description={
                  isTauri()
                    ? "尝试清空过滤关键词或点击右上角刷新。"
                    : "启动桌面应用后将自动枚举 TCP/UDP 监听端口并支持安全终止进程。"
                }
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[11px] font-semibold text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3.5 py-2.5">协议</th>
                      <th className="px-3.5 py-2.5">端口</th>
                      <th className="px-3.5 py-2.5">监听地址</th>
                      <th className="px-3.5 py-2.5">PID</th>
                      <th className="px-3.5 py-2.5">进程名</th>
                      <th className="px-3.5 py-2.5">用户</th>
                      <th className="px-3.5 py-2.5 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {filteredPorts.map((item, idx) => (
                      <tr
                        key={`${item.protocol}-${item.address}-${item.port}-${item.pid}-${idx}`}
                        className="transition-colors hover:bg-[var(--bg-hover-soft)]"
                      >
                        <td className="px-3.5 py-2">
                          <Badge tone={item.protocol.toUpperCase().includes("TCP") ? "blue" : "amber"}>
                            {item.protocol.toUpperCase()}
                          </Badge>
                        </td>
                        <td className="px-3.5 py-2 font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                          {item.port}
                        </td>
                        <td className="px-3.5 py-2 font-mono text-[var(--text-secondary)]">
                          {item.address}
                        </td>
                        <td className="px-3.5 py-2 font-mono text-[var(--text-secondary)] tabular-nums">
                          {item.pid}
                        </td>
                        <td className="px-3.5 py-2 font-medium text-[var(--text-primary)]">
                          {item.processName || "-"}
                        </td>
                        <td className="px-3.5 py-2 text-[var(--text-muted)]">
                          {item.user || "-"}
                        </td>
                        <td className="px-3.5 py-2 text-right">
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!item.pid}
                            onClick={() => {
                              setKillTarget(item);
                              setKillForce(false);
                            }}
                            className="text-rose-600 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300"
                          >
                            终止进程
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </SectionCard>
        )}

        {/* TAB 2: Hosts Manager */}
        {tab === "hosts" && (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[260px_minmax(0,1fr)] md:overflow-hidden">
            {/* Left: Profiles list */}
            <SectionCard
              title="Hosts 方案"
              className="flex h-full min-h-0 flex-col"
              bodyClassName="flex min-h-0 flex-1 flex-col"
              extra={
                <Button size="xs" variant="primary" onClick={() => void handleCreateProfile()}>
                  <Plus className="h-3.5 w-3.5" />
                  新建
                </Button>
              }
            >
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
                {hostsLoading && profiles.length === 0 ? (
                  <p className="py-8 text-center text-[12px] text-[var(--text-muted)]">
                    加载方案中...
                  </p>
                ) : profiles.length === 0 ? (
                  <p className="py-8 text-center text-[12px] text-[var(--text-muted)]">
                    暂无自定义方案，点击右上角“新建”添加开发/测试环境 Hosts。
                  </p>
                ) : (
                  profiles.map((p) => {
                    const active = p.id === selectedProfileId && hostsView === "profile";
                    return (
                      <div
                        key={p.id}
                        onClick={() => selectProfile(p)}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2.5 transition ${
                          active
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {p.name}
                          </div>
                          <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                            {p.enabled ? "已启用（将合并）" : "未启用"}
                          </div>
                        </div>
                        <span onClick={(e) => e.stopPropagation()}>
                          <Toggle
                            size="sm"
                            checked={p.enabled}
                            label={p.enabled ? `停用方案 ${p.name}` : `启用方案 ${p.name}`}
                            onChange={() => void handleToggleProfileEnabled(p)}
                          />
                        </span>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="mt-3 shrink-0 space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                  系统文件：{hostsPath}
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!isTauri() || applyingHosts}
                  onClick={() => setConfirmApplyOpen(true)}
                  className="w-full"
                >
                  <Check className="h-3.5 w-3.5" />
                  应用到系统 Hosts
                </Button>
                {isTauri() && (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={hostsLoading}
                    onClick={() => void loadHosts()}
                    className="w-full"
                  >
                    <RefreshCw className={`h-3 w-3 ${hostsLoading ? "animate-spin" : ""}`} />
                    重新读取系统 Hosts
                  </Button>
                )}
              </div>
            </SectionCard>

            {/* Right: Editor / System / Merged Preview */}
            <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-4 py-2.5">
                <SegmentedControl
                  ariaLabel="Hosts 视图切换"
                  size="xs"
                  value={hostsView}
                  onChange={setHostsView}
                  options={[
                    { value: "profile", label: "编辑方案" },
                    { value: "system", label: `系统 ${hostsPath.split(/[/\\]/).pop() || "hosts"}` },
                    { value: "merged", label: "合并预览" },
                  ]}
                />

                {hostsView === "profile" && selectedProfileId && (
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="primary" onClick={() => void handleSaveProfile()}>
                      <Save className="h-3.5 w-3.5" />
                      保存方案
                    </Button>
                    {confirmDeleteProfileId === selectedProfileId ? (
                      <>
                        <Button
                          size="xs"
                          variant="danger"
                          onClick={() => void handleDeleteProfile(selectedProfileId)}
                        >
                          确认删除
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setConfirmDeleteProfileId(null)}
                        >
                          取消
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setConfirmDeleteProfileId(selectedProfileId)}
                        className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                )}

                {hostsView === "system" && (
                  <div className="flex items-center gap-2">
                    <CopyButton text={systemHosts} size="xs" />
                    <Button
                      size="xs"
                      variant={systemEditable ? "primary" : "secondary"}
                      onClick={() => setSystemEditable((v) => !v)}
                    >
                      {systemEditable ? "编辑中" : "解锁编辑基线"}
                    </Button>
                  </div>
                )}

                {hostsView === "merged" && (
                  <div className="flex items-center gap-2">
                    <Badge tone="green">
                      已启用 {effectiveProfiles.filter((p) => p.enabled).length} 套方案
                    </Badge>
                    <CopyButton text={mergedHosts} size="xs" label="复制合并结果" />
                  </div>
                )}
              </div>

              {hostsView === "profile" ? (
                selectedProfileId ? (
                  <div className="flex min-h-0 flex-1 flex-col">
                    <div className="flex shrink-0 items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
                      <span className="text-[11.5px] font-medium text-[var(--text-muted)]">方案名称</span>
                      <input
                        type="text"
                        value={profileNameDraft}
                        onChange={(e) => setProfileNameDraft(e.target.value)}
                        className="h-8 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 text-[12.5px] font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
                      />
                    </div>
                    <textarea
                      value={profileContentDraft}
                      onChange={(e) => setProfileContentDraft(e.target.value)}
                      spellCheck={false}
                      placeholder={"# 示例\n127.0.0.1 api.dev.local\n192.168.1.50 staging.local"}
                      className="min-h-0 flex-1 resize-none overflow-auto bg-transparent p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
                    />
                  </div>
                ) : (
                  <div className="flex flex-1 items-center justify-center p-8">
                    <EmptyState
                      icon={<FileCode2 className="h-6 w-6" />}
                      title="请选择或新建一套 Hosts 方案"
                      description="可同时启用多套方案，应用时会自动保留系统原始 Hosts 并以标记区块合并。"
                      action={
                        <Button size="sm" variant="primary" onClick={() => void handleCreateProfile()}>
                          <Plus className="h-3.5 w-3.5" />
                          新建方案
                        </Button>
                      }
                    />
                  </div>
                )
              ) : hostsView === "system" ? (
                <textarea
                  value={systemHosts}
                  readOnly={!systemEditable}
                  onChange={(e) => setSystemHosts(e.target.value)}
                  spellCheck={false}
                  placeholder="当前系统 /etc/hosts 内容将显示在此..."
                  className={`min-h-0 flex-1 resize-none overflow-auto bg-transparent p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none ${
                    systemEditable ? "" : "opacity-85"
                  }`}
                />
              ) : (
                <pre className="min-h-0 flex-1 overflow-auto bg-[var(--bg-subtle)] p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] select-text">
                  {mergedHosts}
                </pre>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: Local Network */}
        {tab === "network" && (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-2 md:overflow-hidden">
            {/* Left: Hostname + Public IP + DNS */}
            <div className="flex h-full min-h-0 flex-col gap-4">
              <SectionCard
                title="主机名"
                className="shrink-0"
                extra={
                  <div className="flex items-center gap-1.5">
                    {netInfo?.hostname && <CopyButton text={netInfo.hostname} size="xs" />}
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={netLoading || !isTauri()}
                      onClick={() => void loadNetwork(false)}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${netLoading ? "animate-spin" : ""}`} />
                      刷新
                    </Button>
                  </div>
                }
              >
                <div className="font-mono text-[18px] font-semibold text-[var(--text-primary)]">
                  {netInfo?.hostname || (isTauri() ? "读取中..." : "仅桌面端可用")}
                </div>
              </SectionCard>

              <SectionCard
                title="公网 IP（按需查询）"
                className="shrink-0"
                extra={
                  <div className="flex items-center gap-1.5">
                    {netInfo?.publicIp && <CopyButton text={netInfo.publicIp} size="xs" />}
                    <Button
                      size="xs"
                      variant="primary"
                      disabled={publicIpLoading || !isTauri()}
                      onClick={() => void loadNetwork(true)}
                    >
                      {publicIpLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Globe className="h-3.5 w-3.5" />
                      )}
                      查询公网 IP
                    </Button>
                  </div>
                }
              >
                <div className="font-mono text-[18px] font-semibold text-[var(--text-primary)]">
                  {netInfo?.publicIp || "未查询"}
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  默认不发起外部网络请求，仅在点击“查询公网 IP”后按需获取。
                </p>
              </SectionCard>

              <SectionCard
                title={`DNS 服务器 (${netInfo?.dnsServers.length ?? 0})`}
                className="flex min-h-0 flex-1 flex-col"
                bodyClassName="min-h-0 flex-1 overflow-y-auto"
              >
                {!netInfo || netInfo.dnsServers.length === 0 ? (
                  <div className="flex h-full items-center justify-center py-4 text-[12px] text-[var(--text-muted)]">
                    未检测到 DNS 服务器
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {netInfo.dnsServers.map((dns) => (
                      <div
                        key={dns}
                        className="inline-flex items-center gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5"
                      >
                        <span className="font-mono text-[12.5px] text-[var(--text-primary)]">
                          {dns}
                        </span>
                        <CopyButton text={dns} size="xs" />
                      </div>
                    ))}
                  </div>
                )}
              </SectionCard>
            </div>

            {/* Right: Network Interfaces */}
            <SectionCard
              title={`网卡接口 (${netInfo?.interfaces.length ?? 0})`}
              className="flex h-full min-h-0 flex-col"
              bodyClassName="min-h-0 flex-1 overflow-y-auto"
            >
              {!netInfo || netInfo.interfaces.length === 0 ? (
                <div className="flex h-full items-center justify-center py-6 text-[12px] text-[var(--text-muted)]">
                  {netLoading ? "正在读取网卡列表..." : "暂无网卡信息"}
                </div>
              ) : (
                <div className="space-y-3">
                  {netInfo.interfaces.map((iface) => (
                    <div
                      key={iface.name}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5"
                    >
                      <div className="mb-2 flex items-center justify-between">
                        <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                          {iface.name}
                        </span>
                        <Badge tone="neutral">
                          {iface.ipv4.length} IPv4 · {iface.ipv6.length} IPv6
                        </Badge>
                      </div>
                      <div className="space-y-1.5">
                        {iface.ipv4.map((ip) => (
                          <div
                            key={ip}
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <Badge tone="blue">IPv4</Badge>
                              <span className="truncate font-mono text-[12px] text-[var(--text-primary)]">
                                {ip}
                              </span>
                            </div>
                            <CopyButton text={ip} size="xs" />
                          </div>
                        ))}
                        {iface.ipv6.map((ip) => (
                          <div
                            key={ip}
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <Badge tone="neutral">IPv6</Badge>
                              <span className="truncate font-mono text-[11.5px] text-[var(--text-secondary)]">
                                {ip}
                              </span>
                            </div>
                            <CopyButton text={ip} size="xs" />
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </SectionCard>
          </div>
        )}
      </div>

      {/* Kill Process Confirm Modal */}
      <Modal
        open={Boolean(killTarget)}
        onClose={() => {
          if (!killing) setKillTarget(null);
        }}
        closeOnBackdrop={!killing}
        maxWidth="sm"
        title="确认终止进程？"
        icon={<AlertTriangle className="h-4 w-4 text-rose-500" />}
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={killing}
              onClick={() => setKillTarget(null)}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={killing}
              onClick={() => void handleConfirmKill()}
            >
              {killing ? "正在终止..." : killForce ? "强制终止" : "确认终止"}
            </Button>
          </>
        }
      >
        {killTarget && (
          <div className="space-y-4">
            <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
              即将向{" "}
              <span className="font-semibold text-[var(--text-primary)]">
                {killTarget.processName || "未知进程"}
              </span>{" "}
              (PID{" "}
              <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                {killTarget.pid}
              </code>
              ，监听端口{" "}
              <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                {killTarget.port}
              </code>
              ) 发送终止信号。
            </p>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[12px] text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={killForce}
                onChange={(e) => setKillForce(e.target.checked)}
                className="accent-rose-600"
              />
              <span>
                强制终止 (
                <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11px]">
                  SIGKILL / -9
                </code>
                ，无响应时勾选)
              </span>
            </label>
          </div>
        )}
      </Modal>

      {/* Apply System Hosts Confirm Modal */}
      <Modal
        open={confirmApplyOpen}
        onClose={() => {
          if (!applyingHosts) setConfirmApplyOpen(false);
        }}
        closeOnBackdrop={!applyingHosts}
        maxWidth="sm"
        title="应用到系统 Hosts？"
        icon={<ShieldAlert className="h-4 w-4 text-amber-500" />}
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={applyingHosts}
              onClick={() => setConfirmApplyOpen(false)}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={applyingHosts}
              onClick={() => void handleApplyHosts()}
            >
              {applyingHosts ? "正在写入..." : "确认备份并应用"}
            </Button>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          将写入{" "}
          <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11.5px] text-[var(--text-primary)]">
            {hostsPath}
          </code>
          （包含 {effectiveProfiles.filter((p) => p.enabled).length} 套已启用方案）。写入前会
          <strong className="text-[var(--text-primary)]">自动备份</strong>原系统 Hosts，并在 macOS
          上弹出系统管理员密码授权窗口。
        </p>
      </Modal>
    </ToolShell>
  );
}
