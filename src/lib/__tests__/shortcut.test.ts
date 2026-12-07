import { describe, expect, it } from "vitest";
import {
  formatShortcutDisplay,
  formatShortcutToken,
  isDoubleTapShortcut,
  shortcutKeyTokens,
} from "@/lib/shortcut";

describe("shortcut display formatting", () => {
  it("formats macOS combinations with native symbols", () => {
    expect(shortcutKeyTokens("CmdOrCtrl+Shift+E", true)).toEqual(["⌘", "⇧", "E"]);
    expect(formatShortcutDisplay("CmdOrCtrl+Shift+E", true)).toBe("⌘ ⇧ E");
    expect(formatShortcutDisplay("CmdOrCtrl+Alt+H", true)).toBe("⌘ ⌥ H");
    expect(formatShortcutDisplay("CmdOrCtrl+Shift+Space", true)).toBe("⌘ ⇧ Space");
    expect(formatShortcutDisplay("Alt+Ctrl+Left", true)).toBe("⌥ ⌃ ←");
  });

  it("formats Windows/Linux combinations cleanly", () => {
    expect(shortcutKeyTokens("CmdOrCtrl+Shift+E", false)).toEqual(["Ctrl", "Shift", "E"]);
    expect(formatShortcutDisplay("CmdOrCtrl+Shift+E", false)).toBe("Ctrl + Shift + E");
    expect(formatShortcutDisplay("CmdOrCtrl+Alt+H", false)).toBe("Ctrl + Alt + H");
  });

  it("detects and formats double-tap modifier shortcuts", () => {
    expect(isDoubleTapShortcut("Ctrl+Ctrl")).toBe(true);
    expect(isDoubleTapShortcut("Alt+Alt")).toBe(true);
    expect(isDoubleTapShortcut("Ctrl+Shift")).toBe(false);
    expect(isDoubleTapShortcut("")).toBe(false);

    expect(shortcutKeyTokens("Ctrl+Ctrl", true)).toEqual(["⌃", "⌃"]);
    expect(formatShortcutDisplay("Ctrl+Ctrl", true)).toBe("⌃ ⌃");
    expect(formatShortcutDisplay("Ctrl+Ctrl", false)).toBe("双击 Ctrl");
    expect(formatShortcutDisplay("Alt+Alt", true)).toBe("⌥ ⌥");
  });

  it("handles empty shortcuts and standalone tokens", () => {
    expect(shortcutKeyTokens("", true)).toEqual([]);
    expect(formatShortcutDisplay("", true)).toBe("未绑定");
    expect(formatShortcutToken("f12", true)).toBe("F12");
    expect(formatShortcutToken("BracketLeft", false)).toBe("[");
  });
});
