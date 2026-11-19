'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Link2,
  ListTree,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Quote,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Star,
  X,
} from 'lucide-react';
import { useDefaultLayout, usePanelRef } from 'react-resizable-panels';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@/components/ui/resizable';
import { useIsMobile } from '@/hooks/use-mobile';
import {
  DOCUMENTS_API_URL,
  documentCitation,
  documentShareLink,
  documentViewerUrl,
  documentsGet,
  documentsPost,
  exactQuery,
  filterParams,
  leadingContext,
  readRecentSearches,
  saveRecentSearch,
  documentResultRows,
  stepSearchHistory,
  type DocumentChapter,
  type DocumentDetail,
  type DocumentFacets,
  type DocumentHit,
  type DocumentInfo,
  type DocumentSearch,
  type DocumentStatus,
} from '@/lib/documents';

type Opened = { doc: DocumentInfo; page: number; query: string; src: string };
const API_ORIGIN = new URL(DOCUMENTS_API_URL).origin;
const FILTERS_KEY = 'myplan-documents:filters-open';
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#x27': "'",
  '#39': "'",
};
const unescapeHtml = (text: string) =>
  text.replace(
    /&(amp|lt|gt|quot|#x27|#39);/g,
    (_, name: string) => ENTITIES[name],
  );
const pageTheme = (): 'light' | 'dark' =>
  document.documentElement.style.colorScheme === 'dark' ? 'dark' : 'light';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const urlParam = (name: string) =>
  typeof window === 'undefined'
    ? ''
    : (new URLSearchParams(window.location.search).get(name) ?? '');
const readFlag = (key: string) => {
  try {
    return (
      typeof window !== 'undefined' && window.localStorage.getItem(key) === '1'
    );
  } catch {
    return false;
  }
};

/** Server snippets are HTML-escaped text with <mark> only; render them without innerHTML.
 *  `compact` keeps a short lead before the first match so it stays visible on one line. */
function Marked({
  html,
  compact = false,
}: {
  html: string;
  compact?: boolean;
}) {
  const parts = html.split(/(<mark>[\s\S]*?<\/mark>)/g);
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith('<mark>'))
          return (
            <mark
              key={index}
              className="rounded-[2px] bg-primary/25 text-foreground"
            >
              {unescapeHtml(part.slice(6, -7))}
            </mark>
          );
        const text = unescapeHtml(part);
        return compact && index === 0 && parts.length > 1
          ? leadingContext(text)
          : text;
      })}
    </>
  );
}

function Count({ value }: { value: number | string }) {
  return (
    <span className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] font-semibold leading-4 text-muted-foreground tabular-nums">
      {value}
    </span>
  );
}

export function DocumentsPanel() {
  const isMobile = useIsMobile();
  const [query, setQuery] = useState(() => urlParam('q'));
  const [exact, setExact] = useState(false);
  const [history, setHistory] = useState<string[]>(() =>
    typeof window === 'undefined' ? [] : readRecentSearches(),
  );
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [draft, setDraft] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(() => readFlag(FILTERS_KEY));
  const [socs, setSocs] = useState<string[]>([]);
  const [category, setCategory] = useState('');
  const [moduleFilter, setModuleFilter] = useState('');
  const [old, setOld] = useState(false);
  const [scope, setScope] = useState<{ id: string; title: string } | null>(
    null,
  );
  const [facets, setFacets] = useState<DocumentFacets | null>(null);
  const [status, setStatus] = useState<DocumentStatus | null>(null);
  const [offline, setOffline] = useState(false);
  const [search, setSearch] = useState<DocumentSearch | null>(null);
  const [hits, setHits] = useState<DocumentHit[]>([]);
  const [docs, setDocs] = useState<Record<string, DocumentInfo>>({});
  const [library, setLibrary] = useState<DocumentInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(-1);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [opened, setOpened] = useState<Opened | null>(null);
  const [viewerPage, setViewerPage] = useState(0);
  const [toc, setToc] = useState<Record<string, DocumentChapter[]>>({});
  const [openToc, setOpenToc] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);
  const [notice, setNotice] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, setCopied] = useState<'link' | 'cite' | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [searchHidden, setSearchHidden] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const searchPanel = usePanelRef();
  const layout = useDefaultLayout({
    id: `myplan-documents:${isMobile ? 'vertical' : 'horizontal'}`,
    storage: typeof window === 'undefined' ? undefined : window.localStorage,
  });
  const sent = exactQuery(query, exact);

  const openDocument = useCallback(
    (doc: DocumentInfo, page: number, q: string, occurrence = 0) => {
      const src = documentViewerUrl(doc, page, {
        query: q,
        theme: pageTheme(),
        hostOrigin: window.location.origin,
        nonce: Date.now(),
        occurrence,
      });
      setOpened({ doc, page, query: q, src });
      setViewerPage(page);
      setCopied(null);
    },
    [],
  );

  // Shared links: /?view=Documents&doc=<id>&page=<n>&q=<query>
  useEffect(() => {
    const id = urlParam('doc');
    if (!id) return;
    documentsGet<DocumentDetail>('/api/doc', new URLSearchParams({ id }))
      .then((doc) => {
        if (doc.id)
          openDocument(doc, Number(urlParam('page')) || 1, urlParam('q'));
      })
      .catch(() =>
        setNotice('This link points to a document that is no longer indexed.'),
      );
  }, [openDocument]);

  useEffect(() => {
    let alive = true;
    Promise.all([
      documentsGet<DocumentFacets>('/api/facets'),
      documentsGet<DocumentStatus>('/api/status'),
    ])
      .then(([nextFacets, nextStatus]) => {
        if (!alive) return;
        setFacets(nextFacets);
        setStatus(nextStatus);
        setOffline(false);
      })
      .catch(() => alive && setOffline(true));
    return () => {
      alive = false;
    };
  }, [reloadKey]);

  // The service starts together with local mode and may come up a few seconds after the page:
  // reconnect by itself instead of waiting for Retry.
  useEffect(() => {
    if (!offline) return;
    const timer = window.setInterval(() => {
      documentsGet('/api/status')
        .then(() => {
          setOffline(false);
          setReloadKey((key) => key + 1);
        })
        .catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [offline]);

  useEffect(() => {
    if (offline) return;
    const controller = new AbortController();
    const params = filterParams({
      socs,
      category,
      module: moduleFilter,
      old,
      doc: scope?.id,
    });
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        if (!sent) {
          const res = await documentsGet<{ docs: DocumentInfo[] }>(
            '/api/docs',
            params,
            controller.signal,
          );
          setLibrary(res.docs);
          setSearch(null);
          setHits([]);
          setSelected(-1);
        } else {
          params.set('q', sent);
          params.set('limit', '100');
          const res = await documentsGet<DocumentSearch>(
            '/api/search',
            params,
            controller.signal,
          );
          setSearch(res);
          setHits(res.results);
          setDocs(res.docs);
          setLibrary(null);
          setSelected(res.results.length ? 0 : -1);
        }
        setCollapsed(new Set());
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 150);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sent, socs, category, moduleFilter, old, scope, reloadKey, offline]);

  // Page reports from the viewer bridge (docs-service/web/viewer-bridge.js).
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const data = event.data as {
        source?: string;
        type?: string;
        page?: number;
      } | null;
      if (
        event.origin === API_ORIGIN &&
        data?.source === 'docs-hub' &&
        data.type === 'page' &&
        typeof data.page === 'number'
      )
        setViewerPage(data.page);
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Keep the PDF viewer in the website's light/dark scheme when the theme changes.
  useEffect(() => {
    const observer = new MutationObserver(() =>
      frame.current?.contentWindow?.postMessage(
        { source: 'docs-hub-host', type: 'theme', value: pageTheme() },
        API_ORIGIN,
      ),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    });
    return () => observer.disconnect();
  }, []);

  const multiWord = Boolean(search?.phrase && search.terms.length > 1);
  // One row per occurrence (like VS Code lists every matching line), grouped per file.
  const rows = useMemo(
    () => documentResultRows(hits, multiWord),
    [hits, multiWord],
  );
  const groups = useMemo(() => {
    const byDoc = new Map<
      string,
      { rows: { row: (typeof rows)[number]; index: number }[]; count: number }
    >();
    rows.forEach((row, index) => {
      if (!byDoc.has(row.docId)) byDoc.set(row.docId, { rows: [], count: 0 });
      byDoc.get(row.docId)!.rows.push({ row, index });
    });
    for (const hit of hits) {
      const group = byDoc.get(hit.doc_id);
      if (group) group.count += hit.match_count ?? 1;
    }
    return [...byDoc];
  }, [rows, hits]);

  const libraryGroups = useMemo(() => {
    const byCategory = new Map<string, DocumentInfo[]>();
    for (const doc of library ?? []) {
      const key = doc.category || 'Other';
      if (!byCategory.has(key)) byCategory.set(key, []);
      byCategory.get(key)!.push(doc);
    }
    return [...byCategory];
  }, [library]);

  const visibleHits = useMemo(
    () =>
      rows.flatMap((row, index) => (collapsed.has(row.docId) ? [] : [index])),
    [rows, collapsed],
  );

  const reveal = useCallback(
    (index: number) =>
      requestAnimationFrame(() =>
        tree.current
          ?.querySelector(`[data-doc-hit="${index}"]`)
          ?.scrollIntoView({ block: 'nearest' }),
      ),
    [],
  );

  const openHit = useCallback(
    (index: number) => {
      const row = rows[index];
      const doc = row && docs[row.docId];
      if (!doc) return;
      setSelected(index);
      if (sent) setHistory(saveRecentSearch(query.trim()));
      openDocument(doc, row.page, sent, row.n);
      reveal(index);
    },
    [rows, docs, sent, query, openDocument, reveal],
  );

  const step = useCallback(
    (delta: number) => {
      if (!visibleHits.length) return;
      const at = visibleHits.indexOf(selected);
      const next =
        at < 0 ? 0 : Math.max(0, Math.min(visibleHits.length - 1, at + delta));
      openHit(visibleHits[next]);
    },
    [visibleHits, selected, openHit],
  );

  // VS Code: F4 / Shift+F4 (also F3) = next / previous result.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'F3' && event.key !== 'F4') return;
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [step]);

  function toggleGroup(key: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function setAllCollapsed(value: boolean) {
    if (!value) return setCollapsed(new Set());
    const keys = search
      ? ['titles', ...groups.map(([id]) => id)]
      : libraryGroups.map(([name]) => `cat:${name}`);
    setCollapsed(new Set(keys));
  }

  async function loadMore() {
    if (!search?.next_offset) return;
    const params = filterParams({
      socs,
      category,
      module: moduleFilter,
      old,
      doc: scope?.id,
    });
    params.set('q', sent);
    params.set('limit', '100');
    params.set('offset', String(search.next_offset));
    const res = await documentsGet<DocumentSearch>('/api/search', params);
    setHits((previous) => [...previous, ...res.results]);
    setDocs((previous) => ({ ...previous, ...res.docs }));
    setSearch((previous) =>
      previous ? { ...previous, next_offset: res.next_offset } : res,
    );
  }

  async function toggleToc(id: string) {
    if (openToc === id) return setOpenToc(null);
    setOpenToc(id);
    if (toc[id]) return;
    const detail = await documentsGet<DocumentDetail>(
      '/api/doc',
      new URLSearchParams({ id }),
    );
    setToc((previous) => ({ ...previous, [id]: detail.chapters }));
  }

  async function runUpdate() {
    setUpdating(true);
    setNotice('');
    const before = status?.watcher.last_result?.finished ?? null;
    try {
      await documentsPost('/api/reindex');
      for (let attempt = 0; attempt < 900; attempt++) {
        await wait(1000);
        const next = await documentsGet<DocumentStatus>('/api/status');
        setStatus(next);
        const result = next.watcher.last_result;
        if (
          !next.watcher.running &&
          result &&
          result.finished !== before &&
          !result.pending
        ) {
          const text =
            result.changed || result.errors
              ? `Updated: ${result.new} new · ${result.updated} changed · ${result.removed} removed${result.errors ? ` · ${result.errors} errors` : ''}`
              : 'No changes';
          setNotice(text);
          // like a VS Code notification: disappears by itself
          setTimeout(
            () => setNotice((current) => (current === text ? '' : current)),
            5000,
          );
          if (result.changed) setReloadKey((key) => key + 1);
          break;
        }
      }
    } catch {
      setOffline(true);
    } finally {
      setUpdating(false);
    }
  }

  async function copy(kind: 'link' | 'cite') {
    if (!opened) return;
    const page = viewerPage || opened.page;
    const link = documentShareLink(
      window.location.origin,
      opened.doc,
      page,
      opened.query,
    );
    let text = link;
    if (kind === 'cite') {
      const info = await documentsGet<{ crumb: string }>(
        '/api/page',
        new URLSearchParams({ id: opened.doc.id, page: String(page) }),
      ).catch(() => ({ crumb: '' }));
      text = documentCitation(opened.doc, page, info.crumb, link);
    }
    await navigator.clipboard.writeText(text);
    setCopied(kind);
    setTimeout(() => setCopied(null), 1500);
  }

  async function openLocal(mode: 'file' | 'folder') {
    if (!opened) return;
    const res = await documentsPost<{ ok: boolean; error?: string }>(
      '/api/open',
      { id: opened.doc.id, mode },
    );
    if (!res.ok) setNotice(res.error ?? 'Could not open the file.');
  }

  function toggleFilters() {
    setFiltersOpen((open) => {
      try {
        window.localStorage.setItem(FILTERS_KEY, open ? '0' : '1');
      } catch {
        /* preference only */
      }
      return !open;
    });
  }

  // Search box, like VS Code: ArrowUp / ArrowDown = search history, Enter = open the selected result,
  // Ctrl+ArrowDown = move focus into the results.
  function onSearchKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' && event.ctrlKey) {
      event.preventDefault();
      tree.current?.focus();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (!history.length) return;
      event.preventDefault();
      const next = stepSearchHistory(
        history,
        historyIndex,
        event.key === 'ArrowUp' ? 1 : -1,
        query,
      );
      if (next === historyIndex) return;
      if (historyIndex === -1) setDraft(query);
      setHistoryIndex(next);
      setQuery(next === -1 ? draft : history[next]);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (query.trim()) setHistory(saveRecentSearch(query.trim()));
      if (visibleHits.length)
        openHit(selected >= 0 ? selected : visibleHits[0]);
    } else if (event.key === 'Escape' && query) {
      setQuery('');
    }
  }

  // Results tree, like VS Code: arrows move, Enter opens, Left / Right collapse / expand the file.
  function onTreeKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!visibleHits.length) return;
    const at = visibleHits.indexOf(selected);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next =
        visibleHits[
          Math.max(
            0,
            Math.min(
              visibleHits.length - 1,
              (at < 0 ? -1 : at) + (event.key === 'ArrowDown' ? 1 : -1),
            ),
          )
        ];
      setSelected(next);
      reveal(next);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (selected >= 0) openHit(selected);
    } else if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      rows[selected]
    ) {
      event.preventDefault();
      const id = rows[selected].docId;
      const isClosed = collapsed.has(id);
      if (event.key === 'ArrowLeft' ? !isClosed : isClosed) toggleGroup(id);
    } else if (
      event.key === '/' ||
      (event.key === 'f' && (event.ctrlKey || event.metaKey))
    ) {
      event.preventDefault();
      input.current?.focus();
    }
  }

  const watcher = status?.watcher;
  const statusLabel =
    updating && watcher?.running && watcher.total
      ? `Indexing ${watcher.done}/${watcher.total}`
      : status
        ? `${status.docs} documents · ${status.pages.toLocaleString()} pages`
        : '';
  const names = search?.doc_matches ?? [];
  const activeFilters =
    socs.length + (category ? 1 : 0) + (moduleFilter ? 1 : 0) + (old ? 1 : 0);
  const selectedRow = rows[selected];
  const inList = Boolean(
    opened &&
    visibleHits.length > 1 &&
    selectedRow?.docId === opened.doc.id &&
    selectedRow?.page === opened.page,
  );
  const summary = loading
    ? ''
    : search
      ? search.error ||
        [
          `${search.total.toLocaleString()} pages in ${search.total_docs} files`,
          multiWord
            ? `${(search.phrase_total ?? 0).toLocaleString()} exact`
            : '',
          names.length ? `${names.length} titles` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : library
        ? `${library.length} documents`
        : '';

  function groupHeader(
    key: string,
    label: ReactNode,
    count: number | string,
    actions?: ReactNode,
  ) {
    const open = !collapsed.has(key);
    return (
      <div className="group/head sticky top-0 z-10 flex h-[26px] items-center bg-card pr-2 hover:bg-muted">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => toggleGroup(key)}
          className="flex h-full min-w-0 flex-1 items-center gap-1 pl-1 text-left"
        >
          <ChevronRight
            className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
          />
          {label}
        </button>
        {actions ? (
          <span className="hidden items-center gap-0.5 group-hover/head:flex group-focus-within/head:flex">
            {actions}
          </span>
        ) : null}
        <Count value={count} />
      </div>
    );
  }

  function docActions(doc: DocumentInfo) {
    return (
      <>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Contents"
          aria-expanded={openToc === doc.id}
          onClick={() => void toggleToc(doc.id)}
        >
          <ListTree />
        </Button>
        {scope ? null : (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Search in this document"
            onClick={() => setScope({ id: doc.id, title: doc.title })}
          >
            <Search />
          </Button>
        )}
      </>
    );
  }

  function docTags(doc: DocumentInfo) {
    return (
      <>
        {doc.kind !== 'pdf' ? (
          <span className="shrink-0 text-[10px] font-semibold uppercase text-muted-foreground">
            {doc.kind}
          </span>
        ) : null}
        {doc.superseded ? (
          <span className="shrink-0 text-[10px] font-semibold uppercase text-destructive">
            old
          </span>
        ) : null}
        {doc.missing ? (
          <span className="shrink-0 text-[10px] font-semibold uppercase text-destructive">
            unavailable
          </span>
        ) : null}
      </>
    );
  }

  function tocRows(doc: DocumentInfo, indent: string) {
    if (openToc !== doc.id) return null;
    if (!toc[doc.id])
      return (
        <LoaderCircle className={`my-1 size-3.5 animate-spin ${indent}`} />
      );
    if (!toc[doc.id].length)
      return (
        <p
          className={`h-[22px] text-xs leading-[22px] text-muted-foreground ${indent}`}
        >
          No contents
        </p>
      );
    return toc[doc.id].map((chapter, index) => (
      <button
        key={`${chapter.page}:${index}`}
        type="button"
        onClick={() => openDocument(doc, chapter.page, '')}
        className={`flex h-[22px] w-full items-center gap-2 pr-2 text-left hover:bg-muted/70 ${indent} ${chapter.lvl > 1 ? 'pl-[64px]' : ''}`}
      >
        <span className="min-w-0 flex-1 truncate">{chapter.title}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {chapter.page}
        </span>
      </button>
    ));
  }

  function docLine(doc: DocumentInfo) {
    return (
      <div key={doc.id}>
        <div className="group/row flex h-[24px] items-center gap-1.5 pl-[22px] pr-2 hover:bg-muted/70">
          <button
            type="button"
            onClick={() => openDocument(doc, 1, '')}
            title={doc.rel}
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <FileText className="size-3.5 shrink-0 text-primary/80" />
            <span className="truncate">{doc.title}</span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {doc.file}
            </span>
          </button>
          {docTags(doc)}
          <span className="hidden items-center gap-0.5 group-hover/row:flex group-focus-within/row:flex">
            {docActions(doc)}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {doc.pages}p
          </span>
        </div>
        {tocRows(doc, 'pl-[44px]')}
      </div>
    );
  }

  return (
    // Fixed to the viewport like VS Code: the panes keep their size and the result list scrolls inside.
    // (inline style: Tailwind does not generate calc() classes that mix var() and "-")
    <section
      aria-labelledby="documents-heading"
      className="flex flex-col"
      style={{
        height: 'calc(100dvh - var(--app-header-height) - 48px)',
        minHeight: 560,
      }}
    >
      <div className="flex shrink-0 flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mb-2 text-[10px] font-bold uppercase tracking-[.15em] text-primary">
            Find it fast
          </p>
          <h1
            id="documents-heading"
            className="text-3xl font-semibold tracking-[-.04em] md:text-[42px]"
          >
            Documents
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {statusLabel ? (
            <Button
              variant="ghost"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              {statusLabel}
            </Button>
          ) : null}
          <Button
            size="lg"
            onClick={() => void runUpdate()}
            disabled={updating || offline}
          >
            <RefreshCw className={updating ? 'animate-spin' : undefined} />{' '}
            Update
          </Button>
        </div>
      </div>

      {notice ? (
        <p
          className="mt-4 shrink-0 rounded-xl border bg-muted p-3 text-xs"
          aria-live="polite"
        >
          {notice}
        </p>
      ) : null}

      {detailsOpen && status ? (
        <Card size="sm" className="mt-4 max-h-[40%] shrink-0 overflow-y-auto">
          <CardContent className="grid gap-3 text-xs">
            <div>
              <p className="font-semibold">Last update</p>
              <p className="text-muted-foreground">
                {status.watcher.last_result
                  ? `${status.watcher.last_result.finished} · ${status.watcher.last_result.new} new · ${status.watcher.last_result.updated} changed · ${status.watcher.last_result.removed} removed · ${status.watcher.last_result.seconds}s`
                  : '—'}
              </p>
            </div>
            <div>
              <p className="font-semibold">Sources</p>
              {status.sources.map((source) => (
                <p
                  key={source.name}
                  className="break-all text-muted-foreground"
                >
                  {source.name}: {source.path}{' '}
                  {source.ok ? '' : '(unavailable)'}
                </p>
              ))}
            </div>
            {status.watcher.recent.length ? (
              <div>
                <p className="font-semibold">Recent changes</p>
                {status.watcher.recent.slice(0, 10).map((event, index) => (
                  <p
                    key={`${event.t}:${index}`}
                    className="break-all text-muted-foreground"
                  >
                    {event.t} · {event.action} · {event.rel}
                  </p>
                ))}
              </div>
            ) : null}
            <div>
              <p className="font-semibold">Errors ({status.errors.length})</p>
              {status.errors.map((error) => (
                <p key={error.rel} className="break-all text-muted-foreground">
                  {error.rel}: {error.note}
                </p>
              ))}
            </div>
            <p className="text-muted-foreground">
              Skipped files: {status.skipped.length}
            </p>
          </CardContent>
        </Card>
      ) : null}

      {offline ? (
        <Card className="mt-6">
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-sm font-medium">
              <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
              Documents service is offline
            </span>
            <Button
              variant="outline"
              onClick={() => {
                setOffline(false);
                setReloadKey((key) => key + 1);
              }}
            >
              <RefreshCw /> Retry
            </Button>
          </CardContent>
        </Card>
      ) : (
        <ResizablePanelGroup
          key={isMobile ? 'vertical' : 'horizontal'}
          orientation={isMobile ? 'vertical' : 'horizontal'}
          defaultLayout={layout.defaultLayout}
          onLayoutChanged={layout.onLayoutChanged}
          className="mt-4 min-h-0 flex-1 overflow-hidden rounded-xl bg-card text-[13px] ring-1 ring-foreground/10"
        >
          <ResizablePanel
            id="search"
            panelRef={searchPanel}
            defaultSize="34%"
            minSize="260px"
            collapsible
            collapsedSize={0}
            onResize={(size) => setSearchHidden(size.inPixels < 1)}
            className="flex h-full min-h-0 flex-col"
          >
            <div className="space-y-1.5 border-b p-2">
              <div className="flex items-center gap-1">
                <div className="relative min-w-0 flex-1">
                  <input
                    ref={input}
                    data-shortcut-search
                    type="search"
                    aria-label="Search documents"
                    placeholder="Search"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setHistoryIndex(-1);
                    }}
                    onKeyDown={onSearchKey}
                    className="h-7 w-full rounded-md border bg-background pl-2 pr-8 text-[13px] outline-none focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <button
                    type="button"
                    aria-label="Exact phrase"
                    title="Exact phrase"
                    aria-pressed={exact}
                    onClick={() => setExact((value) => !value)}
                    className={`absolute right-1 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded ${exact ? 'bg-primary/15 text-primary ring-1 ring-primary/50' : 'text-muted-foreground hover:bg-muted'}`}
                  >
                    <Quote className="size-3" />
                  </button>
                </div>
                <Button
                  variant={filtersOpen || activeFilters ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  aria-label="Filters"
                  title="Filters"
                  aria-expanded={filtersOpen}
                  onClick={toggleFilters}
                  className="relative"
                >
                  <SlidersHorizontal />
                  {activeFilters ? (
                    <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary" />
                  ) : null}
                </Button>
              </div>
              {filtersOpen ? (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap gap-1">
                    {facets?.socs.map(([soc, count]) => (
                      <Button
                        key={soc}
                        size="xs"
                        variant={socs.includes(soc) ? 'default' : 'outline'}
                        aria-pressed={socs.includes(soc)}
                        onClick={() =>
                          setSocs((current) =>
                            current.includes(soc)
                              ? current.filter((s) => s !== soc)
                              : [...current, soc],
                          )
                        }
                      >
                        {soc}
                        <span className="text-[10px] opacity-60">{count}</span>
                      </Button>
                    ))}
                    <Button
                      size="xs"
                      variant={old ? 'default' : 'outline'}
                      aria-pressed={old}
                      onClick={() => setOld((value) => !value)}
                    >
                      Old revisions
                    </Button>
                  </div>
                  <div className="flex gap-1">
                    <select
                      aria-label="Document type"
                      value={category}
                      onChange={(event) => setCategory(event.target.value)}
                      className="h-7 min-w-0 flex-1 rounded-md border bg-background px-1.5 text-xs"
                    >
                      <option value="">All types</option>
                      {facets?.categories.map(([value, count]) => (
                        <option key={value} value={value}>
                          {value} ({count})
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Module"
                      value={moduleFilter}
                      onChange={(event) => setModuleFilter(event.target.value)}
                      className="h-7 min-w-0 flex-1 rounded-md border bg-background px-1.5 text-xs"
                    >
                      <option value="">All modules</option>
                      {facets?.modules.map(([value, count]) => (
                        <option key={value} value={value}>
                          {value} ({count})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex h-7 shrink-0 items-center gap-1 px-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate" aria-live="polite">
                {loading ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  summary
                )}
              </span>
              {scope ? (
                <span className="flex min-w-0 max-w-[45%] items-center gap-0.5 rounded bg-secondary px-1.5 text-secondary-foreground">
                  <span className="truncate">in {scope.title}</span>
                  <button
                    type="button"
                    aria-label="Search all documents"
                    onClick={() => setScope(null)}
                    className="rounded hover:bg-background/60"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ) : null}
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Collapse all"
                title="Collapse all"
                onClick={() => setAllCollapsed(true)}
              >
                <ChevronsDownUp />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Expand all"
                title="Expand all"
                onClick={() => setAllCollapsed(false)}
              >
                <ChevronsUpDown />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Hide search"
                title="Hide search"
                onClick={() => searchPanel.current?.collapse()}
              >
                <PanelLeftClose />
              </Button>
            </div>

            <div
              ref={tree}
              role="tree"
              aria-label="Results"
              tabIndex={0}
              onKeyDown={onTreeKey}
              data-results-for={search?.q ?? ''}
              className="min-h-0 flex-1 overflow-y-auto pb-6 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {library
                ? libraryGroups.map(([name, list]) => (
                    <div key={name}>
                      {groupHeader(
                        `cat:${name}`,
                        <span className="truncate text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">
                          {name}
                        </span>,
                        list.length,
                      )}
                      {collapsed.has(`cat:${name}`) ? null : list.map(docLine)}
                    </div>
                  ))
                : null}

              {names.length ? (
                <div>
                  {groupHeader(
                    'titles',
                    <span className="truncate text-[11px] font-bold uppercase tracking-[.08em] text-muted-foreground">
                      Titles
                    </span>,
                    names.length,
                  )}
                  {collapsed.has('titles') ? null : names.map(docLine)}
                </div>
              ) : null}

              {groups.map(([docId, group]) => {
                const doc = docs[docId];
                if (!doc) return null;
                return (
                  <div key={docId}>
                    {groupHeader(
                      docId,
                      <>
                        <FileText className="size-3.5 shrink-0 text-primary/80" />
                        <span
                          className="shrink-0 truncate font-medium"
                          title={doc.rel}
                        >
                          {doc.file}
                        </span>
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                          {doc.title}
                        </span>
                        {docTags(doc)}
                      </>,
                      group.count,
                      docActions(doc),
                    )}
                    {tocRows(doc, 'pl-[38px]')}
                    {collapsed.has(docId)
                      ? null
                      : group.rows.map(({ row, index }) => (
                          <button
                            key={row.key}
                            role="treeitem"
                            aria-selected={index === selected}
                            data-doc-hit={index}
                            type="button"
                            tabIndex={-1}
                            title={hits[row.hitIndex]?.crumb}
                            onClick={() => openHit(index)}
                            className={`flex h-[22px] w-full items-center gap-2 pl-[22px] pr-2 text-left ${index === selected ? 'bg-secondary text-secondary-foreground' : 'hover:bg-muted/70'}`}
                          >
                            <span className="w-11 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">
                              {row.page}
                            </span>
                            {row.star ? (
                              <Star
                                className="size-3 shrink-0 fill-primary text-primary"
                                aria-label="Section title"
                              />
                            ) : row.allWords ? (
                              <span
                                className="shrink-0 text-[10px] text-muted-foreground"
                                title="All words"
                              >
                                ≈
                              </span>
                            ) : null}
                            <span className="min-w-0 flex-1 truncate">
                              {row.more ? (
                                <span className="text-xs text-muted-foreground">
                                  +{row.more} more on this page
                                </span>
                              ) : (
                                <Marked html={row.html} compact />
                              )}
                            </span>
                          </button>
                        ))}
                  </div>
                );
              })}

              {search?.next_offset ? (
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  className="h-[24px] w-full pl-[38px] text-left text-xs text-primary hover:underline"
                >
                  Load more
                </button>
              ) : null}
              {search && !loading && !hits.length && !names.length ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  No results
                </p>
              ) : null}
            </div>
          </ResizablePanel>

          <ResizableHandle withHandle />

          <ResizablePanel
            id="viewer"
            minSize="320px"
            className="flex h-full min-h-0 flex-col"
          >
            <div
              className={`${opened || searchHidden ? 'flex' : 'hidden'} h-9 shrink-0 items-center gap-0.5 border-b px-1.5`}
            >
              {searchHidden ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Show search"
                  title="Show search"
                  onClick={() => searchPanel.current?.expand()}
                >
                  <PanelLeftOpen />
                </Button>
              ) : null}
              {inList ? (
                <>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Previous result"
                    title="Previous result (Shift+F4)"
                    onClick={() => step(-1)}
                  >
                    <ChevronLeft />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Next result"
                    title="Next result (F4)"
                    onClick={() => step(1)}
                  >
                    <ChevronRight />
                  </Button>
                </>
              ) : null}
              <p className="min-w-0 flex-1 truncate px-1" data-viewer-title>
                {opened ? (
                  <>
                    <span className="font-semibold">{opened.doc.title}</span>
                    <span className="text-muted-foreground">
                      {' '}
                      · p. {viewerPage || opened.page}
                    </span>
                  </>
                ) : null}
              </p>
              {opened ? (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void copy('link')}
                  >
                    <Link2 /> {copied === 'link' ? 'Copied' : 'Link'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void copy('cite')}
                  >
                    <Copy /> {copied === 'cite' ? 'Copied' : 'Cite'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Open original file"
                    title="Open original file"
                    onClick={() => void openLocal('file')}
                  >
                    <FileText />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Open containing folder"
                    title="Open containing folder"
                    onClick={() => void openLocal('folder')}
                  >
                    <FolderOpen />
                  </Button>
                  <a
                    href={opened.src}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="Open in new tab"
                    title="Open in new tab"
                    className={buttonVariants({
                      variant: 'ghost',
                      size: 'icon-sm',
                    })}
                  >
                    <ExternalLink />
                  </a>
                </>
              ) : null}
            </div>
            {!opened ? (
              <div className="grid flex-1 place-items-center text-muted-foreground">
                <FileText className="size-10 opacity-30" />
              </div>
            ) : opened.doc.missing ? (
              <div className="grid flex-1 place-items-center p-6 text-center">
                <div>
                  <p className="text-sm font-medium">File not available</p>
                  <p className="mt-2 break-all font-mono text-xs text-muted-foreground">
                    {opened.doc.src}
                  </p>
                </div>
              </div>
            ) : (
              <iframe
                key={`${opened.doc.id}:${opened.doc.v}`}
                ref={frame}
                src={opened.src}
                title={opened.doc.title}
                className="min-h-0 w-full flex-1 border-0 bg-muted"
              />
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
    </section>
  );
}
