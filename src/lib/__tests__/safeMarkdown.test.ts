import { describe, expect, it } from "vitest";
import { renderSafeMarkdown } from "@/lib/safeMarkdown";

describe("renderSafeMarkdown", () => {
  it("escapes inline HTML/CSS injection after raw-block tags without triggering inRawBlock", () => {
    const codeBypass = renderSafeMarkdown("x <code><span/data-test=1>hi</span>");
    expect(codeBypass).not.toContain("<span");
    expect(codeBypass).toContain("&lt;code&gt;");
    expect(codeBypass).toContain("&lt;span/data-test=1&gt;");

    const preStyle = renderSafeMarkdown("<pre><style/x>body{display:none}</style></pre>");
    expect(preStyle).not.toContain("<style");
    expect(preStyle).toContain("&lt;style/x&gt;");

    const inlinePreStyle = renderSafeMarkdown("x <pre><style/x>body{display:none}</style></pre>");
    expect(inlinePreStyle).not.toContain("<style");
    expect(inlinePreStyle).toContain("&lt;style/x&gt;");

    const scriptImg = renderSafeMarkdown("<script><img/src=https://evil.test/x.png></script>");
    expect(scriptImg).not.toContain("<script");
    expect(scriptImg).not.toContain("<img");
    expect(scriptImg).toContain("&lt;img/src=https://evil.test/x.png&gt;");

    const inlineScriptImg = renderSafeMarkdown("x <script><img/src=https://evil.test/x.png></script>");
    expect(inlineScriptImg).not.toContain("<script");
    expect(inlineScriptImg).not.toContain("<img");
    expect(inlineScriptImg).toContain("&lt;script&gt;&lt;img/src=");
    expect(inlineScriptImg).toContain("&lt;/script&gt;");

    const kbdLink = renderSafeMarkdown("<kbd><a/href=javascript:alert(1)>click</a></kbd>");
    expect(kbdLink).not.toContain("<a");
    expect(kbdLink).not.toContain("<kbd>");
    expect(kbdLink).toContain("&lt;a/href=javascript:alert(1)&gt;");
  });

  it("blocks unsafe link/image schemes and downgrades remote images when configured", () => {
    const jsLink = renderSafeMarkdown("[click](javascript:alert(1))");
    expect(jsLink).not.toContain("<a ");
    expect(jsLink).not.toContain("javascript:");
    expect(jsLink).toContain("click");

    const mailtoImg = renderSafeMarkdown("![img](mailto:a@b.com)");
    expect(mailtoImg).not.toContain("<img");
    expect(mailtoImg).toContain("已拦截图片");

    const blockedRemote = renderSafeMarkdown("![img](https://evil.test/a.png)", {
      blockRemoteImages: true,
    });
    expect(blockedRemote).not.toContain("<img");
    expect(blockedRemote).toContain('<a href="https://evil.test/a.png"');

    const allowedRemote = renderSafeMarkdown("![img](https://example.test/a.png)");
    expect(allowedRemote).toContain('<img src="https://example.test/a.png"');

    const relativeImg = renderSafeMarkdown("![local](./a.png)", { blockRemoteImages: true });
    expect(relativeImg).toContain('<img src="./a.png"');
  });

  it("renders normal markdown features including code, safe links, autolinks, and GFM task lists", () => {
    const md = [
      "**bold** and `<code>` and [docs](https://example.com) and <https://example.org>",
      "",
      "```ts",
      "const x = '<tag>';",
      "```",
      "",
      "- [x] done",
      "- [ ] todo",
    ].join("\n");

    const html = renderSafeMarkdown(md);
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>&lt;code&gt;</code>");
    expect(html).toContain('<a href="https://example.com"');
    expect(html).toContain('<a href="https://example.org"');
    expect(html).toContain('<code class="language-ts">');
    expect(html).toContain("&lt;tag&gt;");
    expect(html).toContain('type="checkbox" disabled checked');
    expect(html).toContain('type="checkbox" disabled  class=');
    expect(html).toContain("done");
    expect(html).toContain("todo");
  });
});
