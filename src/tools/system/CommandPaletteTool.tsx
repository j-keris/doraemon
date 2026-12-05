import {
  Calculator,
  ClipboardList,
  Command,
  ExternalLink,
  FileCode2,
  Keyboard,
  Search,
  Settings,
  Zap,
} from "lucide-react";
import { CommandPaletteContent } from "@/components/CommandPaletteModal";
import { Badge, Button, SectionCard, ToolShell } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

const CHEATSHEET = [
  {
    icon: Search,
    title: "模糊搜索 29 个工具",
    desc: "支持中文名、英文名、关键词或工具编号（如输入 json、diff、ocr 或 14）。",
  },
  {
    icon: Zap,
    title: "一键快捷动作",
    desc: "直接呼出区域截图、屏幕取色、OCR、贴图剪贴板、切换主题、防休眠与新建便签。",
  },
  {
    icon: ClipboardList,
    title: "实时剪贴板检索",
    desc: "桌面端实时搜索历史复制记录，回车复制原文，Shift+回车 复制纯文本。",
  },
  {
    icon: FileCode2,
    title: "文本片段变量渲染",
    desc: "搜索标题或触发词，回车自动替换 {{date}} / {{uuid}} / {{clipboard}} 并复制。",
  },
  {
    icon: Calculator,
    title: "内联数学计算",
    desc: "直接输入 (128 + 32) * 15%、2^16、0xff 或 sqrt(144)，实时显示结果并回车复制。",
  },
  {
    icon: Keyboard,
    title: "全键盘操作",
    desc: "↑ / ↓ 选择，Enter 执行，Esc 清空或关闭；主窗口随时按 ⌘K 呼出。",
  },
];

export default function CommandPaletteTool() {
  const settings = useAppStore((s) => s.settings);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const setPaletteOpen = useAppStore((s) => s.setPaletteOpen);
  const toast = useAppStore((s) => s.toast);

  const globalShortcut = (settings.shortcuts.palette || "未绑定").replaceAll(
    "CmdOrCtrl",
    "cmd/ctrl",
  );

  const handleLaunchFloating = async () => {
    if (isTauri()) {
      try {
        await api.togglePaletteWindow();
      } catch (e) {
        toast(`呼出全局面板失败: ${String(e)}`, "error");
      }
    } else {
      setPaletteOpen(true);
    }
  };

  return (
    <ToolShell
      title="全局命令面板"
      description="Spotlight / Raycast 风格全局启动器 · 一站式搜索工具、剪贴板、片段与表达式计算"
      actions={
        <>
          <Badge tone="blue" className="gap-1.5 font-mono text-[11px]">
            <Command className="h-3 w-3" />
            {globalShortcut}
          </Badge>
          <Button size="sm" variant="secondary" onClick={() => setActiveTool("settings")}>
            <Settings className="h-3.5 w-3.5" />
            修改快捷键
          </Button>
          <Button size="sm" variant="primary" onClick={() => void handleLaunchFloating()}>
            <ExternalLink className="h-3.5 w-3.5" />
            {isTauri() ? "呼出独立悬浮窗" : "打开弹窗 (⌘K)"}
          </Button>
        </>
      }
    >
      <div className="mx-auto max-w-4xl space-y-5">
        {/* Live embedded palette showcase */}
        <CommandPaletteContent
          mode="embedded"
          autoFocus={false}
          className="shadow-md"
        />

        {/* Usage cheatsheet */}
        <SectionCard title="使用技巧速查">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {CHEATSHEET.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/45 p-3"
                >
                  <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                    <Icon className="h-4 w-4 text-[var(--accent)]" />
                    <span>{item.title}</span>
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                    {item.desc}
                  </p>
                </div>
              );
            })}
          </div>
        </SectionCard>
      </div>
    </ToolShell>
  );
}
