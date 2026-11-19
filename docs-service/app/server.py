"""Docs Hub HTTP server: JSON search API + file serving + demo UI.

Usage: python -I app\\server.py
API (all GET, JSON):
  /api/search?q=...&socs=G2L,V2L&cat=HW manual&module=OMX&doc=<id>&old=1&offset=0&limit=50
  /api/facets             filter values with document counts
  /api/doc?id=<id>        document metadata + chapter list
  /api/docs?socs=&cat=&module=&old=   library: all documents allowed by the filters
  /api/page?id=<id>&page=<n>          section path of one page (for citations)
  /api/status             index statistics, update state, recent activity, skipped files
  POST /api/reindex       scan the source folders and update the index ("Update" button)
  POST /api/open          {"id", "mode": "file"|"folder"} open original file / its folder (localhost only)
POST requests need the header  X-DocsHub: 1.
Index updates run when the button is pressed (and once at start-up); set "auto_watch": true in
config.json to also poll the source folders every watch_interval_sec seconds.
Files:
  /files/<id>.pdf         PDF to display (original PDF, or Word-exported PDF for .docx/.doc)
  /files/<id>.txt         plain-text documents
"""
import html
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
for _s in (sys.stdout, sys.stderr):
    if _s is not None:  # None under pythonw.exe (hidden autostart)
        _s.reconfigure(encoding="utf-8", errors="replace")
import collections  # noqa: E402

import ingest  # noqa: E402
from common import BM25, WEB_DIR, WORDS_BM25, connect, load_config, norm  # noqa: E402

CFG = load_config()
if sys.stdout is None or sys.stderr is None:  # hidden autostart: keep a log next to the index
    CFG["data"].mkdir(parents=True, exist_ok=True)
    sys.stdout = sys.stderr = open(CFG["data"] / "service.log", "a", encoding="utf-8", buffering=1)
DB_PATH = CFG["data"] / "index.db"
connect(DB_PATH).close()  # create / migrate schema before serving
PDFJS_DIR = WEB_DIR / "vendor" / "pdfjs"
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
        ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
        ".gif": "image/gif", ".ftl": "text/plain; charset=utf-8", ".wasm": "application/wasm",
        ".bcmap": "application/octet-stream", ".pfb": "application/octet-stream", ".ttf": "font/ttf",
        ".map": "application/json", ".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8"}

_local = threading.local()
_docs_cache = {"t": 0.0, "docs": {}}


def db():
    if not hasattr(_local, "con"):
        _local.con = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
        _local.con.row_factory = sqlite3.Row
        _local.con.execute("PRAGMA query_only=1")
    return _local.con


def all_docs():
    if time.time() - _docs_cache["t"] > 5:
        rows = db().execute("SELECT * FROM docs WHERE status='ok'").fetchall()
        _docs_cache.update(t=time.time(), docs={r["id"]: dict(r) for r in rows})
    return _docs_cache["docs"]


def public(d):
    return {"id": d["id"], "title": d["title"], "file": Path(d["rel"]).name, "rel": d["rel"],
            "src": d["src_path"] or str(CFG["sources"][0][1] / d["rel"]), "source": d["source"] or "",
            "v": int(d["indexed_at"] or 0), "kind": d["kind"], "pages": d["pages"],
            "missing": not (d["view_path"] and os.path.exists(d["view_path"])),  # e.g. source folder moved/offline
            "category": d["category"], "socs": [s for s in (d["socs"] or "").split(",") if s],
            "module": d["module"], "superseded": bool(d["superseded"]), "note": d["note"] or ""}


def highlight(text, center_rx, all_rx, around=110):
    """HTML snippet around the best match (phrase first, else any term); every match wrapped in <mark>."""
    m = center_rx.search(text) or all_rx.search(text)
    if not m:
        return html.escape(text[: 2 * around]) + ("…" if len(text) > 2 * around else ""), 0
    a, b = max(0, m.start() - around), min(len(text), m.end() + around)
    win = text[a:b]
    out, last = [], 0
    for mm in all_rx.finditer(win):
        out += [html.escape(win[last:mm.start()]), "<mark>", html.escape(mm.group(0)), "</mark>"]
        last = mm.end()
    out.append(html.escape(win[last:]))
    return ("…" if a else "") + "".join(out) + ("…" if b < len(text) else ""), len(all_rx.findall(text))


def window_html(text, start, end, all_rx, around=70, only_target=True):
    """HTML snippet around one occurrence. Like VS Code, only that occurrence is marked, so two
    matches close together give two distinguishable rows (only_target=False marks every match)."""
    a, b = max(0, start - around), min(len(text), end + around)
    pre = "…" if a else ""
    post = "…" if b < len(text) else ""
    if only_target:
        return (pre + html.escape(text[a:start]) + "<mark>" + html.escape(text[start:end]) + "</mark>"
                + html.escape(text[end:b]) + post)
    win, out, last = text[a:b], [], 0
    for mm in all_rx.finditer(win):
        out += [html.escape(win[last:mm.start()]), "<mark>", html.escape(mm.group(0)), "</mark>"]
        last = mm.end()
    out.append(html.escape(win[last:]))
    return pre + "".join(out) + post


MAX_PAGE_MATCHES = 20


def page_matches(body, rx, all_rx, heading_line, only_first):
    """Every occurrence on a page, like VS Code lists every matching line.
    n = occurrence index in page text order (the viewer highlights / scrolls to the n-th match).
    heading_n = the occurrence that is the section title itself (shown once, with ★)."""
    head_at = body.lower().find(heading_line.lower()) if heading_line else -1
    matches, count, heading_n = [], 0, None
    for i, m in enumerate(rx.finditer(body)):
        count += 1
        if heading_n is None and head_at >= 0 and head_at <= m.start() < head_at + len(heading_line):
            heading_n = i
        if len(matches) < (1 if only_first else MAX_PAGE_MATCHES):
            # "all words" rows mark every word; occurrence rows mark only their own match
            matches.append({"n": i, "snippet": window_html(body, m.start(), m.end(), all_rx, only_target=not only_first)})
        elif only_first:
            break  # "all words" page: one row, the scattered words are not counted as matches
    return matches, (len(matches) if only_first else count), heading_n


def parse_query(raw):
    """No quotes: the whole input is the phrase; pages with the exact phrase rank first, then pages that
    contain all its words (>= 3 chars) in any order. With "quotes": every quoted phrase / word must appear."""
    quoted = [norm(x) for x in re.findall(r'"([^"]*)"', raw) if norm(x)]
    words = [norm(w) for w in re.sub(r'"[^"]*"?', " ", raw).split() if norm(w)]
    phrase = "" if quoted else norm(raw.replace('"', " "))
    terms = [t for t in quoted + words if len(t) >= 3]
    return phrase, terms


def fts(s):
    return '"' + s.replace('"', '""') + '"'


def select_docs(p):
    """Documents allowed by the filters (SoC / category / module / single doc / include old revisions)."""
    want_socs = {s for s in p.get("socs", "").split(",") if s}
    return [d for d in all_docs().values()
            if (p.get("old") == "1" or not d["superseded"])
            and (not p.get("cat") or d["category"] == p["cat"])
            and (not p.get("module") or d["module"] == p["module"])
            and (not p.get("doc") or d["id"] == p["doc"])
            and (not want_socs or any(f",{s}," in (d["socs"] or "") for s in want_socs))]


def name_matches(raw, sel, limit=20):
    """Documents whose title / file name / folder path contains every word of the query."""
    words = [w.lower() for w in norm(raw.replace('"', " ")).split()]
    if not words:
        return []
    hits = [d for d in sel if all(w in f"{d['title']} {d['rel']}".lower() for w in words)]
    hits.sort(key=lambda d: (not Path(d["rel"]).name.lower().startswith(words[0]), d["title"].lower()))
    return [public(d) for d in hits[:limit]]


def search(p):
    raw = p.get("q", "")
    phrase, terms = parse_query(raw)
    offset, limit = int(p.get("offset", 0)), min(int(p.get("limit", 50)), 200)
    sel = select_docs(p)
    names = name_matches(raw, sel) if offset == 0 else []
    if phrase and (len(terms) < 2 or len(phrase) < 3):
        mq = pq = fts(phrase) if len(phrase) >= 3 else ""
    else:
        mq = " AND ".join(fts(t) for t in terms)
        pq = fts(phrase) if phrase else mq
    base = {"q": norm(raw.replace('"', " ")), "phrase": phrase, "terms": terms, "doc_matches": names}
    short = base["q"] if SHORT_WORD.fullmatch(base["q"]) else ""
    if not mq and not short:
        return {**base, "error": "Type at least 2 characters to search the content" if not names else "",
                "total": 0, "total_docs": 0, "results": [], "docs": {}, "took_ms": 0}
    if not sel:
        return {**base, "total": 0, "total_docs": 0, "results": [], "docs": {}, "took_ms": 0}
    if short:
        return short_search(base, short, sel, offset, limit)
    ids = [d["id"] for d in sel]
    filt, args = f" AND doc_id IN ({','.join('?' * len(ids))})", ids
    alts = sorted({re.escape(x) for x in ([phrase] if phrase else []) + terms if x}, key=len, reverse=True)
    all_rx = re.compile("|".join(alts), re.I)
    center_rx = re.compile(re.escape(phrase), re.I) if phrase else all_rx
    con = db()
    t0 = time.perf_counter()
    total, total_docs = con.execute(f"SELECT count(*), count(DISTINCT doc_id) FROM pages WHERE pages MATCH ?{filt}",
                                    [mq, *args]).fetchone()
    phrase_total = total if pq == mq else con.execute(
        f"SELECT count(*) FROM pages WHERE pages MATCH ?{filt}", [pq, *args]).fetchone()[0]
    # one query: section-title matches first, then exact phrase, then pages that merely contain all words
    rows = con.execute(
        "SELECT doc_id, page, crumb, heading, body, "
        "(rowid IN (SELECT rowid FROM pages WHERE pages MATCH ?)) AS hh, "
        "(rowid IN (SELECT rowid FROM pages WHERE pages MATCH ?)) AS ph "
        f"FROM pages WHERE pages MATCH ?{filt} ORDER BY hh DESC, ph DESC, {BM25} LIMIT ? OFFSET ?",
        [f"heading : ({pq})", pq, mq, *args, limit, offset]).fetchall()
    results = []
    for r in rows:
        snip, n = highlight(r["body"], center_rx, all_rx)
        head, line = "", ""
        if r["hh"]:
            line = next((h for h in r["heading"].split(" | ") if all_rx.search(h)), r["heading"])
            head = highlight(line, center_rx, all_rx, 200)[0]
        # pages with the exact phrase list each phrase occurrence; "all words" pages list one row;
        # "quoted" queries (no phrase) list each occurrence of any quoted part.
        # (decided by the query, not by regex identity: re.compile caches identical patterns)
        phrase_page = bool(phrase) and bool(r["ph"])
        rx = center_rx if phrase_page else all_rx
        matches, count, heading_n = page_matches(r["body"], rx, all_rx, line, only_first=bool(phrase) and not phrase_page)
        results.append({"doc_id": r["doc_id"], "page": r["page"], "crumb": r["crumb"], "heading_hit": bool(r["hh"]),
                        "phrase_hit": bool(r["ph"]), "heading": head, "heading_n": heading_n, "snippet": snip,
                        "matches": matches, "match_count": count, "hits_on_page": n})
    took = (time.perf_counter() - t0) * 1000
    docs = all_docs()
    return {**base, "total": total, "total_docs": total_docs, "phrase_total": phrase_total, "offset": offset,
            "limit": limit, "next_offset": offset + limit if offset + limit < total else None, "took_ms": round(took, 1),
            "results": results, "docs": {i: public(docs[i]) for i in {r["doc_id"] for r in results}}}


# a single word shorter than a trigram (e.g. "QP"): searched in the word index as a whole word
SHORT_WORD = re.compile(r"[^\W_]{2}")


def short_search(base, word, sel, offset, limit):
    """Whole-word search ("QP" matches "QP", "(QP)", "max_QP", not "QPEL" / "EQP"), same response shape.
    Word boundaries = anything that is not a letter or digit, like the unicode61 tokenizer."""
    rx = re.compile(r"(?<![^\W_])" + re.escape(word) + r"(?![^\W_])", re.I)
    ids = [d["id"] for d in sel]
    filt = f" AND p.doc_id IN ({','.join('?' * len(ids))})"
    mq = fts(word)
    con = db()
    t0 = time.perf_counter()
    total, total_docs = con.execute(
        f"SELECT count(*), count(DISTINCT p.doc_id) FROM words w JOIN pages p ON p.rowid = w.rowid "
        f"WHERE words MATCH ?{filt}", [mq, *ids]).fetchone()
    rows = con.execute(
        "SELECT p.doc_id, p.page, p.crumb, p.heading, p.body, "
        "(w.rowid IN (SELECT rowid FROM words WHERE words MATCH ?)) AS hh "
        f"FROM words w JOIN pages p ON p.rowid = w.rowid WHERE words MATCH ?{filt} "
        f"ORDER BY hh DESC, {WORDS_BM25} LIMIT ? OFFSET ?",
        [f"heading : {mq}", mq, *ids, limit, offset]).fetchall()
    results = []
    for r in rows:
        snip, n = highlight(r["body"], rx, rx)
        line = next((h for h in r["heading"].split(" | ") if rx.search(h)), "") if r["hh"] else ""
        head = highlight(line, rx, rx, 200)[0] if line else ""
        matches, count, heading_n = page_matches(r["body"], rx, rx, line, only_first=False)
        results.append({"doc_id": r["doc_id"], "page": r["page"], "crumb": r["crumb"], "heading_hit": bool(line),
                        "phrase_hit": True, "heading": head, "heading_n": heading_n, "snippet": snip,
                        "matches": matches, "match_count": count, "hits_on_page": n})
    took = (time.perf_counter() - t0) * 1000
    docs = all_docs()
    return {**base, "whole_word": True, "total": total, "total_docs": total_docs, "phrase_total": total,
            "offset": offset, "limit": limit, "next_offset": offset + limit if offset + limit < total else None,
            "took_ms": round(took, 1), "results": results,
            "docs": {i: public(docs[i]) for i in {r["doc_id"] for r in results}}}


def docs_list(p):
    """Library view: every document allowed by the filters."""
    sel = sorted(select_docs(p), key=lambda d: (d["category"] or "~", d["module"] or "", d["title"].lower()))
    return {"docs": [public(d) for d in sel]}


def page_info(p):
    r = db().execute("SELECT crumb, heading FROM pages WHERE doc_id=? AND page=?", (p.get("id", ""), int(p.get("page", 0) or 0))).fetchone()
    return {"crumb": r["crumb"], "heading": r["heading"]} if r else {"crumb": "", "heading": ""}


def open_local(body):
    """Open the original file (default app) or its folder in Explorer — only for a server bound to localhost."""
    d = all_docs().get(str(body.get("id", "")))
    if not d:
        return {"ok": False, "error": "Document not found"}
    src = d["src_path"] or str(CFG["sources"][0][1] / d["rel"])
    if not os.path.exists(src):
        return {"ok": False, "error": f"File not found: {src}"}
    if body.get("mode") == "folder":
        subprocess.Popen(["explorer", "/select,", src])
    else:
        os.startfile(src)  # noqa: S606 - user-initiated, local server only
    return {"ok": True}


def facets():
    docs = [d for d in all_docs().values() if not d["superseded"]]
    count = lambda vals: sorted(((v, sum(1 for x in vals if x == v)) for v in set(vals) if v), key=lambda t: t[0])
    socs = [s for d in docs for s in (d["socs"] or "").split(",") if s]
    return {"socs": count(socs), "categories": count([d["category"] for d in docs]),
            "modules": count([d["module"] for d in docs])}


def doc_info(p):
    d = all_docs().get(p.get("id", ""))
    if not d:
        return None
    ch = [dict(r) for r in db().execute("SELECT lvl, title, page FROM chapters WHERE doc_id=? ORDER BY rowid", (d["id"],))]
    return {**public(d), "chapters": ch}


def status():
    con = db()
    meta = dict(con.execute("SELECT key, value FROM meta").fetchall())
    cfg = load_config()
    return {"docs": con.execute("SELECT count(*) FROM docs WHERE status='ok'").fetchone()[0],
            "errors": [dict(r) for r in con.execute("SELECT rel, note FROM docs WHERE status!='ok'")],
            "pages": con.execute("SELECT count(*) FROM pages").fetchone()[0],
            "superseded": con.execute("SELECT count(*) FROM docs WHERE superseded=1").fetchone()[0],
            "skipped": [dict(r) for r in con.execute("SELECT rel, reason FROM skipped ORDER BY reason, rel")],
            "last_ingest": meta.get("last_ingest"),
            "sources": [{"name": n, "path": str(p), "ok": p.is_dir()} for n, p in cfg["sources"]],
            "watcher": {**WATCHER.state, "auto": bool(cfg.get("auto_watch", False)), "interval": cfg["watch_interval_sec"],
                        "recent": list(WATCHER.recent)}}


class Watcher(threading.Thread):
    """Polls the source folders; on any change (new / modified / renamed / moved / deleted file)
    runs an incremental ingest pass in the background. Search keeps working meanwhile."""

    def __init__(self):
        super().__init__(daemon=True, name="watcher")
        self.wake = threading.Event()
        self.recent = collections.deque(maxlen=100)
        self.state = {"running": False, "phase": "starting", "current": "", "done": 0, "total": 0,
                      "last_check": None, "next_check": None, "last_result": None, "last_error": None,
                      "last_tidy": None}
        self._sig, self._force, self._retry_at = None, True, None

    def kick(self):
        self._force = True
        self.wake.set()

    def progress(self, kind, **k):
        s, t = self.state, time.strftime("%H:%M:%S")
        if kind == "scan":
            s.update(phase="indexing" if k["total"] else "checking", total=k["total"], done=0)
        elif kind == "file":
            s.update(current=k["rel"], done=k["i"] - 1)
        elif kind == "done_file":
            s["done"] = k["i"]
            self.recent.appendleft({"t": t, "action": k["action"], "rel": k["rel"], "detail": k["detail"]})
        elif kind == "removed":
            self.recent.appendleft({"t": t, "action": "removed", "rel": k["rel"], "detail": "no longer in the source folder"})

    def run(self):
        first = True
        while True:
            cfg = load_config()
            auto = bool(cfg.get("auto_watch", False))
            interval = max(5, int(cfg["watch_interval_sec"]))
            wait = interval if auto else None  # manual mode: sleep until the "Update" button is pressed
            tidy = False
            try:
                if first:  # one check at start-up picks up changes made while the server was off
                    self._force = self._force and bool(cfg.get("check_on_start", True))
                    first = False
                sig = ingest.scan_signature(cfg) if auto else None
                self.state["last_check"] = time.strftime("%H:%M:%S")
                if auto and self._retry_at and time.time() >= self._retry_at:
                    self._force, self._retry_at = True, None  # retry files that failed earlier
                if self._force or (auto and sig != self._sig):
                    self._force = False
                    self.state.update(running=True, phase="scanning", current="", done=0, total=0)
                    res = ingest.run(progress=self.progress)
                    if res.get("busy"):
                        self.state["phase"] = "another index run is in progress"
                        self._force, wait = True, 10
                    else:
                        self._sig = sig
                        self.state["last_result"] = {k: v for k, v in res.items() if k != "events"}
                        _docs_cache["t"] = 0
                        tidy = res.get("tidy", False)
                        if res["pending"]:  # files still being written: look again soon (also in manual mode)
                            self._force, wait = True, max(5, int(cfg["stable_sec"]))
                        if res["errors"]:
                            self._retry_at = time.time() + 600
                self.state["last_error"] = None
            except Exception as e:  # never let the watcher die
                self.state["last_error"] = f"{type(e).__name__}: {e}"
            finally:
                self.state.update(running=False, phase="watching" if auto else "idle", current="")
            if tidy:  # the update is reported as finished; compact the indexes now (search keeps working)
                self.state["phase"] = "compacting the index"
                try:
                    took = ingest.tidy()
                    if took is not None:
                        self.state["last_tidy"] = {"finished": time.strftime("%H:%M:%S"), "seconds": took}
                except Exception as e:
                    self.state["last_error"] = f"compacting the index: {type(e).__name__}: {e}"
                finally:
                    self.state["phase"] = "watching" if auto else "idle"
            self.state["next_check"] = time.strftime("%H:%M:%S", time.localtime(time.time() + wait)) if wait else None
            self.wake.wait(wait)
            self.wake.clear()


WATCHER = Watcher()


class Handler(BaseHTTPRequestHandler):
    server_version = "DocsHub/0.1"

    def log_message(self, fmt, *a):
        if not self.path.startswith(("/pdfjs/", "/files/", "/static/")):
            sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % a))

    def cors(self):
        """Allow the myplan website (local mode, see cors_origins) to call the API from the browser."""
        origin = self.headers.get("Origin")
        if origin and origin in CFG["cors_origins"]:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def do_OPTIONS(self):  # CORS preflight for POST with JSON body / X-DocsHub header
        if self.headers.get("Origin") not in CFG["cors_origins"]:
            return self.send_error(403)
        self.send_response(204)
        self.cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-DocsHub")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def viewer_page(self):
        """PDF.js viewer + bridge script (highlight / theme / page reporting for an embedding page)."""
        html_text = (PDFJS_DIR / "web" / "viewer.html").read_text(encoding="utf-8")
        body = html_text.replace("</head>", '<script src="/static/viewer-bridge.js"></script>\n</head>', 1).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.cors()
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path, ctype):
        size = path.stat().st_size
        start, end, code = 0, size - 1, 200
        m = re.match(r"bytes=(\d*)-(\d*)$", (self.headers.get("Range") or "").strip())
        if m and (m[1] or m[2]):
            if m[1]:
                start, end = int(m[1]), min(int(m[2]) if m[2] else size - 1, size - 1)
            else:
                start = max(0, size - int(m[2]))
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            code = 206
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "private, max-age=300")
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.cors()
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass  # PDF.js cancels range streams it no longer needs

    def static(self, base, rel):
        f = (base / rel).resolve()
        if not f.is_relative_to(base.resolve()) or not f.is_file():
            return self.send_error(404)
        self.send_file(f, MIME.get(f.suffix.lower(), "application/octet-stream"))

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        # custom header => browsers refuse cross-site requests to these endpoints (no CORS preflight answer)
        if self.headers.get("X-DocsHub") != "1":
            return self.send_json({"ok": False, "error": "missing X-DocsHub header"}, 403)
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        except ValueError:
            body = {}
        if path == "/api/reindex":
            WATCHER.kick()
            return self.send_json({"ok": True})
        if path == "/api/open":
            if CFG.get("host", "127.0.0.1") not in ("127.0.0.1", "localhost") or self.client_address[0] != "127.0.0.1":
                return self.send_json({"ok": False, "error": "Only available when the service runs on this computer"}, 403)
            return self.send_json(open_local(body))
        self.send_error(404)

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(u.path)
        p = {k: v[-1] for k, v in urllib.parse.parse_qs(u.query).items()}
        try:
            if path == "/api/search":
                return self.send_json(search(p))
            if path == "/api/facets":
                return self.send_json(facets())
            if path == "/api/doc":
                info = doc_info(p)
                return self.send_json(info) if info else self.send_json({"error": "not found"}, 404)
            if path == "/api/status":
                return self.send_json(status())
            if path == "/api/docs":
                return self.send_json(docs_list(p))
            if path == "/api/page":
                return self.send_json(page_info(p))
            m = re.fullmatch(r"/files/([0-9a-f]{12})\.(pdf|txt)", path)
            if m:
                d = all_docs().get(m[1])
                if not d:
                    return self.send_error(404)
                view = Path(d["view_path"])
                return self.send_file(view, MIME[view.suffix.lower()] if view.suffix.lower() in MIME else "application/octet-stream")
            if path == "/pdfjs/web/viewer.html":
                return self.viewer_page()
            if path.startswith("/pdfjs/"):
                return self.static(PDFJS_DIR, path[len("/pdfjs/"):])
            if path.startswith("/static/"):
                return self.static(WEB_DIR, path[len("/static/"):])
            if path in ("/", "/index.html"):
                return self.static(WEB_DIR, "index.html")
            self.send_error(404)
        except sqlite3.OperationalError as e:
            self.send_json({"error": f"Invalid query: {e}"}, 400)


class Server(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second process bind the same port; refuse instead.
    allow_reuse_address = os.name != "nt"


if __name__ == "__main__":
    host, port = CFG.get("host", "127.0.0.1"), int(CFG.get("port", 8765))
    try:
        srv = Server((host, port), Handler)
    except OSError as e:  # started again by the website launcher while already running
        print(f"Documents service already running on {host}:{port} ({e}); exiting.", flush=True)
        sys.exit(0)
    srv.daemon_threads = True
    WATCHER.start()
    print(f"Documents service: http://{host}:{port}/  (Ctrl+C to stop) - sources: "
          + ", ".join(str(p) for _, p in CFG["sources"]), flush=True)
    srv.serve_forever()
