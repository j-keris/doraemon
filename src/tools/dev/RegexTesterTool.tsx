import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Trash2 } from "lucide-react";
import { AlertBanner, Badge, Button, CopyButton, SegmentedControl, SideDrawer, ToolShell } from "@/components/ui";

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
const MATCHES_PAGE_SIZE = 100;
const REGEX_TIMEOUT_MS = 200;
const REGEX_DEBOUNCE_MS = 80;

const REGEX_WORKER_SOURCE = `
self.onmessage = function (e) {
  const { seq, pattern, flags, text, replaceExpr, computeReplace, maxMatches } = e.data;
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
    if (computeReplace) {
      try {
        const replaceRx = new RegExp(pattern, flags);
        replaced = text.replace(replaceRx, replaceExpr);
      } catch (_err) {
        replaced = text;
      }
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
  computeReplace: boolean,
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
    if (computeReplace) {
      try {
        replacedText = text.replace(new RegExp(pattern, flagStr), replaceExpr);
      } catch {
        replacedText = text;
      }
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
  const [rightTab, setRightTab] = useState<"matches" | "replace">("matches");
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
  const [visibleMatchCount, setVisibleMatchCount] = useState(MATCHES_PAGE_SIZE);
  const seqRef = useRef(0);
  const mountedRef = useRef(false);
  const workerRef = useRef<Worker | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disposeWorker = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      disposeWorker();
    };
  }, [disposeWorker]);

  const flagStr = useMemo(() => flags.join(""), [flags]);

  const toggleFlag = (f: FlagChar) => {
    setFlags((prev) => (prev.includes(f) ? prev.filter((x) => x !== f) : [...prev, f]));
  };

  // Validate syntax cheaply on main thread before dispatching to worker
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

  const computeReplace = rightTab === "replace";
  const effectiveReplaceExpr = computeReplace ? replaceExpr : "";

  useEffect(() => {
    const seq = ++seqRef.current;
    const isInitial = !mountedRef.current;
    mountedRef.current = true;

    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }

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
      setRunState(runRegexSync(pattern, flagStr, testText, effectiveReplaceExpr, computeReplace));
      return;
    }

    let disposed = false;

    const dispatchToWorker = () => {
      if (disposed || seq !== seqRef.current) return;
      try {
        if (!workerRef.current) {
          const blob = new Blob([REGEX_WORKER_SOURCE], { type: "application/javascript" });
          const url = URL.createObjectURL(blob);
          blobUrlRef.current = url;
          workerRef.current = new Worker(url);
        }

        const worker = workerRef.current;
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
          if (timeoutRef.current !== null) {
            clearTimeout(timeoutRef.current);
            timeoutRef.current = null;
          }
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
          disposeWorker();
          if (disposed || seq !== seqRef.current) return;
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

        timeoutRef.current = setTimeout(() => {
          timeoutRef.current = null;
          if (disposed || seq !== seqRef.current) return;
          // Terminate hung worker on catastrophic backtracking and recreate on next run
          disposeWorker();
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
          replaceExpr: effectiveReplaceExpr,
          computeReplace,
          maxMatches: MAX_MATCHES,
        });
      } catch {
        disposeWorker();
        setIsRunning(false);
        setRunState(runRegexSync(pattern, flagStr, testText, effectiveReplaceExpr, computeReplace));
      }
    };

    const debounceId = setTimeout(dispatchToWorker, isInitial ? 0 : REGEX_DEBOUNCE_MS);

    return () => {
      disposed = true;
      clearTimeout(debounceId);
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [pattern, flagStr, testText, effectiveReplaceExpr, computeReplace, syntaxError, disposeWorker]);

  const { matches, truncated, replacedText, timedOut, runtimeError, snapshotText } = runState;
  const displayError = syntaxError || runtimeError;

  useEffect(() => {
    setVisibleMatchCount(MATCHES_PAGE_SIZE);
  }, [matches]);

  const allMatchesText = useMemo(
    () => matches.map((m) => m.full).join("\n"),
    [matches],
  );

  const visibleMatches = useMemo(
    () => (matches.length > visibleMatchCount ? matches.slice(0, visibleMatchCount) : matches),
    [matches, visibleMatchCount],
  );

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
      fullHeight
      actions={
        <>
          <Button
            size="sm"
            variant={showCheat ? "primary" : "secondary"}
            onClick={() => setShowCheat((s) => !s)}
          >
            <BookOpen className="h-3.5 w-3.5" />
            语法速查
          </Button>
          <CopyButton text={literalText} label="复制字面量" size="sm" disabled={!pattern} />
          <Button
            size="sm"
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
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden">
        {/* Compact Pattern input + flags + presets */}
        <div className="shrink-0 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2.5 [box-shadow:var(--card-shadow)]">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-9 min-w-[240px] flex-1 items-center rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 transition-[border-color,box-shadow,background-color] duration-150 hover:border-[var(--border-strong)] focus-within:border-[var(--accent)] focus-within:bg-[var(--bg-surface)] focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
              <span className="select-none font-mono text-[14px] text-[var(--text-muted)]">/</span>
              <input
                type="text"
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                spellCheck={false}
                placeholder="输入正则表达式..."
                className="mx-1.5 w-full bg-transparent font-mono text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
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
                    className={`h-9 w-9 cursor-pointer rounded-full border font-mono text-[12.5px] font-semibold transition ${
                      active
                        ? "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                        : "border-[var(--border-color)] bg-[var(--btn-secondary-bg)] text-[var(--text-secondary)] [box-shadow:var(--btn-secondary-shadow)] hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {flag}
                  </button>
                );
              })}
            </div>
          </div>

          {displayError && (
            <AlertBanner tone="error" className="mt-2">
              <span className="font-mono">{displayError}</span>
            </AlertBanner>
          )}

          {timedOut && !displayError && (
            <AlertBanner tone="warning" className="mt-2">
              匹配超时（&gt;200ms），当前正则可能存在灾难性回溯 (ReDoS)
            </AlertBanner>
          )}

          {/* Presets */}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-[11px] text-[var(--text-muted)]">常用模板:</span>
            {REGEX_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setPattern(preset.pattern);
                  setFlags(preset.flags);
                  setTestText(preset.sample);
                }}
                className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {/* Full-height Left-Right workspace */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 md:grid-cols-2">
          {/* Left: Test text (main height) + compact replace expression input */}
          <div className="flex h-full min-h-0 flex-col gap-3">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">测试文本</span>
                <Badge tone="neutral">{testText.length} 字符</Badge>
              </div>
              <textarea
                value={testText}
                onChange={(e) => setTestText(e.target.value)}
                spellCheck={false}
                placeholder="在此输入测试字符串..."
                className="min-h-0 flex-1 resize-none bg-transparent p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>

            <div className="shrink-0 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2.5 [box-shadow:var(--card-shadow)]">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  替换表达式（支持 <code className="font-mono">$&amp;</code>、<code className="font-mono">$1..$9</code>、<code className="font-mono">$&lt;name&gt;</code>）
                </label>
                {rightTab !== "replace" && (
                  <button
                    type="button"
                    onClick={() => setRightTab("replace")}
                    className="cursor-pointer text-[11px] font-medium text-[var(--accent)] hover:underline"
                  >
                    查看替换结果
                  </button>
                )}
              </div>
              <input
                type="text"
                value={replaceExpr}
                onChange={(e) => setReplaceExpr(e.target.value)}
                spellCheck={false}
                placeholder="例如 [$1] 或 $<name>"
                className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
              />
            </div>
          </div>

          {/* Right: Live highlight preview + Matches / Replace inspector */}
          <div className="flex h-full min-h-0 flex-col gap-3">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">高亮预览</span>
                <div className="flex items-center gap-1.5">
                  <Badge tone={timedOut ? "amber" : isRunning ? "blue" : matches.length > 0 ? "green" : "neutral"}>
                    {timedOut
                      ? "匹配超时"
                      : isRunning
                        ? "匹配中..."
                        : `${matches.length} 处匹配${truncated ? "（已截断）" : ""}`}
                  </Badge>
                  <CopyButton
                    text={allMatchesText}
                    label="复制全部匹配"
                    size="xs"
                    disabled={matches.length === 0}
                  />
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-auto p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-all text-[var(--text-primary)]">
                {testText ? (
                  highlightedNodes
                ) : (
                  <span className="text-[var(--text-muted)]">等待输入测试文本...</span>
                )}
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
                <SegmentedControl<"matches" | "replace">
                  size="xs"
                  value={rightTab}
                  onChange={setRightTab}
                  ariaLabel="右侧检查视图"
                  options={[
                    { value: "matches", label: `捕获组明细 (${matches.length})` },
                    { value: "replace", label: "替换结果预览" },
                  ]}
                />
                {rightTab === "replace" && <CopyButton text={replacedText} size="xs" />}
              </div>

              {rightTab === "matches" ? (
                <div className="min-h-0 flex-1 overflow-auto p-3.5">
                  {matches.length === 0 ? (
                    <p className="text-[12px] text-[var(--text-muted)]">暂无匹配结果</p>
                  ) : (
                    <>
                      <table className="w-full text-left text-[12px]">
                      <thead>
                        <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                          <th className="py-1.5 pr-2.5 font-medium">#</th>
                          <th className="py-1.5 pr-2.5 font-medium">位置</th>
                          <th className="py-1.5 pr-2.5 font-medium">匹配 ($&amp;)</th>
                          <th className="py-1.5 pr-2.5 font-medium">编号组</th>
                          <th className="py-1.5 font-medium">命名组</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)] font-mono">
                        {visibleMatches.map((m) => {
                          const namedEntries = Object.entries(m.named);
                          return (
                            <tr key={m.index} className="transition-colors hover:bg-[var(--bg-hover-soft)]">
                              <td className="py-1.5 pr-2.5 text-[var(--text-muted)]">{m.index}</td>
                              <td className="py-1.5 pr-2.5 text-[11px] whitespace-nowrap text-[var(--text-secondary)]">
                                [{m.start}, {m.end})
                              </td>
                              <td className="py-1.5 pr-2.5 break-all text-[var(--text-primary)]">
                                {m.full === "" ? (
                                  <span className="italic text-[var(--text-muted)]">(空串)</span>
                                ) : (
                                  m.full
                                )}
                              </td>
                              <td className="py-1.5 pr-2.5">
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
                    {matches.length > visibleMatches.length && (
                      <div className="mt-3 flex justify-center">
                        <Button
                          size="xs"
                          variant="secondary"
                          onClick={() => setVisibleMatchCount((n) => n + MATCHES_PAGE_SIZE)}
                        >
                          显示更多 (+{Math.min(MATCHES_PAGE_SIZE, matches.length - visibleMatches.length)} / 剩余{" "}
                          {matches.length - visibleMatches.length} 条)
                        </Button>
                      </div>
                    )}
                    </>
                  )}
                </div>
              ) : (
                <pre className="min-h-0 flex-1 overflow-auto p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-all text-[var(--text-primary)]">
                  {replacedText}
                </pre>
              )}
            </div>
          </div>
        </div>

        {/* Non-blocking cheat sheet side drawer */}
        <SideDrawer
          open={showCheat}
          onClose={() => setShowCheat(false)}
          title="正则语法速查表"
          description="可边查语法边在左侧编辑表达式，点击项可快速追加"
          icon={<BookOpen className="h-4 w-4" />}
          width="sm"
          backdrop="none"
        >
          {showCheat && (
            <div className="space-y-1.5">
              {CHEAT_SHEET.map((item) => (
                <button
                  key={item.token}
                  type="button"
                  onClick={() => setPattern((prev) => `${prev}${item.token}`)}
                  title={`点击追加 ${item.token}`}
                  className="flex w-full cursor-pointer items-baseline justify-between gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-left text-[12px] transition hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)]"
                >
                  <code className="shrink-0 font-mono font-semibold text-[var(--accent)]">
                    {item.token}
                  </code>
                  <span className="text-right text-[11.5px] text-[var(--text-secondary)]">
                    {item.desc}
                  </span>
                </button>
              ))}
            </div>
          )}
        </SideDrawer>
      </div>
    </ToolShell>
  );
}
