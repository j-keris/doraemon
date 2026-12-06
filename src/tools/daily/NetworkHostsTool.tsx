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
  Search,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  NativeOnlyNotice,
  SectionCard,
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

  const loadPorts = useCallback(async () => {
    if (!isTauri()) return;
    setPortsLoading(true);
    try {
      const list = await api.listListeningPorts();
      setPorts(list);
    } catch (e) {
      toast(`获取监听端口失败: ${String(e)}`, "error");
    } finally {
      setPortsLoading(false);
    }
  }, [toast]);

  const loadHosts = useCallback(async () => {
    if (!isTauri()) return;
    setHostsLoading(true);
    try {
      const payload: HostsPayload = await api.readSystemHosts();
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
      toast(`读取 Hosts 失败: ${String(e)}`, "error");
    } finally {
      setHostsLoading(false);
    }
  }, [toast]);

  const loadNetwork = useCallback(
    async (fetchPublicIp = false) => {
      if (!isTauri()) return;
      if (fetchPublicIp) setPublicIpLoading(true);
      else setNetLoading(true);
      try {
        const info = await api.getNetworkInfo(fetchPublicIp);
        setNetInfo(info);
        if (fetchPublicIp) {
          toast(info.publicIp ? `公网 IP: ${info.publicIp}` : "未能获取公网 IP", "info");
        }
      } catch (e) {
        toast(`获取网络信息失败: ${String(e)}`, "error");
      } finally {
        setNetLoading(false);
        setPublicIpLoading(false);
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

  // Use live draft for selected profile in merged preview
  const effectiveProfiles = useMemo(() => {
    return profiles.map((p) =>
      p.id === selectedProfileId
        ? { ...p, name: profileNameDraft || p.name, content: profileContentDraft, enabled: profileEnabledDraft }
        : p,
    );
  }, [profiles, selectedProfileId, profileNameDraft, profileContentDraft, profileEnabledDraft]);

  const mergedHosts = useMemo(
    () => buildMergedHosts(systemHosts || "127.0.0.1 localhost\n::1 localhost", effectiveProfiles),
    [systemHosts, effectiveProfiles],
  );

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
      actions={
        <div className="flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
          {(
            [
              ["ports", "端口占用", Radio],
              ["hosts", "Hosts 管理", FileCode2],
              ["network", "本机网络", Network],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-medium transition ${
                tab === id
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      }
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-4">
        <NativeOnlyNotice message="当前运行在浏览器预览模式，端口扫描、进程终止、系统 /etc/hosts 读写与网卡检测需通过 pnpm tauri dev 在桌面端使用。" />

        {/* TAB 1: Ports */}
        {tab === "ports" && (
          <SectionCard
            title={`监听端口 (${filteredPorts.length}/${ports.length})`}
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
            <div className="mb-3 flex items-center gap-2">
              <div className="relative flex-1 max-w-sm">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={portQuery}
                  onChange={(e) => setPortQuery(e.target.value)}
                  placeholder="过滤端口、进程名、PID、地址或用户..."
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] py-1.5 pr-8 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                {portQuery && (
                  <button
                    type="button"
                    onClick={() => setPortQuery("")}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <div className="hidden items-center gap-1 sm:flex">
                {["3000", "5173", "8080", "1420", "node"].map((quick) => (
                  <button
                    key={quick}
                    type="button"
                    onClick={() => setPortQuery(quick)}
                    className="rounded-md border border-[var(--border-color)] px-2 py-1 font-mono text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  >
                    {quick}
                  </button>
                ))}
              </div>
            </div>

            {portsLoading && ports.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-12 text-[12.5px] text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在扫描本机监听端口...
              </div>
            ) : filteredPorts.length === 0 ? (
              <EmptyState
                icon={<Radio className="h-8 w-8" />}
                title={isTauri() ? "没有匹配的监听端口" : "桌面端可查看实时监听端口"}
                description={
                  isTauri()
                    ? "尝试清空过滤关键词或点击右上角刷新。"
                    : "启动桌面应用后将自动枚举 TCP/UDP 监听端口并支持安全终止进程。"
                }
              />
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--border-color)]">
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead className="bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3 py-2">协议</th>
                      <th className="px-3 py-2">端口</th>
                      <th className="px-3 py-2">监听地址</th>
                      <th className="px-3 py-2">PID</th>
                      <th className="px-3 py-2">进程名</th>
                      <th className="px-3 py-2">用户</th>
                      <th className="px-3 py-2 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-color)]">
                    {filteredPorts.map((item, idx) => (
                      <tr
                        key={`${item.protocol}-${item.address}-${item.port}-${item.pid}-${idx}`}
                        className="hover:bg-[var(--bg-subtle)]/50"
                      >
                        <td className="px-3 py-2">
                          <Badge tone={item.protocol.toUpperCase().includes("TCP") ? "blue" : "amber"}>
                            {item.protocol.toUpperCase()}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                          {item.port}
                        </td>
                        <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">
                          {item.address}
                        </td>
                        <td className="px-3 py-2 font-mono text-[var(--text-secondary)] tabular-nums">
                          {item.pid}
                        </td>
                        <td className="px-3 py-2 font-medium text-[var(--text-primary)]">
                          {item.processName || "-"}
                        </td>
                        <td className="px-3 py-2 text-[var(--text-muted)]">
                          {item.user || "-"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!item.pid}
                            onClick={() => {
                              setKillTarget(item);
                              setKillForce(false);
                            }}
                            className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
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
          <div className="grid gap-4 lg:grid-cols-[270px_1fr]">
            {/* Left: Profiles list */}
            <SectionCard
              title="Hosts 方案"
              extra={
                <Button size="xs" variant="primary" onClick={() => void handleCreateProfile()}>
                  <Plus className="h-3.5 w-3.5" />
                  新建
                </Button>
              }
            >
              <div className="space-y-2">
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
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2.5 transition ${
                          active
                            ? "border-[var(--accent)] bg-[var(--accent)]/8"
                            : "border-[var(--border-color)] hover:bg-[var(--bg-subtle)]"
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
                        <button
                          type="button"
                          role="switch"
                          aria-checked={p.enabled}
                          title={p.enabled ? "停用方案" : "启用方案"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleToggleProfileEnabled(p);
                          }}
                          className={`relative h-5 w-9 shrink-0 rounded-full transition ${
                            p.enabled ? "bg-emerald-500" : "bg-[var(--border-color)]"
                          }`}
                        >
                          <span
                            className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${
                              p.enabled ? "translate-x-4" : ""
                            }`}
                          />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="mt-4 space-y-2 border-t border-[var(--border-color)] pt-3">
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
            <div className="flex min-h-[460px] flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-color)] px-4 py-2.5">
                <div className="flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
                  {(
                    [
                      ["profile", "编辑方案"],
                      ["system", `系统 ${hostsPath.split(/[/\\]/).pop() || "hosts"}`],
                      ["merged", "合并预览"],
                    ] as const
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setHostsView(v)}
                      className={`rounded-md px-2.5 py-1 text-[11.5px] font-medium transition ${
                        hostsView === v
                          ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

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
                        className="text-rose-500 hover:bg-rose-500/10"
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
                  <div className="flex flex-1 flex-col">
                    <div className="flex items-center gap-3 border-b border-[var(--border-color)]/70 px-4 py-2">
                      <span className="text-[11.5px] text-[var(--text-muted)]">方案名称</span>
                      <input
                        type="text"
                        value={profileNameDraft}
                        onChange={(e) => setProfileNameDraft(e.target.value)}
                        className="flex-1 rounded-md border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[12.5px] font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>
                    <textarea
                      value={profileContentDraft}
                      onChange={(e) => setProfileContentDraft(e.target.value)}
                      spellCheck={false}
                      placeholder={"# 示例\n127.0.0.1 api.dev.local\n192.168.1.50 staging.local"}
                      className="flex-1 resize-none bg-transparent p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
                    />
                  </div>
                ) : (
                  <div className="flex flex-1 items-center justify-center p-8">
                    <EmptyState
                      icon={<FileCode2 className="h-8 w-8" />}
                      title="请选择或新建一套 Hosts 方案"
                      description="可同时启用多套方案，应用时会自动保留系统原始 Hosts 并以标记区块合并。"
                      action={
                        <Button variant="primary" onClick={() => void handleCreateProfile()}>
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
                  className={`flex-1 resize-none bg-transparent p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none ${
                    systemEditable ? "" : "opacity-85"
                  }`}
                />
              ) : (
                <pre className="flex-1 overflow-auto bg-[var(--bg-subtle)]/35 p-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] select-text">
                  {mergedHosts}
                </pre>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: Local Network */}
        {tab === "network" && (
          <div className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2">
              <SectionCard
                title="主机名"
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
            </div>

            <SectionCard title={`网卡接口 (${netInfo?.interfaces.length ?? 0})`}>
              {!netInfo || netInfo.interfaces.length === 0 ? (
                <p className="py-6 text-center text-[12px] text-[var(--text-muted)]">
                  {netLoading ? "正在读取网卡列表..." : "暂无网卡信息"}
                </p>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  {netInfo.interfaces.map((iface) => (
                    <div
                      key={iface.name}
                      className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/40 p-3.5"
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
                            className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5"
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
                            className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5"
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

            <SectionCard title={`DNS 服务器 (${netInfo?.dnsServers.length ?? 0})`}>
              {!netInfo || netInfo.dnsServers.length === 0 ? (
                <p className="py-4 text-center text-[12px] text-[var(--text-muted)]">
                  未检测到 DNS 服务器
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {netInfo.dnsServers.map((dns) => (
                    <div
                      key={dns}
                      className="inline-flex items-center gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 px-3 py-1.5"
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
        )}
      </div>

      {/* Kill Process Confirm Modal */}
      {killTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-5 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-500">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                  确认终止进程？
                </h3>
                <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
                  即将向 <span className="font-semibold">{killTarget.processName || "未知进程"}</span>{" "}
                  (PID <code className="font-mono">{killTarget.pid}</code>，监听端口{" "}
                  <code className="font-mono">{killTarget.port}</code>) 发送终止信号。
                </p>
              </div>
            </div>

            <label className="mt-4 flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 px-3 py-2.5 text-[12px] text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={killForce}
                onChange={(e) => setKillForce(e.target.checked)}
                className="accent-rose-600"
              />
              <span>
                强制终止 (<code className="font-mono">SIGKILL / -9</code>，无响应时勾选)
              </span>
            </label>

            <div className="mt-4 flex justify-end gap-2">
              <Button
                variant="secondary"
                disabled={killing}
                onClick={() => setKillTarget(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                disabled={killing}
                onClick={() => void handleConfirmKill()}
              >
                {killing ? "正在终止..." : killForce ? "强制终止" : "确认终止"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Apply System Hosts Confirm Modal */}
      {confirmApplyOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-5 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-500">
                <ShieldAlert className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                  应用到系统 Hosts？
                </h3>
                <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  将写入 <code className="font-mono">{hostsPath}</code>（包含{" "}
                  {effectiveProfiles.filter((p) => p.enabled).length} 套已启用方案）。
                  写入前会<strong>自动备份</strong>原系统 Hosts，并在 macOS 上弹出系统管理员密码授权窗口。
                </p>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <Button
                variant="secondary"
                disabled={applyingHosts}
                onClick={() => setConfirmApplyOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                disabled={applyingHosts}
                onClick={() => void handleApplyHosts()}
              >
                {applyingHosts ? "正在写入..." : "确认备份并应用"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </ToolShell>
  );
}
