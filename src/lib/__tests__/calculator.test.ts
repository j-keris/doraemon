import { describe, expect, it } from "vitest";
import { evaluateExpression, formatCalcNumber } from "@/lib/calculator";

describe("evaluateExpression", () => {
  it("handles operator precedence and parentheses", () => {
    const r1 = evaluateExpression("2 + 3 * 4");
    expect(r1).toMatchObject({ ok: true, value: 14, formatted: "14" });

    const r2 = evaluateExpression("(2 + 3) * 4");
    expect(r2).toMatchObject({ ok: true, value: 20, formatted: "20" });

    const r3 = evaluateExpression("20 - 12 / 3 + 2 * 5");
    expect(r3).toMatchObject({ ok: true, value: 26, formatted: "26" });

    const r4 = evaluateExpression("((1 + 2) * (3 + 4)) / 7");
    expect(r4).toMatchObject({ ok: true, value: 3, formatted: "3" });
  });

  it("handles right-associative power and unary operators", () => {
    const r1 = evaluateExpression("2^3^2");
    expect(r1).toMatchObject({ ok: true, value: 512, formatted: "512" });

    const r2 = evaluateExpression("-2^2");
    expect(r2).toMatchObject({ ok: true, value: -4, formatted: "-4" });

    const r3 = evaluateExpression("(-2)^2");
    expect(r3).toMatchObject({ ok: true, value: 4, formatted: "4" });

    const r4 = evaluateExpression("2^-3");
    expect(r4).toMatchObject({ ok: true, value: 0.125, formatted: "0.125" });

    const r5 = evaluateExpression("+42 + --8");
    expect(r5).toMatchObject({ ok: true, value: 50, formatted: "50" });
  });

  it("handles modulo and postfix percentage semantics", () => {
    expect(evaluateExpression("10 % 3")).toMatchObject({ ok: true, value: 1, formatted: "1" });
    expect(evaluateExpression("10 % (-3)")).toMatchObject({ ok: true, value: 1, formatted: "1" });
    expect(evaluateExpression("200 * 15%")).toMatchObject({ ok: true, value: 30, formatted: "30" });
    expect(evaluateExpression("100 + 20%")).toMatchObject({ ok: true, value: 120, formatted: "120" });
    expect(evaluateExpression("100 - 20%")).toMatchObject({ ok: true, value: 80, formatted: "80" });
    expect(evaluateExpression("100 + 20% - 10%")).toMatchObject({ ok: true, value: 108, formatted: "108" });
    expect(evaluateExpression("100 + -10%")).toMatchObject({ ok: true, value: 90, formatted: "90" });
    expect(evaluateExpression("100 - (10%)")).toMatchObject({ ok: true, value: 90, formatted: "90" });
    expect(evaluateExpression("50% * 200")).toMatchObject({ ok: true, value: 100, formatted: "100" });
    expect(evaluateExpression("10% - 3")).toMatchObject({ ok: true, formatted: "-2.9" });
  });

  it("handles postfix factorial up to 170 and rejects invalid inputs", () => {
    expect(evaluateExpression("0!")).toMatchObject({ ok: true, value: 1, formatted: "1" });
    expect(evaluateExpression("5!")).toMatchObject({ ok: true, value: 120, formatted: "120" });
    expect(evaluateExpression("3!^2")).toMatchObject({ ok: true, value: 36, formatted: "36" });
    expect(evaluateExpression("2^3!")).toMatchObject({ ok: true, value: 64, formatted: "64" });

    const f170 = evaluateExpression("170!");
    expect(f170.ok).toBe(true);

    expect(evaluateExpression("171!").ok).toBe(false);
    expect(evaluateExpression("3.5!").ok).toBe(false);
    expect(evaluateExpression("(-3)!").ok).toBe(false);
  });

  it("handles implicit multiplication", () => {
    const r1 = evaluateExpression("2pi");
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.value).toBeCloseTo(2 * Math.PI, 10);

    expect(evaluateExpression("3(4+1)")).toMatchObject({ ok: true, value: 15, formatted: "15" });
    expect(evaluateExpression("(2+3)(4+1)")).toMatchObject({ ok: true, value: 25, formatted: "25" });

    const r2 = evaluateExpression("2e");
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.value).toBeCloseTo(2 * Math.E, 10);

    expect(evaluateExpression("2sin(0) + 5")).toMatchObject({ ok: true, value: 5, formatted: "5" });
    expect(evaluateExpression("x(4+1)", { x: 3 })).toMatchObject({ ok: true, value: 15 });
  });

  it("handles underscores, hex, binary, octal, and scientific notation", () => {
    expect(evaluateExpression("1_000_000 + 2_500")).toMatchObject({
      ok: true,
      value: 1002500,
      formatted: "1002500",
    });
    expect(evaluateExpression("0xff")).toMatchObject({ ok: true, value: 255, formatted: "255" });
    expect(evaluateExpression("0xFF_00")).toMatchObject({ ok: true, value: 65280 });
    expect(evaluateExpression("0b1010")).toMatchObject({ ok: true, value: 10, formatted: "10" });
    expect(evaluateExpression("0o755")).toMatchObject({ ok: true, value: 493, formatted: "493" });
    expect(evaluateExpression("1.5e6")).toMatchObject({ ok: true, value: 1500000, formatted: "1500000" });
    expect(evaluateExpression("2.5e-3 * 1000")).toMatchObject({ ok: true, formatted: "2.5" });
    expect(evaluateExpression("0b102").ok).toBe(false);
    expect(evaluateExpression("0o78").ok).toBe(false);
  });

  it("supports built-in constants and functions", () => {
    expect(evaluateExpression("sqrt(144)")).toMatchObject({ ok: true, value: 12 });
    expect(evaluateExpression("cbrt(27)")).toMatchObject({ ok: true, value: 3 });
    expect(evaluateExpression("abs(-9.5)")).toMatchObject({ ok: true, value: 9.5 });
    expect(evaluateExpression("log(1000)")).toMatchObject({ ok: true, value: 3 });
    expect(evaluateExpression("log2(1024)")).toMatchObject({ ok: true, value: 10 });
    expect(evaluateExpression("ln(e)")).toMatchObject({ ok: true, formatted: "1" });
    expect(evaluateExpression("exp(0)")).toMatchObject({ ok: true, value: 1 });
    expect(evaluateExpression("round(3.14159, 2)")).toMatchObject({ ok: true, formatted: "3.14" });
    expect(evaluateExpression("round(-1.005, 2)")).toMatchObject({ ok: true, value: -1.01, formatted: "-1.01" });
    expect(evaluateExpression("round(-0.001, 2)")).toMatchObject({ ok: true, value: 0, formatted: "0" });
    expect(evaluateExpression("floor(3.9)")).toMatchObject({ ok: true, value: 3 });
    expect(evaluateExpression("ceil(3.1)")).toMatchObject({ ok: true, value: 4 });
    expect(evaluateExpression("trunc(-3.9)")).toMatchObject({ ok: true, value: -3 });
    expect(evaluateExpression("min(5, -2, 9)")).toMatchObject({ ok: true, value: -2 });
    expect(evaluateExpression("max(5, -2, 9)")).toMatchObject({ ok: true, value: 9 });
    expect(evaluateExpression("pow(2, 10)")).toMatchObject({ ok: true, value: 1024 });
    expect(evaluateExpression("sum(1, 2, 3, 4)")).toMatchObject({ ok: true, value: 10 });
    expect(evaluateExpression("avg(10, 20, 30)")).toMatchObject({ ok: true, value: 20 });
    expect(evaluateExpression("deg(pi)")).toMatchObject({ ok: true, formatted: "180" });
    expect(evaluateExpression("sin(rad(30))")).toMatchObject({ ok: true, formatted: "0.5" });
    expect(evaluateExpression("cos(0)")).toMatchObject({ ok: true, formatted: "1" });
    expect(evaluateExpression("tan(rad(45))")).toMatchObject({ ok: true, formatted: "1" });
    expect(evaluateExpression("deg(asin(0.5))")).toMatchObject({ ok: true, formatted: "30" });
    expect(evaluateExpression("deg(acos(0.5))")).toMatchObject({ ok: true, formatted: "60" });
    expect(evaluateExpression("deg(atan(1))")).toMatchObject({ ok: true, formatted: "45" });

    const tau = evaluateExpression("tau / pi");
    expect(tau).toMatchObject({ ok: true, formatted: "2" });

    const phi = evaluateExpression("phi^2 - phi");
    expect(phi).toMatchObject({ ok: true, formatted: "1" });
  });

  it("supports variable assignment without mutating input vars", () => {
    const vars: Record<string, number> = {};
    const r1 = evaluateExpression("tax = 0.08", vars);
    expect(r1).toMatchObject({ ok: true, value: 0.08, formatted: "0.08", assignedVar: "tax" });
    expect(vars).toEqual({});

    const nextVars = { tax: 0.08, price: 199 };
    const r2 = evaluateExpression("price * 3 * (1 + tax)", nextVars);
    expect(r2).toMatchObject({ ok: true, formatted: "644.76" });
  });

  it("supports common unit conversions across categories", () => {
    const r1 = evaluateExpression("100 km to mi");
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.value).toBeCloseTo(62.1371192237, 6);
      expect(r1.unit).toBe("mi");
    }

    const r2 = evaluateExpression("0 c to f");
    expect(r2).toMatchObject({ ok: true, value: 32, formatted: "32", unit: "°F" });

    const r3 = evaluateExpression("32 f to c");
    expect(r3).toMatchObject({ ok: true, value: 0, formatted: "0", unit: "°C" });

    const r4 = evaluateExpression("2.5 gb to mb");
    expect(r4).toMatchObject({ ok: true, value: 2560, formatted: "2560", unit: "MB" });

    const r5 = evaluateExpression("12 in to cm");
    expect(r5).toMatchObject({ ok: true, formatted: "30.48", unit: "cm" });

    const r6 = evaluateExpression("2.5 h in min");
    expect(r6).toMatchObject({ ok: true, value: 150, formatted: "150", unit: "min" });

    const r7 = evaluateExpression("1 kg to g");
    expect(r7).toMatchObject({ ok: true, value: 1000, formatted: "1000", unit: "g" });

    const r8 = evaluateExpression("(10 + 15) * 4 km to m");
    expect(r8).toMatchObject({ ok: true, value: 100000, formatted: "100000", unit: "m" });

    const r9 = evaluateExpression("100 km to kg");
    expect(r9.ok).toBe(false);
  });

  it("avoids floating point formatting artifacts", () => {
    expect(evaluateExpression("0.1 + 0.2")).toMatchObject({ ok: true, formatted: "0.3" });
    expect(formatCalcNumber(0.30000000000000004)).toBe("0.3");
    expect(formatCalcNumber(-0)).toBe("0");
  });

  it("rejects division by zero and malformed expressions safely", () => {
    expect(evaluateExpression("10 / 0")).toEqual({ ok: false, error: "不能除以 0" });
    expect(evaluateExpression("10 % 0")).toEqual({ ok: false, error: "取模运算不能除以 0" });
    expect(evaluateExpression("").ok).toBe(false);
    expect(evaluateExpression("(1 + 2").ok).toBe(false);
    expect(evaluateExpression("1 + 2)").ok).toBe(false);
    expect(evaluateExpression("1 + * 2").ok).toBe(false);
    expect(evaluateExpression("()").ok).toBe(false);
    expect(evaluateExpression("1.2.3").ok).toBe(false);
    expect(evaluateExpression("unknownVar + 1").ok).toBe(false);
    expect(evaluateExpression("unknownFn(1)").ok).toBe(false);
    expect(evaluateExpression("sqrt(-4)").ok).toBe(false);
    expect(evaluateExpression("1 2").ok).toBe(false);
    expect(evaluateExpression("10 // 3").ok).toBe(false);
    expect(evaluateExpression("to = 5").ok).toBe(false);
    expect(evaluateExpression("a == 5").ok).toBe(false);
  });
});
