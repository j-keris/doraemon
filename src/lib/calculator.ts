export type CalcResult =
  | {
      ok: true;
      value: number;
      formatted: string;
      unit?: string;
      assignedVar?: string;
    }
  | {
      ok: false;
      error: string;
    };

type Token =
  | { type: "number"; value: number; raw: string }
  | { type: "ident"; name: string }
  | { type: "op"; op: "+" | "-" | "*" | "/" | "^" | "%" | "!" }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "comma" }
  | { type: "eof" };

interface EvalValue {
  value: number;
  isPercent: boolean;
}

const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
  tau: Math.PI * 2,
  phi: (1 + Math.sqrt(5)) / 2,
};

const RESERVED_VAR_NAMES = new Set(["to", "in"]);

type CalcFn = (args: number[]) => number;

function requireArgs(name: string, args: number[], exact: number): void {
  if (args.length !== exact) {
    throw new Error(`函数 ${name} 需要 ${exact} 个参数，当前传入 ${args.length} 个`);
  }
}

function requireMinArgs(name: string, args: number[], min: number): void {
  if (args.length < min) {
    throw new Error(`函数 ${name} 至少需要 ${min} 个参数`);
  }
}

const FUNCTIONS: Record<string, CalcFn> = {
  sqrt: (a) => {
    requireArgs("sqrt", a, 1);
    if (a[0] < 0) throw new Error("sqrt 参数不能为负数");
    return Math.sqrt(a[0]);
  },
  cbrt: (a) => {
    requireArgs("cbrt", a, 1);
    return Math.cbrt(a[0]);
  },
  abs: (a) => {
    requireArgs("abs", a, 1);
    return Math.abs(a[0]);
  },
  sin: (a) => {
    requireArgs("sin", a, 1);
    return Math.sin(a[0]);
  },
  cos: (a) => {
    requireArgs("cos", a, 1);
    return Math.cos(a[0]);
  },
  tan: (a) => {
    requireArgs("tan", a, 1);
    return Math.tan(a[0]);
  },
  asin: (a) => {
    requireArgs("asin", a, 1);
    if (a[0] < -1 || a[0] > 1) throw new Error("asin 参数必须在 [-1, 1] 范围内");
    return Math.asin(a[0]);
  },
  acos: (a) => {
    requireArgs("acos", a, 1);
    if (a[0] < -1 || a[0] > 1) throw new Error("acos 参数必须在 [-1, 1] 范围内");
    return Math.acos(a[0]);
  },
  atan: (a) => {
    requireArgs("atan", a, 1);
    return Math.atan(a[0]);
  },
  log: (a) => {
    requireArgs("log", a, 1);
    if (a[0] <= 0) throw new Error("log 参数必须大于 0");
    return Math.log10(a[0]);
  },
  log2: (a) => {
    requireArgs("log2", a, 1);
    if (a[0] <= 0) throw new Error("log2 参数必须大于 0");
    return Math.log2(a[0]);
  },
  ln: (a) => {
    requireArgs("ln", a, 1);
    if (a[0] <= 0) throw new Error("ln 参数必须大于 0");
    return Math.log(a[0]);
  },
  exp: (a) => {
    requireArgs("exp", a, 1);
    return Math.exp(a[0]);
  },
  round: (a) => {
    if (a.length === 1) {
      const r = Math.round(a[0]);
      return r === 0 ? 0 : r;
    }
    if (a.length === 2) {
      if (!Number.isInteger(a[1]) || a[1] < 0 || a[1] > 12) {
        throw new Error("round 小数位数需为 0 到 12 的整数");
      }
      const factor = 10 ** a[1];
      const r =
        (Math.sign(a[0]) * Math.round((Math.abs(a[0]) + Number.EPSILON) * factor)) / factor;
      return r === 0 ? 0 : r;
    }
    throw new Error(`函数 round 需要 1 或 2 个参数，当前传入 ${a.length} 个`);
  },
  floor: (a) => {
    requireArgs("floor", a, 1);
    return Math.floor(a[0]);
  },
  ceil: (a) => {
    requireArgs("ceil", a, 1);
    return Math.ceil(a[0]);
  },
  trunc: (a) => {
    requireArgs("trunc", a, 1);
    return Math.trunc(a[0]);
  },
  min: (a) => {
    requireMinArgs("min", a, 1);
    return Math.min(...a);
  },
  max: (a) => {
    requireMinArgs("max", a, 1);
    return Math.max(...a);
  },
  pow: (a) => {
    requireArgs("pow", a, 2);
    return a[0] ** a[1];
  },
  sum: (a) => {
    requireMinArgs("sum", a, 1);
    return a.reduce((acc, n) => acc + n, 0);
  },
  avg: (a) => {
    requireMinArgs("avg", a, 1);
    return a.reduce((acc, n) => acc + n, 0) / a.length;
  },
  deg: (a) => {
    requireArgs("deg", a, 1);
    return (a[0] * 180) / Math.PI;
  },
  rad: (a) => {
    requireArgs("rad", a, 1);
    return (a[0] * Math.PI) / 180;
  },
};

type UnitCategory = "length" | "weight" | "time" | "data" | "temperature";

interface LinearUnitDef {
  category: Exclude<UnitCategory, "temperature">;
  factor: number; // multiplier to convert to category base unit
  label: string;
}

const LINEAR_UNITS: Record<string, LinearUnitDef> = {
  // Length (base: m)
  mm: { category: "length", factor: 0.001, label: "mm" },
  cm: { category: "length", factor: 0.01, label: "cm" },
  m: { category: "length", factor: 1, label: "m" },
  km: { category: "length", factor: 1000, label: "km" },
  in: { category: "length", factor: 0.0254, label: "in" },
  ft: { category: "length", factor: 0.3048, label: "ft" },
  yd: { category: "length", factor: 0.9144, label: "yd" },
  mi: { category: "length", factor: 1609.344, label: "mi" },
  // Weight (base: g)
  mg: { category: "weight", factor: 0.001, label: "mg" },
  g: { category: "weight", factor: 1, label: "g" },
  kg: { category: "weight", factor: 1000, label: "kg" },
  t: { category: "weight", factor: 1_000_000, label: "t" },
  oz: { category: "weight", factor: 28.349523125, label: "oz" },
  lb: { category: "weight", factor: 453.59237, label: "lb" },
  // Time (base: s)
  ms: { category: "time", factor: 0.001, label: "ms" },
  s: { category: "time", factor: 1, label: "s" },
  min: { category: "time", factor: 60, label: "min" },
  h: { category: "time", factor: 3600, label: "h" },
  d: { category: "time", factor: 86400, label: "d" },
  // Data (base: B, binary 1024 convention matching desktop formatBytes)
  b: { category: "data", factor: 1, label: "B" },
  kb: { category: "data", factor: 1024, label: "KB" },
  mb: { category: "data", factor: 1024 ** 2, label: "MB" },
  gb: { category: "data", factor: 1024 ** 3, label: "GB" },
  tb: { category: "data", factor: 1024 ** 4, label: "TB" },
};

const TEMP_LABELS: Record<string, string> = {
  c: "°C",
  "°c": "°C",
  f: "°F",
  "°f": "°F",
  k: "K",
};

function normalizeTempUnit(u: string): "c" | "f" | "k" | null {
  const low = u.toLowerCase();
  if (low === "c" || low === "°c") return "c";
  if (low === "f" || low === "°f") return "f";
  if (low === "k") return "k";
  return null;
}

function isKnownUnit(u: string): boolean {
  const low = u.toLowerCase();
  return Object.hasOwn(LINEAR_UNITS, low) || normalizeTempUnit(low) !== null;
}

function convertUnit(value: number, fromRaw: string, toRaw: string): { value: number; label: string } {
  const fromTemp = normalizeTempUnit(fromRaw);
  const toTemp = normalizeTempUnit(toRaw);
  if (fromTemp && toTemp) {
    let celsius: number;
    if (fromTemp === "c") celsius = value;
    else if (fromTemp === "f") celsius = ((value - 32) * 5) / 9;
    else celsius = value - 273.15;

    let out: number;
    if (toTemp === "c") out = celsius;
    else if (toTemp === "f") out = (celsius * 9) / 5 + 32;
    else out = celsius + 273.15;

    return { value: out, label: TEMP_LABELS[toTemp] };
  }

  const fromKey = fromRaw.toLowerCase();
  const toKey = toRaw.toLowerCase();
  const fromLin = Object.hasOwn(LINEAR_UNITS, fromKey) ? LINEAR_UNITS[fromKey] : undefined;
  const toLin = Object.hasOwn(LINEAR_UNITS, toKey) ? LINEAR_UNITS[toKey] : undefined;
  if (fromLin && toLin) {
    if (fromLin.category !== toLin.category) {
      throw new Error(`单位类型不兼容：${fromRaw} 与 ${toRaw}`);
    }
    return { value: (value * fromLin.factor) / toLin.factor, label: toLin.label };
  }

  if ((fromTemp && toLin) || (fromLin && toTemp)) {
    throw new Error(`单位类型不兼容：${fromRaw} 与 ${toRaw}`);
  }

  throw new Error(`不支持的单位换算：${fromRaw} -> ${toRaw}`);
}

function normalizeSymbols(input: string): string {
  return input
    .replaceAll("×", "*")
    .replaceAll("÷", "/")
    .replaceAll("−", "-")
    .replaceAll("–", "-")
    .replaceAll("π", "pi");
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Radix literals: 0x..., 0b..., 0o...
    if (ch === "0" && i + 1 < len && /[xXbBoO]/.test(input[i + 1])) {
      const prefix = input[i + 1].toLowerCase();
      const start = i;
      i += 2;
      const bodyStart = i;
      while (i < len && /[0-9a-zA-Z_]/.test(input[i])) {
        i += 1;
      }
      const rawBody = input.slice(bodyStart, i);
      const cleaned = rawBody.replaceAll("_", "");
      if (cleaned.length === 0) {
        throw new Error(`无效的进制字面量: ${input.slice(start, i)}`);
      }
      const radix = prefix === "x" ? 16 : prefix === "b" ? 2 : 8;
      const validator =
        prefix === "x" ? /^[0-9a-fA-F]+$/ : prefix === "b" ? /^[01]+$/ : /^[0-7]+$/;
      if (!validator.test(cleaned)) {
        throw new Error(`无效的 ${radix} 进制数字: ${input.slice(start, i)}`);
      }
      const value = Number.parseInt(cleaned, radix);
      tokens.push({ type: "number", value, raw: input.slice(start, i) });
      continue;
    }

    // Decimal & scientific notation
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < len && /[0-9]/.test(input[i + 1]))) {
      const start = i;
      let hasDot = false;
      while (i < len && (/[0-9_]/.test(input[i]) || input[i] === ".")) {
        if (input[i] === ".") {
          if (hasDot) {
            throw new Error(`数字格式错误：多余的小数点 (${input.slice(start, i + 1)})`);
          }
          hasDot = true;
        }
        i += 1;
      }

      // Check scientific notation only if 'e'/'E' is followed by optional sign + digit
      if (i < len && (input[i] === "e" || input[i] === "E")) {
        let j = i + 1;
        if (j < len && (input[j] === "+" || input[j] === "-")) j += 1;
        if (j < len && /[0-9]/.test(input[j])) {
          i = j;
          while (i < len && /[0-9_]/.test(input[i])) {
            i += 1;
          }
        }
      }

      const raw = input.slice(start, i);
      const cleaned = raw.replaceAll("_", "");
      if (cleaned.endsWith(".")) {
        throw new Error(`数字格式错误: ${raw}`);
      }
      const value = Number(cleaned);
      if (Number.isNaN(value)) {
        throw new Error(`无效的数字: ${raw}`);
      }
      tokens.push({ type: "number", value, raw });
      continue;
    }

    // Identifiers (variables, constants, functions)
    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < len && /[a-zA-Z0-9_]/.test(input[i])) {
        i += 1;
      }
      tokens.push({ type: "ident", name: input.slice(start, i) });
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^" || ch === "%" || ch === "!") {
      tokens.push({ type: "op", op: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i += 1;
      continue;
    }

    throw new Error(`无法识别的字符: "${ch}"`);
  }

  tokens.push({ type: "eof" });
  return tokens;
}

function factorial(n: number): number {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error("阶乘仅支持非负整数");
  }
  if (n > 170) {
    throw new Error("阶乘结果溢出（最大支持 170!）");
  }
  let res = 1;
  for (let k = 2; k <= n; k += 1) {
    res *= k;
  }
  return res;
}

function isPrimaryStart(tok: Token): boolean {
  return tok.type === "number" || tok.type === "ident" || tok.type === "lparen";
}

const MAX_PARSE_DEPTH = 128;

class Parser {
  private pos = 0;
  private depth = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly vars: Record<string, number>,
  ) {}

  private withDepth<T>(fn: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_PARSE_DEPTH) {
      throw new Error("表达式嵌套层级过深");
    }
    try {
      return fn();
    } finally {
      this.depth -= 1;
    }
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private consume(): Token {
    const tok = this.peek();
    if (tok.type !== "eof") this.pos += 1;
    return tok;
  }

  parse(): number {
    const result = this.parseAddSub();
    const trailing = this.peek();
    if (trailing.type !== "eof") {
      throw new Error(`意外的符号: ${this.describeToken(trailing)}`);
    }
    return result.value;
  }

  private describeToken(tok: Token): string {
    switch (tok.type) {
      case "number":
        return tok.raw;
      case "ident":
        return tok.name;
      case "op":
        return tok.op;
      case "lparen":
        return "(";
      case "rparen":
        return ")";
      case "comma":
        return ",";
      case "eof":
        return "表达式结尾";
    }
  }

  private parseAddSub(): EvalValue {
    let left = this.parseMulDiv();

    while (this.peek().type === "op") {
      const tok = this.peek();
      if (tok.type !== "op" || (tok.op !== "+" && tok.op !== "-")) break;
      this.consume();
      const right = this.parseMulDiv();
      if (right.isPercent) {
        const delta = left.value * right.value;
        left = {
          value: tok.op === "+" ? left.value + delta : left.value - delta,
          isPercent: false,
        };
      } else {
        left = {
          value: tok.op === "+" ? left.value + right.value : left.value - right.value,
          isPercent: false,
        };
      }
    }

    return left;
  }

  private parseMulDiv(): EvalValue {
    let left = this.parseUnary();

    while (true) {
      const tok = this.peek();
      if (tok.type === "op" && (tok.op === "*" || tok.op === "/" || tok.op === "%")) {
        this.consume();
        const right = this.parseUnary();
        if (tok.op === "*") {
          left = { value: left.value * right.value, isPercent: false };
        } else if (tok.op === "/") {
          if (right.value === 0) throw new Error("不能除以 0");
          left = { value: left.value / right.value, isPercent: false };
        } else {
          if (right.value === 0) throw new Error("取模运算不能除以 0");
          left = { value: left.value % right.value, isPercent: false };
        }
        continue;
      }

      // Implicit multiplication: e.g. 2pi, 3(4+1), (2+1)(3+4), 2sin(0)
      if (tok.type === "ident" || tok.type === "lparen") {
        const right = this.parsePower();
        left = { value: left.value * right.value, isPercent: false };
        continue;
      }

      break;
    }

    return left;
  }

  private parseUnary(): EvalValue {
    const tok = this.peek();
    if (tok.type === "op" && (tok.op === "+" || tok.op === "-")) {
      this.consume();
      const operand = this.withDepth(() => this.parseUnary());
      return {
        value: tok.op === "-" ? -operand.value : operand.value,
        isPercent: operand.isPercent,
      };
    }
    return this.parsePower();
  }

  private parsePower(): EvalValue {
    const base = this.parsePostfix();
    const tok = this.peek();
    if (tok.type === "op" && tok.op === "^") {
      this.consume();
      // Right-associative; unary allowed on exponent (e.g. 2^-3, 2^3^2)
      const exp = this.withDepth(() => this.parseUnary());
      return { value: base.value ** exp.value, isPercent: false };
    }
    return base;
  }

  private parsePostfix(): EvalValue {
    let current = this.parsePrimary();

    while (this.peek().type === "op") {
      const tok = this.peek();
      if (tok.type === "op" && tok.op === "!") {
        this.consume();
        current = { value: factorial(current.value), isPercent: false };
        continue;
      }
      // '%' is postfix percentage unless immediately followed by a primary operand (binary modulo)
      if (tok.type === "op" && tok.op === "%" && !isPrimaryStart(this.peek(1))) {
        this.consume();
        current = { value: current.value / 100, isPercent: true };
        continue;
      }
      break;
    }

    return current;
  }

  private resolveVariableOrConstant(name: string): number | undefined {
    if (Object.prototype.hasOwnProperty.call(this.vars, name)) {
      return this.vars[name];
    }
    const low = name.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(this.vars, low)) {
      return this.vars[low];
    }
    if (Object.prototype.hasOwnProperty.call(CONSTANTS, low)) {
      return CONSTANTS[low];
    }
    return undefined;
  }

  private parsePrimary(): EvalValue {
    const tok = this.peek();

    if (tok.type === "number") {
      this.consume();
      return { value: tok.value, isPercent: false };
    }

    if (tok.type === "lparen") {
      this.consume();
      if (this.peek().type === "rparen") {
        throw new Error("括号内缺少表达式");
      }
      const inner = this.withDepth(() => this.parseAddSub());
      if (this.peek().type !== "rparen") {
        throw new Error("缺少右括号 )");
      }
      this.consume();
      return { value: inner.value, isPercent: inner.isPercent };
    }

    if (tok.type === "ident") {
      this.consume();
      const low = tok.name.toLowerCase();
      const isFn = Object.prototype.hasOwnProperty.call(FUNCTIONS, low);

      if (this.peek().type === "lparen") {
        if (isFn) {
          this.consume(); // '('
          const args: number[] = [];
          if (this.peek().type !== "rparen") {
            while (true) {
              args.push(this.withDepth(() => this.parseAddSub().value));
              if (this.peek().type === "comma") {
                this.consume();
                if (this.peek().type === "rparen") {
                  throw new Error(`函数 ${tok.name} 存在多余的逗号`);
                }
                continue;
              }
              break;
            }
          }
          if (this.peek().type !== "rparen") {
            throw new Error(`函数 ${tok.name} 缺少右括号 )`);
          }
          this.consume(); // ')'
          return { value: FUNCTIONS[low](args), isPercent: false };
        }

        // If identifier is a known variable or constant, allow implicit multiplication e.g. x(4+1)
        const val = this.resolveVariableOrConstant(tok.name);
        if (val !== undefined) {
          return { value: val, isPercent: false };
        }
        throw new Error(`未知函数: ${tok.name}`);
      }

      const val = this.resolveVariableOrConstant(tok.name);
      if (val !== undefined) {
        return { value: val, isPercent: false };
      }
      if (isFn) {
        throw new Error(`函数 ${tok.name} 缺少括号`);
      }
      throw new Error(`未定义的变量: ${tok.name}`);
    }

    if (tok.type === "eof") {
      throw new Error("表达式不完整");
    }
    throw new Error(`意外的符号: ${this.describeToken(tok)}`);
  }
}

export function formatCalcNumber(value: number): string {
  const normalized = Object.is(value, -0) || value === 0 ? 0 : value;
  if (normalized === 0) return "0";

  if (Number.isInteger(normalized) && Math.abs(normalized) <= Number.MAX_SAFE_INTEGER) {
    return String(normalized);
  }

  const abs = Math.abs(normalized);
  if (abs >= 1e15 || abs < 1e-10) {
    return Number(normalized.toPrecision(12))
      .toExponential()
      .replace(/(\.\d*?[1-9])0+e/, "$1e")
      .replace(/\.0+e/, "e");
  }

  // Eliminate binary float artifacts like 0.30000000000000004
  const rounded = Number(normalized.toPrecision(12));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

const ASSIGNMENT_RE = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=(?!=)\s*(.+)$/;

function isUnitChar(code: number): boolean {
  return (
    code === 0x00b0 || // '°'
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

/**
 * Linear-time right-to-left parser for `<expr> <fromUnit> (to|in) <toUnit>`
 * avoiding quadratic regex backtracking on arbitrary inputs.
 */
function parseUnitConversion(
  exprBody: string,
): { leftExpr: string; fromUnit: string; keyword: string; toUnit: string } | null {
  let i = exprBody.length;

  const toEnd = i;
  while (i > 0 && isUnitChar(exprBody.charCodeAt(i - 1))) i -= 1;
  if (i === toEnd) return null;
  const toUnit = exprBody.slice(i, toEnd);

  const ws2End = i;
  while (i > 0 && /\s/.test(exprBody[i - 1])) i -= 1;
  if (i === ws2End) return null;

  const kwEnd = i;
  while (i > 0 && isUnitChar(exprBody.charCodeAt(i - 1))) i -= 1;
  if (kwEnd - i !== 2) return null;
  const keyword = exprBody.slice(i, kwEnd);
  const kwLow = keyword.toLowerCase();
  if (kwLow !== "to" && kwLow !== "in") return null;

  const ws1End = i;
  while (i > 0 && /\s/.test(exprBody[i - 1])) i -= 1;
  if (i === ws1End) return null;

  const fromEnd = i;
  while (i > 0 && isUnitChar(exprBody.charCodeAt(i - 1))) i -= 1;
  if (i === fromEnd) return null;
  const fromUnit = exprBody.slice(i, fromEnd);

  if (i === 0) return null;
  const prevChar = exprBody[i - 1];
  const prevCode = prevChar.charCodeAt(0);
  const validBoundary =
    /\s/.test(prevChar) ||
    (prevCode >= 48 && prevCode <= 57) || // 0-9
    prevCode === 41 || // ')'
    prevCode === 33; // '!'
  if (!validBoundary) return null;

  const leftExpr = exprBody.slice(0, i).trim();
  if (!leftExpr) return null;

  return { leftExpr, fromUnit, keyword, toUnit };
}

export function evaluateExpression(
  input: string,
  vars: Record<string, number> = {},
): CalcResult {
  const trimmed = normalizeSymbols(input).trim();
  if (!trimmed) {
    return { ok: false, error: "请输入表达式" };
  }

  let assignedVar: string | undefined;
  let exprBody = trimmed;

  const assignMatch = trimmed.match(ASSIGNMENT_RE);
  if (assignMatch) {
    const varName = assignMatch[1];
    if (RESERVED_VAR_NAMES.has(varName.toLowerCase())) {
      return { ok: false, error: `不能使用保留关键字作为变量名: ${varName}` };
    }
    assignedVar = varName;
    exprBody = assignMatch[2].trim();
    if (!exprBody) {
      return { ok: false, error: "赋值语句缺少右侧表达式" };
    }
  } else if (trimmed.includes("=")) {
    return { ok: false, error: "无效的赋值语法，示例：tax = 0.08" };
  }

  try {
    let targetUnitLabel: string | undefined;
    let rawValue: number;

    const unitMatch = parseUnitConversion(exprBody);
    if (unitMatch) {
      const { leftExpr, fromUnit, keyword, toUnit } = unitMatch;
      const fromKnown = isKnownUnit(fromUnit);
      const toKnown = isKnownUnit(toUnit);

      if (fromKnown || toKnown || keyword.toLowerCase() === "to") {
        const tokens = tokenize(leftExpr);
        const parser = new Parser(tokens, vars);
        const baseVal = parser.parse();
        if (!Number.isFinite(baseVal)) {
          throw new Error("计算结果超出有限范围");
        }
        const converted = convertUnit(baseVal, fromUnit, toUnit);
        rawValue = converted.value;
        targetUnitLabel = converted.label;
      } else {
        const tokens = tokenize(exprBody);
        rawValue = new Parser(tokens, vars).parse();
      }
    } else {
      const tokens = tokenize(exprBody);
      rawValue = new Parser(tokens, vars).parse();
    }

    if (Number.isNaN(rawValue)) {
      return { ok: false, error: "计算结果无效（NaN）" };
    }
    if (!Number.isFinite(rawValue)) {
      return { ok: false, error: "计算结果溢出（Infinity）" };
    }

    const cleanValue = Object.is(rawValue, -0) ? 0 : rawValue;
    return {
      ok: true,
      value: cleanValue,
      formatted: formatCalcNumber(cleanValue),
      ...(targetUnitLabel ? { unit: targetUnitLabel } : {}),
      ...(assignedVar ? { assignedVar } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
