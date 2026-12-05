import { describe, expect, it } from "vitest";
import {
  annotationAt,
  constrainShape,
  moveAnnotation,
  normalizeSelectionToPixelGrid,
  nudgeSelectionRect,
  pinchZoomFactor,
  rectFromDrag,
  regionHandleAt,
  type Annotation,
  type Rect,
} from "@/tools/system/AnnotationCanvas";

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

describe("devoo screenshot geometry & annotation hit-testing", () => {
  it("snaps selections to physical pixel grid and supports Shift-square drag", () => {
    expect(
      normalizeSelectionToPixelGrid({ x: 10.2, y: 20.6, w: 100.3, h: 50.1 }, { w: 800, h: 600 }, 2),
    ).toEqual({ x: 10, y: 20.5, w: 100.5, h: 50 });

    const sq = rectFromDrag({ x: 100, y: 100 }, { x: 220, y: 140 }, { w: 500, h: 500 }, true);
    expect(sq).toEqual({ x: 100, y: 100, w: 120, h: 120 });
  });

  it("detects corner and edge resize handles within tolerance", () => {
    const r: Rect = { x: 100, y: 100, w: 200, h: 100 };
    expect(regionHandleAt(r, { x: 102, y: 101 }, 6)).toBe("nw");
    expect(regionHandleAt(r, { x: 200, y: 203 }, 6)).toBe("s");
    expect(regionHandleAt(r, { x: 300, y: 150 }, 6)).toBe("e");
    expect(regionHandleAt(r, { x: 200, y: 150 }, 6)).toBeNull();
  });

  it("constrains lines to 45° increments and rects to squares", () => {
    const lineEnd = constrainShape("line", { x: 0, y: 0 }, { x: 100, y: 12 });
    expect(Math.round(lineEnd.y)).toBe(0);
    const rectEnd = constrainShape("rect", { x: 10, y: 20 }, { x: 60, y: 40 });
    expect(rectEnd).toEqual({ x: 60, y: 70 });
  });

  it("hit-tests rect outlines only and moves annotations accurately", () => {
    const rectAnn: Annotation = {
      id: "r1",
      kind: "rect",
      from: { x: 10, y: 10 },
      to: { x: 110, y: 110 },
      color: "#FF3B30",
      size: 1,
    };
    const stepAnn: Annotation = {
      id: "s1",
      kind: "step",
      at: { x: 60, y: 60 },
      num: 1,
      color: "#FF3B30",
      size: 1,
    };
    expect(annotationAt([rectAnn], { x: 60, y: 60 })).toBeNull();
    expect(annotationAt([rectAnn], { x: 11, y: 50 })?.id).toBe("r1");
    expect(annotationAt([rectAnn, stepAnn], { x: 60, y: 60 })?.id).toBe("s1");

    const moved = moveAnnotation(stepAnn, 15, -10);
    expect(moved.kind === "step" && moved.at).toEqual({ x: 75, y: 50 });
  });

  it("computes bounded continuous pinch zoom factors", () => {
    expect(pinchZoomFactor(-10)).toBeGreaterThan(1);
    expect(pinchZoomFactor(10)).toBeLessThan(1);
    expect(pinchZoomFactor(0)).toBe(1);
  });
});
