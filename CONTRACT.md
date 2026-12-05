# Doraemon Shared Architecture & IPC Contract

- **Repo**: `/Users/juanpk/www/doraemon`
- **Stack**: Rust + Tauri v2 (`src-tauri/`) + React 19 + TypeScript + Vite + Tailwind CSS v4 (`src/`) + Vitest
- **Rust toolchain path**: Always run `export PATH="$HOME/.cargo/bin:$PATH"` before `cargo` commands.
- **Reference codebase (READ-ONLY!)**: `/Users/juanpk/www/devoo` contains battle-tested macOS implementations for clipboard history, region screenshot, pin windows, OCR, and macOS permission URLs:
  - Clipboard backend: `/Users/juanpk/www/devoo/public/services/clipboard-history/` (`macos-clipboard.m`, `classifier.js`, `privacy.js`, `transforms.js`, `paste.js`)
  - Clipboard UI: `/Users/juanpk/www/devoo/src/features/clipboard/` (`ClipboardPanel.tsx`, `ClipCard.tsx`, `useClipboardItems.ts`)
  - Screenshot backend: `/Users/juanpk/www/devoo/public/services/region-screenshot/` (`macos-snapshot.swift`, `capture.js`, `pin-manager.js`)
  - Screenshot UI: `/Users/juanpk/www/devoo/src/features/screenshot/` (`RegionScreenshotOverlay.tsx`, `ScreenshotToolbar.tsx`, `PinView.tsx`, `screenshotColors.ts`) & `/Users/juanpk/www/devoo/src/shared/regionScreenshot.ts`
  - Permissions: `/Users/juanpk/www/devoo/public/services/system-permissions.js`
  - Never modify `/Users/juanpk/www/devoo`.

## Strict Rules
1. Follow Ponytail style: smallest complete, clean implementation that fully satisfies the feature. No bloat or speculative abstractions.
2. Mark any intentional platform/MVP shortcut with a one-line comment: `// shortcut: <limit>, <when to upgrade>`
3. Keep all file edits STRICTLY inside your owned files. Do NOT modify `src-tauri/src/lib.rs`, `src-tauri/src/models.rs`, `src-tauri/src/db.rs`, `src/types/tools.ts`, `src/lib/tauri.ts`, `src/lib/toolRegistry.ts`, `src/App.tsx`, or `package.json` unless coordinated with the coordinator.
4. Preserve exact `#[tauri::command]` function signatures and parameter names matching `src/lib/tauri.ts` (Tauri v2 maps Rust `snake_case` args to JS `camelCase` keys automatically).
5. All shared Rust structs live in `src-tauri/src/models.rs` and use `#[serde(rename_all = "camelCase")]`.
6. Every tool component uses `export default function XxxTool()` matching the lazy imports in `src/App.tsx`.
7. Reuse `ToolShell`, `SectionCard`, `CopyButton`, `Button`, `Badge`, `EmptyState`, `NativeOnlyNotice`, `formatBytes`, `formatRelativeTime` from `@/components/ui`, and use CSS variables (`--bg-app`, `--bg-sidebar`, `--bg-surface`, `--bg-subtle`, `--border-color`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent`) + Tailwind `dark:` variants so both light and dark themes look crisp and consistent.
8. Add macOS compatibility (`#[cfg(target_os = "macos")]`) plus clean Windows/Linux cross-platform fallbacks (`#[cfg(target_os = "windows")]` / `#[cfg(not(any(...)))]`) with clear actionable error messages if an optional binary is missing.
9. Never use `eval` or `new Function`. Validate/sanitize all paths, PIDs, shell inputs, and Markdown HTML output.
10. Write small, focused unit tests for non-trivial logic (Rust `#[cfg(test)]` modules / Vitest `src/lib/__tests__/*.test.ts`).

## Window Routing (`src/App.tsx`)
- Main window: `/` (label `main`)
- Floating Command Palette: `/?window=palette` (label `palette`)
- Fullscreen Capture Overlay: `/?window=capture&mode=screenshot|color|ocr|qr` (label `capture`)
- Floating Pin Image: `/?window=pin&id=<pinId>` (label `pin-<pinId>`)
- Floating Sticky Note: `/?window=note&id=<noteId>` (label `note-<noteId>`)

## Tauri Events
- `doraemon://navigate` -> payload: `ToolId` string
- `doraemon://trigger-action` -> payload: `"screenshot" | "color-picker" | "ocr" | "pin-clipboard"`
- `doraemon://handoff` -> payload: `{ target: ToolId, imageDataUrl?: string, text?: string, colorHex?: string }`
- `doraemon://clipboard-updated` -> emitted when clipboard watcher captures a new entry
- `doraemon://keep-awake-changed` -> emitted with `KeepAwakeStatus` when toggled/expired
- `doraemon://capture-ready` -> emitted with `CaptureSnapshot` when overlay opens
- `doraemon://note-updated` -> emitted with `StickyNote` when edited in floating note window or main panel
