"use strict";
// Docs Hub demo UI. Talks only to the JSON API (/api/*) and /files/*, so it can be ported to another site.

const $ = (s) => document.querySelector(s);
const els = {
  q: $("#q"), socs: $("#socs"), cat: $("#cat"), module: $("#module"), old: $("#old"), meta: $("#meta"),
  scope: $("#scope"), results: $("#results"), viewer: $("#viewer"), vempty: $("#vempty"), vmissing: $("#vmissing"),
  vtitle: $("#vtitle"), vopen: $("#vopen"), vprev: $("#vprev"), vnext: $("#vnext"), vlink: $("#vlink"),
  vcite: $("#vcite"), vfile: $("#vfile"), vfolder: $("#vfolder"),
};
const st = {
  socs: new Set(), scope: null, items: [], docs: {}, names: [], sel: -1, next: null, req: 0, queried: null,
  res: null, loaded: null, cur: null, // cur = {d, page, q} currently shown in the viewer
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const post = (url, body) => fetch(url, {
  method: "POST", headers: { "Content-Type": "application/json", "X-DocsHub": "1" }, body: JSON.stringify(body || {}),
}).then((r) => r.json());

// ------------------------------------------------------------------ filters
async function initFilters() {  // also called again after a re-index (keeps current selection)
  const f = await fetch("/api/facets").then((r) => r.json());
  els.socs.innerHTML = f.socs.map(([s, n]) => `<button type="button" class="chip${st.socs.has(s) ? " on" : ""}" data-soc="${esc(s)}">${esc(s)}<span class="n">${n}</span></button>`).join("");
  for (const [sel, list, all] of [[els.cat, f.categories, "Tất cả loại"], [els.module, f.modules, "Tất cả module"]]) {
    const cur = sel.value;
    sel.innerHTML = `<option value="">${all}</option>` + list.map(([v, n]) => `<option value="${esc(v)}">${esc(v)} (${n})</option>`).join("");
    sel.value = list.some(([v]) => v === cur) ? cur : "";
  }
}
els.socs.addEventListener("click", (e) => {
  const b = e.target.closest(".chip");
  if (!b) return;
  const s = b.dataset.soc;
  st.socs.has(s) ? st.socs.delete(s) : st.socs.add(s);
  b.classList.toggle("on", st.socs.has(s));
  runSearch();
});
for (const el of [els.cat, els.module, els.old]) el.addEventListener("change", () => runSearch());

function setScope(d) {  // "search only in this document"
  st.scope = d ? { id: d.id, title: d.title } : null;
  els.scope.hidden = !d;
  els.scope.innerHTML = d ? `Chỉ tìm trong: <b>${esc(d.title)}</b> <button type="button" id="scope-x" title="Bỏ giới hạn">✕</button>` : "";
  runSearch();
  els.q.focus();
}
els.scope.addEventListener("click", (e) => { if (e.target.id === "scope-x") setScope(null); });

function filterParams(p) {
  if (st.socs.size) p.set("socs", [...st.socs].join(","));
  if (els.cat.value) p.set("cat", els.cat.value);
  if (els.module.value) p.set("module", els.module.value);
  if (els.old.checked) p.set("old", "1");
  if (st.scope) p.set("doc", st.scope.id);
  return p;
}

// ------------------------------------------------------------------ query helpers (mirror the server rules)
function parseQuery(raw) {
  const quoted = [...raw.matchAll(/"([^"]*)"/g)].map((m) => m[1].trim()).filter(Boolean);
  const words = raw.replace(/"[^"]*"?/g, " ").split(/\s+/).filter(Boolean);
  const phrase = quoted.length ? "" : raw.replace(/"/g, " ").trim();
  return { phrase, terms: [...quoted, ...words].filter((t) => t.length >= 3) };
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phraseRegex = (s) => (s ? new RegExp(s.trim().split(/\s+/).map(reEsc).join("\\s*"), "gi") : null);
const termsRegex = (terms) => (terms.length ? new RegExp(terms.map((t) => t.trim().split(/\s+/).map(reEsc).join("\\s*")).join("|"), "gi") : null);

function saveRecent(q) {
  try {
    const list = [q, ...JSON.parse(localStorage.getItem("dh.recent") || "[]").filter((x) => x !== q)].slice(0, 10);
    localStorage.setItem("dh.recent", JSON.stringify(list));
  } catch { /* storage unavailable */ }
}
function loadRecent() {
  try { return JSON.parse(localStorage.getItem("dh.recent") || "[]"); } catch { return []; }
}

function syncUrl() {
  const p = new URLSearchParams();
  const q = els.q.value.trim();
  if (q) p.set("q", q);
  if (st.scope) p.set("in", st.scope.id);
  if (st.cur) { p.set("open", st.cur.d.id); p.set("page", String(st.cur.page)); }
  history.replaceState(null, "", p.toString() ? "?" + p : location.pathname);
}

// ------------------------------------------------------------------ search
async function runSearch(append = false) {
  const q = els.q.value.trim();
  const id = ++st.req;
  st.queried = q;
  syncUrl();
  if (!q) return renderLibrary(id);
  const p = filterParams(new URLSearchParams({ q, offset: String(append ? st.next : 0), limit: "50" }));
  const t0 = performance.now();
  let res;
  try {
    res = await fetch("/api/search?" + p).then((r) => r.json());
  } catch (err) {
    els.meta.textContent = "Không kết nối được server: " + err;
    return;
  }
  if (id !== st.req) return; // a newer query is in flight
  if (append) {
    st.items.push(...res.results);
    Object.assign(st.docs, res.docs);
  } else {
    Object.assign(st, { items: res.results, docs: res.docs, sel: res.results.length ? 0 : -1, res });
    els.results.scrollTop = 0;
  }
  st.next = res.next_offset;
  els.results.dataset.q = q; // marks which (typed) query the rendered list belongs to (used by tests)
  els.results.dataset.socs = [...st.socs].join(",");
  const names = res.doc_matches || [];
  const parts = [];
  if (res.error) parts.push(esc(res.error));
  else {
    parts.push(`<b>${res.total.toLocaleString()}</b> trang khớp trong <b>${res.total_docs}</b> tài liệu`);
    if (res.phrase && res.terms.length > 1) parts.push(`${res.phrase_total.toLocaleString()} trang có đúng cụm từ`);
  }
  if (!append) st.names = names;
  if (st.names.length) parts.push(`${st.names.length} tài liệu có tên khớp`);
  parts.push(`${res.took_ms} ms`);
  els.meta.innerHTML = parts.join(" · ");
  render(st.names);
}

let timer;
els.q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(runSearch, 150); });

// ------------------------------------------------------------------ rendering
function tagsHtml(d) {
  const t = [d.category, ...d.socs, d.module].filter(Boolean).map((x) => `<span class="tag">${esc(x)}</span>`);
  if (d.kind && d.kind !== "pdf") t.push(`<span class="tag kind">${esc(d.kind)}</span>`);
  if (d.superseded) t.push(`<span class="tag old">bản cũ</span>`);
  if (d.missing) t.push(`<span class="tag old" title="${esc(d.src)}">⚠ không mở được file gốc</span>`);
  return t.join("");
}

function docRow(d) {  // one document in the library / "name matches" list
  st.docs[d.id] = d;
  return `<div class="docrow" data-open="${d.id}">
    <div class="gtitle" title="${esc(d.rel)}">${esc(d.title)}</div>
    <div class="gsub">${tagsHtml(d)}<span class="file">${esc(d.file)}</span><span>· ${d.pages} trang</span>
      <span class="acts"><button type="button" class="toc-btn" data-doc="${d.id}">Mục lục</button>
      <button type="button" class="scope-btn" data-scope="${d.id}" title="Chỉ tìm trong tài liệu này">🔍</button></span></div>
    <div class="toc" data-toc="${d.id}" hidden></div>
  </div>`;
}

function render(names = []) {
  const out = [];
  if (names.length) {
    out.push(`<div class="libhead">Tài liệu có tên khớp (${names.length})</div>`, names.map(docRow).join(""));
    if (st.items.length) out.push(`<div class="libhead">Nội dung</div>`);
  }
  const groups = new Map();
  st.items.forEach((it, i) => {
    if (!groups.has(it.doc_id)) groups.set(it.doc_id, []);
    groups.get(it.doc_id).push([it, i]);
  });
  const multi = st.res && st.res.phrase && st.res.terms.length > 1;
  for (const [did, list] of groups) {
    const d = st.docs[did];
    out.push(`<section class="group">
      <div class="ghead">
        <div class="gtitle" title="${esc(d.rel)}">${esc(d.title)}</div>
        <div class="gsub">${tagsHtml(d)}<span class="file">${esc(d.file)}</span><span>· ${d.pages} trang · ${list.length} kết quả</span>
          <span class="acts"><button type="button" class="toc-btn" data-doc="${did}">Mục lục</button>
          ${st.scope ? "" : `<button type="button" class="scope-btn" data-scope="${did}" title="Chỉ tìm trong tài liệu này">🔍</button>`}</span></div>
        <div class="toc" data-toc="${did}" hidden></div>
      </div>
      ${list.map(([it, i]) => `
        <div class="hit${i === st.sel ? " sel" : ""}" data-i="${i}">
          <div class="hline">${it.heading_hit ? '<span class="star" title="Trang bắt đầu mục có tiêu đề khớp">★</span>' : ""}
            ${multi && !it.phrase_hit ? '<span class="tag and" title="Trang có đủ các từ nhưng không liền nhau">đủ các từ</span>' : ""}
            <span class="crumb" title="${esc(it.crumb)}">${esc(it.crumb || "—")}</span><span class="pg">tr. ${it.page}</span></div>
          ${it.heading_hit && it.heading ? `<div class="hhead">${it.heading}</div>` : ""}
          <div class="snip">${it.snippet}</div>
        </div>`).join("")}
    </section>`);
  }
  if (st.next != null) out.push(`<button type="button" class="more" id="more">Xem thêm kết quả</button>`);
  if (!st.items.length && !names.length && st.queried) out.push(`<div class="empty">Không tìm thấy “${esc(st.queried)}”.</div>`);
  els.results.innerHTML = out.join("");
}

async function renderLibrary(id) {  // empty search box: browse all documents + recent searches
  Object.assign(st, { items: [], next: null, sel: -1, res: null });
  const res = await fetch("/api/docs?" + filterParams(new URLSearchParams())).then((r) => r.json());
  if (id !== st.req) return;
  const recent = loadRecent();
  const cats = new Map();
  for (const d of res.docs) {
    const k = d.category || "Khác";
    if (!cats.has(k)) cats.set(k, []);
    cats.get(k).push(d);
  }
  els.meta.innerHTML = `Thư viện: <b>${res.docs.length}</b> tài liệu${st.socs.size || els.cat.value || els.module.value ? " (đã lọc)" : ""}`;
  els.results.dataset.q = "";
  els.results.innerHTML =
    (recent.length ? `<div class="libhead">Tìm gần đây</div><div class="recent">${recent.map((r) => `<button type="button" class="chip" data-recent="${esc(r)}">${esc(r)}</button>`).join("")}</div>` : "")
    + [...cats].map(([k, list]) => `<div class="libhead">${esc(k)} (${list.length})</div>${list.map(docRow).join("")}`).join("")
    + (res.docs.length ? "" : `<div class="empty">Không có tài liệu nào khớp bộ lọc.</div>`);
}

function select(i, scroll = true) {
  if (!st.items.length) return;
  st.sel = Math.max(0, Math.min(i, st.items.length - 1));
  els.results.querySelectorAll(".hit.sel").forEach((h) => h.classList.remove("sel"));
  const h = els.results.querySelector(`.hit[data-i="${st.sel}"]`);
  if (h) { h.classList.add("sel"); if (scroll) h.scrollIntoView({ block: "nearest" }); }
}

async function toggleToc(did, box) {
  if (!box.hidden) { box.hidden = true; return; }
  if (!box.dataset.loaded) {
    box.innerHTML = "Đang tải…";
    const d = await fetch("/api/doc?id=" + did).then((r) => r.json());
    box.innerHTML = d.chapters.length
      ? d.chapters.map((c) => `<a class="l${c.lvl}" data-doc="${did}" data-page="${c.page}">${esc(c.title)}<span>tr. ${c.page}</span></a>`).join("")
      : "<div class='empty'>Tài liệu không có mục lục (bookmark).</div>";
    box.dataset.loaded = "1";
  }
  box.hidden = false;
}

els.results.addEventListener("click", (e) => {
  const tb = e.target.closest(".toc-btn");
  if (tb) return toggleToc(tb.dataset.doc, els.results.querySelector(`[data-toc="${tb.dataset.doc}"]`));
  const sb = e.target.closest(".scope-btn");
  if (sb) return setScope(st.docs[sb.dataset.scope]);
  const ta = e.target.closest(".toc a");
  if (ta) return openPage(st.docs[ta.dataset.doc], Number(ta.dataset.page), "");
  const rc = e.target.closest("[data-recent]");
  if (rc) { els.q.value = rc.dataset.recent; return runSearch(); }
  if (e.target.closest("#more")) return runSearch(true);
  const h = e.target.closest(".hit");
  if (h) { select(Number(h.dataset.i), false); return openItem(st.sel); }
  const row = e.target.closest(".docrow");
  if (row) openPage(st.docs[row.dataset.open], 1, "");
});

// ------------------------------------------------------------------ viewer
// PDF.js's own #search scans text from page 1 sequentially (slow for page 3000 of a 5000-page manual),
// so the in-app viewer highlights matches only on the target page, right after its text layer renders.
function viewerUrl(d, page, q, withSearch = false) {
  if (d.kind === "txt") return `/files/${d.id}.txt?v=${d.v}`;
  let hash = `#page=${page}`;
  if (q && withSearch) hash += `&search=${encodeURIComponent(q.replace(/"/g, ""))}&phrase=true`;
  // ?v= changes whenever the document is re-indexed, so an edited file is never served from browser cache
  return `/pdfjs/web/viewer.html?file=${encodeURIComponent(`/files/${d.id}.pdf?v=${d.v}`)}${hash}`;
}

const hl = { page: 0, rx: null, rx2: null, scrolled: false };

function matchRanges(full, rx) {
  const ranges = [];
  if (!rx) return ranges;
  rx.lastIndex = 0;
  for (let m; (m = rx.exec(full)) && ranges.length < 300;) {
    if (!m[0].length) { rx.lastIndex++; continue; }
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function highlightPage() {
  const win = els.viewer.contentWindow;
  if (!(hl.rx || hl.rx2) || !win || !win.document) return;
  const layer = win.document.querySelector(`.page[data-page-number="${hl.page}"] .textLayer`);
  if (!layer || !layer.childElementCount || layer.querySelector(".dh-hl")) return;
  const leaves = [...layer.querySelectorAll("span")].filter((s) => s.childNodes.length === 1 && s.firstChild.nodeType === 3);
  let full = "";
  const starts = leaves.map((s) => { const a = full.length; full += s.textContent; return a; });
  let ranges = matchRanges(full, hl.rx);
  if (!ranges.length) ranges = matchRanges(full, hl.rx2); // page has all the words but not the exact phrase
  let first = null;
  for (let i = leaves.length - 1; i >= 0; i--) {
    const span = leaves[i], text = span.textContent, a0 = starts[i], b0 = a0 + text.length;
    const subs = ranges.filter(([a, b]) => a < b0 && b > a0).map(([a, b]) => [Math.max(a, a0) - a0, Math.min(b, b0) - a0]);
    if (!subs.length) continue;
    const frag = win.document.createDocumentFragment();
    let pos = 0;
    for (const [a, b] of subs) {
      if (a > pos) frag.append(text.slice(pos, a));
      const h = win.document.createElement("span");
      h.className = "highlight dh-hl";
      h.textContent = text.slice(a, b);
      frag.append(h);
      pos = b;
    }
    if (pos < text.length) frag.append(text.slice(pos));
    span.textContent = "";
    span.append(frag);
    first = span.querySelector(".dh-hl");
  }
  if (first && !hl.scrolled) { first.scrollIntoView({ block: "center" }); hl.scrolled = true; }
}

function clearHighlights() {
  const doc = els.viewer.contentWindow && els.viewer.contentWindow.document;
  if (!doc) return;
  doc.querySelectorAll(".dh-hl").forEach((h) => {
    const p = h.parentNode;
    h.replaceWith(doc.createTextNode(h.textContent));
    p.normalize();
  });
}

function hookViewer() {
  const win = els.viewer.contentWindow;
  const app = win && win.PDFViewerApplication;
  if (!app) return setTimeout(hookViewer, 100);
  app.initializedPromise.then(() => {
    if (win.__dhHooked) return;
    win.__dhHooked = true;
    const css = win.document.createElement("link");
    css.rel = "stylesheet";
    css.href = "/static/viewer-extra.css"; // viewer CSP forbids inline <style>
    win.document.head.append(css);
    app.eventBus.on("textlayerrendered", (e) => { if (e.pageNumber === hl.page) highlightPage(); });
    app.eventBus.on("pagechanging", (e) => {  // keep title / URL in sync when the user scrolls in the viewer
      if (st.cur) { st.cur.page = e.pageNumber; showTitle(); syncUrl(); }
    });
    highlightPage();
  });
}
els.viewer.addEventListener("load", hookViewer);

function openItem(i) {
  const it = st.items[i];
  if (!it) return;
  if (st.queried) saveRecent(st.queried);
  openPage(st.docs[it.doc_id], it.page, st.queried);
}

function showTitle() {
  const { d, page } = st.cur;
  els.vtitle.innerHTML = `<b>${esc(d.title)}</b> · trang ${page}${d.note ? ` · <i>${esc(d.note)}</i>` : ""}`;
  els.vtitle.title = d.rel;
}

function openPage(d, page, q) {
  if (!d) return;
  st.cur = { d, page, q: q || "" };
  const pq = parseQuery(q || "");
  Object.assign(hl, { page, rx: phraseRegex(pq.phrase), rx2: termsRegex(pq.terms), scrolled: false });
  els.vempty.hidden = true;
  for (const b of [els.vlink, els.vcite, els.vfile, els.vfolder]) b.hidden = false;
  const inList = st.items.length > 1 && st.items[st.sel] && st.items[st.sel].doc_id === d.id && st.items[st.sel].page === page;
  els.vprev.hidden = els.vnext.hidden = !inList;
  showTitle();
  syncUrl();
  if (d.missing) {  // indexed, but the file is not reachable right now (folder moved / drive offline)
    els.viewer.hidden = true;
    els.vmissing.hidden = false;
    els.vopen.hidden = true;
    els.vmissing.innerHTML = `<h2>Không mở được file gốc</h2><p>Tài liệu vẫn tìm được (index còn giữ), nhưng file hiện không truy cập được:</p>
      <p><code>${esc(d.src)}</code></p><p>Có thể thư mục docs đã bị chuyển đi hoặc ổ mạng đang mất kết nối.
      Nếu đã chuyển thư mục, hãy sửa <code>sources</code> trong <code>config.json</code> rồi bấm Cập nhật — không phải index lại.</p>`;
    return;
  }
  els.vmissing.hidden = true;
  els.viewer.hidden = false;
  const url = viewerUrl(d, page, q);
  const key = `${d.id}:${d.v}`;
  if (st.loaded === key && d.kind !== "txt") {
    // same document already open: only change the hash, PDF.js jumps without reloading the file
    try {
      clearHighlights();
      els.viewer.contentWindow.location.hash = url.slice(url.indexOf("#")) + "&_=" + Date.now();
      setTimeout(highlightPage, 250); // page may already be rendered (no new textlayerrendered event)
    } catch { els.viewer.src = url; }
  } else {
    els.viewer.src = url;
    st.loaded = key;
  }
  els.vopen.href = viewerUrl(d, page, q, true);
  els.vopen.hidden = false;
}

function step(delta) {
  if (!st.items.length) return;
  select((st.sel < 0 ? 0 : st.sel) + delta);
  openItem(st.sel);
}
els.vprev.addEventListener("click", () => step(-1));
els.vnext.addEventListener("click", () => step(1));

// ------------------------------------------------------------------ share / open
function currentPage() {
  try { return els.viewer.contentWindow.PDFViewerApplication.page || st.cur.page; } catch { return st.cur.page; }
}
function shareLink() {
  const p = new URLSearchParams({ open: st.cur.d.id, page: String(currentPage()) });
  if (st.cur.q) p.set("q", st.cur.q);
  return `${location.origin}/?${p}`;
}
async function copyText(btn, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Đã copy ✓";
  } catch {
    window.prompt("Copy:", text);
  }
  setTimeout(() => (btn.textContent = label), 1500);
}
els.vlink.addEventListener("click", () => copyText(els.vlink, shareLink(), "🔗 Copy link"));
els.vcite.addEventListener("click", async () => {
  const { d } = st.cur, page = currentPage();
  let crumb = "";
  try { crumb = (await fetch(`/api/page?id=${d.id}&page=${page}`).then((r) => r.json())).crumb; } catch { /* optional */ }
  const text = `${d.title}\n${d.file} — trang ${page}${crumb ? ` — ${crumb}` : ""}\n${d.src}\n${shareLink()}`;
  copyText(els.vcite, text, "📋 Copy trích dẫn");
});
async function openLocal(mode, btn, label) {
  const r = await post("/api/open", { id: st.cur.d.id, mode }).catch((e) => ({ ok: false, error: String(e) }));
  btn.textContent = r.ok ? "Đã mở ✓" : "Lỗi";
  if (!r.ok) btn.title = r.error || "";
  setTimeout(() => (btn.textContent = label), 1500);
}
els.vfile.addEventListener("click", () => openLocal("file", els.vfile, "Mở file gốc"));
els.vfolder.addEventListener("click", () => openLocal("folder", els.vfolder, "Mở thư mục"));

// ------------------------------------------------------------------ keyboard
document.addEventListener("keydown", async (e) => {
  if (e.key === "F3") { e.preventDefault(); return step(e.shiftKey ? -1 : 1); }
  const inBox = document.activeElement === els.q;
  if (e.key === "/" && !inBox) { e.preventDefault(); els.q.focus(); els.q.select(); return; }
  if (!inBox && document.activeElement !== els.results) return;
  if (e.key === "ArrowDown" && st.items.length) { e.preventDefault(); select(st.sel + 1); }
  else if (e.key === "ArrowUp" && st.items.length) { e.preventDefault(); select(st.sel - 1); }
  else if (e.key === "Enter") {
    e.preventDefault();
    if (st.queried !== els.q.value.trim()) { clearTimeout(timer); await runSearch(); }
    if (st.sel >= 0) openItem(st.sel);
  }
});

// ------------------------------------------------------------------ index status + "Cập nhật" button
const sp = { pill: $("#status"), panel: $("#spanel"), timer: 0, lastFinished: undefined, data: null };

function fmtResult(r) {
  if (!r) return "chưa chạy";
  return `mới ${r.new}, cập nhật ${r.updated}, xóa ${r.removed}, lỗi ${r.errors}, đang chờ ghi xong ${r.pending} · ${r.seconds}s · xong lúc ${esc(r.finished.slice(11))}`;
}

function renderPanel(s) {
  const w = s.watcher, pct = w.total ? Math.round((100 * w.done) / w.total) : 0;
  const reasons = {};
  for (const k of s.skipped) (reasons[k.reason.replace(/:.*/, "")] ||= []).push(k);
  sp.panel.innerHTML = `
    <div><b>Cập nhật index</b> · ${w.auto ? `tự động mỗi ${w.interval}s · lần tới ${esc(w.next_check || "—")}` : "khi bấm nút <b>⟳ Cập nhật</b>"} · lần kiểm tra cuối ${esc(w.last_check || "—")}</div>
    <div class="muted">Nguồn: ${s.sources.map((x) => `${esc(x.name)} = <code>${esc(x.path)}</code> ${x.ok ? "✓" : "<b>⚠ không truy cập được (giữ nguyên index cũ)</b>"}`).join(" · ")}</div>
    ${w.running ? `<div>⟳ ${esc(w.phase)} ${w.total ? `${w.done}/${w.total}` : ""} <span class="muted">${esc(w.current)}</span></div><div class="bar"><i style="width:${pct}%"></i></div>` : ""}
    <div>Lần chạy gần nhất: ${fmtResult(w.last_result)}</div>
    ${w.last_error ? `<div class="act LỖI">Lỗi: ${esc(w.last_error)}</div>` : ""}
    <h4>Hoạt động gần đây</h4>
    ${w.recent.length ? `<ul>${w.recent.slice(0, 30).map((e) => `<li><span class="muted">${esc(e.t)}</span> <span class="act ${esc(e.action)}">${esc(e.action)}</span> ${esc(e.rel)} <span class="muted">${esc(e.detail)}</span></li>`).join("")}</ul>` : `<div class="muted">Chưa có thay đổi nào kể từ khi bật server.</div>`}
    <h4>Lỗi (${s.errors.length})</h4>
    ${s.errors.length ? `<ul>${s.errors.map((e) => `<li>${esc(e.rel)} <span class="muted">${esc(e.note)}</span></li>`).join("")}</ul>` : `<div class="muted">Không có.</div>`}
    <h4>File bị bỏ qua (${s.skipped.length})</h4>
    ${Object.entries(reasons).map(([r, list]) => `<details><summary>${esc(r)} (${list.length})</summary><ul>${list.map((k) => `<li>${esc(k.rel)} <span class="muted">${esc(k.reason)}</span></li>`).join("")}</ul></details>`).join("")}`;
}

async function pollStatus() {
  clearTimeout(sp.timer);
  let s;
  try {
    s = await fetch("/api/status").then((r) => r.json());
  } catch {
    sp.pill.className = "status err";
    sp.pill.textContent = "● mất kết nối server";
    sp.timer = setTimeout(pollStatus, 5000);
    return;
  }
  sp.data = s;
  const w = s.watcher, r = w.last_result;
  if (w.running) {
    sp.pill.className = "status busy";
    sp.pill.textContent = w.total ? `⟳ Đang index ${w.done}/${w.total}` : "⟳ Đang quét thư mục…";
  } else {
    const when = (r && r.finished) || s.last_ingest || "";
    sp.pill.className = "status " + (s.errors.length || s.sources.some((x) => !x.ok) ? "warn" : "ok");
    sp.pill.textContent = `● ${s.docs} tài liệu · ${s.pages.toLocaleString()} trang${s.errors.length ? ` · ${s.errors.length} lỗi` : ""} · cập nhật ${when.slice(11, 16) || "—"}`;
  }
  if (!sp.panel.hidden) renderPanel(s);
  const fin = r ? r.finished : null;
  if (sp.lastFinished !== undefined && fin && fin !== sp.lastFinished) {
    if (r.changed) {
      initFilters().catch(() => {});  // docs were added / changed / removed: refresh filters
      runSearch();                    // and the current list (results or library)
    }
    if (sp.waiting && !r.pending) {   // the run triggered by the button is finished: show what changed
      sp.waiting = false;
      sp.pill.className = "status ok";
      sp.pill.textContent = r.changed || r.errors
        ? `✓ Đã cập nhật: ${r.new} mới · ${r.updated} sửa · ${r.removed} xóa${r.errors ? ` · ${r.errors} lỗi` : ""} (${r.seconds}s)`
        : `✓ Không có thay đổi nào (${r.seconds}s)`;
      clearTimeout(sp.flash);
      sp.flash = setTimeout(pollStatus, 8000);
    }
  }
  if (!w.running && !(r && r.pending) && !sp.waiting) refreshBtn.disabled = false;
  sp.lastFinished = fin;
  // poll only while something is running (or the button waits for its result); otherwise stay idle
  if (w.running || sp.waiting || (r && r.pending)) sp.timer = setTimeout(pollStatus, 1000);
}

const refreshBtn = $("#refresh");
refreshBtn.addEventListener("click", async () => {
  refreshBtn.disabled = true;
  sp.waiting = true;
  sp.pill.className = "status busy";
  sp.pill.textContent = "⟳ Đang quét thư mục…";
  try {
    await post("/api/reindex");
  } catch {
    sp.waiting = false;
    refreshBtn.disabled = false;
  }
  setTimeout(pollStatus, 400);
});

sp.pill.addEventListener("click", async () => {
  sp.panel.hidden = !sp.panel.hidden;
  if (!sp.panel.hidden) await pollStatus();
});

// ------------------------------------------------------------------ start (supports shared links: ?q=&in=&open=&page=)
(async () => {
  initFilters().catch((err) => (els.meta.textContent = "Không tải được bộ lọc: " + err));
  pollStatus();
  const u = new URLSearchParams(location.search);
  if (u.get("q")) els.q.value = u.get("q");
  if (u.get("in")) {
    const d = await fetch("/api/doc?id=" + encodeURIComponent(u.get("in"))).then((r) => r.json()).catch(() => null);
    if (d && d.id) { st.scope = { id: d.id, title: d.title }; els.scope.hidden = false; els.scope.innerHTML = `Chỉ tìm trong: <b>${esc(d.title)}</b> <button type="button" id="scope-x">✕</button>`; }
  }
  await runSearch();
  if (u.get("open")) {
    const d = await fetch("/api/doc?id=" + encodeURIComponent(u.get("open"))).then((r) => r.json()).catch(() => null);
    if (d && d.id) {
      const page = Number(u.get("page")) || 1;
      const i = st.items.findIndex((it) => it.doc_id === d.id && it.page === page);
      if (i >= 0) select(i);
      openPage(d, page, u.get("q") || "");
    } else {
      els.meta.textContent = "Link không còn hợp lệ: tài liệu đã bị xóa hoặc đổi tên.";
    }
  }
})();
