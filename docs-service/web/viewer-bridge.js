"use strict";
// Loaded inside the PDF.js viewer page (same origin as PDF.js, allowed by its CSP).
// An embedding page on another origin (the myplan website) drives it through the URL hash:
//   #page=<n>&dhq=<query>&dht=light|dark&dho=<embedding origin>
// and receives {source: "docs-hub", type: "page", page} messages when the visible page changes.
// Matches are highlighted only on the target page (PDF.js's own #search scans every page from 1).
(function () {
  const hl = { page: 0, rx: null, rx2: null, scrolled: false, n: 0 };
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

  function ranges(full, rx) {
    const out = [];
    if (!rx) return out;
    rx.lastIndex = 0;
    for (let m; (m = rx.exec(full)) && out.length < 300;) {
      if (!m[0].length) { rx.lastIndex++; continue; }
      out.push([m.index, m.index + m[0].length]);
    }
    return out;
  }

  function highlightPage() {
    if (!hl.rx && !hl.rx2) return;
    const layer = document.querySelector(`.page[data-page-number="${hl.page}"] .textLayer`);
    if (!layer || !layer.childElementCount || layer.querySelector(".dh-hl")) return;
    const leaves = [...layer.querySelectorAll("span")].filter((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3);
    let full = "";
    const starts = leaves.map((s) => { const a = full.length; full += s.textContent; return a; });
    let found = ranges(full, hl.rx);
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
    const q = parseQuery(p.get("dhq") || "");
    clearHighlights();
    Object.assign(hl, {
      page: Number(p.get("page")) || 0,
      n: Number(p.get("dhn")) || 0,
      rx: q.phrase ? new RegExp(toRx(q.phrase), "gi") : null,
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
      applyHash();
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", hook);
  else hook();
})();
