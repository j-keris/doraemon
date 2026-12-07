import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

class FakeNode {
  nodeType: number;
  parentNode: FakeElement | FakeShadowRoot | null = null;
  childNodes: FakeNode[] = [];

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.tagName === "HTML") return true;
      if (cur instanceof FakeShadowRoot) {
        cur = cur.host;
        continue;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  after(node: FakeNode): void {
    if (!this.parentNode) return;
    if (node.parentNode) node.remove();
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) {
      this.parentNode.childNodes.splice(idx + 1, 0, node);
      node.parentNode = this.parentNode;
    }
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(val: string) {
    super(3);
    this.nodeValue = val;
  }
}

class FakeClassList {
  private el: FakeElement;
  constructor(el: FakeElement) {
    this.el = el;
  }
  private list(): string[] {
    return (this.el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
  }
  contains(cls: string): boolean {
    return this.list().includes(cls);
  }
  add(...names: string[]): void {
    const set = new Set(this.list());
    for (const n of names) if (n) set.add(n);
    this.el.setAttribute("class", Array.from(set).join(" "));
  }
  remove(...names: string[]): void {
    const rm = new Set(names);
    this.el.setAttribute(
      "class",
      this.list()
        .filter((c) => !rm.has(c))
        .join(" "),
    );
  }
  toggle(name: string, force?: boolean): boolean {
    const has = this.contains(name);
    const next = force !== undefined ? force : !has;
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
}

class FakeShadowRoot extends FakeNode {
  host: FakeElement;
  constructor(host: FakeElement) {
    super(11);
    this.host = host;
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  querySelector(sel: string): FakeElement | null {
    return queryFirstIn(this, sel);
  }
  getElementById(id: string): FakeElement | null {
    return findById(this, id);
  }
  set innerHTML(html: string) {
    for (const c of [...this.childNodes]) c.remove();
    parseHtmlInto(this, html);
  }
}

const DEFAULT_BLOCK_TAGS = new Set([
  "DIV",
  "P",
  "SECTION",
  "ARTICLE",
  "ASIDE",
  "MAIN",
  "HEADER",
  "FOOTER",
  "NAV",
  "UL",
  "OL",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "FORM",
  "BLOCKQUOTE",
  "FIGURE",
  "FIGCAPTION",
  "TABLE",
  "TR",
  "TD",
  "TH",
  "DT",
  "DD",
  "DL",
  "SUMMARY",
  "DETAILS",
  "BODY",
  "HTML",
]);

class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  shadowRoot: FakeShadowRoot | null = null;
  classList: FakeClassList;
  rect = { top: 40, bottom: 70, left: 0, right: 180, width: 180, height: 30 };

  constructor(tag: string) {
    super(1);
    this.tagName = tag.toUpperCase();
    this.classList = new FakeClassList(this);
  }

  get id(): string {
    return this.attrs.get("id") || "";
  }
  set id(v: string) {
    this.attrs.set("id", v);
  }
  get className(): string {
    return this.attrs.get("class") || "";
  }
  set className(v: string) {
    this.attrs.set("class", v);
  }
  get hidden(): boolean {
    return this.attrs.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }
  get isContentEditable(): boolean {
    const ce = this.attrs.get("contenteditable");
    return ce === "true" || ce === "";
  }
  get title(): string {
    return this.attrs.get("title") || "";
  }
  set title(v: string) {
    this.attrs.set("title", v);
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof FakeText ? n.nodeValue : n instanceof FakeElement ? n.textContent : ""))
      .join("");
  }
  set textContent(v: string) {
    for (const c of [...this.childNodes]) c.remove();
    if (v) this.appendChild(new FakeText(v));
  }
  set innerHTML(html: string) {
    for (const c of [...this.childNodes]) c.remove();
    parseHtmlInto(this, html);
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? "") : null;
  }
  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
    if (name === "style") {
      this.style = parseInlineStyle(val);
    }
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = String(val);
    }
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "style") this.style = {};
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  attachShadow(): FakeShadowRoot {
    this.shadowRoot = new FakeShadowRoot(this);
    return this.shadowRoot;
  }
  getBoundingClientRect() {
    if (this.style.width === "1px" && this.style.height === "1px") {
      return { top: 0, bottom: 1, left: 0, right: 1, width: 1, height: 1 };
    }
    return this.rect;
  }
  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => matchSimpleSelector(this, part));
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    return queryFirstIn(this, selector);
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement | FakeShadowRoot) => {
      for (const c of node.children) {
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  addEventListener() {}
}

function matchSimpleSelector(el: FakeElement, sel: string): boolean {
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
  const attrOnly = /^\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/.exec(sel);
  if (attrOnly) {
    const [, attr, expected] = attrOnly;
    if (expected === undefined) return el.hasAttribute(attr);
    return el.getAttribute(attr) === expected;
  }
  const tagAttr = /^([a-z0-9-]+)\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/i.exec(sel);
  if (tagAttr) {
    const [, tag, attr, expected] = tagAttr;
    if (el.tagName !== tag.toUpperCase()) return false;
    if (expected === undefined) return el.hasAttribute(attr);
    return el.getAttribute(attr) === expected;
  }
  if (/^[a-z0-9-]+$/i.test(sel)) {
    return el.tagName === sel.toUpperCase();
  }
  return false;
}

function queryFirstIn(root: FakeElement | FakeShadowRoot, sel: string): FakeElement | null {
  for (const c of root.children) {
    if (c.matches(sel)) return c;
    const hit = queryFirstIn(c, sel);
    if (hit) return hit;
  }
  return null;
}

function findById(root: FakeElement | FakeShadowRoot, id: string): FakeElement | null {
  for (const c of root.children) {
    if (c.id === id) return c;
    const hit = findById(c, id);
    if (hit) return hit;
  }
  return null;
}

function parseInlineStyle(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of raw.split(";")) {
    const idx = decl.indexOf(":");
    if (idx < 0) continue;
    const prop = decl
      .slice(0, idx)
      .trim()
      .toLowerCase()
      .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
    const val = decl.slice(idx + 1).trim();
    if (prop) out[prop] = val;
  }
  return out;
}

const VOID_TAGS = new Set([
  "AREA",
  "BASE",
  "BR",
  "COL",
  "EMBED",
  "HR",
  "IMG",
  "INPUT",
  "LINK",
  "META",
  "PARAM",
  "SOURCE",
  "TRACK",
  "WBR",
  "PATH",
  "RECT",
  "CIRCLE",
  "USE",
]);

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#91;/g, "[")
    .replace(/&#39;/g, "'");
}

function parseHtmlInto(root: FakeElement | FakeShadowRoot, html: string): void {
  const stack: Array<FakeElement | FakeShadowRoot> = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0].startsWith("<!--")) continue;
    const cur = stack[stack.length - 1];
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        const node = stack[i];
        if (node instanceof FakeElement && node.tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toUpperCase();
      const el = new FakeElement(tag);
      const attrStr = m[3] || "";
      const attrRe = /([a-zA-Z0-9_:@-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const name = am[1].toLowerCase();
        const val = am[2] ?? am[3] ?? am[4] ?? "";
        el.setAttribute(name, decodeEntities(val));
      }
      cur.appendChild(el);
      const selfClosing = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (!selfClosing) {
        stack.push(el);
      }
    } else if (m[5]) {
      cur.appendChild(new FakeText(decodeEntities(m[5])));
    }
  }
}

interface PortMock {
  sentBatches: Array<{ requestId: string; targetLang: string; items: Array<{ id: number; text: string }> }>;
  emit: (msg: Record<string, unknown>) => void;
  disconnect: () => void;
}

function loadContentScript(bodyHtml: string, opts?: { title?: string; lang?: string; hostname?: string }) {
  const htmlEl = new FakeElement("html");
  if (opts?.lang) htmlEl.setAttribute("lang", opts.lang);
  const bodyEl = new FakeElement("body");
  htmlEl.appendChild(bodyEl);
  parseHtmlInto(bodyEl, bodyHtml);

  const portListeners: Array<(msg: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const sentBatches: PortMock["sentBatches"] = [];

  const mockPort = {
    postMessage(msg: Record<string, unknown>) {
      if (msg.type === "TRANSLATE_BATCH") {
        sentBatches.push({
          requestId: String(msg.requestId),
          targetLang: String(msg.targetLang),
          items: msg.items as Array<{ id: number; text: string }>,
        });
      }
    },
    onMessage: {
      addListener(fn: (msg: unknown) => void) {
        portListeners.push(fn);
      },
    },
    onDisconnect: {
      addListener(fn: () => void) {
        disconnectListeners.push(fn);
      },
    },
  };

  let hookApi: Record<string, unknown> | null = null;
  const documentMock = {
    documentElement: htmlEl,
    body: bodyEl,
    title: opts?.title ?? "",
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const sandbox: Record<string, unknown> = {
    document: documentMock,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    innerHeight: 1200,
    location: { hostname: opts?.hostname ?? "appstorrent.ru" },
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle(el: FakeElement) {
      const display = el.style.display || (DEFAULT_BLOCK_TAGS.has(el.tagName) ? "block" : "inline");
      return {
        display,
        visibility: el.style.visibility || "visible",
        opacity: el.style.opacity || "1",
        overflow: el.style.overflow || "visible",
        overflowX: el.style.overflowX || "visible",
        clip: el.style.clip || "auto",
        clipPath: el.style.clipPath || "none",
      };
    },
    chrome: {
      runtime: {
        connect: () => mockPort,
        sendMessage: () => {},
        onMessage: { addListener() {} },
        lastError: null,
      },
      storage: { local: { set() {} } },
    },
    __DORAEMON_TRANSLATE_TEST_HOOK__(api: Record<string, unknown>) {
      hookApi = api;
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  const src = readFileSync(
    resolve(process.cwd(), "extensions/doraemon-translate/content.js"),
    "utf8",
  );
  vm.runInNewContext(src, sandbox, { filename: "content.js" });

  return {
    api: hookApi as unknown as {
      state: Record<string, unknown>;
      collectCandidates: (root?: FakeElement) => Array<{ kind: string; el?: FakeElement; node?: FakeText; attrName?: string; text: string }>;
      registerCandidates: (cands: unknown[]) => void;
      startTranslation: (o?: Record<string, unknown>) => void;
      stopTranslation: () => void;
      setDisplayMode: (m: string) => void;
      flushQueue: () => void;
      shouldSkipText: (raw: string, eff: string, req: string) => boolean;
      splitLongText: (t: string, max?: number) => string[];
    },
    body: bodyEl,
    document: documentMock,
    port: {
      sentBatches,
      emit(msg: Record<string, unknown>) {
        for (const fn of portListeners) fn(msg);
      },
      disconnect() {
        for (const fn of disconnectListeners) fn();
      },
    } as PortMock,
  };
}

const APPSTORRENT_FIXTURE = `
<div class="wrapper">
  <aside class="main">
    <div class="container">
      <div class="logo">
        <a href="/" class="logo-mark" aria-label="appstorrent">
          <span class="logo-mark__text"><span class="logo-mark__apps">apps</span><span class="logo-mark__torrent">torrent</span></span>
        </a>
      </div>
      <nav>
        <div class="combi">
          <a href="/programs/" class="nav-link"><i class="icons-programs"></i><span class="body-2">Программы</span></a>
          <div class="dropnav">
            <div class="dropdown-menu-category" id="progDropdown" style="display: none;">
              <ul class="menu">
                <li class="menu-item menu-item-has-children">
                  <a href="/programs/music/" class="menu-item-has-children-link">Аудио и музыка <i class="icon-next" aria-hidden="true"></i></a>
                  <ul class="submenu">
                    <li class="menu-item"><a href="/programs/music/audioplayers/">Аудиоплееры</a></li>
                  </ul>
                </li>
              </ul>
            </div>
          </div>
        </div>
        <a href="/os/" class="nav-link"><i class="icons-os"></i><span class="body-2">Версии ОС</span></a>
        <a href="/articles/" class="nav-link"><i class="icons-articles"></i><span class="body-2">Статьи</span></a>
        <a href="/goods/" class="nav-link"><i class="icons-goods"></i><span class="body-2">Товары</span></a>
      </nav>
      <div class="fav"><p class="caption-1">Избранные и закрытые публикации будут доступны после регистрации</p></div>
      <div class="footer">
        <div class="don caption-1 linkbtm">
          <a href="/copyright-holders.html">Правообладателям (DMCA)</a>,
          <a href="/policy.html">Конфиденциальность</a>,
          <a href="/contacts.html">Контакты</a>,
          <a href="/donate.html">Донат ❤️</a>
        </div>
      </div>
    </div>
  </aside>
  <main>
    <header>
      <div class="left" id="blocksearch">
        <form action="/" method="GET" class="search-box">
          <input id="story" type="search" placeholder="Поиск по сайту">
          <span class="search-box__kbd">⌘ K</span>
        </form>
        <div class="search-suggestions" id="searchSuggestions" hidden>
          <a class="search-pill"><span class="search-pill__label">Архиваторы</span></a>
        </div>
      </div>
      <div class="right guest-header-actions">
        <div class="guest-actions">
          <a href="#" id="auth_link" class="button medium guest-login">Войти</a>
        </div>
      </div>
    </header>
    <div class="auth-popup-block" id="authPopup" style="visibility: hidden;">
      <h2>Вход</h2>
      <input placeholder="Электронная почта" type="email">
      <a href="#" class="lost-pass-form"><span class="body-2">Забыли пароль?</span></a>
      <button type="submit" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0px, 0px, 0px, 0px);">HiddenSubmit</button>
      <span class="form-politic">Регистрируясь, вы принимаете <a href="/agreement.html">Пользовательское соглашение</a> и <a href="/policy.html">Политику конфиденциальности</a>.</span>
    </div>
    <div class="main-anounce">
      <div class="cs-text-inner">
        <span class="subtitle-slider">ТОВАР</span>
        <h2>Выгодная подписка Office 365 на ваш аккаунт Microsoft</h2>
        <a href="/365-office.html"><button class="big-slider">Подробнее...</button></a>
      </div>
    </div>
    <section class="main-page">
      <div class="title"><h2>Программы</h2><a href="/programs/">См.все</a></div>
      <div class="card-grid">
        <article class="soft-item">
          <div class="container">
            <div class="update"><div class="icon tippy" title="Обновлено"><i class="icon-update"></i></div></div>
            <div class="size"><div class="marker tippy" title="Размер файлов: 23 МБ">23 МБ</div></div>
            <div class="subtitle"><a href="/781-lunar-pro.html"><h2 class="body-2">Lunar Pro</h2></a></div>
            <div class="info">
              <div class="caption-1 version">7.0.0b50</div>
              <span class="caption-1 architecture">ARM, x86 (64-bit)</span>
              <span class="caption-1 category"><span class="tags_plugin"><a href="/programs/utilities/service/tweaks/">Настройка системы</a></span></span>
            </div>
          </div>
        </article>
      </div>
    </section>
    <section class="main-page">
      <div class="title"><h2>Игры</h2><a href="/games/">См.все</a></div>
      <div class="card-grid">
        <article class="games-item">
          <div class="container">
            <div class="size"><div class="marker tippy" title="Размер файлов: 26 ГБ">26 ГБ</div></div>
            <div class="info">
              <a href="/6189.html" class="link-title"><h2 class="body-2">The Legend of Zelda: Ocarina of Time</h2></a>
              <span class="caption-1 category">
                <span class="tags_plugin"><a href="/games/action/">Экшен</a><a href="/games/">Игры</a><a href="/games/puzzle/">Головоломки</a></span>
              </span>
              <div class="caption-1 version">2026.11.20</div>
            </div>
          </div>
        </article>
      </div>
    </section>
  </main>
</div>
`;

describe("Browser extension DOM collector & renderer (appstorrent.ru coverage)", () => {
  it("captures sidebar nav, footer links, header button/placeholder, slider badge/button, See All, card categories & tooltips", () => {
    const env = loadContentScript(APPSTORRENT_FIXTURE, {
      title: "appstorrent - игры и программы для macOS",
      lang: "ru",
      hostname: "appstorrent.ru",
    });

    const candidates = env.api.collectCandidates(env.body);
    const texts = candidates.map((c) => c.text);

    // Document title
    expect(texts).toContain("appstorrent - игры и программы для macOS");
    // Sidebar nav items (previously excluded by closest("nav"))
    expect(texts).toContain("Программы");
    expect(texts).toContain("Версии ОС");
    expect(texts).toContain("Статьи");
    expect(texts).toContain("Товары");
    // Sidebar fav paragraph & footer links (previously outside article/main/section)
    expect(texts).toContain("Избранные и закрытые публикации будут доступны после регистрации");
    expect(texts).toContain("Правообладателям (DMCA)");
    expect(texts).toContain("Конфиденциальность");
    expect(texts).toContain("Контакты");
    expect(texts).toContain("Донат ❤️");
    // Header search input placeholder & login button
    expect(candidates.some((c) => c.kind === "attr" && c.attrName === "placeholder" && c.text === "Поиск по сайту")).toBe(true);
    expect(texts).toContain("Войти");
    // Hero banner badge, headline, CTA button
    expect(texts).toContain("ТОВАР");
    expect(texts).toContain("Выгодная подписка Office 365 на ваш аккаунт Microsoft");
    expect(texts).toContain("Подробнее...");
    // Section headings & "См.все" links
    expect(texts).toContain("См.все");
    expect(texts).toContain("Игры");
    // Card size markers, tooltips, and category tags (each tag individually!)
    expect(texts).toContain("23 МБ");
    expect(texts).toContain("26 ГБ");
    expect(candidates.some((c) => c.kind === "attr" && c.attrName === "title" && c.text === "Обновлено")).toBe(true);
    expect(candidates.some((c) => c.kind === "attr" && c.attrName === "title" && c.text === "Размер файлов: 23 МБ")).toBe(true);
    expect(texts).toContain("Настройка системы");
    expect(texts).toContain("Экшен");
    expect(texts).toContain("Головоломки");

    // Must NOT glue separate <a> tags together
    expect(texts).not.toContain("ЭкшенИгрыГоловоломки");
    // Must skip version numbers, keyboard shortcuts, and hidden panels until opened
    expect(texts).not.toContain("7.0.0b50");
    expect(texts).not.toContain("2026.11.20");
    expect(texts).not.toContain("⌘ K");
    expect(texts).not.toContain("Аудио и музыка");
    expect(texts).not.toContain("Архиваторы");
    expect(texts).not.toContain("Вход");
    expect(texts).not.toContain("HiddenSubmit");

    // Brand logo "appstorrent" kept together and filtered by shouldSkipText
    expect(texts).not.toContain("apps");
    expect(texts).not.toContain("torrent");
    expect(env.api.shouldSkipText("appstorrent", "zh-CN", "auto")).toBe(true);
  });

  it("discovers newly revealed dropdowns and auth modals when hidden/style attributes change", () => {
    const env = loadContentScript(APPSTORRENT_FIXTURE, { lang: "ru", hostname: "appstorrent.ru" });

    // Reveal category dropdown, search suggestions, and auth popup
    const progDropdown = env.body.querySelector("#progDropdown")!;
    progDropdown.setAttribute("style", "display: block;");
    const searchSug = env.body.querySelector("#searchSuggestions")!;
    searchSug.hidden = false;
    const authPopup = env.body.querySelector("#authPopup")!;
    authPopup.setAttribute("style", "visibility: visible;");

    const texts = env.api.collectCandidates(env.body).map((c) => c.text);
    expect(texts).toContain("Аудио и музыка");
    expect(texts).toContain("Аудиоплееры");
    expect(texts).toContain("Архиваторы");
    expect(texts).toContain("Вход");
    expect(texts).toContain("Электронная почта");
    expect(texts).toContain("Забыли пароль?");
    // Coherent prose sentence with inline <a> links stays intact as one unit
    expect(texts).toContain(
      "Регистрируясь, вы принимаете Пользовательское соглашение и Политику конфиденциальности.",
    );
    // 1x1 sr-only button stays skipped
    expect(texts).not.toContain("HiddenSubmit");
  });

  it("handles mixed containers (direct text + nested block), inline code, and open Shadow DOM", () => {
    const html = `
      <div>
        <ul>
          <li id="mixed">Category Label <ul><li><a href="#">Nested Item</a></li></ul></li>
        </ul>
        <p id="with-code">Run <code>brew install doraemon</code> to start.</p>
        <p id="only-code"><code>pure_code_identifier</code></p>
        <div id="shadow-host"></div>
      </div>
    `;
    const env = loadContentScript(html, { lang: "en", hostname: "example.com" });
    const host = env.body.querySelector("#shadow-host")!;
    const sr = host.attachShadow();
    const shadowCard = env.document.createElement("div");
    shadowCard.innerHTML = `<span class="title">Shadow Component Heading</span>`;
    sr.appendChild(shadowCard);

    const cands = env.api.collectCandidates(env.body);
    const texts = cands.map((c) => c.text);

    expect(cands.some((c) => c.kind === "text" && c.text === "Category Label")).toBe(true);
    expect(texts).toContain("Nested Item");
    expect(texts).toContain("Run brew install doraemon to start.");
    expect(texts).not.toContain("pure_code_identifier");
    expect(texts).toContain("Shadow Component Heading");
  });

  it("deduplicates repeated strings in flight, retries omitted IDs, preserves icons in replace mode, and restores cleanly", () => {
    const html = `
      <div class="list">
        <a id="a1" href="/1">См.все</a>
        <a id="a2" href="/2">См.все</a>
        <a id="icon-link" href="/music">Аудио и музыка <i class="icon-next" aria-hidden="true"></i></a>
        <h2 id="brand">Lunar Pro</h2>
        <input id="q" placeholder="Поиск по сайту">
      </div>
    `;
    const env = loadContentScript(html, { lang: "ru", hostname: "appstorrent.ru" });

    env.api.startTranslation({ targetLang: "zh-CN", displayMode: "bilingual" });
    env.api.flushQueue();

    expect(env.port.sentBatches.length).toBe(1);
    const firstBatch = env.port.sentBatches[0];
    // "См.все" appears twice in DOM, but must only be sent ONCE to AI!
    expect(firstBatch.items.filter((it) => it.text === "См.все").length).toBe(1);

    const byText = new Map(firstBatch.items.map((it) => [it.text, it.id]));

    // Emit translations for everything EXCEPT "Аудио и музыка" (simulate LLM dropping an ID)
    env.port.emit({ type: "ITEM", requestId: firstBatch.requestId, id: byText.get("См.все"), t: "查看全部" });
    env.port.emit({ type: "ITEM", requestId: firstBatch.requestId, id: byText.get("Lunar Pro"), t: "Lunar Pro" });
    env.port.emit({ type: "ITEM", requestId: firstBatch.requestId, id: byText.get("Поиск по сайту"), t: "搜索网站" });
    env.port.emit({ type: "DONE", requestId: firstBatch.requestId, effectiveTarget: "zh-CN" });

    // Both "См.все" links received translation simultaneously
    expect(env.body.querySelector("#a1")!.textContent).toContain("查看全部");
    expect(env.body.querySelector("#a2")!.textContent).toContain("查看全部");
    // Unchanged brand name ("Lunar Pro" -> "Lunar Pro") must NOT duplicate in bilingual mode
    expect(env.body.querySelector("#brand")!.textContent).toBe("Lunar Pro");
    // Input placeholder updated in bilingual mode
    expect(env.body.querySelector("#q")!.getAttribute("placeholder")).toBe("Поиск по сайту · 搜索网站");

    // Flush the auto-requeued omitted item ("Аудио и музыка")
    env.api.flushQueue();
    expect(env.port.sentBatches.length).toBe(2);
    const retryBatch = env.port.sentBatches[1];
    expect(retryBatch.items.map((i) => i.text)).toEqual(["Аудио и музыка"]);

    env.port.emit({ type: "ITEM", requestId: retryBatch.requestId, id: retryBatch.items[0].id, t: "音频与音乐" });
    env.port.emit({ type: "DONE", requestId: retryBatch.requestId, effectiveTarget: "zh-CN" });

    // In bilingual mode, translation appears BEFORE the trailing <i class="icon-next"> icon!
    const iconLink = env.body.querySelector("#icon-link")!;
    const lastChild = iconLink.childNodes[iconLink.childNodes.length - 1];
    expect(lastChild instanceof FakeElement && lastChild.tagName === "I").toBe(true);
    expect(iconLink.textContent).toContain("音频与音乐");

    // Switch to replace mode: icon <i> must be preserved intact while text updates!
    env.api.setDisplayMode("replace");
    expect(iconLink.querySelector("i")!.classList.contains("icon-next")).toBe(true);
    expect(iconLink.textContent.trim()).toBe("音频与音乐");
    expect(env.body.querySelector("#q")!.getAttribute("placeholder")).toBe("搜索网站");

    // Stop translation: everything restores cleanly to original Russian
    env.api.stopTranslation();
    expect(env.body.querySelector("#a1")!.textContent).toBe("См.все");
    expect(env.body.querySelector("#a2")!.textContent).toBe("См.все");
    expect(iconLink.textContent.trim()).toBe("Аудио и музыка");
    expect(iconLink.querySelector("i")!.classList.contains("icon-next")).toBe(true);
    expect(env.body.querySelector("#q")!.getAttribute("placeholder")).toBe("Поиск по сайту");
  });

  it("splits very long paragraphs into translatable chunks instead of dropping them", () => {
    const longParagraph = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1} with enough Russian and English text to test chunking cleanly.`).join(" ");
    const env = loadContentScript(`<p id="long">${longParagraph}</p>`, { lang: "en", hostname: "example.com" });

    const chunks = env.api.splitLongText(longParagraph, 600);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.length <= 600)).toBe(true);

    env.api.startTranslation({ targetLang: "zh-CN", displayMode: "replace" });
    env.api.flushQueue();
    const sent = env.port.sentBatches.flatMap((b) => b.items);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent.every((it) => it.text.length <= 2800)).toBe(true);
  });

  it("recovers cleanly when MV3 service worker disconnects port mid-flight", () => {
    const html = `<p id="p1">First paragraph for disconnect test.</p>`;
    const env = loadContentScript(html, { lang: "en", hostname: "example.com" });

    env.api.startTranslation({ targetLang: "zh-CN", displayMode: "replace" });
    env.api.flushQueue();
    expect(env.port.sentBatches.length).toBe(1);

    // Simulate MV3 service worker disconnecting before DONE
    env.port.disconnect();
    env.api.flushQueue();
    expect(env.port.sentBatches.length).toBe(2);

    const retryBatch = env.port.sentBatches[1];
    env.port.emit({ type: "ITEM", requestId: retryBatch.requestId, id: retryBatch.items[0].id, t: "断连恢复后的第一段。" });
    env.port.emit({ type: "DONE", requestId: retryBatch.requestId, effectiveTarget: "zh-CN" });

    expect(env.body.querySelector("#p1")!.textContent).toBe("断连恢复后的第一段。");
  });
});
