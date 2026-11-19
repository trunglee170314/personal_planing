"""Shared config, text normalisation and database schema for Docs Hub."""
import contextlib
import hashlib
import json
import os
import re
import sqlite3
import unicodedata
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
ROOT = APP_DIR.parent
WEB_DIR = ROOT / "web"


def load_config():
    """Read config.json (machine specific, not in Git; see config.example.json).
    `sources` = list of {"path", "name"} (a plain "source" string is also accepted).
    Re-read on every update, so adding/removing a source folder needs no restart."""
    path = ROOT / "config.json"
    if not path.exists():
        path = ROOT / "config.example.json"
    cfg = json.loads(path.read_text(encoding="utf-8"))
    raw = cfg.get("sources") or [cfg["source"]]
    sources = []
    for s in raw:
        s = {"path": s} if isinstance(s, str) else s
        p = Path(s["path"])
        sources.append((s.get("name") or p.name, p))
    cfg["sources"] = sources
    # Index + exported PDFs live outside the repository (like the myplan SQLite database).
    default_data = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "myplan" / "docs"
    data = Path(cfg.get("data") or default_data)
    cfg["data"] = data if data.is_absolute() else ROOT / data
    # Browser origins of the myplan website allowed to call this service (local mode only).
    origins = cfg.get("cors_origins") or [o for o in [cfg.get("cors_origin")] if o] or [
        "http://localhost:3000", "http://127.0.0.1:3000"]
    cfg["cors_origins"] = set(origins)
    cfg.setdefault("watch_interval_sec", 30)
    cfg.setdefault("stable_sec", 10)
    return cfg


@contextlib.contextmanager
def ingest_lock(data_dir):
    """Non-blocking inter-process lock so the server watcher and ingest.cmd never run at the same time."""
    data_dir.mkdir(parents=True, exist_ok=True)
    f = open(data_dir / ".ingest.lock", "w")
    try:
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            yield False
            return
        yield True
    finally:
        f.close()  # closing the handle releases the lock


# ------------------------------------------------------------------ text normalisation
# Same function is applied to page text (index time) and to the query (search time).
_DASH = dict.fromkeys(map(ord, "‐‑‒–—−"), "-")
_DROP = dict.fromkeys(map(ord, "​‌‍﻿"), None)


def nfkc(s):
    """Unicode compatibility form: ligatures (ﬁ->fi), full-width chars, φ variants, odd dashes."""
    s = s.replace("­\n", "").replace("­", "")  # soft hyphen = hyphenation point
    return unicodedata.normalize("NFKC", s).translate(_DASH).translate(_DROP)


def norm(s):
    """Normalised single-line text used for indexing and querying."""
    s = nfkc(s)
    s = re.sub(r"(\w)-\n(\w)", r"\1-\2", s)  # keep compound words like receive-error
    return re.sub(r"\s+", " ", s).strip()


def dehyphenated_words(raw):
    """Words split over a line break with a hyphen ('regis-\\nter') joined back ('register')."""
    return " ".join(a + b for a, b in re.findall(r"([A-Za-z]+)-\n([a-z]+)", nfkc(raw)))


def doc_id(rel):
    return hashlib.sha1(rel.replace("\\", "/").lower().encode("utf-8")).hexdigest()[:12]


# ------------------------------------------------------------------ database
SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs(
  id TEXT PRIMARY KEY, rel TEXT, kind TEXT, src_size INTEGER, src_mtime REAL,
  view_path TEXT, pages INTEGER, title TEXT, category TEXT, socs TEXT, module TEXT,
  superseded INTEGER DEFAULT 0, status TEXT, note TEXT, indexed_at REAL);
CREATE TABLE IF NOT EXISTS chapters(doc_id TEXT, lvl INTEGER, title TEXT, page INTEGER);
CREATE INDEX IF NOT EXISTS chapters_doc ON chapters(doc_id);
CREATE TABLE IF NOT EXISTS skipped(rel TEXT, reason TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS pages USING fts5(
  doc_id UNINDEXED, page UNINDEXED, crumb UNINDEXED, heading, body, extra, tokenize='trigram');
"""
# bm25 weights follow column order: doc_id, page, crumb, heading, body, extra
BM25 = "bm25(pages, 0, 0, 0, 10, 1, 1)"
# Word index for queries shorter than a trigram (e.g. "QP"): whole words, same rowids as `pages`.
# Contentless (index only, no second copy of the text); rows are removed with the 'delete' command.
WORDS_SCHEMA = ("CREATE VIRTUAL TABLE words USING fts5(heading, body, content='', "
                "tokenize='unicode61 remove_diacritics 0')")
WORDS_BM25 = "bm25(words, 10, 1)"


def connect(path):
    con = sqlite3.connect(path, timeout=30, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.executescript(SCHEMA)
    cols = {r[1] for r in con.execute("PRAGMA table_info(docs)")}
    for col in ("source", "src_path"):  # migrate databases created by the first draft
        if col not in cols:
            con.execute(f"ALTER TABLE docs ADD COLUMN {col} TEXT")
    con.commit()
    if not con.execute("SELECT 1 FROM sqlite_master WHERE name='words'").fetchone():
        con.execute("BEGIN IMMEDIATE")  # one-time build for an existing index (about a minute)
        if not con.execute("SELECT 1 FROM sqlite_master WHERE name='words'").fetchone():
            con.execute(WORDS_SCHEMA)
            con.execute("INSERT INTO words(rowid, heading, body) SELECT rowid, heading, body FROM pages")
        con.commit()
    return con


def delete_pages(con, did):
    """Remove a document's pages from both indexes (the word index needs the old text to delete)."""
    con.execute("INSERT INTO words(words, rowid, heading, body) "
                "SELECT 'delete', rowid, heading, body FROM pages WHERE doc_id=?", (did,))
    con.execute("DELETE FROM pages WHERE doc_id=?", (did,))


def insert_pages(con, did, rows):
    con.executemany("INSERT INTO pages VALUES (?,?,?,?,?,?)", [(did, *r) for r in rows])
    con.execute("INSERT INTO words(rowid, heading, body) SELECT rowid, heading, body FROM pages WHERE doc_id=?", (did,))
