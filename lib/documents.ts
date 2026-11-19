// Client for the Documents service (docs-service/, Windows-only, local mode only).
// The service runs on 127.0.0.1:8765 and allows the local-mode web origins via CORS.

export const DOCUMENTS_API_URL = (
  process.env.NEXT_PUBLIC_DOCUMENTS_API_URL || 'http://127.0.0.1:8765'
).replace(/\/$/, '');
export const DOCUMENTS_VIEW = 'Documents';
const RECENT_KEY = 'myplan-documents:recent';

export type DocumentInfo = {
  id: string;
  title: string;
  file: string;
  rel: string;
  src: string;
  source: string;
  v: number;
  kind: string;
  pages: number;
  missing: boolean;
  category: string;
  socs: string[];
  module: string;
  superseded: boolean;
  note: string;
};
export type DocumentHit = {
  doc_id: string;
  page: number;
  crumb: string;
  heading_hit: boolean;
  phrase_hit: boolean;
  heading: string;
  snippet: string;
  hits_on_page: number;
  /** Every occurrence on the page (n = index in page text order), like VS Code lists every line. */
  matches?: { n: number; snippet: string }[];
  match_count?: number;
  /** Occurrence that is the section title itself (listed once, with ★). */
  heading_n?: number | null;
};

/** One line of the results tree: one occurrence of the query on one page. */
export type DocumentResultRow = {
  key: string;
  hitIndex: number;
  docId: string;
  page: number;
  /** n-th occurrence on the page; the viewer highlights and scrolls to it. */
  n: number;
  html: string;
  star: boolean;
  allWords: boolean;
  /** "+N more on this page" row (opens the page). */
  more?: number;
};

/** Flatten page hits into one row per occurrence (section-title occurrence first, then page order). */
export function documentResultRows(hits: DocumentHit[], multiWord: boolean) {
  const rows: DocumentResultRow[] = [];
  hits.forEach((hit, hitIndex) => {
    const base = {
      hitIndex,
      docId: hit.doc_id,
      page: hit.page,
      allWords: multiWord && !hit.phrase_hit,
    };
    const matches = hit.matches?.length
      ? hit.matches
      : [{ n: 0, snippet: hit.snippet }];
    const headingN =
      hit.heading_hit && hit.heading ? (hit.heading_n ?? -1) : null;
    if (headingN !== null)
      rows.push({
        ...base,
        key: `${hit.doc_id}:${hit.page}:h`,
        n: Math.max(0, headingN),
        html: hit.heading,
        star: true,
      });
    for (const match of matches) {
      if (match.n === headingN) continue;
      rows.push({
        ...base,
        key: `${hit.doc_id}:${hit.page}:${match.n}`,
        n: match.n,
        html: match.snippet,
        star: false,
      });
    }
    const more = (hit.match_count ?? matches.length) - matches.length;
    if (more > 0 && hit.phrase_hit)
      rows.push({
        ...base,
        key: `${hit.doc_id}:${hit.page}:more`,
        n: matches.at(-1)!.n + 1,
        html: '',
        star: false,
        more,
      });
  });
  return rows;
}

export type DocumentResultOrder = 'page' | 'relevance';
export const DOCUMENTS_ORDER_KEY = 'myplan-documents:order';

/** Display / navigation order of the result rows, as indices into `rows` (rows themselves keep their
 *  indices, so selection survives "Load more" and switching the order). Files keep the order of their best
 *  match; inside a file 'page' lists by page and position on the page (like VS Code lists by line),
 *  'relevance' keeps the server ranking (section titles first, then exact phrase, then BM25). */
export function orderResultRows(
  rows: DocumentResultRow[],
  order: DocumentResultOrder,
): number[] {
  const byDoc = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const list = byDoc.get(row.docId);
    if (list) list.push(index);
    else byDoc.set(row.docId, [index]);
  });
  const files = [...byDoc.values()];
  if (order === 'page')
    for (const list of files)
      list.sort((a, b) => rows[a].page - rows[b].page || rows[a].n - rows[b].n);
  return files.flat();
}

export type DocumentSearch = {
  q: string;
  phrase: string;
  terms: string[];
  doc_matches: DocumentInfo[];
  error?: string;
  total: number;
  total_docs: number;
  phrase_total?: number;
  /** 2-character queries ("QP") match whole words only. */
  whole_word?: boolean;
  next_offset?: number | null;
  took_ms: number;
  results: DocumentHit[];
  docs: Record<string, DocumentInfo>;
};
export type DocumentFacets = {
  socs: [string, number][];
  categories: [string, number][];
  modules: [string, number][];
};
export type DocumentChapter = { lvl: number; title: string; page: number };
export type DocumentDetail = DocumentInfo & { chapters: DocumentChapter[] };
export type DocumentUpdate = {
  new: number;
  updated: number;
  same: number;
  removed: number;
  errors: number;
  pending: number;
  changed: number;
  seconds: number;
  finished: string;
};
export type DocumentStatus = {
  docs: number;
  pages: number;
  superseded: number;
  last_ingest: string | null;
  errors: { rel: string; note: string }[];
  skipped: { rel: string; reason: string }[];
  sources: { name: string; path: string; ok: boolean }[];
  watcher: {
    running: boolean;
    phase: string;
    current: string;
    done: number;
    total: number;
    last_result: DocumentUpdate | null;
    last_error: string | null;
    recent: { t: string; action: string; rel: string; detail: string }[];
  };
};
export type DocumentFilters = {
  socs: string[];
  category: string;
  module: string;
  old: boolean;
  doc?: string;
};

export function filterParams(
  filters: DocumentFilters,
  params = new URLSearchParams(),
) {
  if (filters.socs.length) params.set('socs', filters.socs.join(','));
  if (filters.category) params.set('cat', filters.category);
  if (filters.module) params.set('module', filters.module);
  if (filters.old) params.set('old', '1');
  if (filters.doc) params.set('doc', filters.doc);
  return params;
}

export async function documentsGet<T>(
  path: string,
  params?: URLSearchParams,
  signal?: AbortSignal,
): Promise<T> {
  const query = params && [...params.keys()].length ? `?${params}` : '';
  const response = await fetch(`${DOCUMENTS_API_URL}${path}${query}`, {
    signal,
  });
  if (!response.ok)
    throw new Error(`Documents service: HTTP ${response.status}`);
  return (await response.json()) as T;
}

export async function documentsPost<T>(path: string, body: unknown = {}) {
  const response = await fetch(`${DOCUMENTS_API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DocsHub': '1' },
    body: JSON.stringify(body),
  });
  return (await response.json()) as T;
}

/** Same rules as the service: no quotes = phrase + its words; "quoted" = every quoted part. */
export function parseDocumentQuery(raw: string) {
  const quoted = [...raw.matchAll(/"([^"]*)"/g)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  const words = raw
    .replace(/"[^"]*"?/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const phrase = quoted.length ? '' : raw.replace(/"/g, ' ').trim();
  return {
    phrase,
    terms: [...quoted, ...words].filter((term) => term.length >= 3),
  };
}

/** Documents is a local-mode feature: it is listed right after Reminders only there. */
export function withDocumentsNavigation<T extends { label: string }>(
  navigation: T[],
  dataMode: 'local' | 'cloud',
  item: T,
) {
  if (dataMode !== 'local') return navigation;
  const at = navigation.findIndex((entry) => entry.label === 'Reminders');
  const next = [...navigation];
  next.splice(at < 0 ? next.length : at + 1, 0, item);
  return next;
}

/** PDF.js viewer page (or the plain text file) for one page of a document. */
export function documentViewerUrl(
  doc: Pick<DocumentInfo, 'id' | 'v' | 'kind'>,
  page: number,
  options: {
    query?: string;
    theme?: 'light' | 'dark';
    hostOrigin?: string;
    nonce?: number;
    /** n-th occurrence on the page to scroll to and emphasize. */
    occurrence?: number;
  } = {},
) {
  if (doc.kind === 'txt')
    return `${DOCUMENTS_API_URL}/files/${doc.id}.txt?v=${doc.v}`;
  // pagemode=none: keep PDF.js's outline sidebar closed so it does not cover the page.
  const hash = new URLSearchParams({ page: String(page), pagemode: 'none' });
  hash.set('dhq', options.query ?? '');
  if (options.theme) hash.set('dht', options.theme);
  if (options.hostOrigin) hash.set('dho', options.hostOrigin);
  if (options.occurrence) hash.set('dhn', String(options.occurrence));
  if (options.nonce) hash.set('_', String(options.nonce));
  const file = encodeURIComponent(`/files/${doc.id}.pdf?v=${doc.v}`);
  return `${DOCUMENTS_API_URL}/pdfjs/web/viewer.html?file=${file}#${hash}`;
}

/** Link back into this website that reopens the document at the page. */
export function documentShareLink(
  origin: string,
  doc: Pick<DocumentInfo, 'id'>,
  page: number,
  query = '',
) {
  const params = new URLSearchParams({
    view: DOCUMENTS_VIEW,
    doc: doc.id,
    page: String(page),
  });
  if (query) params.set('q', query);
  return `${origin}/?${params}`;
}

export function documentCitation(
  doc: Pick<DocumentInfo, 'title' | 'file' | 'src'>,
  page: number,
  crumb: string,
  link: string,
) {
  return [
    doc.title,
    `${doc.file} — p. ${page}${crumb ? ` — ${crumb}` : ''}`,
    doc.src,
    link,
  ].join('\n');
}

/** "Exact phrase" toggle: send the input as one quoted phrase. */
export function exactQuery(raw: string, exact: boolean) {
  const query = raw.trim();
  return exact && query && !query.includes('"') ? `"${query}"` : query;
}

/**
 * VS Code-style history in the search box: ArrowUp (+1) = older, ArrowDown (-1) = newer,
 * -1 = the text being typed. A history entry equal to what is already shown is skipped.
 */
export function stepSearchHistory(
  history: string[],
  index: number,
  direction: 1 | -1,
  current: string,
) {
  let next = Math.max(-1, Math.min(history.length - 1, index + direction));
  const after = next + direction;
  if (
    next >= 0 &&
    history[next] === current &&
    after >= -1 &&
    after < history.length
  )
    next = after;
  return next;
}

/** One-line result rows: keep only `lead` characters of context before the first match. */
export function leadingContext(text: string, lead = 36) {
  const clipped = text.startsWith('…'); // the service already cut this text mid-word
  const body = clipped ? text.slice(1) : text;
  if (body.length <= lead && !clipped) return text;
  const cut = body.length <= lead ? body : body.slice(body.length - lead);
  const space = cut.indexOf(' ');
  return `…${space >= 0 && space < 12 ? cut.slice(space + 1) : cut}`;
}

export function readRecentSearches(): string[] {
  try {
    const saved = JSON.parse(window.localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(saved)
      ? saved.filter((x) => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}

export function saveRecentSearch(query: string) {
  try {
    const next = [
      query,
      ...readRecentSearches().filter((x) => x !== query),
    ].slice(0, 10);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    return next;
  } catch {
    return readRecentSearches();
  }
}
