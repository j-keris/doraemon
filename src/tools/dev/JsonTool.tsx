import React, { useEffect, useMemo, useState } from "react";
import yaml from "js-yaml";
import * as toml from "smol-toml";
import {
  AlertCircle,
  ArrowDownUp,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Minimize2,
  Search,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { Badge, Button, CopyButton, ToolShell } from "@/components/ui";
import {
  jsonToTypeScript,
  parseJsonWithLocation,
  queryJsonPath,
  sortJsonKeysDeep,
} from "@/lib/devUtils";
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

function TreeNode({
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
  const isArr = Array.isArray(value);
  const isObj = typeof value === "object" && value !== null && !isArr;

  if ((isArr || isObj) && ancestors.has(value as object)) {
    return (
      <div
        className="group flex items-center gap-1.5 rounded px-1.5 py-0.5 font-mono text-[12px] hover:bg-[var(--bg-subtle)]"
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

  if (!isArr && !isObj) {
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
        className="group flex items-baseline gap-1.5 rounded px-1.5 py-0.5 font-mono text-[12px] hover:bg-[var(--bg-subtle)]"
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

  const entries: [string, unknown, string][] = isArr
    ? value.map((item, idx) => [`[${idx}]`, item, `${path}[${idx}]`])
    : Object.entries(value as Record<string, unknown>).map(([k, v]) => {
        const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
          ? `${path}.${k}`
          : `${path}[${JSON.stringify(k)}]`;
        return [k, v, nextPath];
      });

  const summary = isArr ? `Array(${entries.length})` : `Object{${entries.length}}`;
  let nextAncestors: Set<object> | null = null;
  if (expanded && entries.length > 0) {
    nextAncestors = new Set(ancestors);
    nextAncestors.add(value as object);
  }

  return (
    <div>
      <div
        className="flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[12px] hover:bg-[var(--bg-subtle)]"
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
          {entries.length === 0 ? (
            <div
              className="py-0.5 font-mono text-[11px] italic text-[var(--text-muted)]"
              style={{ paddingLeft: `${(depth + 1) * 14 + 18}px` }}
            >
              空
            </div>
          ) : (
            entries.map(([k, v, childPath]) => (
              <TreeNode
                key={childPath}
                label={k}
                value={v}
                path={childPath}
                depth={depth + 1}
                ancestors={nextAncestors!}
                onSelectPath={onSelectPath}
              />
            ))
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
}

export default function JsonTool() {
  const [input, setInput] = useState(SAMPLE_JSON);
  const [inputFormat, setInputFormat] = useState<InputFormat>("json");
  const [outputMode, setOutputMode] = useState<OutputMode>("json");
  const [indent, setIndent] = useState<IndentStyle>("2");
  const [rootTypeName, setRootTypeName] = useState("Root");
  const [jsonPath, setJsonPath] = useState("");
  const [minified, setMinified] = useState(false);

  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const toast = useAppStore((s) => s.toast);

  useEffect(() => {
    const item = consumeHandoff("json-tool");
    if (item?.text) {
      setInputFormat("json");
      setInput(item.text);
      toast("已接收来自其他工具的文本", "info");
    }
  }, [handoff, consumeHandoff, toast]);

  const parsed = useMemo(() => {
    if (!input.trim()) {
      return { ok: false as const, error: "请输入内容", empty: true };
    }
    if (inputFormat === "json") {
      const res = parseJsonWithLocation(input);
      return res.ok ? { ok: true as const, value: res.value } : { ...res, empty: false };
    }
    if (inputFormat === "yaml") {
      try {
        const value = yaml.load(input);
        return { ok: true as const, value };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false as const, error: `YAML 解析错误: ${msg}`, empty: false };
      }
    }
    try {
      const value = toml.parse(input);
      return { ok: true as const, value };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: `TOML 解析错误: ${msg}`, empty: false };
    }
  }, [input, inputFormat]);

  const pathResult = useMemo(() => {
    if (!jsonPath.trim() || !parsed.ok) return null;
    return queryJsonPath(parsed.value, jsonPath);
  }, [jsonPath, parsed]);

  const activeValue = useMemo(() => {
    if (!parsed.ok) return undefined;
    if (pathResult && pathResult.ok && jsonPath.trim()) {
      return pathResult.found ? pathResult.value : undefined;
    }
    return parsed.value;
  }, [parsed, pathResult, jsonPath]);

  const rootAncestors = useMemo(() => new Set<object>(), []);

  const output = useMemo<{ text: string; error?: string; warning?: string }>(() => {
    if (!parsed.ok) return { text: "" };
    if (jsonPath.trim() && pathResult) {
      if (!pathResult.ok) return { text: "", error: pathResult.error };
      if (!pathResult.found) return { text: "", error: `路径 "${jsonPath}" 未匹配到任何节点` };
    }

    if (outputMode === "tree") {
      try {
        return { text: JSON.stringify(activeValue, null, getIndent(indent)) ?? "" };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          text: "",
          warning: `检测到循环引用或无法序列化为 JSON 的节点，已标记为 [Circular]（暂不支持复制 JSON）: ${msg}`,
        };
      }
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
  }, [parsed, pathResult, jsonPath, activeValue, outputMode, indent, minified, rootTypeName]);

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
          <Button size="xs" onClick={handleFormatInput} disabled={!parsed.ok}>
            <Wand2 className="h-3.5 w-3.5" />
            格式化
          </Button>
          <Button size="xs" onClick={handleMinifyInput} disabled={!parsed.ok}>
            <Minimize2 className="h-3.5 w-3.5" />
            压缩
          </Button>
          <Button size="xs" onClick={handleSortKeys} disabled={!parsed.ok}>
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
            className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none"
          >
            <option value="2">2 空格</option>
            <option value="4">4 空格</option>
            <option value="tab">Tab</option>
          </select>
          <Button
            size="xs"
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
            size="xs"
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
        <div className="flex flex-wrap items-center gap-2 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2 focus-within:border-[var(--accent)]">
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
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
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
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
          {/* Input pane */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-color)] px-3 py-2">
              <div className="flex items-center gap-1">
                <span className="mr-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                  输入
                </span>
                {(["json", "yaml", "toml"] as InputFormat[]).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setInputFormat(fmt)}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium uppercase transition ${
                      inputFormat === fmt
                        ? "bg-[var(--accent)] text-white"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    }`}
                  >
                    {fmt}
                  </button>
                ))}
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
              <div className="border-t border-rose-500/20 bg-rose-500/8 px-3.5 py-2 font-mono text-[11.5px] text-rose-600 dark:text-rose-300">
                {parsed.error}
              </div>
            )}
          </div>

          {/* Output pane */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-color)] px-3 py-2">
              <div className="flex items-center gap-1">
                {(
                  [
                    ["json", "JSON"],
                    ["yaml", "YAML"],
                    ["toml", "TOML"],
                    ["typescript", "TypeScript"],
                    ["tree", "Tree View"],
                  ] as [OutputMode, string][]
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      setOutputMode(mode);
                      if (mode !== "json") setMinified(false);
                    }}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                      outputMode === mode
                        ? "bg-[var(--accent)] text-white"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                {outputMode === "typescript" && (
                  <input
                    type="text"
                    value={rootTypeName}
                    onChange={(e) => setRootTypeName(e.target.value)}
                    placeholder="Root"
                    title="根接口名称"
                    className="w-20 rounded-md border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] outline-none"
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
                <CopyButton text={output.text} size="xs" />
              </div>
            </div>

            {output.error ? (
              <div className="flex flex-1 items-start p-4">
                <div className="w-full rounded-lg border border-amber-500/25 bg-amber-500/8 px-3.5 py-2.5 text-[12px] text-amber-700 dark:text-amber-300">
                  {output.error}
                </div>
              </div>
            ) : outputMode === "tree" && parsed.ok ? (
              <div className="min-h-0 flex-1 overflow-auto p-3">
                {output.warning && (
                  <div className="mb-2.5 rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-[11.5px] text-amber-700 dark:text-amber-300">
                    {output.warning}
                  </div>
                )}
                <p className="mb-2 text-[11px] text-[var(--text-muted)]">
                  提示：点击任意键名可自动填入上方 JSONPath 查询栏
                </p>
                <TreeNode
                  value={activeValue}
                  path="$"
                  depth={0}
                  ancestors={rootAncestors}
                  onSelectPath={(p) => setJsonPath(p)}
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
