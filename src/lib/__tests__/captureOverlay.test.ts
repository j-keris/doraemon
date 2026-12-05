import { describe, expect, it } from "vitest";
import { nudgeSelectionRect, type Rect } from "@/tools/system/AnnotationCanvas";

describe("nudgeSelectionRect", () => {
  const bounds = { w: 1200, h: 800 };

  it("moves rect by 1px and 10px in all four directions while preserving size", () => {
    const start: Rect = { x: 100, y: 200, w: 300, h: 150 };
    expect(nudgeSelectionRect(start, "ArrowRight", 1, bounds, false)).toEqual({
      x: 101,
      y: 200,
      w: 300,
      h: 150,
    });
    expect(nudgeSelectionRect(start, "ArrowLeft", 1, bounds, false)).toEqual({
      x: 99,
      y: 200,
      w: 300,
      h: 150,
    });
    expect(nudgeSelectionRect(start, "ArrowDown", 10, bounds, false)).toEqual({
      x: 100,
      y: 210,
      w: 300,
      h: 150,
    });
    expect(nudgeSelectionRect(start, "ArrowUp", 10, bounds, false)).toEqual({
      x: 100,
      y: 190,
      w: 300,
      h: 150,
    });
  });

  it("supports fractional Retina physical-pixel step (1 / scaleFactor)", () => {
    const start: Rect = { x: 50, y: 50, w: 200, h: 100 };
    expect(nudgeSelectionRect(start, "ArrowRight", 0.5, bounds, false)).toEqual({
      x: 50.5,
      y: 50,
      w: 200,
      h: 100,
    });
    expect(nudgeSelectionRect(start, "ArrowDown", 0.5, bounds, true)).toEqual({
      x: 50,
      y: 50,
      w: 200,
      h: 100.5,
    });
  });

  it("clamps move strictly inside viewport edges without shrinking size", () => {
    const topLeft: Rect = { x: 3, y: 2, w: 200, h: 120 };
    expect(nudgeSelectionRect(topLeft, "ArrowLeft", 10, bounds, false)).toEqual({
      x: 0,
      y: 2,
      w: 200,
      h: 120,
    });
    expect(nudgeSelectionRect(topLeft, "ArrowUp", 10, bounds, false)).toEqual({
      x: 3,
      y: 0,
      w: 200,
      h: 120,
    });

    const bottomRight: Rect = { x: 996, y: 675, w: 200, h: 120 };
    expect(nudgeSelectionRect(bottomRight, "ArrowRight", 10, bounds, false)).toEqual({
      x: 1000,
      y: 675,
      w: 200,
      h: 120,
    });
    expect(nudgeSelectionRect(bottomRight, "ArrowDown", 10, bounds, false)).toEqual({
      x: 996,
      y: 680,
      w: 200,
      h: 120,
    });
  });

  it("resizes right and bottom edges when resizeEdge is true (Alt+Arrow)", () => {
    const start: Rect = { x: 100, y: 200, w: 300, h: 150 };
    expect(nudgeSelectionRect(start, "ArrowRight", 10, bounds, true)).toEqual({
      x: 100,
      y: 200,
      w: 310,
      h: 150,
    });
    expect(nudgeSelectionRect(start, "ArrowLeft", 1, bounds, true)).toEqual({
      x: 100,
      y: 200,
      w: 299,
      h: 150,
    });
    expect(nudgeSelectionRect(start, "ArrowDown", 10, bounds, true)).toEqual({
      x: 100,
      y: 200,
      w: 300,
      h: 160,
    });
    expect(nudgeSelectionRect(start, "ArrowUp", 1, bounds, true)).toEqual({
      x: 100,
      y: 200,
      w: 300,
      h: 149,
    });
  });

  it("clamps Alt+Arrow resize to min 4px and display outer bounds", () => {
    const tiny: Rect = { x: 100, y: 100, w: 6, h: 5 };
    expect(nudgeSelectionRect(tiny, "ArrowLeft", 10, bounds, true)).toEqual({
      x: 100,
      y: 100,
      w: 4,
      h: 5,
    });
    expect(nudgeSelectionRect(tiny, "ArrowUp", 10, bounds, true)).toEqual({
      x: 100,
      y: 100,
      w: 6,
      h: 4,
    });

    const nearEdge: Rect = { x: 1000, y: 700, w: 195, h: 96 };
    expect(nudgeSelectionRect(nearEdge, "ArrowRight", 10, bounds, true)).toEqual({
      x: 1000,
      y: 700,
      w: 200,
      h: 96,
    });
    expect(nudgeSelectionRect(nearEdge, "ArrowDown", 10, bounds, true)).toEqual({
      x: 1000,
      y: 700,
      w: 195,
      h: 100,
    });
  });

  it("returns an unchanged copy on unrecognized keys without mutating input", () => {
    const start: Rect = { x: 20, y: 30, w: 100, h: 80 };
    const result = nudgeSelectionRect(start, "KeyA", 10, bounds, false);
    expect(result).toEqual(start);
    expect(result).not.toBe(start);
  });
});
