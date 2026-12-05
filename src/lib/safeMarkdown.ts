import { Marked, type RendererObject } from "marked";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Allows http(s), mailto, hash fragments, and scheme-less relative URLs.
 * Blocks javascript:, data:, vbscript:, and control-character obfuscated schemes.
 */
export function isSafeMarkdownUrl(rawUrl: string): boolean {
  // Strip ASCII control characters and whitespace before scheme inspection
  const cleaned = rawUrl.replace(/[\u0000-\u0020\u007f]+/g, "").trim();
  if (!cleaned) return false;
  if (cleaned.startsWith("#") || cleaned.startsWith("/")) {
    // Reject protocol-relative URLs like //evil.com
    return !cleaned.startsWith("//");
  }
  const schemeMatch = cleaned.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!schemeMatch) {
    // Relative path without explicit scheme
    return true;
  }
  const scheme = schemeMatch[1].toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

function createSafeRenderer(): RendererObject {
  return {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!href || !isSafeMarkdownUrl(href)) {
        return `<span class="underline decoration-dotted opacity-70" title="已拦截不安全链接">${label}</span>`;
      }
      const safeHref = escapeHtml(href);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${safeHref}"${titleAttr} target="_blank" rel="noopener noreferrer" class="text-[var(--accent)] underline underline-offset-2 hover:opacity-80">${label}</a>`;
    },
    image({ href, title, text }) {
      const alt = escapeHtml(text || "");
      if (!href || !isSafeMarkdownUrl(href)) {
        return `<span class="text-[11px] opacity-60">[已拦截图片: ${alt || "不安全地址"}]</span>`;
      }
      const safeHref = escapeHtml(href);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${safeHref}" alt="${alt}"${titleAttr} loading="lazy" class="my-1.5 max-w-full rounded-lg border border-black/10 dark:border-white/10" />`;
    },
    checkbox({ checked }) {
      return `<input type="checkbox" disabled ${checked ? "checked" : ""} class="mr-1.5 align-middle accent-[var(--accent)]" />`;
    },
  };
}

const safeMarked = new Marked({
  gfm: true,
  breaks: true,
  renderer: createSafeRenderer(),
});

/**
 * Converts Markdown into sanitized HTML with raw HTML escaped
 * and unsafe URL schemes (javascript:, data:, vbscript:) blocked.
 */
export function renderSafeMarkdown(markdown: string): string {
  if (!markdown) return "";
  const rendered = safeMarked.parse(markdown, { async: false });
  return typeof rendered === "string" ? rendered : "";
}
