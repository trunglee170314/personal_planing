"use strict";
// Loaded inside the PDF.js viewer page (same origin as PDF.js, allowed by its CSP).
// An embedding page on another origin (the myplan website) drives it through the URL hash:
//   #page=<n>&dhq=<query>&dht=light|dark&dho=<embedding origin>
// and receives {source: "docs-hub", type: "page", page} messages when the visible page changes,
// {type: "active"} when the viewer is clicked or focused (the host may show several viewers),
// {type: "step", delta: 1|-1} for F4 / Shift+F4 (or F3) pressed inside the viewer.
// Matches are highlighted only on the target page (PDF.js's own #search scans every page from 1).
// After a browser GPU restart the pages are redrawn (they would stay black).
(function () {
  const hl = { page: 0, rx: null, rx2: null, scrolled: false, n: 0, whole: false };
  let parentOrigin = null;
  // Page changes caused by our own navigation/scrolling are not reported: the host keeps the page
  // it asked for, so "Link" / "Cite" never pick the neighbouring page.
  let quietUntil = 0;

  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const toRx = (s) => s.trim().split(/\s+/).map(reEsc).join("\\s*");
  function parseQuery(raw) {
    const quoted = [...raw.matchAll(/"([^"]*)"/g)].map((m) => m[1].trim()).filter(Boolean);
    const words = raw.replace(/"[^"]*"?/g, " ").split(/\s+/).filter(Boolean);
    const phrase = quoted.length ? "" : raw.replace(/"/g, " ").trim();
    return { phrase, terms: [...quoted, ...words].filter((t) => t.length >= 3) };
  }

  function setTheme(mode) {
    if (mode === "dark" || mode === "light") document.documentElement.style.setProperty("color-scheme", mode);
  }

  function post(msg) {
    if (parentOrigin && window.parent !== window) window.parent.postMessage({ source: "docs-hub", ...msg }, parentOrigin);
  }

  // a 2-character query ("QP") is a whole-word search on the server; the same rule here keeps the
  // occurrence numbers (dhn) aligned. Text items are joined without separators: where two items meet,
  // the server's text has a space or a line break only if the glyphs are apart, so such an edge is a
  // word boundary only then ("Planning" | "DR" on two lines: yes; "計画" | "DR" side by side: no).
  const SHORT_WORD = /^[\p{L}\p{N}]{2}$/u;
  const wordChar = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

  function apart(left, right) {
    const a = left.getBoundingClientRect(), b = right.getBoundingClientRect();
    const h = Math.min(a.height, b.height) || 1;
    return Math.abs(a.top - b.top) > h / 2 || b.left - a.right > h * 0.15;
  }

  // boundary(i): is there a word boundary between full[i - 1] and full[i]?
  function ranges(full, rx, boundary) {
    const out = [];
    if (!rx) return out;
    rx.lastIndex = 0;
    for (let m; (m = rx.exec(full)) && out.length < 300;) {
      if (!m[0].length) { rx.lastIndex++; continue; }
      const a = m.index, b = a + m[0].length;
      if (boundary && !(boundary(a) && boundary(b))) {
        rx.lastIndex = a + 1; // inside a longer word: keep looking from the next character
        continue;
      }
      out.push([a, b]);
    }
    return out;
  }

  function highlightPage() {
    if (!hl.rx && !hl.rx2) return;
    const layer = document.querySelector(`.page[data-page-number="${hl.page}"] .textLayer`);
    if (!layer || !layer.childElementCount || layer.querySelector(".dh-hl")) return;
    const leaves = [...layer.querySelectorAll("span")].filter((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3);
    let full = "";
    const edges = new Map(); // text position where leaves[i] starts -> i
    const starts = leaves.map((s, i) => { const a = full.length; full += s.textContent; edges.set(a, i); return a; });
    const boundary = (p) => {
      if (!wordChar(full[p - 1]) || !wordChar(full[p])) return true;
      const i = edges.get(p);
      return i > 0 && apart(leaves[i - 1], leaves[i]);
    };
    let found = ranges(full, hl.rx, hl.whole ? boundary : null);
    if (!found.length) found = ranges(full, hl.rx2); // page has all the words, not the exact phrase
    for (let i = leaves.length - 1; i >= 0; i--) {
      const span = leaves[i], text = span.textContent, a0 = starts[i], b0 = a0 + text.length;
      const subs = found
        .map(([a, b], m) => [a, b, m])
        .filter(([a, b]) => a < b0 && b > a0)
        .map(([a, b, m]) => [Math.max(a, a0) - a0, Math.min(b, b0) - a0, m]);
      if (!subs.length) continue;
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const [a, b, m] of subs) {
        if (a > pos) frag.append(text.slice(pos, a));
        const h = document.createElement("span");
        h.className = "highlight dh-hl";
        h.dataset.m = String(m); // occurrence index on the page (a match may span several text items)
        h.textContent = text.slice(a, b);
        frag.append(h);
        pos = b;
      }
      if (pos < text.length) frag.append(text.slice(pos));
      span.textContent = "";
      span.append(frag);
    }
    // the occurrence chosen in the host's result list: emphasize it and bring it into view
    const n = hl.n < found.length ? hl.n : 0;
    const chosen = [...layer.querySelectorAll(`.dh-hl[data-m="${n}"]`)];
    chosen.forEach((h) => h.classList.add("dh-sel"));
    if (chosen[0] && !hl.scrolled) {
      quietUntil = Date.now() + 800;
      chosen[0].scrollIntoView({ block: "nearest" });
      hl.scrolled = true;
    }
  }

  function clearHighlights() {
    document.querySelectorAll(".dh-hl").forEach((h) => {
      const p = h.parentNode;
      h.replaceWith(document.createTextNode(h.textContent));
      p.normalize();
    });
  }

  function applyHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    if (!p.has("dhq") && !p.has("dht")) return; // plain PDF.js use (e.g. the standalone UI): do nothing
    if (p.get("dho")) parentOrigin = p.get("dho");
    quietUntil = Date.now() + 1500;
    setTheme(p.get("dht"));
    const raw = p.get("dhq") || "";
    const q = parseQuery(raw);
    const word = raw.replace(/"/g, " ").trim();
    const whole = SHORT_WORD.test(word);
    clearHighlights();
    Object.assign(hl, {
      page: Number(p.get("page")) || 0,
      n: Number(p.get("dhn")) || 0,
      whole,
      rx: whole ? new RegExp(reEsc(word), "giu") : q.phrase ? new RegExp(toRx(q.phrase), "gi") : null,
      rx2: q.terms.length ? new RegExp(q.terms.map(toRx).join("|"), "gi") : null,
      scrolled: false,
    });
    setTimeout(highlightPage, 250); // the page may already be rendered (no new textlayerrendered event)
  }

  window.addEventListener("message", (e) => {
    const d = e.data || {};
    if (e.source !== window.parent || d.source !== "docs-hub-host" || (parentOrigin && e.origin !== parentOrigin)) return;
    if (d.type === "theme") setTheme(d.value);
  });
  window.addEventListener("hashchange", applyHash);
  // several viewer windows in the host: the one the user clicks / focuses becomes the active one
  window.addEventListener("pointerdown", () => post({ type: "active" }), true);
  window.addEventListener("focus", () => post({ type: "active" }));
  // F4 / Shift+F4 (or F3) = next / previous result also while the PDF has the keyboard focus
  // (key events inside this cross-origin frame never reach the host page)
  window.addEventListener("keydown", (e) => {
    if (!parentOrigin || (e.key !== "F3" && e.key !== "F4") || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    post({ type: "step", delta: e.shiftKey ? -1 : 1 });
  }, true);
  setTheme(new URLSearchParams(location.hash.slice(1)).get("dht")); // before first paint

  function hook() {
    const app = window.PDFViewerApplication;
    if (!app) return setTimeout(hook, 50);
    app.initializedPromise.then(() => {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = "/static/viewer-extra.css";
      document.head.append(css);
      app.eventBus.on("textlayerrendered", (e) => { if (e.pageNumber === hl.page) highlightPage(); });
      app.eventBus.on("pagechanging", (e) => {
        if (Date.now() >= quietUntil) post({ type: "page", page: e.pageNumber });
      });
      // The browser may restart its GPU process (the whole window flashes black). Page canvases drawn on
      // the GPU then come back empty (black) and PDF.js does not draw them again: redraw the pages
      // (text layer and highlights are kept). One redraw per burst; without "contextrestored", after 1.5 s.
      let redraw = 0;
      const redrawIn = (ms) => { clearTimeout(redraw); redraw = setTimeout(() => app.pdfViewer.refresh(), ms); };
      document.addEventListener("contextlost", () => redrawIn(1500), true);
      document.addEventListener("contextrestored", () => redrawIn(100), true);
      applyHash();
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", hook);
  else hook();
})();
