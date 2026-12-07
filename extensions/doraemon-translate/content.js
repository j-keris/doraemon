(() => {
  if (window.__DORAEMON_TRANSLATE_LOADED__) return;
  window.__DORAEMON_TRANSLATE_LOADED__ = true;

  const IS_TOP_FRAME = (() => {
    try {
      return window.self === window.top;
    } catch {
      return false;
    }
  })();

  const SKIP_SUBTREE_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEXTAREA",
    "INPUT",
    "SELECT",
    "OPTION",
    "OPTGROUP",
    "CODE",
    "PRE",
    "KBD",
    "SAMP",
    "VAR",
    "SVG",
    "MATH",
    "CANVAS",
    "AUDIO",
    "VIDEO",
    "IFRAME",
    "OBJECT",
    "EMBED",
    "TEMPLATE",
    "HEAD",
    "TITLE",
    "META",
    "LINK",
    "IMG",
    "PICTURE",
    "SOURCE",
    "TRACK",
    "BR",
    "HR",
    "WBR",
    "AREA",
    "MAP",
    "PARAM",
    "PROGRESS",
    "METER",
  ]);

  // Inside a prose block (e.g. <p>Run <code>npm test</code> now</p>), keep inline code/kbd text
  // so sentences stay coherent, while still skipping non-text tags.
  const EXTRACT_SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEXTAREA",
    "INPUT",
    "SELECT",
    "OPTION",
    "OPTGROUP",
    "SVG",
    "MATH",
    "CANVAS",
    "AUDIO",
    "VIDEO",
    "IFRAME",
    "OBJECT",
    "EMBED",
    "TEMPLATE",
    "HEAD",
    "TITLE",
    "META",
    "LINK",
  ]);

  const PHRASING_TAGS = new Set([
    "A",
    "ABBR",
    "B",
    "BDI",
    "BDO",
    "BR",
    "CITE",
    "CODE",
    "DATA",
    "DEL",
    "DFN",
    "EM",
    "FONT",
    "I",
    "INS",
    "KBD",
    "MARK",
    "Q",
    "S",
    "SAMP",
    "SMALL",
    "SPAN",
    "STRONG",
    "SUB",
    "SUP",
    "TIME",
    "U",
    "VAR",
    "WBR",
  ]);

  const PURE_STYLE_SPAN_TAGS = new Set([
    "SPAN",
    "B",
    "I",
    "EM",
    "STRONG",
    "MARK",
    "U",
    "S",
    "SMALL",
    "FONT",
    "SUB",
    "SUP",
  ]);

  const COMPACT_UI_TAGS = new Set([
    "A",
    "BUTTON",
    "LABEL",
    "SPAN",
    "STRONG",
    "EM",
    "B",
    "I",
    "SMALL",
    "SUMMARY",
    "DT",
    "TH",
    "TD",
    "LEGEND",
    "CAPTION",
  ]);

  const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);

  const BLOCK_DISPLAYS = new Set([
    "block",
    "flex",
    "grid",
    "table",
    "list-item",
    "flow-root",
    "table-row",
    "table-cell",
    "table-row-group",
    "table-header-group",
    "table-footer-group",
    "table-caption",
  ]);

  const FLEX_GRID_DISPLAYS = new Set(["flex", "inline-flex", "grid", "inline-grid"]);

  const SHADOW_STYLE_CSS = `
    @keyframes doraemonTrFadeIn{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:translateY(0)}}
    @keyframes doraemonTrShimmer{0%,100%{opacity:.35}50%{opacity:.85}}
    .doraemon-tr-block{display:block!important;margin-top:.38em!important;margin-bottom:.12em!important;padding-left:.65em!important;border-left:2px solid rgba(65,124,221,.52)!important;color:inherit!important;font-family:inherit!important;font-size:.96em!important;font-weight:normal!important;line-height:1.55!important;letter-spacing:normal!important;text-decoration:none!important;opacity:.9!important;white-space:pre-wrap!important;word-break:break-word!important;animation:doraemonTrFadeIn 160ms ease-out!important}
    .doraemon-tr-inline{display:inline!important;margin-left:.45em!important;padding-left:.45em!important;border-left:1.5px solid rgba(65,124,221,.45)!important;color:inherit!important;font-family:inherit!important;font-size:.94em!important;font-weight:inherit!important;opacity:.88!important;animation:doraemonTrFadeIn 160ms ease-out!important}
    .doraemon-tr-compact{display:inline!important;margin-left:.32em!important;color:inherit!important;font-family:inherit!important;font-size:.92em!important;font-weight:inherit!important;opacity:.82!important;animation:doraemonTrFadeIn 140ms ease-out!important}
    .doraemon-tr-loading{display:inline-flex!important;align-items:center!important;gap:5px!important;margin-top:.3em!important;margin-left:.35em!important;color:rgba(65,124,221,.85)!important;font-size:11.5px!important;line-height:1.2!important;user-select:none!important;animation:doraemonTrShimmer 1.1s ease-in-out infinite!important}
    .doraemon-tr-loading.doraemon-tr-loading-compact{margin-top:0!important;margin-left:.28em!important;gap:0!important;vertical-align:middle!important}
    .doraemon-tr-loading-dot{display:inline-block!important;width:5px!important;height:5px!important;border-radius:999px!important;background:#417cdd!important}
    .doraemon-tr-replaced{animation:doraemonTrFadeIn 150ms ease-out!important}
  `;

  const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff]/g;
  const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/g;
  const LETTER_RE = /\p{L}/gu;
  const ASCII_WORD_RE = /[A-Za-z]{2,}/g;
  const URL_OR_VER_RE = /^(?:https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|v?\d+(?:\.\d+){1,4}(?:[-+][\w.]+)?)$/i;

  const MAX_SINGLE_CHUNK_CHARS = 2800;
  const MAX_BLOCK_CHARS = 20000;
  const MAX_RETRIES = 2;

  const SITE_BRAND = (() => {
    try {
      const host = (window.location.hostname || "").toLowerCase().replace(/^www\./, "");
      const parts = host.split(".").filter(Boolean);
      const label = parts.length >= 2 ? parts[parts.length - 2] : parts[0] || "";
      return label.length >= 4 ? label : "";
    } catch {
      return "";
    }
  })();

  const state = {
    active: false,
    targetLang: "auto",
    effectiveTarget: "zh-CN",
    targetLocked: false,
    displayMode: "bilingual", // "bilingual" | "replace"
    nextId: 1,
    blocks: new Map(), // blockId -> BlockRecord
    dispatchUnits: new Map(), // dispatchId -> { blockId, chunkIdx, text, requestId, retries }
    elToId: new WeakMap(),
    textNodeToId: new WeakMap(),
    attrToId: new WeakMap(), // el -> Map<attrName, blockId>
    docTitleId: null,
    textCache: new Map(), // sourceText -> translatedText (for current effectiveTarget)
    inFlightTexts: new Map(), // sourceText -> { requestId, unitIds: Set<number> }
    queue: [], // dispatchIds waiting to be sent
    inFlight: 0,
    maxConcurrency: 3,
    firstBatchSent: false,
    translatedCount: 0,
    consecutiveErrors: 0,
    errorMsg: "",
    port: null,
    io: null,
    mo: null,
    observedRoots: new WeakSet(),
    shadowStyles: [],
    moTimer: null,
    flushTimer: null,
    hoverTimer: null,
    scrollTimer: null,
    revealTimer: null,
    pillHost: null,
    pillRefs: null,
    altHeld: false,
    dynamicListenersBound: false,
  };

  function countMatches(str, re) {
    const m = str.match(re);
    return m ? m.length : 0;
  }

  function normalizeForCompare(str) {
    return String(str || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function resolveEffectiveTarget(texts, requested) {
    if (requested && requested !== "auto") return requested;
    let han = 0,
      kana = 0,
      hangul = 0,
      letters = 0;
    for (const s of texts) {
      han += countMatches(s, HAN_RE);
      kana += countMatches(s, KANA_RE);
      hangul += countMatches(s, HANGUL_RE);
      letters += countMatches(s, LETTER_RE);
    }
    if (letters === 0) {
      const docLang = (document.documentElement?.lang || "").toLowerCase();
      if (docLang.startsWith("zh")) return "en";
      return "zh-CN";
    }
    if (han >= 4 && kana < han * 0.2 && hangul < han * 0.2 && han / letters >= 0.35) {
      return "en";
    }
    return "zh-CN";
  }

  function shouldSkipText(raw, effectiveTarget, requested) {
    const text = String(raw || "").replace(/\s+/g, " ").trim();
    if (!text || text.length < 2 || text.length > MAX_BLOCK_CHARS) return true;
    if (URL_OR_VER_RE.test(text)) return true;

    const letters = countMatches(text, LETTER_RE);
    if (letters < 2) return true;

    // Preserve exact site brand mark (e.g. "appstorrent" on appstorrent.ru)
    if (SITE_BRAND && text.toLowerCase().replace(/\s+/g, "") === SITE_BRAND) {
      return true;
    }

    const han = countMatches(text, HAN_RE);
    const kana = countMatches(text, KANA_RE);
    const hangul = countMatches(text, HANGUL_RE);
    const asciiWords = countMatches(text, ASCII_WORD_RE);
    const nonHanLetters = letters - han;

    if (effectiveTarget === "zh-CN") {
      if (han > 0 && kana === 0 && hangul === 0) {
        if (nonHanLetters === 0) return true;
        if (han >= 2 && nonHanLetters <= 4) return true;
        if (han / letters >= 0.65 && asciiWords <= 2) return true;
      }
    } else if (effectiveTarget === "en" && requested === "auto") {
      if (!/[^\x00-\x7f]/.test(text)) return true;
    } else if (effectiveTarget === "ja") {
      if (kana > 0 && asciiWords === 0 && hangul === 0 && nonHanLetters - kana === 0) return true;
    } else if (effectiveTarget === "ko") {
      if (hangul > 0 && asciiWords === 0 && kana === 0 && han === 0) return true;
    }
    return false;
  }

  function splitLongText(text, maxLen = MAX_SINGLE_CHUNK_CHARS) {
    if (text.length <= maxLen) return [text];
    const chunks = [];
    let rest = text;
    while (rest.length > maxLen) {
      const slice = rest.slice(0, maxLen);
      let cut = -1;
      for (const sep of ["\n", ". ", "。", "! ", "！", "? ", "？", "; ", "；", ", ", "，", " "]) {
        const idx = slice.lastIndexOf(sep);
        if (idx >= Math.floor(maxLen * 0.45)) {
          cut = idx + sep.length;
          break;
        }
      }
      if (cut <= 0) cut = maxLen;
      const part = rest.slice(0, cut).trim();
      if (part) chunks.push(part);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks.length > 0 ? chunks : [text];
  }

  function isOwnNode(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    if (el.id === "doraemon-tr-pill-host") return true;
    if (el.classList && (el.classList.contains("doraemon-tr-node") || el.classList.contains("doraemon-tr-loading"))) {
      return true;
    }
    if (el.closest && el.closest(".doraemon-tr-node, .doraemon-tr-loading, #doraemon-tr-pill-host")) {
      return true;
    }
    return false;
  }

  function extractCleanText(el) {
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        parts.push(node.nodeValue || "");
        return;
      }
      if (node.nodeType !== 1) return;
      const elem = node;
      if (elem.tagName === "BR") {
        parts.push(" ");
        return;
      }
      if (EXTRACT_SKIP_TAGS.has(elem.tagName)) return;
      if (elem.hidden || elem.style?.display === "none") return;
      if (elem.getAttribute?.("aria-hidden") === "true") return;
      if (elem.classList && (elem.classList.contains("doraemon-tr-node") || elem.classList.contains("doraemon-tr-loading"))) {
        return;
      }
      for (const child of elem.childNodes) walk(child);
    };
    walk(el);
    return parts.join("").replace(/\s+/g, " ").trim();
  }

  function isElementVisiblyRenderable(el, style) {
    if (!el || !el.isConnected) return false;
    const s = style || window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
    if (parseFloat(s.opacity) === 0) return false;
    if (s.display === "contents") return true;
    const rect = el.getBoundingClientRect();
    return rect.width >= 3 && rect.height >= 3;
  }

  function isSrOnlyHidden(el, style) {
    if (style.display === "contents") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width > 2 || rect.height > 2) return false;
    return (
      style.overflow === "hidden" ||
      style.overflowX === "hidden" ||
      style.clip === "rect(0px, 0px, 0px, 0px)" ||
      style.clipPath === "inset(50%)"
    );
  }

  function isGluedSingleWordSpans(el, textBearingChildren) {
    if (textBearingChildren.length < 2) return false;
    const combined = extractCleanText(el);
    if (!combined || /\s/.test(combined)) return false;
    // Verify no whitespace text node separates children
    for (const child of el.childNodes) {
      if (child.nodeType === 3 && /\s/.test(child.nodeValue || "")) {
        return false;
      }
    }
    return true;
  }

  function hasRegisteredAncestor(el) {
    let parent = el.parentElement;
    while (parent) {
      if (state.elToId.has(parent)) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  function getAttrBlockId(el, attrName) {
    const map = state.attrToId.get(el);
    return map ? map.get(attrName) : undefined;
  }

  function setAttrBlockId(el, attrName, id) {
    let map = state.attrToId.get(el);
    if (!map) {
      map = new Map();
      state.attrToId.set(el, map);
    }
    map.set(attrName, id);
  }

  function collectFormAttrs(el, style, found) {
    if (!isElementVisiblyRenderable(el, style)) return;
    const placeholder = el.getAttribute("placeholder");
    if (placeholder && getAttrBlockId(el, "placeholder") === undefined) {
      const cleaned = placeholder.replace(/\s+/g, " ").trim();
      if (cleaned.length >= 2 && countMatches(cleaned, LETTER_RE) >= 2) {
        found.push({ kind: "attr", el, attrName: "placeholder", text: cleaned });
      }
    }
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") {
        const val = el.getAttribute("value");
        if (val && getAttrBlockId(el, "value") === undefined) {
          const cleaned = val.replace(/\s+/g, " ").trim();
          if (cleaned.length >= 2 && countMatches(cleaned, LETTER_RE) >= 2) {
            found.push({ kind: "attr", el, attrName: "value", text: cleaned });
          }
        }
      }
    }
  }

  function collectTitleAttr(el, style, found) {
    if (!el.hasAttribute || !el.hasAttribute("title")) return;
    if (el.dataset && el.dataset.doraemonTrTitle === "1") return;
    if (getAttrBlockId(el, "title") !== undefined) return;
    if (!isElementVisiblyRenderable(el, style)) return;
    const title = el.getAttribute("title");
    if (!title) return;
    const cleaned = title.replace(/\s+/g, " ").trim();
    if (cleaned.length >= 2 && countMatches(cleaned, LETTER_RE) >= 2) {
      found.push({ kind: "attr", el, attrName: "title", text: cleaned });
    }
  }

  function ensureShadowSupport(shadowRoot) {
    if (!shadowRoot) return;
    if (!state.observedRoots.has(shadowRoot)) {
      state.observedRoots.add(shadowRoot);
      if (state.mo) {
        try {
          state.mo.observe(shadowRoot, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden", "open", "aria-hidden", "aria-expanded"],
            characterData: true,
          });
        } catch {}
      }
    }
    if (!shadowRoot.querySelector("style[data-doraemon-tr-style]")) {
      try {
        const styleEl = document.createElement("style");
        styleEl.setAttribute("data-doraemon-tr-style", "1");
        styleEl.textContent = SHADOW_STYLE_CSS;
        shadowRoot.appendChild(styleEl);
        state.shadowStyles.push(styleEl);
      } catch {}
    }
  }

  function walkElement(el, found) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return;
    if (el.id === "doraemon-tr-pill-host") return;
    if (el.classList && (el.classList.contains("doraemon-tr-node") || el.classList.contains("doraemon-tr-loading"))) {
      return;
    }
    if (el.hasAttribute("data-doraemon-tr-skip")) return;
    if (el.getAttribute("translate") === "no" || el.classList?.contains("notranslate")) return;
    if (el.getAttribute("aria-hidden") === "true") return;
    if (
      el.isContentEditable ||
      el.getAttribute("contenteditable") === "true" ||
      el.getAttribute("contenteditable") === ""
    ) {
      return;
    }
    if (el.hidden) return;

    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
      return;
    }
    if (isSrOnlyHidden(el, style)) return;

    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      collectFormAttrs(el, style, found);
      return;
    }
    if (SKIP_SUBTREE_TAGS.has(el.tagName)) return;

    // Collect tooltip title on visible elements
    collectTitleAttr(el, style, found);

    // Pierce open Shadow DOM
    if (el.shadowRoot) {
      ensureShadowSupport(el.shadowRoot);
      walkRoot(el.shadowRoot, found);
    }

    // Already tracked element: check for SPA in-place text update
    const existingId = state.elToId.get(el);
    if (existingId !== undefined) {
      const blk = state.blocks.get(existingId);
      if (blk && blk.kind === "element") {
        if (!blk.savedTextNodes && !blk.savedChildren) {
          const curText = extractCleanText(el);
          if (curText && curText !== blk.text && !shouldSkipText(curText, state.effectiveTarget, state.targetLang)) {
            refreshBlockText(blk, curText);
          }
        }
        return;
      }
    }

    // Inspect direct child nodes
    const directTextNodes = [];
    let directTextLetters = 0;
    const elementChildren = [];
    const textBearingChildren = [];
    let hasBlockChild = false;
    let hasInteractiveOrNonStyleChild = false;
    let hasShadowChild = false;

    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        const val = child.nodeValue || "";
        const letters = countMatches(val, LETTER_RE);
        if (letters > 0) {
          directTextLetters += letters;
          directTextNodes.push({
            node: child,
            text: val.replace(/\s+/g, " ").trim(),
            letters,
          });
        }
      } else if (child.nodeType === 1) {
        if (
          child.classList &&
          (child.classList.contains("doraemon-tr-node") || child.classList.contains("doraemon-tr-loading"))
        ) {
          continue;
        }
        if (child.getAttribute?.("aria-hidden") === "true" || child.hidden) continue;
        if (
          child.tagName === "SCRIPT" ||
          child.tagName === "STYLE" ||
          child.tagName === "NOSCRIPT" ||
          child.tagName === "TEMPLATE"
        ) {
          continue;
        }
        elementChildren.push(child);
        if (child.shadowRoot) hasShadowChild = true;
        if (child.tagName === "INPUT" || child.tagName === "TEXTAREA") {
          hasBlockChild = true;
          continue;
        }
        if (SKIP_SUBTREE_TAGS.has(child.tagName)) {
          if (child.tagName === "PRE" || child.tagName === "IFRAME" || child.tagName === "SELECT") {
            hasBlockChild = true;
          }
          continue;
        }
        const childStyle = window.getComputedStyle(child);
        if (childStyle.display === "none" || childStyle.visibility === "hidden" || childStyle.visibility === "collapse") {
          continue;
        }
        if (!PHRASING_TAGS.has(child.tagName) || BLOCK_DISPLAYS.has(childStyle.display)) {
          hasBlockChild = true;
        }
        if (!PURE_STYLE_SPAN_TAGS.has(child.tagName) || childStyle.display !== "inline") {
          hasInteractiveOrNonStyleChild = true;
        }
        const childText = extractCleanText(child);
        if (countMatches(childText, LETTER_RE) > 0) {
          textBearingChildren.push(child);
        }
      }
    }

    const isFlexOrGrid = FLEX_GRID_DISPLAYS.has(style.display);

    // Case 1: Pure leaf text element (possibly with decorative icons/svgs/images or inline <code>)
    if (textBearingChildren.length === 0 && !hasShadowChild && !hasBlockChild) {
      if (directTextLetters >= 2 && isElementVisiblyRenderable(el, style)) {
        const text = extractCleanText(el);
        if (text.length >= 2 && countMatches(text, LETTER_RE) >= 2 && !hasRegisteredAncestor(el)) {
          found.push({ kind: "element", el, text });
          return;
        }
      }
      for (const child of elementChildren) walkElement(child, found);
      return;
    }

    // Case 2: Container with no meaningful direct text -> descend into children
    if (directTextLetters === 0) {
      // Keep tightly glued inline word-splitting spans together (e.g. <span>apps</span><span>torrent</span>)
      if (
        !hasBlockChild &&
        !hasShadowChild &&
        !isFlexOrGrid &&
        !hasInteractiveOrNonStyleChild &&
        textBearingChildren.length >= 2 &&
        isGluedSingleWordSpans(el, textBearingChildren)
      ) {
        const text = extractCleanText(el);
        if (text.length >= 2 && countMatches(text, LETTER_RE) >= 2 && isElementVisiblyRenderable(el, style)) {
          if (!hasRegisteredAncestor(el)) {
            found.push({ kind: "element", el, text });
            return;
          }
        }
      }
      for (const child of elementChildren) walkElement(child, found);
      return;
    }

    // Case 3: Coherent inline-rich prose (direct text + phrasing children, no block children, not flex/grid split)
    if (!hasBlockChild && !hasShadowChild && !(isFlexOrGrid && textBearingChildren.length > 0)) {
      const text = extractCleanText(el);
      if (text.length >= 2 && countMatches(text, LETTER_RE) >= 2 && isElementVisiblyRenderable(el, style)) {
        if (!hasRegisteredAncestor(el)) {
          found.push({ kind: "element", el, text });
          return;
        }
      }
    }

    // Case 4: Mixed container (direct text + block/flex children, e.g. <li>Label <ul>...</ul></li>)
    if (isElementVisiblyRenderable(el, style) && !hasRegisteredAncestor(el)) {
      for (const dt of directTextNodes) {
        if (dt.letters >= 2 && !state.textNodeToId.has(dt.node)) {
          found.push({ kind: "text", node: dt.node, el, text: dt.text });
        }
      }
    }
    for (const child of elementChildren) {
      walkElement(child, found);
    }
  }

  function walkRoot(root, found) {
    if (!root) return;
    if (root.nodeType === 1) {
      walkElement(root, found);
      return;
    }
    // DocumentFragment / ShadowRoot
    for (const child of root.children || []) {
      walkElement(child, found);
    }
  }

  function collectCandidates(root = document.body) {
    if (!root) return [];
    const found = [];
    if (IS_TOP_FRAME && root === document.body && state.docTitleId === null && document.title) {
      const title = document.title.replace(/\s+/g, " ").trim();
      if (title.length >= 2 && countMatches(title, LETTER_RE) >= 2) {
        found.push({ kind: "doc-title", text: title });
      }
    }
    walkRoot(root, found);
    return found;
  }

  function getDirectNonEmptyTextNodes(el) {
    const out = [];
    for (const child of el.childNodes) {
      if (child.nodeType === 3 && (child.nodeValue || "").trim().length > 0) {
        out.push(child);
      }
    }
    return out;
  }

  function canUseTextNodeSwap(el) {
    let hasDirectText = false;
    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        if ((child.nodeValue || "").trim().length > 0) hasDirectText = true;
      } else if (child.nodeType === 1) {
        if (
          child.classList &&
          (child.classList.contains("doraemon-tr-node") || child.classList.contains("doraemon-tr-loading"))
        ) {
          continue;
        }
        if (child.getAttribute?.("aria-hidden") === "true") continue;
        if (extractCleanText(child).length > 0) {
          return false;
        }
      }
    }
    return hasDirectText;
  }

  function preserveSurroundingWs(orig, next) {
    const lead = (orig.match(/^\s*/) || [""])[0];
    const trail = (orig.match(/\s*$/) || [""])[0];
    return `${lead}${next}${trail}`;
  }

  function getBilingualVariant(el, text) {
    const tag = el.tagName;
    const rect = el.getBoundingClientRect();
    const inCompactContainer = Boolean(
      el.closest &&
        el.closest("nav, button, a, [role='tab'], [role='menuitem'], .tags_plugin, .dropdown-menu-category"),
    );
    if ((COMPACT_UI_TAGS.has(tag) || inCompactContainer) && text.length < 64) {
      if (tag === "TH" || tag === "TD" || tag === "DT" || tag === "SUMMARY") {
        return "inline";
      }
      return "compact";
    }
    if (HEADING_TAGS.has(tag)) {
      return text.length < 44 && rect.height < 44 ? "inline" : "block";
    }
    if (text.length < 36 && rect.height < 34) {
      return "compact";
    }
    return "block";
  }

  function insertTrNodeForElement(el, node, variant) {
    if (variant !== "block" && canUseTextNodeSwap(el)) {
      const textNodes = getDirectNonEmptyTextNodes(el);
      if (textNodes.length > 0) {
        const lastText = textNodes[textNodes.length - 1];
        if (lastText.nextSibling) {
          lastText.after(node);
          return;
        }
      }
    }
    el.appendChild(node);
  }

  function renderBlock(blk) {
    if (blk.kind === "doc-title") {
      if (!blk.translation) return;
      if (normalizeForCompare(blk.translation) === normalizeForCompare(blk.text)) return;
      const showReplace = state.displayMode === "replace" && !state.altHeld;
      if (state.displayMode === "replace" && state.altHeld) {
        document.title = blk.origValue;
      } else if (showReplace) {
        document.title = blk.translation;
      } else {
        document.title = `${blk.translation} · ${blk.origValue}`;
      }
      return;
    }

    if (blk.kind === "attr") {
      const el = blk.el;
      if (!el || !el.isConnected || !blk.translation) return;
      if (normalizeForCompare(blk.translation) === normalizeForCompare(blk.text)) return;
      if (state.displayMode === "replace" && state.altHeld) {
        el.setAttribute(blk.attrName, blk.origValue);
      } else if (state.displayMode === "replace") {
        el.setAttribute(blk.attrName, blk.translation);
      } else {
        el.setAttribute(blk.attrName, `${blk.origValue} · ${blk.translation}`);
      }
      return;
    }

    if (blk.kind === "text") {
      const textNode = blk.node;
      if (!textNode || !textNode.isConnected) return;

      if (blk.loadingNode && blk.status !== "loading") {
        blk.loadingNode.remove();
        blk.loadingNode = null;
      }
      if (blk.status === "loading" && !blk.translation) {
        if (!blk.loadingNode) {
          const loader = document.createElement("span");
          loader.className = "doraemon-tr-loading doraemon-tr-loading-compact doraemon-tr-node";
          loader.innerHTML = `<span class="doraemon-tr-loading-dot"></span>`;
          textNode.after(loader);
          blk.loadingNode = loader;
        }
        return;
      }
      if (!blk.translation) return;
      if (normalizeForCompare(blk.translation) === normalizeForCompare(blk.text)) {
        if (blk.trNode) {
          blk.trNode.remove();
          blk.trNode = null;
        }
        return;
      }

      const showReplace = state.displayMode === "replace" && !state.altHeld;
      if (showReplace) {
        if (blk.trNode) {
          blk.trNode.remove();
          blk.trNode = null;
        }
        textNode.nodeValue = preserveSurroundingWs(blk.origValue, blk.translation);
      } else {
        if (textNode.nodeValue !== blk.origValue) {
          textNode.nodeValue = blk.origValue;
        }
        if (state.displayMode === "replace" && state.altHeld) {
          if (blk.trNode) {
            blk.trNode.remove();
            blk.trNode = null;
          }
          return;
        }
        if (!blk.trNode) {
          const tr = document.createElement("span");
          tr.className = "doraemon-tr-compact doraemon-tr-node";
          tr.textContent = blk.translation;
          textNode.after(tr);
          blk.trNode = tr;
        } else {
          blk.trNode.textContent = blk.translation;
        }
      }
      return;
    }

    // kind === "element"
    const el = blk.el;
    if (!el || !el.isConnected) return;

    if (blk.loadingNode && blk.status !== "loading") {
      blk.loadingNode.remove();
      blk.loadingNode = null;
    }

    const variant = getBilingualVariant(el, blk.text);

    if (blk.status === "loading" && !blk.translation) {
      if (!blk.loadingNode) {
        const loader = document.createElement("span");
        const isCompact = variant === "compact" || blk.text.length < 24;
        loader.className = isCompact
          ? "doraemon-tr-loading doraemon-tr-loading-compact doraemon-tr-node"
          : "doraemon-tr-loading doraemon-tr-node";
        loader.innerHTML = isCompact
          ? `<span class="doraemon-tr-loading-dot"></span>`
          : `<span class="doraemon-tr-loading-dot"></span><span>翻译中</span>`;
        insertTrNodeForElement(el, loader, variant);
        blk.loadingNode = loader;
      }
      return;
    }

    if (!blk.translation) return;

    // Avoid redundant duplicate rendering when translation equals original (e.g. brand names)
    if (normalizeForCompare(blk.translation) === normalizeForCompare(blk.text)) {
      restoreElementVisuals(blk);
      return;
    }

    const showOrigReplace = state.displayMode === "replace" && !state.altHeld;

    if (showOrigReplace) {
      if (blk.trNode) {
        blk.trNode.remove();
        blk.trNode = null;
      }
      if (!blk.savedTextNodes && !blk.savedChildren) {
        if (canUseTextNodeSwap(el)) {
          const textNodes = getDirectNonEmptyTextNodes(el);
          blk.savedTextNodes = textNodes.map((n) => [n, n.nodeValue || ""]);
          textNodes.forEach((n, idx) => {
            n.nodeValue = idx === 0 ? preserveSurroundingWs(blk.savedTextNodes[0][1], blk.translation) : "";
          });
          if (!el.hasAttribute("title")) {
            el.setAttribute("title", `原文（按住 Alt 查看）：${blk.text}`);
            el.dataset.doraemonTrTitle = "1";
            blk.addedTitle = true;
          }
        } else {
          blk.savedChildren = Array.from(el.childNodes);
          const span = document.createElement("span");
          span.className = "doraemon-tr-replaced doraemon-tr-node";
          span.textContent = blk.translation;
          span.title = `原文（按住 Alt 查看）：${blk.text}`;
          el.textContent = "";
          el.appendChild(span);
          blk.replacedNode = span;
        }
      } else if (blk.savedTextNodes && blk.savedTextNodes.length > 0) {
        blk.savedTextNodes[0][0].nodeValue = preserveSurroundingWs(blk.savedTextNodes[0][1], blk.translation);
      } else if (blk.replacedNode) {
        blk.replacedNode.textContent = blk.translation;
      }
    } else {
      restoreElementReplacedContent(blk);
      if (state.displayMode === "replace" && state.altHeld) {
        if (blk.trNode) {
          blk.trNode.remove();
          blk.trNode = null;
        }
        return;
      }
      const cls =
        variant === "compact"
          ? "doraemon-tr-compact"
          : variant === "inline"
            ? "doraemon-tr-inline"
            : "doraemon-tr-block";
      if (!blk.trNode) {
        const tr = document.createElement("span");
        tr.className = `${cls} doraemon-tr-node`;
        tr.textContent = blk.translation;
        insertTrNodeForElement(el, tr, variant);
        blk.trNode = tr;
      } else {
        blk.trNode.className = `${cls} doraemon-tr-node`;
        blk.trNode.textContent = blk.translation;
      }
    }
  }

  function restoreElementReplacedContent(blk) {
    const el = blk.el;
    if (blk.savedTextNodes) {
      for (const [node, origVal] of blk.savedTextNodes) {
        if (node && node.isConnected) {
          node.nodeValue = origVal;
        }
      }
      blk.savedTextNodes = null;
    }
    if (blk.addedTitle && el && el.isConnected) {
      el.removeAttribute("title");
      delete el.dataset.doraemonTrTitle;
      blk.addedTitle = false;
    }
    if (blk.savedChildren && el && el.isConnected) {
      el.textContent = "";
      for (const n of blk.savedChildren) el.appendChild(n);
      blk.savedChildren = null;
      blk.replacedNode = null;
    }
  }

  function restoreElementVisuals(blk) {
    if (blk.loadingNode) {
      blk.loadingNode.remove();
      blk.loadingNode = null;
    }
    if (blk.trNode) {
      blk.trNode.remove();
      blk.trNode = null;
    }
    restoreElementReplacedContent(blk);
  }

  function restoreBlock(blk) {
    if (blk.kind === "doc-title") {
      if (blk.origValue !== undefined) {
        document.title = blk.origValue;
      }
      return;
    }
    if (blk.kind === "attr") {
      if (blk.el && blk.el.isConnected && blk.origValue !== undefined) {
        blk.el.setAttribute(blk.attrName, blk.origValue);
      }
      return;
    }
    if (blk.kind === "text") {
      if (blk.loadingNode) {
        blk.loadingNode.remove();
        blk.loadingNode = null;
      }
      if (blk.trNode) {
        blk.trNode.remove();
        blk.trNode = null;
      }
      if (blk.node && blk.node.isConnected && blk.origValue !== undefined) {
        blk.node.nodeValue = blk.origValue;
      }
      return;
    }
    restoreElementVisuals(blk);
  }

  function refreshBlockText(blk, newText) {
    const hadTranslation = Boolean(blk.translation);
    restoreElementVisuals(blk);
    blk.text = newText;
    blk.translation = "";
    blk.status = "idle";
    blk.chunkTexts = splitLongText(newText);
    blk.chunkResults = new Array(blk.chunkTexts.length).fill("");
    blk.chunkDoneCount = 0;
    if (hadTranslation) {
      state.translatedCount = Math.max(0, state.translatedCount - 1);
    }
    enqueueBlock(blk);
  }

  function applyTranslationToText(sourceText, translatedText) {
    state.textCache.set(sourceText, translatedText);
    const affectedBlocks = new Set();

    for (const [unitId, unit] of state.dispatchUnits.entries()) {
      if (unit.text !== sourceText) continue;
      const blk = state.blocks.get(unit.blockId);
      if (!blk) {
        state.dispatchUnits.delete(unitId);
        continue;
      }
      if (blk.chunkResults[unit.chunkIdx] === "") {
        blk.chunkDoneCount += 1;
      }
      blk.chunkResults[unit.chunkIdx] = translatedText;
      state.dispatchUnits.delete(unitId);
      affectedBlocks.add(blk);
    }

    for (const blk of affectedBlocks) {
      const hadBefore = Boolean(blk.translation);
      blk.translation = blk.chunkResults.filter(Boolean).join("\n");
      if (blk.chunkDoneCount >= blk.chunkTexts.length) {
        blk.status = "done";
        if (!hadBefore) state.translatedCount += 1;
      }
      renderBlock(blk);
    }
    updatePill();
  }

  function ensurePort() {
    if (state.port) return state.port;
    const port = chrome.runtime.connect({ name: "doraemon-translate-stream" });
    port.onDisconnect.addListener(() => {
      if (state.port === port) state.port = null;
      if (!state.active) return;
      // Recover cleanly from MV3 service worker suspension / disconnect
      if (state.inFlight > 0) {
        state.inFlight = 0;
        for (const [unitId, unit] of state.dispatchUnits.entries()) {
          if (unit.requestId) {
            unit.requestId = null;
            if (unit.retries < MAX_RETRIES) {
              unit.retries += 1;
              if (!state.queue.includes(unitId)) state.queue.unshift(unitId);
            }
          }
        }
        state.inFlightTexts.clear();
        scheduleFlush(300);
      }
    });
    port.onMessage.addListener((msg) => {
      if (!state.active || !msg) return;
      if (msg.type === "ITEM") {
        state.consecutiveErrors = 0;
        state.errorMsg = "";
        const unit = state.dispatchUnits.get(msg.id);
        if (unit) {
          const srcText = unit.text;
          state.inFlightTexts.delete(srcText);
          applyTranslationToText(srcText, msg.t);
        }
      } else if (msg.type === "DONE") {
        state.consecutiveErrors = 0;
        if (msg.effectiveTarget) state.effectiveTarget = msg.effectiveTarget;
        state.inFlight = Math.max(0, state.inFlight - 1);

        // Retry any units from this batch that the model omitted
        let requeued = false;
        for (const [unitId, unit] of state.dispatchUnits.entries()) {
          if (unit.requestId !== msg.requestId) continue;
          unit.requestId = null;
          state.inFlightTexts.delete(unit.text);
          const blk = state.blocks.get(unit.blockId);
          if (!blk) {
            state.dispatchUnits.delete(unitId);
            continue;
          }
          if (unit.retries < MAX_RETRIES) {
            unit.retries += 1;
            if (!state.queue.includes(unitId)) {
              state.queue.push(unitId);
            }
            requeued = true;
          } else {
            state.dispatchUnits.delete(unitId);
            if (!blk.translation) {
              blk.status = "error";
              renderBlock(blk);
            }
          }
        }
        updatePill();
        scheduleFlush(requeued ? 280 : 35);
      } else if (msg.type === "ERROR") {
        state.inFlight = Math.max(0, state.inFlight - 1);
        state.consecutiveErrors += 1;
        state.errorMsg = msg.error || "翻译请求失败";
        const isFatal = /Token|未配置|无法连接|401|403/i.test(state.errorMsg);

        for (const [unitId, unit] of state.dispatchUnits.entries()) {
          if (unit.requestId !== msg.requestId) continue;
          unit.requestId = null;
          state.inFlightTexts.delete(unit.text);
          const blk = state.blocks.get(unit.blockId);
          if (!blk) {
            state.dispatchUnits.delete(unitId);
            continue;
          }
          if (!isFatal && unit.retries < 1 && state.consecutiveErrors < 3) {
            unit.retries += 1;
            if (!state.queue.includes(unitId)) state.queue.push(unitId);
          } else {
            state.dispatchUnits.delete(unitId);
            if (!blk.translation) {
              blk.status = "error";
              renderBlock(blk);
            }
          }
        }
        updatePill();
        if (!isFatal && state.consecutiveErrors < 3 && state.queue.length > 0) {
          scheduleFlush(1000 * state.consecutiveErrors);
        }
      }
    });
    state.port = port;
    return port;
  }

  function enqueueBlock(blk) {
    if (!state.active || blk.status !== "idle") return;

    // Resolve any chunks already in our local in-page cache instantly!
    let pendingChunks = 0;
    for (let i = 0; i < blk.chunkTexts.length; i++) {
      const chunkText = blk.chunkTexts[i];
      if (state.textCache.has(chunkText)) {
        if (blk.chunkResults[i] === "") blk.chunkDoneCount += 1;
        blk.chunkResults[i] = state.textCache.get(chunkText);
      } else {
        const unitId = state.nextId++;
        state.dispatchUnits.set(unitId, {
          blockId: blk.id,
          chunkIdx: i,
          text: chunkText,
          requestId: null,
          retries: 0,
        });
        state.queue.push(unitId);
        pendingChunks += 1;
      }
    }

    if (pendingChunks === 0) {
      const hadBefore = Boolean(blk.translation);
      blk.translation = blk.chunkResults.filter(Boolean).join("\n");
      blk.status = "done";
      if (!hadBefore) state.translatedCount += 1;
      renderBlock(blk);
      updatePill();
      return;
    }

    blk.status = "queued";
    scheduleFlush();
  }

  function scheduleFlush(delayMs = 35) {
    if (state.flushTimer) return;
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      flushQueue();
    }, delayMs);
  }

  function getBlockRectTop(blk) {
    if (!blk) return { vis: 1, top: 1e9 };
    if (blk.kind === "doc-title") return { vis: 0, top: -1000 };
    const target = blk.el;
    if (!target || !target.isConnected) return { vis: 2, top: 1e9 };
    const r = target.getBoundingClientRect();
    const vh = window.innerHeight || 900;
    const vis = r.bottom >= 0 && r.top <= vh ? 0 : 1;
    return { vis, top: r.top };
  }

  function flushQueue() {
    if (!state.active || state.queue.length === 0) return;

    // Sort queued units so viewport-visible items always translate first!
    state.queue.sort((aId, bId) => {
      const ua = state.dispatchUnits.get(aId);
      const ub = state.dispatchUnits.get(bId);
      const ba = ua ? state.blocks.get(ua.blockId) : null;
      const bb = ub ? state.blocks.get(ub.blockId) : null;
      const ra = getBlockRectTop(ba);
      const rb = getBlockRectTop(bb);
      if (ra.vis !== rb.vis) return ra.vis - rb.vis;
      return ra.top - rb.top;
    });

    while (state.inFlight < state.maxConcurrency && state.queue.length > 0) {
      const maxItems = state.firstBatchSent ? 24 : 12;
      const maxChars = state.firstBatchSent ? 2400 : 1000;
      const requestId = `ext-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const batch = [];
      const piggybacks = [];
      const batchTexts = new Set();
      let chars = 0;
      let hasRetryItem = false;

      // Collect unique texts for this batch; duplicate texts piggyback on the in-flight representative!
      const remainingQueue = [];
      while (state.queue.length > 0) {
        const unitId = state.queue.shift();
        const unit = state.dispatchUnits.get(unitId);
        if (!unit || unit.requestId) continue;
        const blk = state.blocks.get(unit.blockId);
        if (!blk || (blk.el && !blk.el.isConnected)) {
          state.dispatchUnits.delete(unitId);
          continue;
        }
        // Cache may have been filled while queued
        if (state.textCache.has(unit.text)) {
          applyTranslationToText(unit.text, state.textCache.get(unit.text));
          continue;
        }
        // Already in-flight in another request: attach to that request's lifecycle
        const activeFlight = state.inFlightTexts.get(unit.text);
        if (activeFlight) {
          unit.requestId = activeFlight.requestId;
          if (blk.status === "queued") {
            blk.status = "loading";
            renderBlock(blk);
          }
          continue;
        }
        // Already picked in this batch: attach to this request's lifecycle
        if (batchTexts.has(unit.text)) {
          piggybacks.push({ unit, blk });
          continue;
        }
        const effectiveMaxItems = hasRetryItem || unit.retries > 0 ? Math.min(maxItems, 6) : maxItems;
        const cost = unit.text.length + 16;
        if (batch.length >= effectiveMaxItems || (batch.length > 0 && chars + cost > maxChars)) {
          remainingQueue.push(unitId);
          continue;
        }
        batch.push({ unitId, unit, blk });
        batchTexts.add(unit.text);
        chars += cost;
        if (unit.retries > 0) hasRetryItem = true;
      }
      if (remainingQueue.length > 0) {
        state.queue = remainingQueue.concat(state.queue);
      }

      if (batch.length === 0) break;
      state.firstBatchSent = true;
      state.inFlight += 1;

      for (const { unitId, unit, blk } of batch) {
        unit.requestId = requestId;
        state.inFlightTexts.set(unit.text, { requestId, unitId });
        if (blk.status !== "loading") {
          blk.status = "loading";
          renderBlock(blk);
        }
      }
      for (const { unit, blk } of piggybacks) {
        unit.requestId = requestId;
        if (blk.status === "queued") {
          blk.status = "loading";
          renderBlock(blk);
        }
      }
      updatePill();

      const port = ensurePort();
      port.postMessage({
        type: "TRANSLATE_BATCH",
        requestId,
        targetLang: state.targetLang === "auto" ? state.effectiveTarget : state.targetLang,
        pageTitle: document.title || "",
        items: batch.map(({ unitId, unit }) => ({ id: unitId, text: unit.text })),
      });
    }
  }

  function registerCandidates(rawCandidates) {
    if (rawCandidates.length === 0) return;

    if (!state.targetLocked) {
      const sampleTexts = rawCandidates.map((c) => c.text);
      const totalLetters = sampleTexts.reduce((acc, s) => acc + countMatches(s, LETTER_RE), 0);
      state.effectiveTarget = resolveEffectiveTarget(sampleTexts, state.targetLang);
      if (state.targetLang !== "auto" || totalLetters >= 40) {
        state.targetLocked = true;
      }
    }

    const vh = window.innerHeight || 900;
    for (const cand of rawCandidates) {
      if (shouldSkipText(cand.text, state.effectiveTarget, state.targetLang)) continue;

      // Double-check against duplicate registration inside the same scan batch
      if (cand.kind === "element") {
        if (state.elToId.has(cand.el) || hasRegisteredAncestor(cand.el)) continue;
      } else if (cand.kind === "text") {
        if (state.textNodeToId.has(cand.node)) continue;
      } else if (cand.kind === "attr") {
        if (getAttrBlockId(cand.el, cand.attrName) !== undefined) continue;
      } else if (cand.kind === "doc-title") {
        if (state.docTitleId !== null) continue;
      }

      const id = state.nextId++;
      const chunkTexts = splitLongText(cand.text);
      const blk = {
        id,
        kind: cand.kind,
        el: cand.el || null,
        node: cand.node || null,
        attrName: cand.attrName || null,
        origValue:
          cand.kind === "doc-title"
            ? document.title
            : cand.kind === "attr"
              ? cand.el.getAttribute(cand.attrName) || ""
              : cand.kind === "text"
                ? cand.node.nodeValue || ""
                : undefined,
        text: cand.text,
        chunkTexts,
        chunkResults: new Array(chunkTexts.length).fill(""),
        chunkDoneCount: 0,
        status: "idle",
        translation: "",
        trNode: null,
        loadingNode: null,
        savedTextNodes: null,
        savedChildren: null,
        replacedNode: null,
        addedTitle: false,
      };

      state.blocks.set(id, blk);
      if (cand.kind === "element") {
        state.elToId.set(cand.el, id);
      } else if (cand.kind === "text") {
        state.textNodeToId.set(cand.node, id);
      } else if (cand.kind === "attr") {
        setAttrBlockId(cand.el, cand.attrName, id);
      } else if (cand.kind === "doc-title") {
        state.docTitleId = id;
      }

      if (cand.kind === "doc-title") {
        enqueueBlock(blk);
      } else {
        const rect = cand.el.getBoundingClientRect();
        if (rect.bottom >= -160 && rect.top <= vh + 420) {
          enqueueBlock(blk);
        } else if (state.io) {
          state.io.observe(cand.el);
        } else {
          enqueueBlock(blk);
        }
      }
    }
    updatePill();
  }

  function enqueueNearbyIdleBlocks() {
    if (!state.active) return;
    const vh = window.innerHeight || 900;
    for (const blk of state.blocks.values()) {
      if (blk.status !== "idle" || !blk.el || !blk.el.isConnected) continue;
      const rect = blk.el.getBoundingClientRect();
      if (rect.bottom >= -160 && rect.top <= vh + 420 && rect.width >= 3 && rect.height >= 3) {
        enqueueBlock(blk);
        state.io?.unobserve(blk.el);
      }
    }
  }

  function scheduleRescan(delayMs = 260, root = document.body) {
    if (!state.active) return;
    if (state.moTimer) clearTimeout(state.moTimer);
    state.moTimer = setTimeout(() => {
      state.moTimer = null;
      if (state.active) {
        registerCandidates(collectCandidates(root || document.body));
        enqueueNearbyIdleBlocks();
      }
    }, delayMs);
  }

  function isOwnMutation(record) {
    if (record.type === "attributes") {
      if (record.attributeName === "title" && record.target?.dataset?.doraemonTrTitle === "1") {
        return true;
      }
      if (record.target && getAttrBlockId(record.target, record.attributeName) !== undefined) {
        return true;
      }
      return isOwnNode(record.target);
    }
    if (record.type === "characterData") {
      if (isOwnNode(record.target)) return true;
      if (state.textNodeToId.has(record.target)) return true;
      const parent = record.target.parentElement;
      if (parent && state.elToId.has(parent)) {
        const blk = state.blocks.get(state.elToId.get(parent));
        if (blk && (blk.savedTextNodes || blk.savedChildren)) return true;
      }
      return false;
    }
    if (record.type === "childList") {
      if (isOwnNode(record.target)) return true;
      const allOwnAdded =
        record.addedNodes.length > 0 && Array.from(record.addedNodes).every((n) => isOwnNode(n));
      const allOwnRemoved =
        record.removedNodes.length > 0 && Array.from(record.removedNodes).every((n) => isOwnNode(n));
      if (
        (record.addedNodes.length === 0 || allOwnAdded) &&
        (record.removedNodes.length === 0 || allOwnRemoved)
      ) {
        return true;
      }
    }
    return false;
  }

  function onDynamicReveal() {
    if (!state.active) return;
    if (state.revealTimer) clearTimeout(state.revealTimer);
    state.revealTimer = setTimeout(() => {
      state.revealTimer = null;
      if (state.active) {
        registerCandidates(collectCandidates(document.body));
        enqueueNearbyIdleBlocks();
      }
    }, 220);
  }

  function onHoverReveal(e) {
    if (!state.active || state.hoverTimer) return;
    const target = e.target;
    if (!target || target.nodeType !== 1 || isOwnNode(target)) return;
    const container =
      target.closest &&
      target.closest("nav, li, [role='menu'], [role='menubar'], .dropdown, .menu, .dropnav, .combi, header");
    if (!container) return;
    state.hoverTimer = setTimeout(() => {
      state.hoverTimer = null;
      if (state.active && container.isConnected) {
        registerCandidates(collectCandidates(container));
        enqueueNearbyIdleBlocks();
      }
    }, 220);
  }

  function onScrollFallback() {
    if (!state.active || state.scrollTimer) return;
    state.scrollTimer = setTimeout(() => {
      state.scrollTimer = null;
      if (!state.active) return;
      enqueueNearbyIdleBlocks();
    }, 320);
  }

  function bindDynamicListeners() {
    if (state.dynamicListenersBound) return;
    state.dynamicListenersBound = true;
    document.addEventListener("transitionend", onDynamicReveal, true);
    document.addEventListener("animationend", onDynamicReveal, true);
    document.addEventListener("toggle", onDynamicReveal, true);
    document.addEventListener("click", onDynamicReveal, true);
    document.addEventListener("mouseover", onHoverReveal, true);
    window.addEventListener("scroll", onScrollFallback, { capture: true, passive: true });
    window.addEventListener("resize", onDynamicReveal, { passive: true });
  }

  function unbindDynamicListeners() {
    if (!state.dynamicListenersBound) return;
    state.dynamicListenersBound = false;
    document.removeEventListener("transitionend", onDynamicReveal, true);
    document.removeEventListener("animationend", onDynamicReveal, true);
    document.removeEventListener("toggle", onDynamicReveal, true);
    document.removeEventListener("click", onDynamicReveal, true);
    document.removeEventListener("mouseover", onHoverReveal, true);
    window.removeEventListener("scroll", onScrollFallback, true);
    window.removeEventListener("resize", onDynamicReveal);
  }

  function syncTabStateToSubframes(payload) {
    if (!IS_TOP_FRAME) return;
    try {
      chrome.runtime.sendMessage({ type: "CONTENT_SYNC_TAB_STATE", ...payload });
    } catch {}
  }

  function mountPill() {
    if (!IS_TOP_FRAME || state.pillHost) return;
    const host = document.createElement("div");
    host.id = "doraemon-tr-pill-host";
    host.style.cssText =
      "position:fixed;right:18px;bottom:18px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Segoe UI',sans-serif;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 6px 10px;
          border-radius: 999px;
          border: 1px solid rgba(0, 0, 0, 0.10);
          background: rgba(253, 253, 248, 0.94);
          color: rgba(0, 0, 0, 0.86);
          box-shadow: 0 10px 30px -8px rgba(0, 0, 0, 0.22), 0 2px 6px rgba(0, 0, 0, 0.08);
          backdrop-filter: blur(18px) saturate(160%);
          font-size: 12px;
          line-height: 1;
          user-select: none;
        }
        @media (prefers-color-scheme: dark) {
          .pill {
            border-color: rgba(255, 255, 255, 0.14);
            background: rgba(28, 28, 28, 0.92);
            color: rgba(255, 255, 255, 0.90);
            box-shadow: 0 14px 36px -8px rgba(0, 0, 0, 0.65);
          }
          select, button { color: inherit; }
          .seg { background: rgba(255,255,255,0.08); }
          .seg button.on { background: rgba(255,255,255,0.16); }
          .close:hover { background: rgba(255,255,255,0.12); }
        }
        .status {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          font-weight: 500;
          white-space: nowrap;
        }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 999px;
          background: #417cdd;
        }
        .dot.done { background: #10b981; }
        .dot.err { background: #ef4444; }
        .seg {
          display: inline-flex;
          align-items: center;
          background: rgba(0,0,0,0.055);
          border-radius: 999px;
          padding: 2px;
          gap: 1px;
        }
        .seg button {
          border: none;
          background: transparent;
          color: inherit;
          padding: 3px 8px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 500;
          cursor: pointer;
          opacity: 0.68;
        }
        .seg button.on {
          background: #ffffff;
          opacity: 1;
          box-shadow: 0 1px 2px rgba(0,0,0,0.08);
        }
        select {
          border: 1px solid rgba(128,128,128,0.25);
          background: transparent;
          color: inherit;
          border-radius: 999px;
          padding: 2px 6px;
          font-size: 11px;
          outline: none;
          cursor: pointer;
        }
        .close {
          border: none;
          background: transparent;
          color: inherit;
          width: 22px;
          height: 22px;
          border-radius: 999px;
          cursor: pointer;
          font-size: 14px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          opacity: 0.7;
        }
        .close:hover {
          background: rgba(0,0,0,0.07);
          opacity: 1;
        }
      </style>
      <div class="pill">
        <span class="status">
          <span class="dot" id="dot"></span>
          <span id="label">准备翻译…</span>
        </span>
        <div class="seg">
          <button type="button" id="m-bi">双语</button>
          <button type="button" id="m-rep">替换</button>
        </div>
        <select id="lang" title="目标语言">
          <option value="auto">自动</option>
          <option value="zh-CN">简体中文</option>
          <option value="en">English</option>
          <option value="ja">日本語</option>
          <option value="ko">한국어</option>
          <option value="zh-TW">繁體中文</option>
        </select>
        <button type="button" class="close" id="close" title="恢复原文 (⌘⌥T)">×</button>
      </div>
    `;
    document.documentElement.appendChild(host);
    const refs = {
      dot: shadow.getElementById("dot"),
      label: shadow.getElementById("label"),
      mBi: shadow.getElementById("m-bi"),
      mRep: shadow.getElementById("m-rep"),
      lang: shadow.getElementById("lang"),
      close: shadow.getElementById("close"),
    };
    refs.mBi.addEventListener("click", () => {
      setDisplayMode("bilingual");
      syncTabStateToSubframes({ active: true, targetLang: state.targetLang, displayMode: "bilingual" });
    });
    refs.mRep.addEventListener("click", () => {
      setDisplayMode("replace");
      syncTabStateToSubframes({ active: true, targetLang: state.targetLang, displayMode: "replace" });
    });
    refs.lang.addEventListener("change", () => {
      const nextLang = refs.lang.value;
      chrome.storage.local.set({ targetLang: nextLang });
      restartWithOptions({ targetLang: nextLang });
      syncTabStateToSubframes({ active: true, targetLang: nextLang, displayMode: state.displayMode });
    });
    refs.close.addEventListener("click", () => {
      stopTranslation();
      syncTabStateToSubframes({ active: false });
    });
    state.pillHost = host;
    state.pillRefs = refs;
  }

  function unmountPill() {
    if (state.pillHost) {
      state.pillHost.remove();
      state.pillHost = null;
      state.pillRefs = null;
    }
  }

  function updatePill() {
    if (!IS_TOP_FRAME || !state.pillRefs) return;
    const { dot, label, mBi, mRep, lang } = state.pillRefs;
    const total = state.blocks.size;
    if (state.errorMsg && state.inFlight === 0 && state.queue.length === 0) {
      dot.className = "dot err";
      label.textContent = state.errorMsg.slice(0, 26);
      label.title = state.errorMsg;
    } else if (state.inFlight > 0 || state.queue.length > 0) {
      dot.className = "dot";
      label.textContent = `翻译中 ${state.translatedCount}/${total}`;
      label.title = "";
    } else if (total === 0) {
      dot.className = "dot done";
      label.textContent = "无需翻译";
    } else {
      dot.className = "dot done";
      label.textContent = `已译 ${state.translatedCount} 处`;
      label.title = "滚动、展开菜单或切换标签将自动翻译新内容";
    }
    mBi.classList.toggle("on", state.displayMode === "bilingual");
    mRep.classList.toggle("on", state.displayMode === "replace");
    if (lang.value !== state.targetLang) lang.value = state.targetLang;
  }

  function setDisplayMode(mode) {
    state.displayMode = mode === "replace" ? "replace" : "bilingual";
    if (IS_TOP_FRAME) {
      try {
        chrome.storage.local.set({ displayMode: state.displayMode });
      } catch {}
    }
    for (const blk of state.blocks.values()) {
      if (blk.translation) renderBlock(blk);
    }
    updatePill();
  }

  function startTranslation(opts = {}) {
    if (state.active) stopTranslation();
    state.active = true;
    state.targetLang = opts.targetLang || state.targetLang || "auto";
    state.targetLocked = state.targetLang !== "auto";
    state.effectiveTarget = state.targetLang !== "auto" ? state.targetLang : "zh-CN";
    state.displayMode =
      opts.displayMode === "replace" ? "replace" : opts.displayMode || state.displayMode || "bilingual";
    state.firstBatchSent = false;
    state.translatedCount = 0;
    state.consecutiveErrors = 0;
    state.errorMsg = "";
    state.queue = [];
    state.inFlight = 0;
    state.textCache.clear();
    state.inFlightTexts.clear();
    state.dispatchUnits.clear();
    state.docTitleId = null;

    mountPill();

    if (typeof IntersectionObserver === "function") {
      state.io = new IntersectionObserver(
        (entries) => {
          if (!state.active) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            // Enqueue element block AND any attr/text blocks hosted on this element
            const elId = state.elToId.get(entry.target);
            if (elId !== undefined) {
              const blk = state.blocks.get(elId);
              if (blk && blk.status === "idle") enqueueBlock(blk);
            }
            const attrMap = state.attrToId.get(entry.target);
            if (attrMap) {
              for (const aid of attrMap.values()) {
                const ablk = state.blocks.get(aid);
                if (ablk && ablk.status === "idle") enqueueBlock(ablk);
              }
            }
            for (const blk of state.blocks.values()) {
              if (blk.kind === "text" && blk.el === entry.target && blk.status === "idle") {
                enqueueBlock(blk);
              }
            }
            state.io?.unobserve(entry.target);
          }
        },
        { rootMargin: "420px 0px" },
      );
    }

    if (typeof MutationObserver === "function") {
      state.mo = new MutationObserver((records) => {
        if (!state.active) return;
        const hasRelevant = records.some((r) => !isOwnMutation(r));
        if (!hasRelevant) return;
        scheduleRescan(280, document.body);
      });
    }

    registerCandidates(collectCandidates(document.body));

    if (document.body && state.mo) {
      state.observedRoots.add(document.body);
      state.mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "open", "aria-hidden", "aria-expanded"],
        characterData: true,
      });
    }

    bindDynamicListeners();
    updatePill();
  }

  function stopTranslation() {
    state.active = false;
    state.queue = [];
    state.inFlight = 0;
    state.consecutiveErrors = 0;
    state.errorMsg = "";
    state.targetLocked = false;
    for (const timerKey of ["flushTimer", "moTimer", "hoverTimer", "scrollTimer", "revealTimer"]) {
      if (state[timerKey]) {
        clearTimeout(state[timerKey]);
        state[timerKey] = null;
      }
    }
    unbindDynamicListeners();
    if (state.io) {
      state.io.disconnect();
      state.io = null;
    }
    if (state.mo) {
      state.mo.disconnect();
      state.mo = null;
    }
    state.observedRoots = new WeakSet();
    for (const st of state.shadowStyles) {
      try {
        st.remove();
      } catch {}
    }
    state.shadowStyles = [];
    if (state.port) {
      try {
        state.port.postMessage({ type: "ABORT_ALL" });
      } catch {}
    }
    for (const blk of state.blocks.values()) {
      restoreBlock(blk);
    }
    state.blocks.clear();
    state.dispatchUnits.clear();
    state.inFlightTexts.clear();
    state.textCache.clear();
    state.elToId = new WeakMap();
    state.textNodeToId = new WeakMap();
    state.attrToId = new WeakMap();
    state.docTitleId = null;
    state.translatedCount = 0;
    unmountPill();
  }

  function restartWithOptions(opts) {
    const wasActive = state.active;
    if (opts.targetLang) state.targetLang = opts.targetLang;
    if (opts.displayMode) state.displayMode = opts.displayMode;
    if (wasActive) {
      startTranslation({ targetLang: state.targetLang, displayMode: state.displayMode });
    }
  }

  // Hold Alt in Replace mode to peek original text cleanly
  window.addEventListener("keydown", (e) => {
    if (e.key === "Alt" && state.active && state.displayMode === "replace" && !state.altHeld) {
      state.altHeld = true;
      for (const blk of state.blocks.values()) {
        if (blk.translation) renderBlock(blk);
      }
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.key === "Alt" && state.altHeld) {
      state.altHeld = false;
      if (state.active && state.displayMode === "replace") {
        for (const blk of state.blocks.values()) {
          if (blk.translation) renderBlock(blk);
        }
      }
    }
  });
  window.addEventListener("blur", () => {
    if (state.altHeld) {
      state.altHeld = false;
      if (state.active && state.displayMode === "replace") {
        for (const blk of state.blocks.values()) {
          if (blk.translation) renderBlock(blk);
        }
      }
    }
  });

  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== "object") return false;
      if (msg.type === "DORAEMON_SUBFRAME_SYNC") {
        if (IS_TOP_FRAME) return false;
        if (msg.active) {
          if (!state.active || (msg.targetLang && msg.targetLang !== state.targetLang)) {
            startTranslation({ targetLang: msg.targetLang, displayMode: msg.displayMode });
          } else if (msg.displayMode && msg.displayMode !== state.displayMode) {
            setDisplayMode(msg.displayMode);
          }
        } else if (state.active) {
          stopTranslation();
        }
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "DORAEMON_SET_ACTIVE") {
        if (msg.active) {
          startTranslation({ targetLang: msg.targetLang, displayMode: msg.displayMode });
        } else if (state.active) {
          stopTranslation();
        }
        sendResponse({
          active: state.active,
          translatedCount: state.translatedCount,
          totalCount: state.blocks.size,
        });
        return false;
      }
      if (msg.type === "DORAEMON_TOGGLE_TRANSLATE") {
        if (state.active) {
          stopTranslation();
        } else {
          startTranslation({ targetLang: msg.targetLang, displayMode: msg.displayMode });
        }
        sendResponse({
          active: state.active,
          translatedCount: state.translatedCount,
          totalCount: state.blocks.size,
        });
        return false;
      }
      if (msg.type === "DORAEMON_UPDATE_OPTIONS") {
        if (msg.targetLang && msg.targetLang !== state.targetLang) {
          restartWithOptions({ targetLang: msg.targetLang, displayMode: msg.displayMode });
        } else if (msg.displayMode && msg.displayMode !== state.displayMode) {
          setDisplayMode(msg.displayMode);
        }
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "DORAEMON_GET_PAGE_STATE") {
        sendResponse({
          active: state.active,
          translatedCount: state.translatedCount,
          totalCount: state.blocks.size,
          displayMode: state.displayMode,
          targetLang: state.targetLang,
          effectiveTarget: state.effectiveTarget,
        });
        return false;
      }
      return false;
    });

    // Auto-translate if hostname is enabled, OR if a late-loaded subframe joins an active tab
    try {
      if (IS_TOP_FRAME) {
        chrome.runtime.sendMessage({ type: "CONTENT_GET_PREFS" }, (cfg) => {
          if (chrome.runtime.lastError || !cfg) return;
          const host = window.location.hostname;
          if (host && cfg.autoSites && cfg.autoSites[host]) {
            startTranslation({ targetLang: cfg.targetLang, displayMode: cfg.displayMode });
            syncTabStateToSubframes({
              active: true,
              targetLang: cfg.targetLang,
              displayMode: cfg.displayMode,
            });
          }
        });
      } else {
        chrome.runtime.sendMessage({ type: "CONTENT_GET_TAB_ACTIVE" }, (tabState) => {
          if (chrome.runtime.lastError || !tabState || !tabState.active) return;
          startTranslation({ targetLang: tabState.targetLang, displayMode: tabState.displayMode });
        });
      }
    } catch {
      // ignore
    }
  }

  // Optional test hook for Vitest verification (unused in production browsers)
  if (typeof globalThis.__DORAEMON_TRANSLATE_TEST_HOOK__ === "function") {
    globalThis.__DORAEMON_TRANSLATE_TEST_HOOK__({
      state,
      collectCandidates,
      registerCandidates,
      startTranslation,
      stopTranslation,
      setDisplayMode,
      renderBlock,
      flushQueue,
      shouldSkipText,
      resolveEffectiveTarget,
      splitLongText,
      extractCleanText,
    });
  }
})();
