import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, BookOpen, ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, ToolShell } from "@/components/ui";

type FlagChar = "g" | "i" | "m" | "s" | "u";

interface RegexPreset {
  label: string;
  pattern: string;
  flags: FlagChar[];
  sample: string;
}

const REGEX_PRESETS: RegexPreset[] = [
  {
    label: "邮箱",
    pattern: "(?<user>[\\w.%+-]+)@(?<domain>[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})",
    flags: ["g", "i"],
    sample: "联系我们：dev@doraemon.app 或 support.cn@example.co.jp，无效邮箱 foo@bar",
  },
  {
    label: "手机号(CN)",
    pattern: "(?<!\\d)1[3-9]\\d{9}(?!\\d)",
    flags: ["g"],
    sample: "张三 13800138000，李四 19912345678，座机 010-88886666，长数字 138001380001",
  },
  {
    label: "URL",
    pattern: "https?:\\/\\/[\\w.-]+(?:\\.[\\w.-]+)+[\\w\\-._~:/?#[\\]@!$&'()*+,;=%]*",
    flags: ["g", "i"],
    sample: "官网 https://doraemon.dev/docs?v=2#intro 和镜像 http://127.0.0.1:1420/api",
  },
  {
    label: "IPv4",
    pattern: "\\b(?:(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)\\b",
    flags: ["g"],
    sample: "有效: 127.0.0.1, 192.168.1.254, 10.0.0.1；无效: 256.1.1.1, 999.0.0.1",
  },
  {
    label: "日期",
    pattern: "(?<year>\\d{4})-(?<month>0[1-9]|1[0-2])-(?<day>0[1-9]|[12]\\d|3[01])",
    flags: ["g"],
    sample: "发布日期 2026-12-05，截止 2027-01-31，错误 2026-13-40",
  },
  {
    label: "SemVer",
    pattern: "v?(?<major>0|[1-9]\\d*)\\.(?<minor>0|[1-9]\\d*)\\.(?<patch>0|[1-9]\\d*)(?:-(?<pre>[0-9A-Za-z.-]+))?",
    flags: ["g"],
    sample: "Releases: v1.0.0, 2.4.12-beta.1, 0.1.0-rc.2",
  },
  {
    label: "HEX 颜色",
    pattern: "#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b",
    flags: ["g"],
    sample: "主题色 #0071E3，背景 #fff，半透明 #18181BCC，无效 #12345",
  },
  {
    label: "中文字符",
    pattern: "[\\u4e00-\\u9fa5]+",
    flags: ["g"],
    sample: "Hello 哆啦A梦! Rust 与 TypeScript 工具箱 2026",
  },
  {
    label: "身份证(18位)",
    pattern: "\\b[1-9]\\d{5}(?:18|19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[\\dXx]\\b",
    flags: ["g"],
    sample: "示例 11010519491231002X 与 440308199901011234",
  },
];

const CHEAT_SHEET: { token: string; desc: string }[] = [
  { token: ".", desc: "除换行外任意字符（s 模式含换行）" },
  { token: "\\d / \\D", desc: "数字 [0-9] / 非数字" },
  { token: "\\w / \\W", desc: "字母数字下划线 / 取反" },
  { token: "\\s / \\S", desc: "空白符 / 非空白符" },
  { token: "^ / $", desc: "行首 / 行尾（m 多行模式）" },
  { token: "\\b / \\B", desc: "单词边界 / 非边界" },
  { token: "* / + / ?", desc: "0+ 次 / 1+ 次 / 0 或 1 次" },
  { token: "{n,m}", desc: "重复 n 到 m 次（后加 ? 非贪婪）" },
  { token: "(...) / (?:...)", desc: "捕获组 / 非捕获组" },
  { token: "(?<name>...)", desc: "命名捕获组（替换用 $<name>）" },
  { token: "(?=...) / (?!...)", desc: "正向 / 负向先行断言" },
  { token: "(?<=...) / (?<!...)", desc: "正向 / 负向后行断言" },
];

const FLAG_INFO: { flag: FlagChar; title: string }[] = [
  { flag: "g", title: "全局匹配 (global)" },
  { flag: "i", title: "忽略大小写 (ignoreCase)" },
  { flag: "m", title: "多行 ^ $ (multiline)" },
  { flag: "s", title: "dotAll (. 匹配换行)" },
  { flag: "u", title: "Unicode 模式" },
];

interface MatchEntry {
  index: number;
  start: number;
  end: number;
  full: string;
  groups: (string | undefined)[];
  named: Record<string, string | undefined>;
}

const MAX_MATCHES = 1000;
const REGEX_TIMEOUT_MS = 200;
const REGEX_DEBOUNCE_MS = 80;

const REGEX_WORKER_SOURCE = `
self.onmessage = function (e) {
  const { seq, pattern, flags, text, replaceExpr, maxMatches } = e.data;
  try {
    const rx = new RegExp(pattern, flags);
    const matches = [];
    let truncated = false;

    if (!rx.global) {
      const m = rx.exec(text);
      if (m) {
        matches.push({
          index: 1,
          start: m.index,
          end: m.index + m[0].length,
          full: m[0],
          groups: m.slice(1),
          named: m.groups ? Object.assign({}, m.groups) : {},
        });
      }
    } else {
      let hit;
      while ((hit = rx.exec(text)) !== null) {
        matches.push({
          index: matches.length + 1,
          start: hit.index,
          end: hit.index + hit[0].length,
          full: hit[0],
          groups: hit.slice(1),
          named: hit.groups ? Object.assign({}, hit.groups) : {},
        });
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        if (hit[0].length === 0) {
          if (rx.lastIndex >= text.length) break;
          rx.lastIndex += 1;
        }
      }
    }

    let replaced = text;
    try {
      const replaceRx = new RegExp(pattern, flags);
      replaced = text.replace(replaceRx, replaceExpr);
    } catch (_err) {
      replaced = text;
    }

    self.postMessage({ seq, ok: true, matches, truncated, replaced });
  } catch (err) {
    self.postMessage({
      seq,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
`;

interface WorkerRunResult {
  matches: MatchEntry[];
  truncated: boolean;
  replacedText: string;
  timedOut: boolean;
  runtimeError: string;
  snapshotText: string;
}

function runRegexSync(
  pattern: string,
  flagStr: string,
  text: string,
  replaceExpr: string,
): WorkerRunResult {
  try {
    const rx = new RegExp(pattern, flagStr);
    const matches: MatchEntry[] = [];
    let truncated = false;

    if (!rx.global) {
      const m = rx.exec(text);
      if (m) {
        matches.push({
          index: 1,
          start: m.index,
          end: m.index + m[0].length,
          full: m[0],
          groups: m.slice(1),
          named: m.groups ? { ...m.groups } : {},
        });
      }
    } else {
      let hit: RegExpExecArray | null;
      while ((hit = rx.exec(text)) !== null) {
        matches.push({
          index: matches.length + 1,
          start: hit.index,
          end: hit.index + hit[0].length,
          full: hit[0],
          groups: hit.slice(1),
          named: hit.groups ? { ...hit.groups } : {},
        });
        if (matches.length >= MAX_MATCHES) {
          truncated = true;
          break;
        }
        if (hit[0].length === 0) {
          if (rx.lastIndex >= text.length) break;
          rx.lastIndex += 1;
        }
      }
    }

    let replacedText = text;
    try {
      replacedText = text.replace(new RegExp(pattern, flagStr), replaceExpr);
    } catch {
      replacedText = text;
    }

    return {
      matches,
      truncated,
      replacedText,
      timedOut: false,
      runtimeError: "",
      snapshotText: text,
    };
  } catch (e) {
    return {
      matches: [],
      truncated: false,
      replacedText: text,
      timedOut: false,
      runtimeError: e instanceof Error ? e.message : String(e),
      snapshotText: text,
    };
  }
}

export default function RegexTesterTool() {
  const [pattern, setPattern] = useState(REGEX_PRESETS[0].pattern);
  const [flags, setFlags] = useState<FlagChar[]>(REGEX_PRESETS[0].flags);
  const [testText, setTestText] = useState(REGEX_PRESETS[0].sample);
  const [replaceExpr, setReplaceExpr] = useState("$<user> [at] $<domain>");
  const [showCheat, setShowCheat] = useState(false);

  const [runState, setRunState] = useState<WorkerRunResult>(() => ({
    matches: [],
    truncated: false,
    replacedText: REGEX_PRESETS[0].sample,
    timedOut: false,
    runtimeError: "",
    snapshotText: REGEX_PRESETS[0].sample,
  }));
  const [isRunning, setIsRunning] = useState(false);
  const seqRef = useRef(0);
  const mountedRef = useRef(false);

  const flagStr = useMemo(() => flags.join(""), [flags]);

  const toggleFlag = (f: FlagChar) => {
    setFlags((prev) => (prev.includes(f) ? prev.filter((x) => x !== f) : [...prev, f]));
  };

  // Validate syntax cheaply on main thread before spawning worker
  const syntaxError = useMemo(() => {
    if (!pattern) return "";
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern, flagStr);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }, [pattern, flagStr]);

  useEffect(() => {
    const seq = ++seqRef.current;
    const isInitial = !mountedRef.current;
    mountedRef.current = true;

    if (!pattern || syntaxError) {
      setIsRunning(false);
      setRunState({
        matches: [],
        truncated: false,
        replacedText: testText,
        timedOut: false,
        runtimeError: "",
        snapshotText: testText,
      });
      return;
    }

    // Graceful fallback when Web Worker is unavailable (SSR / non-worker test env)
    if (typeof Worker === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
      setIsRunning(false);
      setRunState(runRegexSync(pattern, flagStr, testText, replaceExpr));
      return;
    }

    let worker: Worker | null = null;
    let blobUrl: string | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const cleanupWorker = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (worker) {
        worker.terminate();
        worker = null;
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrl = null;
      }
    };

    const startWorker = () => {
      if (disposed || seq !== seqRef.current) return;
      try {
        const blob = new Blob([REGEX_WORKER_SOURCE], { type: "application/javascript" });
        blobUrl = URL.createObjectURL(blob);
        worker = new Worker(blobUrl);
        setIsRunning(true);

        worker.onmessage = (
          ev: MessageEvent<
            | {
                seq: number;
                ok: true;
                matches: MatchEntry[];
                truncated: boolean;
                replaced: string;
              }
            | { seq: number; ok: false; error: string }
          >,
        ) => {
          const data = ev.data;
          if (disposed || !data || data.seq !== seqRef.current) return;
          cleanupWorker();
          setIsRunning(false);
          if (data.ok) {
            setRunState({
              matches: data.matches,
              truncated: data.truncated,
              replacedText: data.replaced,
              timedOut: false,
              runtimeError: "",
              snapshotText: testText,
            });
          } else {
            setRunState({
              matches: [],
              truncated: false,
              replacedText: testText,
              timedOut: false,
              runtimeError: data.error,
              snapshotText: testText,
            });
          }
        };

        worker.onerror = (ev) => {
          if (disposed || seq !== seqRef.current) return;
          cleanupWorker();
          setIsRunning(false);
          setRunState({
            matches: [],
            truncated: false,
            replacedText: testText,
            timedOut: false,
            runtimeError: ev.message ? `正则 Worker 错误: ${ev.message}` : "正则 Worker 执行失败",
            snapshotText: testText,
          });
        };

        timeoutId = setTimeout(() => {
          if (disposed || seq !== seqRef.current) return;
          cleanupWorker();
          setIsRunning(false);
          setRunState({
            matches: [],
            truncated: false,
            replacedText: testText,
            timedOut: true,
            runtimeError: "",
            snapshotText: testText,
          });
        }, REGEX_TIMEOUT_MS);

        worker.postMessage({
          seq,
          pattern,
          flags: flagStr,
          text: testText,
          replaceExpr,
          maxMatches: MAX_MATCHES,
        });
      } catch {
        cleanupWorker();
        setIsRunning(false);
        setRunState(runRegexSync(pattern, flagStr, testText, replaceExpr));
      }
    };

    const debounceId = setTimeout(startWorker, isInitial ? 0 : REGEX_DEBOUNCE_MS);

    return () => {
      disposed = true;
      clearTimeout(debounceId);
      cleanupWorker();
    };
  }, [pattern, flagStr, testText, replaceExpr, syntaxError]);

  const { matches, truncated, replacedText, timedOut, runtimeError, snapshotText } = runState;
  const displayError = syntaxError || runtimeError;

  const highlightedNodes = useMemo(() => {
    if (matches.length === 0 || snapshotText !== testText) {
      return [<span key="all">{testText}</span>];
    }
    const nodes: React.ReactNode[] = [];
    let cursor = 0;

    const palette = [
      "bg-blue-500/25 text-blue-950 ring-1 ring-blue-500/40 dark:bg-blue-500/35 dark:text-blue-100",
      "bg-amber-500/25 text-amber-950 ring-1 ring-amber-500/40 dark:bg-amber-500/35 dark:text-amber-100",
    ];

    matches.forEach((m, i) => {
      if (m.start > cursor) {
        nodes.push(<span key={`t-${i}`}>{testText.slice(cursor, m.start)}</span>);
      }
      if (m.start === m.end) {
        nodes.push(
          <span
            key={`z-${i}`}
            title={`零宽匹配 #${m.index} @ ${m.start}`}
            className="mx-0.5 inline-block h-3.5 w-0.5 align-middle bg-rose-500"
          />,
        );
      } else {
        nodes.push(
          <mark
            key={`m-${i}`}
            title={`匹配 #${m.index} [${m.start}, ${m.end})`}
            className={`rounded px-0.5 ${palette[i % palette.length]}`}
          >
            {testText.slice(m.start, m.end)}
          </mark>,
        );
      }
      cursor = Math.max(cursor, m.end);
    });

    if (cursor < testText.length) {
      nodes.push(<span key="tail">{testText.slice(cursor)}</span>);
    }
    return nodes;
  }, [matches, snapshotText, testText]);

  const literalText = `/${pattern}/${flagStr}`;

  return (
    <ToolShell
      title="正则测试器"
      description="实时高亮匹配与捕获组解析、替换预览及常用正则表达式模板"
      actions={
        <>
          <CopyButton text={literalText} label="复制字面量" size="xs" disabled={!pattern} />
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setPattern("");
              setTestText("");
              setReplaceExpr("");
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* Pattern input + flags */}
        <SectionCard>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-[260px] flex-1 items-center rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 py-2 focus-within:border-[var(--accent)]">
              <span className="select-none font-mono text-[14px] text-[var(--text-muted)]">/</span>
              <input
                type="text"
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                spellCheck={false}
                placeholder="输入正则表达式..."
                className="mx-1.5 w-full bg-transparent font-mono text-[13px] text-[var(--text-primary)] outline-none"
              />
              <span className="select-none font-mono text-[14px] text-[var(--text-muted)]">
                /{flagStr}
              </span>
            </div>

            <div className="flex items-center gap-1">
              {FLAG_INFO.map(({ flag, title }) => {
                const active = flags.includes(flag);
                return (
                  <button
                    key={flag}
                    type="button"
                    title={title}
                    onClick={() => toggleFlag(flag)}
                    className={`h-9 w-8 rounded-lg border font-mono text-[12.5px] font-semibold transition ${
                      active
                        ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                        : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    }`}
                  >
                    {flag}
                  </button>
                );
              })}
            </div>
          </div>

          {displayError && (
            <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-rose-500/25 bg-rose-500/8 px-3 py-2 text-[12px] text-rose-600 dark:text-rose-300">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span className="font-mono">{displayError}</span>
            </div>
          )}

          {timedOut && !displayError && (
            <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[12px] font-medium text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>匹配超时（&gt;200ms），当前正则可能存在灾难性回溯 (ReDoS)</span>
            </div>
          )}

          {/* Presets */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11px] text-[var(--text-muted)]">常用模板:</span>
            {REGEX_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setPattern(preset.pattern);
                  setFlags(preset.flags);
                  setTestText(preset.sample);
                }}
                className="rounded-md border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </SectionCard>

        {/* Test text + live highlight */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <SectionCard title="测试文本" extra={<Badge tone="neutral">{testText.length} 字符</Badge>}>
            <textarea
              value={testText}
              onChange={(e) => setTestText(e.target.value)}
              rows={7}
              spellCheck={false}
              placeholder="在此输入测试字符串..."
              className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </SectionCard>

          <SectionCard
            title="高亮预览"
            extra={
              <div className="flex items-center gap-1.5">
                <Badge tone={timedOut ? "amber" : isRunning ? "blue" : matches.length > 0 ? "green" : "neutral"}>
                  {timedOut
                    ? "匹配超时"
                    : isRunning
                      ? "匹配中..."
                      : `${matches.length} 处匹配${truncated ? "（已截断）" : ""}`}
                </Badge>
                <CopyButton
                  text={matches.map((m) => m.full).join("\n")}
                  label="复制全部匹配"
                  size="xs"
                  disabled={matches.length === 0}
                />
              </div>
            }
          >
            <div className="min-h-[168px] max-h-[260px] overflow-auto rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-all text-[var(--text-primary)]">
              {testText ? (
                highlightedNodes
              ) : (
                <span className="text-[var(--text-muted)]">等待输入测试文本...</span>
              )}
            </div>
          </SectionCard>
        </div>

        {/* Replace preview */}
        <SectionCard
          title="实时替换预览（支持 $&、$1..$9、$<name>）"
          extra={<CopyButton text={replacedText} size="xs" />}
        >
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">替换表达式</label>
              <input
                type="text"
                value={replaceExpr}
                onChange={(e) => setReplaceExpr(e.target.value)}
                spellCheck={false}
                placeholder="例如 [$1] 或 $<name>"
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="lg:col-span-2">
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">替换结果</label>
              <pre className="max-h-[120px] min-h-[38px] overflow-auto rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[12px] whitespace-pre-wrap break-all text-[var(--text-primary)]">
                {replacedText}
              </pre>
            </div>
          </div>
        </SectionCard>

        {/* Match inspector table */}
        <SectionCard title={`匹配与捕获组明细 (${matches.length})`}>
          {matches.length === 0 ? (
            <p className="text-[12px] text-[var(--text-muted)]">暂无匹配结果</p>
          ) : (
            <div className="max-h-[260px] overflow-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-[var(--border-color)] text-[11px] text-[var(--text-muted)]">
                    <th className="py-1.5 pr-3 font-medium">#</th>
                    <th className="py-1.5 pr-3 font-medium">位置</th>
                    <th className="py-1.5 pr-3 font-medium">完整匹配 ($&amp;)</th>
                    <th className="py-1.5 pr-3 font-medium">编号捕获组</th>
                    <th className="py-1.5 font-medium">命名捕获组</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-color)] font-mono">
                  {matches.map((m) => {
                    const namedEntries = Object.entries(m.named);
                    return (
                      <tr key={m.index} className="hover:bg-[var(--bg-subtle)]/50">
                        <td className="py-1.5 pr-3 text-[var(--text-muted)]">{m.index}</td>
                        <td className="py-1.5 pr-3 text-[11px] text-[var(--text-secondary)]">
                          [{m.start}, {m.end})
                        </td>
                        <td className="py-1.5 pr-3 break-all text-[var(--text-primary)]">
                          {m.full === "" ? (
                            <span className="italic text-[var(--text-muted)]">(空串)</span>
                          ) : (
                            m.full
                          )}
                        </td>
                        <td className="py-1.5 pr-3">
                          {m.groups.length === 0 ? (
                            <span className="text-[var(--text-muted)]">—</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {m.groups.map((g, gi) => (
                                <Badge key={gi} tone="blue">
                                  ${gi + 1}: {g ?? "undefined"}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="py-1.5">
                          {namedEntries.length === 0 ? (
                            <span className="text-[var(--text-muted)]">—</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {namedEntries.map(([k, v]) => (
                                <Badge key={k} tone="green">
                                  {k}={v ?? "undefined"}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>

        {/* Compact cheat sheet */}
        <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
          <button
            type="button"
            onClick={() => setShowCheat((s) => !s)}
            className="flex w-full items-center justify-between px-4 py-2.5 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]/60"
          >
            <span className="inline-flex items-center gap-2">
              <BookOpen className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              正则语法速查表
            </span>
            {showCheat ? (
              <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
            ) : (
              <ChevronRight className="h-4 w-4 text-[var(--text-muted)]" />
            )}
          </button>
          {showCheat && (
            <div className="grid grid-cols-1 gap-2 border-t border-[var(--border-color)] p-4 sm:grid-cols-2 lg:grid-cols-3">
              {CHEAT_SHEET.map((item) => (
                <div
                  key={item.token}
                  className="flex items-baseline justify-between gap-2 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11.5px]"
                >
                  <code className="shrink-0 font-mono font-semibold text-[var(--accent)]">
                    {item.token}
                  </code>
                  <span className="truncate text-[var(--text-secondary)]">{item.desc}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </ToolShell>
  );
}
