import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import yaml from "js-yaml";
import * as toml from "smol-toml";
import {
  AlertCircle,
  ArrowDownUp,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Minimize2,
  Search,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { AlertBanner, Badge, Button, CopyButton, SegmentedControl, ToolShell } from "@/components/ui";
import {
  jsonToTypeScript,
  parseJsonWithLocation,
  queryJsonPath,
  sortJsonKeysDeep,
} from "@/lib/devUtils";
import { copyText } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

type InputFormat = "json" | "yaml" | "toml";
type OutputMode = "json" | "yaml" | "toml" | "typescript" | "tree";
type IndentStyle = "2" | "4" | "tab";

const SAMPLE_JSON = JSON.stringify(
  {
    app: "Doraemon",
    version: "0.1.0",
    active: true,
    tags: ["macos", "tauri", "toolbox"],
    server: {
      host: "127.0.0.1",
      port: 1420,
      tls: false,
    },
    users: [
      { id: 1, name: "Alice", role: "admin", email: "alice@example.com" },
      { id: 2, name: "Bob", role: "developer", nickname: "bobby" },
    ],
  },
  null,
  2,
);

function getIndent(style: IndentStyle): number | string {
  if (style === "2") return 2;
  if (style === "4") return 4;
  return "\t";
}

const TREE_PAGE_SIZE = 100;

const TreeNode = React.memo(function TreeNode({
  label,
  value,
  path,
  depth,
  ancestors,
  onSelectPath,
}: {
  label?: string;
  value: unknown;
  path: string;
  depth: number;
  ancestors: Set<object>;
  onSelectPath: (p: string) => void;
}) {
  const [expanded, setExpanded] = useState(depth < 2);
  const [visibleLimit, setVisibleLimit] = useState(TREE_PAGE_SIZE);
  const isArr = Array.isArray(value);
  const isObj = typeof value === "object" && value !== null && !isArr;
  const isContainer = isArr || isObj;
  const isCircular = isContainer && ancestors.has(value as object);

  useEffect(() => {
    setVisibleLimit(TREE_PAGE_SIZE);
  }, [value]);

  const totalCount = useMemo(() => {
    if (!isContainer || isCircular) return 0;
    return isArr ? value.length : Object.keys(value as Record<string, unknown>).length;
  }, [isArr, isContainer, isCircular, value]);

  const visibleEntries = useMemo<[string, unknown, string][]>(() => {
    if (!expanded || !isContainer || isCircular || totalCount === 0) return [];
    const limit = Math.min(totalCount, visibleLimit);
    if (isArr) {
      const out: [string, unknown, string][] = new Array(limit);
      for (let idx = 0; idx < limit; idx += 1) {
        out[idx] = [`[${idx}]`, value[idx], `${path}[${idx}]`];
      }
      return out;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    const out: [string, unknown, string][] = new Array(limit);
    for (let idx = 0; idx < limit; idx += 1) {
      const k = keys[idx];
      const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
        ? `${path}.${k}`
        : `${path}[${JSON.stringify(k)}]`;
      out[idx] = [k, obj[k], nextPath];
    }
    return out;
  }, [expanded, isArr, isCircular, isContainer, path, totalCount, value, visibleLimit]);

  const nextAncestors = useMemo(() => {
    if (!expanded || !isContainer || isCircular || totalCount === 0) return null;
    const next = new Set(ancestors);
    next.add(value as object);
    return next;
  }, [ancestors, expanded, isCircular, isContainer, totalCount, value]);

  if (isCircular) {
    return (
      <div
        className="group flex items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-[12px] hover:bg-[var(--bg-hover)]"
        style={{ paddingLeft: `${depth * 14 + 18}px` }}
      >
        {label !== undefined && (
          <button
            type="button"
            onClick={() => onSelectPath(path)}
            title={`填入路径 ${path}`}
            className="shrink-0 text-purple-600 hover:underline dark:text-purple-400"
          >
            {label}:
          </button>
        )}
        <Badge tone="amber" className="font-mono text-[10.5px]">
          [Circular]
        </Badge>
      </div>
    );
  }

  if (!isContainer) {
    let valClass = "text-[var(--text-primary)]";
    let display = String(value);
    if (typeof value === "string") {
      valClass = "text-emerald-600 dark:text-emerald-400";
      display = JSON.stringify(value);
    } else if (typeof value === "number") {
      valClass = "text-blue-600 dark:text-blue-400";
    } else if (typeof value === "boolean") {
      valClass = "text-amber-600 dark:text-amber-400";
    } else if (value === null) {
      valClass = "text-rose-500 dark:text-rose-400 italic";
      display = "null";
    }

    return (
      <div
        className="group flex items-baseline gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-[12px] hover:bg-[var(--bg-hover)]"
        style={{ paddingLeft: `${depth * 14 + 18}px` }}
      >
        {label !== undefined && (
          <button
            type="button"
            onClick={() => onSelectPath(path)}
            title={`填入路径 ${path}`}
            className="shrink-0 text-purple-600 hover:underline dark:text-purple-400"
          >
            {label}:
          </button>
        )}
        <span className={`break-all ${valClass}`}>{display}</span>
      </div>
    );
  }

  const summary = isArr ? `Array(${totalCount})` : `Object{${totalCount}}`;
  const remaining = totalCount - visibleEntries.length;

  return (
    <div>
      <div
        className="flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[12px] hover:bg-[var(--bg-hover)]"
        style={{ paddingLeft: `${depth * 14 + 4}px` }}
      >
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
        {label !== undefined && (
          <button
            type="button"
            onClick={() => onSelectPath(path)}
            title={`填入路径 ${path}`}
            className="text-purple-600 hover:underline dark:text-purple-400"
          >
            {label}:
          </button>
        )}
        <span className="text-[11px] text-[var(--text-muted)]">
          {expanded ? (isArr ? "[" : "{") : summary}
        </span>
      </div>
      {expanded && (
        <div>
          {totalCount === 0 ? (
            <div
              className="py-0.5 font-mono text-[11px] italic text-[var(--text-muted)]"
              style={{ paddingLeft: `${(depth + 1) * 14 + 18}px` }}
            >
              空
            </div>
          ) : (
            <>
              {visibleEntries.map(([k, v, childPath]) => (
                <TreeNode
                  key={childPath}
                  label={k}
                  value={v}
                  path={childPath}
                  depth={depth + 1}
                  ancestors={nextAncestors!}
                  onSelectPath={onSelectPath}
                />
              ))}
              {remaining > 0 && (
                <div
                  className="py-1"
                  style={{ paddingLeft: `${(depth + 1) * 14 + 18}px` }}
                >
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((n) => n + TREE_PAGE_SIZE)}
                    className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--accent)] transition hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    展开更多 (+{Math.min(TREE_PAGE_SIZE, remaining)} / 剩余 {remaining} 项)
                  </button>
                </div>
              )}
            </>
          )}
          <div
            className="font-mono text-[12px] text-[var(--text-muted)]"
            style={{ paddingLeft: `${depth * 14 + 22}px` }}
          >
            {isArr ? "]" : "}"}
          </div>
        </div>
      )}
    </div>
  );
});

export default function JsonTool() {
  const [input, setInput] = useState(SAMPLE_JSON);
  const [inputFormat, setInputFormat] = useState<InputFormat>("json");
  const [outputMode, setOutputMode] = useState<OutputMode>("json");
  const [indent, setIndent] = useState<IndentStyle>("2");
  const [rootTypeName, setRootTypeName] = useState("Root");
  const [jsonPath, setJsonPath] = useState("");
  const [minified, setMinified] = useState(false);
  const [treeCopied, setTreeCopied] = useState(false);
  const treeCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const deferredInput = useDeferredValue(input);
  const deferredJsonPath = useDeferredValue(jsonPath);

  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const toast = useAppStore((s) => s.toast);

  useEffect(() => {
    return () => {
      if (treeCopyTimerRef.current !== null) clearTimeout(treeCopyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const item = consumeHandoff("json-tool");
    if (item?.text) {
      setInputFormat("json");
      setInput(item.text);
      toast("已接收来自其他工具的文本", "info");
    }
  }, [handoff, consumeHandoff, toast]);

  const parsed = useMemo(() => {
    if (!deferredInput.trim()) {
      return { ok: false as const, error: "请输入内容", empty: true };
    }
    if (inputFormat === "json") {
      const res = parseJsonWithLocation(deferredInput);
      return res.ok ? { ok: true as const, value: res.value } : { ...res, empty: false };
    }
    if (inputFormat === "yaml") {
      try {
        const value = yaml.load(deferredInput);
        return { ok: true as const, value };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false as const, error: `YAML 解析错误: ${msg}`, empty: false };
      }
    }
    try {
      const value = toml.parse(deferredInput);
      return { ok: true as const, value };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: `TOML 解析错误: ${msg}`, empty: false };
    }
  }, [deferredInput, inputFormat]);

  const pathResult = useMemo(() => {
    if (!deferredJsonPath.trim() || !parsed.ok) return null;
    try {
      return queryJsonPath(parsed.value, deferredJsonPath);
    } catch (err) {
      return {
        ok: false as const,
        error: `JSONPath 查询失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }, [deferredJsonPath, parsed]);

  const activeValue = useMemo(() => {
    if (!parsed.ok) return undefined;
    if (pathResult && pathResult.ok && deferredJsonPath.trim()) {
      return pathResult.found ? pathResult.value : undefined;
    }
    return parsed.value;
  }, [parsed, pathResult, deferredJsonPath]);

  const rootAncestors = useMemo(() => new Set<object>(), []);
  const handleSelectPath = useCallback((p: string) => setJsonPath(p), []);

  const output = useMemo<{ text: string; error?: string; warning?: string }>(() => {
    if (!parsed.ok) return { text: "" };
    if (deferredJsonPath.trim() && pathResult) {
      if (!pathResult.ok) return { text: "", error: pathResult.error };
      if (!pathResult.found)
        return { text: "", error: `路径 "${deferredJsonPath}" 未匹配到任何节点` };
    }

    // Tree mode renders nodes directly; serialize on demand only when clicking copy.
    if (outputMode === "tree") {
      return { text: "" };
    }
    if (outputMode === "json") {
      try {
        const text = minified
          ? JSON.stringify(activeValue)
          : JSON.stringify(activeValue, null, getIndent(indent));
        return { text: text ?? "" };
      } catch (e) {
        return { text: "", error: String(e) };
      }
    }
    if (outputMode === "yaml") {
      try {
        return {
          text: yaml.dump(activeValue, {
            indent: indent === "4" ? 4 : 2,
            lineWidth: 120,
            noRefs: true,
          }),
        };
      } catch (e) {
        return { text: "", error: `YAML 导出失败: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    if (outputMode === "toml") {
      if (typeof activeValue !== "object" || activeValue === null || Array.isArray(activeValue)) {
        return { text: "", error: "TOML 顶层必须是对象（Table），不能是数组或基础类型" };
      }
      try {
        return { text: toml.stringify(activeValue as Record<string, unknown>) };
      } catch (e) {
        return {
          text: "",
          error: `TOML 导出失败（TOML 不支持 null 值）: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
    }
    try {
      return { text: jsonToTypeScript(activeValue, rootTypeName || "Root") };
    } catch (e) {
      return { text: "", error: String(e) };
    }
  }, [parsed, pathResult, deferredJsonPath, activeValue, outputMode, indent, minified, rootTypeName]);

  const handleCopyTreeJson = useCallback(async () => {
    if (!parsed.ok || output.error) return;
    try {
      const serialized = JSON.stringify(activeValue, null, getIndent(indent));
      if (serialized === undefined) {
        toast("当前节点无法序列化为 JSON", "error");
        return;
      }
      await copyText(serialized);
      setTreeCopied(true);
      if (treeCopyTimerRef.current !== null) clearTimeout(treeCopyTimerRef.current);
      treeCopyTimerRef.current = setTimeout(() => {
        treeCopyTimerRef.current = null;
        setTreeCopied(false);
      }, 1400);
    } catch (e) {
      toast(`复制失败（可能存在循环引用）: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  }, [activeValue, indent, output.error, parsed.ok, toast]);

  const handleFormatInput = () => {
    if (!parsed.ok) return;
    try {
      const formatted = JSON.stringify(parsed.value, null, getIndent(indent));
      if (formatted === undefined) {
        toast("格式化失败：当前内容无法序列化为 JSON", "error");
        return;
      }
      setMinified(false);
      setInputFormat("json");
      setInput(formatted);
    } catch (e) {
      toast(`格式化失败：${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const handleMinifyInput = () => {
    if (!parsed.ok) return;
    try {
      const compact = JSON.stringify(parsed.value);
      if (compact === undefined) {
        toast("压缩失败：当前内容无法序列化为 JSON", "error");
        return;
      }
      setMinified(true);
      setInputFormat("json");
      setInput(compact);
    } catch (e) {
      toast(`压缩失败：${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const handleSortKeys = () => {
    if (!parsed.ok) return;
    try {
      const sorted = sortJsonKeysDeep(parsed.value);
      const formatted = JSON.stringify(sorted, null, getIndent(indent));
      if (formatted === undefined) {
        toast("键排序失败：当前内容无法序列化为 JSON", "error");
        return;
      }
      setInputFormat("json");
      setMinified(false);
      setInput(formatted);
      toast("已按字母序递归排序所有键", "success");
    } catch (e) {
      toast(`键排序失败：${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const handleSwap = () => {
    if (!output.text) return;
    if (outputMode === "yaml" || outputMode === "toml" || outputMode === "json") {
      setInputFormat(outputMode);
      setInput(output.text);
      setJsonPath("");
    }
  };

  return (
    <ToolShell
      title="JSON 工具"
      description="格式化、压缩、校验、JSON ↔ YAML / TOML 互转、TypeScript 类型生成与路径查询"
      fullHeight
      actions={
        <>
          <Button size="sm" onClick={handleFormatInput} disabled={!parsed.ok}>
            <Wand2 className="h-3.5 w-3.5" />
            格式化
          </Button>
          <Button size="sm" onClick={handleMinifyInput} disabled={!parsed.ok}>
            <Minimize2 className="h-3.5 w-3.5" />
            压缩
          </Button>
          <Button size="sm" onClick={handleSortKeys} disabled={!parsed.ok}>
            <ArrowDownUp className="h-3.5 w-3.5" />
            键排序
          </Button>
          <select
            value={indent}
            onChange={(e) => {
              setIndent(e.target.value as IndentStyle);
              setMinified(false);
            }}
            aria-label="缩进空格"
            className="h-8 rounded-lg border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] pl-2.5 pr-8 text-[12px] font-medium text-[var(--text-primary)] [box-shadow:var(--btn-secondary-shadow)] outline-none focus:border-[var(--accent)]"
          >
            <option value="2">2 空格</option>
            <option value="4">4 空格</option>
            <option value="tab">Tab</option>
          </select>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setInputFormat("json");
              setInput(SAMPLE_JSON);
              setJsonPath("");
              setMinified(false);
            }}
          >
            <Sparkles className="h-3.5 w-3.5" />
            示例
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setInput("");
              setJsonPath("");
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空
          </Button>
        </>
      }
    >
      <div className="flex h-full flex-col gap-3 overflow-hidden">
        {/* JSONPath bar + validation status */}
        <div className="flex flex-wrap items-center gap-2 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2 [box-shadow:var(--card-shadow)] transition-[border-color,box-shadow] duration-150 hover:border-[var(--border-strong)] focus-within:border-[var(--accent)] focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
          <div className="flex min-w-[240px] flex-1 items-center gap-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <input
              type="text"
              value={jsonPath}
              onChange={(e) => setJsonPath(e.target.value)}
              placeholder="JSONPath 查询，如 $.users[0].name、users.*.id、users.length"
              className="w-full bg-transparent font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            {jsonPath && (
              <button
                type="button"
                onClick={() => setJsonPath("")}
                className="cursor-pointer rounded-full px-2 py-0.5 text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                清除
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {parsed.ok ? (
              <Badge tone="green" className="gap-1">
                <CheckCircle2 className="h-3 w-3" />
                {inputFormat.toUpperCase()} 有效
              </Badge>
            ) : !parsed.empty ? (
              <Badge tone="red" className="gap-1">
                <AlertCircle className="h-3 w-3" />
                {"line" in parsed && parsed.line !== undefined
                  ? `第 ${parsed.line} 行 第 ${parsed.column ?? 1} 列错误`
                  : "语法错误"}
              </Badge>
            ) : (
              <Badge tone="neutral">等待输入</Badge>
            )}
            <Badge tone="neutral">{input.length} 字符</Badge>
          </div>
        </div>

        {/* Two-pane workspace */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 md:grid-cols-2">
          {/* Input pane */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <span className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  输入
                </span>
                <SegmentedControl<InputFormat>
                  size="xs"
                  value={inputFormat}
                  onChange={setInputFormat}
                  ariaLabel="输入格式"
                  options={[
                    { value: "json", label: "JSON" },
                    { value: "yaml", label: "YAML" },
                    { value: "toml", label: "TOML" },
                  ]}
                />
              </div>
              <div className="flex items-center gap-1.5">
                {inputFormat !== "json" && parsed.ok && (
                  <Button size="xs" variant="ghost" onClick={handleFormatInput}>
                    导入为 JSON
                  </Button>
                )}
                <CopyButton text={input} size="xs" />
              </div>
            </div>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              spellCheck={false}
              placeholder={`在此粘贴 ${inputFormat.toUpperCase()} 内容...`}
              className="min-h-0 flex-1 resize-none bg-transparent p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            {!parsed.ok && !parsed.empty && (
              <div className="border-t border-rose-500/25 bg-rose-500/10 px-3.5 py-2 font-mono text-[11.5px] text-rose-700 dark:text-rose-200">
                {parsed.error}
              </div>
            )}
          </div>

          {/* Output pane */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
              <SegmentedControl<OutputMode>
                size="xs"
                value={outputMode}
                onChange={(mode) => {
                  setOutputMode(mode);
                  if (mode !== "json") setMinified(false);
                }}
                ariaLabel="输出格式"
                className="flex-nowrap"
                options={[
                  { value: "json", label: "JSON" },
                  { value: "yaml", label: "YAML" },
                  { value: "toml", label: "TOML" },
                  { value: "typescript", label: "TS", title: "TypeScript 类型定义" },
                  { value: "tree", label: "树形", title: "Tree View 树形浏览" },
                ]}
              />
              <div className="flex shrink-0 items-center gap-1.5">
                {outputMode === "typescript" && (
                  <input
                    type="text"
                    value={rootTypeName}
                    onChange={(e) => setRootTypeName(e.target.value)}
                    placeholder="Root"
                    title="根接口名称"
                    className="h-7 w-24 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                )}
                {(outputMode === "json" || outputMode === "yaml" || outputMode === "toml") && (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={handleSwap}
                    disabled={!output.text}
                    title="将输出交换到输入区"
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                    交换
                  </Button>
                )}
                {outputMode === "tree" ? (
                  <Button
                    size="xs"
                    disabled={!parsed.ok || Boolean(output.error)}
                    onClick={() => void handleCopyTreeJson()}
                  >
                    {treeCopied ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 opacity-80" />
                    )}
                    <span>{treeCopied ? "已复制" : "复制"}</span>
                  </Button>
                ) : (
                  <CopyButton text={output.text} size="xs" />
                )}
              </div>
            </div>

            {output.error ? (
              <div className="flex flex-1 items-start p-4">
                <AlertBanner tone="warning" className="w-full">
                  {output.error}
                </AlertBanner>
              </div>
            ) : outputMode === "tree" && parsed.ok ? (
              <div className="min-h-0 flex-1 overflow-auto p-3.5">
                {output.warning && (
                  <AlertBanner tone="warning" className="mb-2.5">
                    {output.warning}
                  </AlertBanner>
                )}
                <p className="mb-2 text-[11px] text-[var(--text-muted)]">
                  提示：点击任意键名可自动填入上方 JSONPath 查询栏
                </p>
                <TreeNode
                  value={activeValue}
                  path="$"
                  depth={0}
                  ancestors={rootAncestors}
                  onSelectPath={handleSelectPath}
                />
              </div>
            ) : (
              <textarea
                readOnly
                value={output.text}
                spellCheck={false}
                placeholder="结果将在此实时显示..."
                className="min-h-0 flex-1 resize-none bg-transparent p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            )}
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
