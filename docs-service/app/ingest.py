"""Scan the docs folder, apply filter rules, export Word files to PDF, and (re)index changed files.

Usage:  python -I app\\ingest.py            (incremental: only new/changed/deleted files)
        python -I app\\ingest.py --full     (re-extract everything; Word exports are reused if still valid)
The server runs the same `run()` automatically (watcher), so this script is only needed without the server.
Source files are only read, never modified.
"""
import base64
import json
import os
import re
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
for _s in (sys.stdout, sys.stderr):
    if _s is not None:  # None under pythonw.exe (hidden autostart)
        _s.reconfigure(encoding="utf-8", errors="replace")
import pymupdf  # noqa: E402
from common import (connect, dehyphenated_words, delete_pages, doc_id, ingest_lock, insert_pages,  # noqa: E402
                    load_config, norm)

SUPPORTED = {".pdf", ".docx", ".doc", ".pptx", ".ppt", ".txt"}
# Manual split into parts: <prefix>_0N_<Part>.<ext>
PART = re.compile(r"_(0\d)_(Cover|Info|Intro|HowTo|Index|Body|Sec\d*|RevisionHistory|Colophon|Sales_offices|BackCover)\.[A-Za-z]+$", re.I)
SHELL_PARTS = {"cover", "colophon", "backcover", "sales_offices", "howto"}  # rule 2
RENESAS_NO = re.compile(r"r01(uh|us|ds)(\d{4})ej(\d{4})", re.I)
SOC = re.compile(r"(?<![a-z0-9])(?:rz)?(g2lc|g2l|g2|g3e|g3l|g3s|v2h|v2l|v2n)(?![a-z0-9])")
CATEGORY = {"01-hw_manual": "HW manual", "02-sw_manual": "SW manual", "03-h264_spec": "Spec"}
MODULE_NAMES = {"gstreamer": "GStreamer", "wayland": "Wayland", "codec tp": "CODEC TP"}


# ------------------------------------------------------------------ rules
def decide(p, src):
    """Return None to index the file, or a reason string to skip it."""
    if p.name.startswith("~$"):
        return "Word temporary/lock file (~$)"                                  # rule 1
    if p.suffix.lower() not in SUPPORTED:
        return f"Unsupported format ({p.suffix})"
    m = PART.search(p.name)
    if m:
        if m.group(2).lower() in SHELL_PARTS:
            return f"Manual cover part ({m.group(2)})"                       # rule 2
        prefix = p.name[: m.start()].lower()
        for folder in (p.parent, p.parent.parent):
            for q in folder.glob("*.pdf"):
                if q.stem.lower() == prefix and not PART.search(q.name):
                    return f"Merged PDF exists: {q.relative_to(src)}"             # rule 3
    return None


def superseded_set(cands):
    """Rule 4: same Renesas document number, older revision -> superseded."""
    groups = defaultdict(list)
    for rel in cands:
        name = Path(rel).name
        m = RENESAS_NO.search(name)
        if m and not PART.search(name):
            groups[(m.group(1).lower(), m.group(2))].append((m.group(3), rel))
    old = set()
    for items in groups.values():
        if len({r for r, _ in items}) > 1:
            newest = max(r for r, _ in items)
            old |= {rel for r, rel in items if r != newest}
    return old


def tags(rel):
    parts = Path(rel).parts
    cat = CATEGORY.get(parts[0], parts[0]) if len(parts) > 1 else ""
    socs = sorted({("G2L" if s == "g2lc" else s.upper()) for s in SOC.findall(rel.lower())})
    module = ""
    if cat == "SW manual" and len(parts) > 2:
        mod = parts[2] if parts[1] == "01-user_manual" and len(parts) > 3 else parts[1]
        mod = re.sub(r"^\d+[-_]", "", mod)
        mod = re.split(r"[_-](?:UM|UME|documents|G2|G2L|G3E|G3L|V2H|V2L|V2N)(?=$|[_-])", mod)[0].replace("_", " ")
        module = MODULE_NAMES.get(mod.lower(), mod)
    return cat, socs, module


# ------------------------------------------------------------------ Office export (Word / PowerPoint -> PDF)
WORD_KINDS, PPT_KINDS = ("docx", "doc"), ("pptx", "ppt")
OFFICE = {"word": ("WINWORD.EXE", "Word"), "ppt": ("POWERPNT.EXE", "PowerPoint")}


def office_pids(image):
    out = subprocess.run(["tasklist", "/FI", f"IMAGENAME eq {image}", "/FO", "CSV", "/NH"],
                         capture_output=True, text=True).stdout
    return {int(l.split('","')[1]) for l in out.splitlines() if l.upper().startswith('"' + image.upper())}


def _wait_exit(image, before, seconds=20):
    """Wait until the Office process(es) we started have exited; kill them if they hang."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        if not (office_pids(image) - before):
            return
        time.sleep(0.5)
    for pid in office_pids(image) - before:  # only processes started by us, never the user's own window
        subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True)


def _lit(s):
    return "'" + str(s).replace("'", "''") + "'"


def _ps_word(src, out):
    # Private hidden Word instance; heading bookmarks (with numbering) are written into the PDF.
    return f"""
  $w = New-Object -ComObject Word.Application
  try {{
    $w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3
    $d = $w.Documents.Open({_lit(src)}, $false, $true, $false, '', '', $false, '', '', 0, [Type]::Missing, $false, $false, 0, $true)
    $d.ExportAsFixedFormat({_lit(out)}, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false)
    $d.Close($false)
  }} finally {{ if ($w.Documents.Count -eq 0) {{ $w.Quit() }}; [void][Runtime.InteropServices.Marshal]::ReleaseComObject($w) }}
"""


def _ps_ppt(src, out):
    # PowerPoint is single-instance: if the user has it open we attach to it (no window is shown) and never
    # Quit while other presentations are open. Slide titles + speaker notes are written to <out>.json.
    return f"""
  $p = New-Object -ComObject PowerPoint.Application
  try {{
    $p.DisplayAlerts = 1; try {{ $p.AutomationSecurity = 3 }} catch {{}}
    $pr = $p.Presentations.Open({_lit(src)}, -1, 0, 0)
    try {{
      $meta = New-Object System.Collections.ArrayList; $page = 0
      foreach ($s in $pr.Slides) {{
        $hidden = ($s.SlideShowTransition.Hidden -eq -1)
        if (-not $hidden) {{ $page++ }}
        $title = ''; try {{ if ($s.Shapes.HasTitle -eq -1) {{ $title = $s.Shapes.Title.TextFrame.TextRange.Text }} }} catch {{}}
        $notes = ''; try {{ foreach ($sh in $s.NotesPage.Shapes) {{ if ($sh.Type -eq 14 -and $sh.PlaceholderFormat.Type -eq 2 -and $sh.HasTextFrame) {{ $notes += $sh.TextFrame.TextRange.Text + ' ' }} }} }} catch {{}}
        $pg = 0; if (-not $hidden) {{ $pg = $page }}
        [void]$meta.Add([pscustomobject]@{{ slide = $s.SlideIndex; page = $pg; title = $title; notes = $notes }})
      }}
      $pr.SaveAs({_lit(out)}, 32)
      [IO.File]::WriteAllText({_lit(str(out) + '.json')}, (ConvertTo-Json -InputObject $meta -Depth 3), (New-Object Text.UTF8Encoding($false)))
    }} finally {{ $pr.Close() }}
  }} finally {{ if ($p.Presentations.Count -eq 0) {{ $p.Quit() }}; [void][Runtime.InteropServices.Marshal]::ReleaseComObject($p) }}
"""


def _office_export_once(app, src, out, timeout):
    image, name = OFFICE[app]
    body = _ps_word(src, out) if app == "word" else _ps_ppt(src, out)
    ps = ("$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'\ntry {\n" + body +
          "\n} catch { [Console]::Out.WriteLine('ERR: ' + $_.Exception.Message); exit 1 }\n")
    before = office_pids(image)
    enc = base64.b64encode(ps.encode("utf-16-le")).decode()
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", enc],
                           capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        _wait_exit(image, before, 0)
        return f"{name} timed out ({timeout}s)"
    _wait_exit(image, before)
    if r.returncode != 0 or not Path(out).exists():
        msg = next((l[5:] for l in r.stdout.splitlines() if l.startswith("ERR: ")), "") or r.stdout.strip()[-200:] or "unknown"
        return f"{name} error: " + msg[:200]
    return None


def office_to_pdf(app, src, out, timeout=240):
    """Export a Word / PowerPoint file to PDF via Office COM automation (1 retry)."""
    err = _office_export_once(app, src, out, timeout)
    if err:
        time.sleep(3)
        err2 = _office_export_once(app, src, out, timeout)
        return None if not err2 else f"{err2} (1st attempt: {err})"
    return None


def apply_slide_meta(rows, chapters, side):
    """PowerPoint: crumb = 'Slide N: title', heading = slide title, speaker notes appended (searchable)."""
    try:
        meta = json.loads(side.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return rows, chapters
    meta = [meta] if isinstance(meta, dict) else meta
    if len(rows) == len(meta):  # hidden slides were exported as pages too
        by_page = {i + 1: m for i, m in enumerate(meta)}
    else:
        by_page = {m["page"]: m for m in meta if m.get("page")}
    out = []
    for pg, crumb, heading, body, extra in rows:
        m = by_page.get(pg)
        if m:
            t = norm(m.get("title") or "")
            crumb, heading = f"Slide {m['slide']}" + (f": {t}" if t else ""), t
            notes = norm(m.get("notes") or "")
            if notes:
                body = f"{body} Notes: {notes}".strip()
        out.append((pg, crumb, heading, body, extra))
    if not chapters:
        chapters = [(1, f"{m['slide']}. {norm(m['title'])}", pg) for pg, m in sorted(by_page.items()) if m.get("title")]
    return out, chapters


# ------------------------------------------------------------------ extraction
def _sig(txt):
    return re.sub(r"\d+", "#", re.sub(r"\s+", " ", txt)).strip().lower()


def page_texts(d):
    """Page text without running headers/footers: text blocks lying in the top/bottom 9% band
    whose digit-insensitive text repeats on >= 3 pages (page numbers, doc number, chapter title)."""
    pages = []
    for page in d:
        h = page.rect.height or 1
        blocks = [(b[4], b[3] < h * 0.09 or b[1] > h * 0.91) for b in page.get_text("blocks") if b[6] == 0]
        pages.append(blocks)
    cnt = defaultdict(int)
    for blocks in pages:
        for sig in {_sig(t) for t, band in blocks if band}:
            cnt[sig] += 1
    return ["\n".join(t for t, band in blocks if not (band and cnt[_sig(t)] >= 3)) for blocks in pages]


def extract_pdf(path):
    # Read into memory and release the file immediately: an open handle on Windows would stop the user
    # from saving, renaming or deleting their document while the server is running.
    with pymupdf.open(stream=Path(path).read_bytes(), filetype="pdf") as d:
        return _extract_pdf_doc(d)


def _extract_pdf_doc(d):
    toc = [(lvl, norm(t), pg) for lvl, t, pg in d.get_toc(simple=True) if pg >= 1]
    starts = defaultdict(list)
    for lvl, t, pg in toc:
        starts[pg].append((lvl, t))
    texts = page_texts(d)
    rows, stack = [], []
    for pg in range(1, d.page_count + 1):
        for lvl, t in starts.get(pg, []):
            while stack and stack[-1][0] >= lvl:
                stack.pop()
            stack.append((lvl, t))
        raw = texts[pg - 1]
        rows.append((pg, " › ".join(t for _, t in stack), " | ".join(t for _, t in starts.get(pg, [])),
                     norm(raw), dehyphenated_words(raw)))
    meta_title = (d.metadata or {}).get("title") or ""
    if len(meta_title) < 6 or re.match(r"(?i)(microsoft word|untitled)|.*\.(docx?|pdf)$", meta_title):
        meta_title = ""
    lvl1 = [c for c in toc if c[0] == 1]
    chapters = (lvl1 if len(lvl1) >= 3 else [c for c in toc if c[0] <= 2])[:400]
    return rows, d.page_count, norm(meta_title), chapters


def extract_txt(path):
    raw = path.read_bytes().decode("utf-8", errors="replace")
    return [(1, "", "", norm(raw), dehyphenated_words(raw))], 1, "", []


# ------------------------------------------------------------------ scanning
def iter_sources(cfg):
    """Yield (index, label, root, available). The first source keeps plain relative paths (stable ids);
    further sources are prefixed with their name to keep paths unique."""
    for i, (label, root) in enumerate(cfg["sources"]):
        yield i, label, root, root.is_dir()


def rel_of(i, label, relpath):
    return relpath if i == 0 else f"{label}\\{relpath}"


def scan_signature(cfg):
    """Cheap fingerprint of all source folders (paths, sizes, mtimes) used by the watcher to detect changes."""
    sig = []
    for i, label, root, ok in iter_sources(cfg):
        if not ok:
            sig.append((label, "OFFLINE"))
            continue
        for dirpath, _, names in os.walk(root):
            for n in names:
                try:
                    st = os.stat(os.path.join(dirpath, n))
                    sig.append((dirpath, n, st.st_size, st.st_mtime_ns))
                except OSError:
                    pass
    return hash(tuple(sorted(sig)))


def _print(kind, **k):
    if kind == "scan":
        print(f"Scan: {k['files']} files -> index {k['candidates']}, skipped {k['skipped']}, old revisions (hidden) {k['superseded']}, "
              f"to process {k['total']}, waiting for writes {k['pending']}" + (f", UNAVAILABLE SOURCES: {k['offline']}" if k["offline"] else ""), flush=True)
    elif kind == "done_file":
        print(f"  [{k['i']}/{k['n']}] {k['action']}: {k['rel']}  ({k['detail']})", flush=True)
    elif kind == "removed":
        print(f"  removed: {k['rel']}", flush=True)


# ------------------------------------------------------------------ main
def run(full=False, progress=_print):
    """One incremental ingest pass. Returns a summary dict (or {'busy': True} if another pass is running)."""
    cfg = load_config()
    data = cfg["data"]
    with ingest_lock(data) as ok:
        if not ok:
            return {"busy": True}
        return _run(cfg, full, progress)


BIG_UPDATE = 20  # more changed files than this: compact the indexes during the update itself


def _optimize(con):
    """Merge each full-text index into one segment. FTS5 automerge keeps small updates usable without it,
    but after a dozen small updates searches are ~7 % slower until the next optimize."""
    con.execute("INSERT INTO pages(pages) VALUES('optimize')")
    con.execute("INSERT INTO words(words) VALUES('optimize')")
    con.commit()


def tidy():
    """Compact the indexes after a small update (run after the result has been reported).
    Skipped when another index run holds the lock; returns the seconds spent or None."""
    cfg = load_config()
    with ingest_lock(cfg["data"]) as ok:
        if not ok:
            return None
        t0 = time.perf_counter()
        con = connect(cfg["data"] / "index.db")
        try:
            _optimize(con)
            con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        finally:
            con.close()
        return round(time.perf_counter() - t0, 1)


def _run(cfg, full, progress):
    data = cfg["data"]
    (data / "pdf").mkdir(parents=True, exist_ok=True)
    con = connect(data / "index.db")
    t_start, now = time.perf_counter(), time.time()
    labels0 = cfg["sources"][0][0] if cfg["sources"] else ""

    n_files, cands, skipped, offline = 0, {}, [], []
    for i, label, root, available in iter_sources(cfg):
        if not available:
            offline.append(label)
            continue
        for p in sorted(x for x in root.rglob("*") if x.is_file()):
            n_files += 1
            rel = rel_of(i, label, str(p.relative_to(root)))
            reason = decide(p, root)
            if reason:
                skipped.append((rel, reason))
            else:
                cands[rel] = (p, str(p.relative_to(root)), label)
    old = superseded_set(cands)
    existing = {r["id"]: r for r in con.execute("SELECT * FROM docs")}

    keep, todo, pending, n_same = set(), [], [], 0
    for rel, (p, relpath, label) in cands.items():
        did = doc_id(rel)
        keep.add(did)
        try:
            st = p.stat()
        except OSError:
            continue  # vanished between scan and stat; next pass removes it
        cat, socs, module = tags(relpath)
        meta = dict(category=cat, socs="," + ",".join(socs) + "," if socs else "", module=module, superseded=int(rel in old))
        row = existing.get(did)
        if (not full and row and row["status"] == "ok" and row["src_size"] == st.st_size
                and abs(row["src_mtime"] - st.st_mtime) < 1):
            # unchanged content; the folder itself may have moved (new path in config): refresh the paths only
            kind = p.suffix.lower().lstrip(".")
            view = str(p) if kind in ("pdf", "txt") else str(data / "pdf" / f"{did}.pdf")  # data dir may have moved
            app = "word" if kind in WORD_KINDS else "ppt" if kind in PPT_KINDS else None
            note = f"PDF exported by {OFFICE[app][1]} from the original .{kind}" if app else ""
            con.execute("UPDATE docs SET category=?, socs=?, module=?, superseded=?, source=?, src_path=?, view_path=?, note=? WHERE id=?",
                        (*meta.values(), label, str(p), view, note, did))
            n_same += 1
        elif now - st.st_mtime < cfg["stable_sec"]:
            pending.append(rel)  # still being written/copied: wait until it is stable
        else:
            todo.append((rel, p, label, did, st, meta, row))
    con.commit()
    progress("scan", files=n_files, candidates=len(cands), skipped=len(skipped), superseded=len(old),
             total=len(todo), pending=len(pending), offline=offline)

    events, n_new, n_upd, n_err = [], 0, 0, 0
    for i, (rel, p, label, did, st, meta, row) in enumerate(todo, 1):
        progress("file", i=i, n=len(todo), rel=rel, action="updated" if row else "new")
        t0 = time.perf_counter()
        kind = p.suffix.lower().lstrip(".")
        try:
            view, note = p, ""
            if kind in WORD_KINDS + PPT_KINDS:
                app = "word" if kind in WORD_KINDS else "ppt"
                view = data / "pdf" / f"{did}.pdf"
                side = Path(str(view) + ".json")
                fresh = (view.exists() and view.stat().st_mtime >= st.st_mtime and row and row["src_size"] == st.st_size
                         and (app == "word" or side.exists()))
                err = None if fresh else office_to_pdf(app, p, view)  # reuse the export if the source did not change
                if err:
                    raise RuntimeError(err)
                note = f"PDF exported by {OFFICE[app][1]} from the original .{kind}"
            rows, npages, title, chapters = extract_txt(p) if kind == "txt" else extract_pdf(view)
            if kind in PPT_KINDS:
                rows, chapters = apply_slide_meta(rows, chapters, Path(str(view) + ".json"))
        except Exception as e:  # unreadable / locked / half-copied file: keep old index rows, retry later
            msg = str(e)[:300] or type(e).__name__
            with con:
                if row:
                    con.execute("UPDATE docs SET status='error', note=?, src_size=?, src_mtime=? WHERE id=?",
                                (msg, st.st_size, st.st_mtime, did))
                else:
                    con.execute("INSERT INTO docs(id, rel, kind, src_size, src_mtime, status, note, indexed_at, category, socs, module, superseded, source, src_path) "
                                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                                (did, rel, kind, st.st_size, st.st_mtime, "error", msg, time.time(), *meta.values(), label, str(p)))
            n_err += 1
            ev = dict(i=i, n=len(todo), rel=rel, action="error", detail=msg)
            events.append(ev)
            progress("done_file", **ev)
            continue
        with con:
            delete_pages(con, did)
            con.execute("DELETE FROM chapters WHERE doc_id=?", (did,))
            insert_pages(con, did, rows)
            con.executemany("INSERT INTO chapters VALUES (?,?,?,?)", [(did, *c) for c in chapters])
            con.execute("INSERT OR REPLACE INTO docs(id, rel, kind, src_size, src_mtime, view_path, pages, title, category, socs, module, superseded, status, note, indexed_at, source, src_path) "
                        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (did, rel, kind, st.st_size, st.st_mtime, str(view), npages, title or p.stem, *meta.values(), "ok", note, time.time(), label, str(p)))
        n_upd += bool(row)
        n_new += not row
        ev = dict(i=i, n=len(todo), rel=rel, action="updated" if row else "new",
                  detail=f"{npages} pages, {time.perf_counter() - t0:.1f}s")
        events.append(ev)
        progress("done_file", **ev)

    # documents no longer present (deleted, renamed, moved, or now excluded by a rule).
    # Documents of a source folder that is currently unreachable are kept.
    removed = [r for did, r in existing.items() if did not in keep and (r["source"] or labels0) not in offline]
    with con:
        for r in removed:
            delete_pages(con, r["id"])
            con.execute("DELETE FROM chapters WHERE doc_id=?", (r["id"],))
            con.execute("DELETE FROM docs WHERE id=?", (r["id"],))
            (data / "pdf" / f"{r['id']}.pdf").unlink(missing_ok=True)
            (data / "pdf" / f"{r['id']}.pdf.json").unlink(missing_ok=True)
            events.append(dict(rel=r["rel"], action="removed", detail="no longer in the source folder"))
            progress("removed", rel=r["rel"])
        con.execute("DELETE FROM skipped")
        con.executemany("INSERT INTO skipped VALUES (?,?)", skipped)
        con.execute("INSERT OR REPLACE INTO meta VALUES ('last_ingest', ?)", (time.strftime("%Y-%m-%d %H:%M:%S"),))
    changed = n_new + n_upd + len(removed)
    big = full or changed > BIG_UPDATE
    if changed and big:  # a long run anyway: compact both indexes now (and reclaim space)
        _optimize(con)
        if full or (n_upd + len(removed)) > BIG_UPDATE:
            con.execute("VACUUM")  # reclaim space left by replaced pages
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.close()
    # a few files: the update is done without rewriting the whole index (~5-10 s); the caller runs
    # tidy() afterwards (the service does it in the background, search keeps working meanwhile)
    summary = dict(new=n_new, updated=n_upd, same=n_same, removed=len(removed), errors=n_err, pending=len(pending),
                   pending_files=pending, offline=offline, changed=changed, events=events, tidy=bool(changed and not big),
                   seconds=round(time.perf_counter() - t_start, 1), finished=time.strftime("%Y-%m-%d %H:%M:%S"))
    progress("done", **summary)
    return summary


if __name__ == "__main__":
    s = run(full="--full" in sys.argv)
    if s.get("busy"):
        print("Another index run is in progress (the server is updating). Try again later.")
    else:
        print(f"Done in {s['seconds']:.0f}s: new {s['new']}, updated {s['updated']}, unchanged {s['same']}, "
              f"removed {s['removed']}, errors {s['errors']}, waiting for writes {s['pending']}")
        if s.get("tidy"):
            print(f"Index compacted in {tidy()}s")

