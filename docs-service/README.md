# Documents service (local mode only)

Backend of the website's **Documents** page (see the main [README](../README.md#documents-local-mode-only)).
It indexes document folders page by page, answers search requests and serves the original pages
through a bundled PDF.js viewer. It runs on **Windows** (also when the website runs in WSL) because
Microsoft Word/PowerPoint export `.docx/.doc/.pptx/.ppt` to PDF.

| Format | Shown as | Notes |
|---|---|---|
| PDF | the original file | section path from the PDF bookmarks |
| DOCX / DOC | PDF exported by Word | keeps numbered headings and pages |
| PPTX / PPT | PDF exported by PowerPoint, 1 slide = 1 page | section path `Slide N: title`; speaker notes are searchable; hidden slides are skipped |
| TXT | the text file | one page |

Scanned PDFs without a text layer and text inside bitmap images cannot be found (no OCR).

## Setup (Windows CMD/PowerShell, in this folder)

```powershell
.\setup.cmd                                   # once: .venv + PyMuPDF (Python 3.11+ required)
copy config.example.json config.json          # machine-specific, ignored by Git
notepad config.json                           # set "sources"
```

`npm run dev:local` (and the `myplan-local` sign-in task) then starts the service hidden together with
the website (`scripts/documents-service.mjs`; from WSL through Windows interop). Starting it again while
it runs is harmless: the second instance exits ("already running"). Set `MYPLAN_DOCUMENTS=0` to skip it.

Alternatives without the website: `.\serve.cmd` (in a console, shows errors), `.\ingest.cmd` (update the
index once from the command line; refuses to run while the service is updating), or
`register-autostart.ps1` (own hidden sign-in task named `myplan-docs`).

## config.json

| Key | Default | Meaning |
|---|---|---|
| `sources` | — | `[{"name", "path"}]` folders to index (any drive, network share or synced OneDrive/SharePoint folder). |
| `data` | `""` | Index folder; empty = `%LOCALAPPDATA%\myplan\docs`. |
| `host`, `port` | `127.0.0.1`, `8765` | Listening address. Keep it on loopback. |
| `cors_origins` | `localhost:3000`, `127.0.0.1:3000` | Website origins allowed to call the API from the browser. |
| `auto_watch` | `false` | `false`: update only with the **Update** button (`POST /api/reindex`). `true`: also poll every `watch_interval_sec`. |
| `check_on_start` | `true` | One update pass when the service starts (catches changes made while it was stopped). |
| `watch_interval_sec` | `30` | Polling interval when `auto_watch` is on. |
| `stable_sec` | `10` | A file must be unchanged this long before it is indexed; younger files are picked up automatically a few seconds later. |

`config.json` is read again on every update: adding, removing or changing sources needs no restart.

## Updating the index

An update compares every file with the index and processes only what changed:

| Change in a source folder | Result |
|---|---|
| New file | indexed (Word/PowerPoint: exported to PDF first, about 5–20 s) |
| Edited file (size/modification time) | re-indexed; the viewer reloads it (cache-busting `?v=`) |
| Renamed or moved file | old entry removed, new entry indexed |
| Deleted file | removed from the index (with its exported PDF) |
| Source folder moved, same structure, `path` updated | paths refreshed only: same ids, no re-index, no re-export |
| Source folder unreachable (moved, drive offline) | its documents are **kept** (still searchable); files that cannot be opened show as Unavailable |
| Unreadable / locked / failing file | hidden from results and listed under Errors until it can be read; retried on every update |

The first source keeps plain relative paths in its document ids; later sources are prefixed with their
`name`, so renaming those names re-indexes their documents. The service never keeps source files
open (they are read into memory and closed), so you can edit, rename or delete them while it runs.
Word runs as a private hidden instance; PowerPoint is single-instance, so an open PowerPoint is used
without a window and never closed while it has presentations open.

### Index rules

1. Skip Word/PowerPoint lock files (`~$…`).
2. Skip manual cover parts: `_0N_Cover / Colophon / BackCover / Sales_offices / HowTo`.
3. Skip the parts of a manual when its merged PDF exists in the same or parent folder.
4. Same Renesas document number (`r01uhNNNNejRRRR`): older revisions are marked `superseded` and hidden unless **Old revisions** is on.

Running headers/footers (text in the top/bottom 9 % of a page that repeats on 3+ pages) are left out of
the index. Words hyphenated across a line break are indexed both ways. Filters are derived from the
folder layout: type from the first folder (`01-hw_manual` → HW manual, …), SoC from names such as
`G2L`/`rzv2h`, module from the SW manual folder.

## Search rules

- Case-insensitive substring match over normalized text (Unicode NFKC, unified dashes, collapsed whitespace); SQLite FTS5 trigram index, so content queries need at least 3 characters.
- No quotes: the whole input is the phrase; pages with the phrase rank first, then pages that contain all its words of 3+ characters. `"quoted"` parts (or the page's **Exact phrase** toggle) must appear exactly.
- Within that order, pages where a section title (bookmark) matches come first (`heading_hit`), then BM25 relevance.
- Document titles, file names and folder paths are matched separately (`doc_matches`, every word, any order).

## Data folder (`%LOCALAPPDATA%\myplan\docs`)

`index.db` (SQLite: documents, chapters, page text, skipped files), `pdf\<id>.pdf` (+ `.json` slide
titles/notes for PowerPoint) exported by Office, `service.log` (hidden service), `.ingest.lock`.
Deleting the folder only forces a full re-index; source files are never written.

## Security

- Loopback only; browser access limited to `cors_origins`.
- `POST` endpoints require the header `X-DocsHub: 1` (a CORS preflight that other sites cannot pass).
- `/api/open` only opens indexed documents and only when the service is bound to localhost and called from it.
- Files are served by document id only (no paths in URLs); static files are confined to `web/`.

## API

All `GET` (JSON) unless noted.

| Endpoint | |
|---|---|
| `/api/search?q=&socs=&cat=&module=&doc=&old=&offset=&limit=` | Page hits (`heading_hit`, `phrase_hit`, `crumb`, `snippet`) with every occurrence on the page: `matches` `[{n, snippet}]` (up to 20; only that occurrence is `<mark>`ed), `match_count`, `heading_n` (the occurrence inside the section title); plus `doc_matches`, `total` (pages), `phrase_total`, `next_offset` |
| `/api/docs?socs=&cat=&module=&old=` | Library list |
| `/api/doc?id=` | Document + chapters (bookmarks or slide titles) |
| `/api/page?id=&page=` | Section path of a page |
| `/api/facets` | Filter values with document counts |
| `/api/status` | Counts, errors, skipped files, sources, update state and recent changes |
| `POST /api/reindex` | Run an update (only changed files are processed) |
| `POST /api/open` `{id, mode: "file"\|"folder"}` | Open the original file / its folder |
| `/files/<id>.pdf` | File to display (Range requests supported) |
| `/pdfjs/web/viewer.html?file=/files/<id>.pdf#page=&pagemode=none&dhq=&dhn=&dht=&dho=` | PDF.js viewer with `web/viewer-bridge.js`: highlights every `dhq` match on the target page, emphasizes and scrolls to occurrence `dhn`, follows `dht` (light/dark), reports the visible page to the `dho` origin via `postMessage` |

## Files

| Path | |
|---|---|
| `app/common.py` | config, text normalization, SQLite schema/migration, inter-process lock |
| `app/ingest.py` | scan + rules, Word/PowerPoint export, page extraction, incremental update (also the `ingest.cmd` CLI) |
| `app/server.py` | HTTP API, file serving, update thread |
| `web/viewer-bridge.js`, `web/viewer-extra.css` | injected into the PDF.js viewer |
| `web/vendor/pdfjs/` | PDF.js 6.5.438 (unmodified, without source maps) |
| `web/index.html`, `web/app.js` | small standalone UI for checking the service without the website |
