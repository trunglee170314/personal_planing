import { describe, expect, it } from 'vitest';
import {
  DOCUMENTS_API_URL,
  documentCitation,
  documentShareLink,
  documentResultRows,
  documentViewerUrl,
  orderResultRows,
  exactQuery,
  filterParams,
  leadingContext,
  parseDocumentQuery,
  stepSearchHistory,
  withDocumentsNavigation,
} from '@/lib/documents';
import { navigationKeys, shortcutActions } from '@/lib/shortcuts';

const navigation = [
  'Today',
  'Goals',
  'Tasks',
  'Checklists',
  'Reminders',
  'Calendar',
].map((label) => ({ label }));
const documents = { label: 'Documents' };

describe('Documents navigation', () => {
  it('is listed right after Reminders in local mode', () => {
    const labels = withDocumentsNavigation(navigation, 'local', documents).map(
      (item) => item.label,
    );
    expect(labels).toEqual([
      'Today',
      'Goals',
      'Tasks',
      'Checklists',
      'Reminders',
      'Documents',
      'Calendar',
    ]);
  });

  it('does not exist in cloud mode', () => {
    expect(withDocumentsNavigation(navigation, 'cloud', documents)).toBe(
      navigation,
    );
  });

  it('has a unique Go-to shortcut', () => {
    expect(navigationKeys.Documents).toBe('D');
    const keys = shortcutActions
      .filter((action) => action.id.startsWith('nav.'))
      .map((action) => action.keys);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('Documents query rules', () => {
  it('keeps the whole input as phrase plus its words of 3+ characters', () => {
    expect(parseDocumentQuery('SCIFA FIFO trigger')).toEqual({
      phrase: 'SCIFA FIFO trigger',
      terms: ['SCIFA', 'FIFO', 'trigger'],
    });
    expect(parseDocumentQuery('I2C on bus')).toEqual({
      phrase: 'I2C on bus',
      terms: ['I2C', 'bus'],
    });
  });

  it('treats quoted parts as required terms without a phrase', () => {
    expect(parseDocumentQuery('"Bit Rate Register" SCIFA')).toEqual({
      phrase: '',
      terms: ['Bit Rate Register', 'SCIFA'],
    });
  });

  it('serialises filters for the API', () => {
    const params = filterParams({
      socs: ['G2L', 'V2L'],
      category: 'HW manual',
      module: '',
      old: true,
      doc: 'abc',
    });
    expect(params.toString()).toBe(
      'socs=G2L%2CV2L&cat=HW+manual&old=1&doc=abc',
    );
  });
});

describe('Documents search box (VS Code style)', () => {
  const history = ['SCIFA', 'Bit Rate Register', 'OMX'];

  it('ArrowUp walks to older entries, ArrowDown back to the typed text', () => {
    expect(stepSearchHistory(history, -1, 1, 'draft')).toBe(0);
    expect(stepSearchHistory(history, 0, 1, 'SCIFA')).toBe(1);
    expect(stepSearchHistory(history, 2, 1, 'OMX')).toBe(2);
    expect(stepSearchHistory(history, 0, -1, 'SCIFA')).toBe(-1);
  });

  it('skips an entry equal to what is already in the box', () => {
    expect(stepSearchHistory(history, -1, 1, 'SCIFA')).toBe(1);
  });

  it('Exact phrase wraps the input in quotes once', () => {
    expect(exactQuery(' Bit Rate ', true)).toBe('"Bit Rate"');
    expect(exactQuery('"Bit Rate" SCIFA', true)).toBe('"Bit Rate" SCIFA');
    expect(exactQuery('Bit Rate', false)).toBe('Bit Rate');
  });

  it('keeps a short lead before the first match on one-line rows', () => {
    expect(leadingContext('short')).toBe('short');
    expect(leadingContext('…rmine the ')).toBe('…the ');
    expect(
      leadingContext(
        'The BRR register is an 8-bit register that, together with the',
      ),
    ).toBe('…register that, together with the');
  });
});

describe('Documents result rows (one per occurrence, like VS Code)', () => {
  const hit = {
    doc_id: 'd1',
    page: 55,
    crumb: '4. Example Pipeline › 4.5.5 bayersink',
    heading_hit: true,
    phrase_hit: true,
    heading: '4.5.5 <mark>bayersink</mark>',
    snippet: 'first',
    hits_on_page: 3,
    heading_n: 0,
    match_count: 3,
    matches: [
      { n: 0, snippet: '4.5.5 <mark>bayersink</mark>' },
      { n: 1, snippet: '! <mark>bayersink</mark> name=v' },
      { n: 2, snippet: 'video/x-bayer … <mark>bayersink</mark>' },
    ],
  };

  it('lists the section-title occurrence once (★) and every other occurrence on the page', () => {
    const rows = documentResultRows([hit], false);
    expect(rows.map((row) => [row.page, row.n, row.star])).toEqual([
      [55, 0, true],
      [55, 1, false],
      [55, 2, false],
    ]);
    expect(rows[0].html).toBe(hit.heading);
  });

  it('adds a "+N more" row when a page has more occurrences than listed', () => {
    const rows = documentResultRows(
      [{ ...hit, heading_hit: false, match_count: 25 }],
      false,
    );
    expect(rows.at(-1)).toMatchObject({ more: 22, n: 3 });
  });

  it('marks pages that only contain all the words', () => {
    const rows = documentResultRows(
      [{ ...hit, heading_hit: false, phrase_hit: false, matches: undefined }],
      true,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ allWords: true, n: 0, html: 'first' });
  });

  it('orders occurrences inside a file by page or keeps the ranking, files stay in ranking order', () => {
    const page = (doc: string, p: number, n: number[], extra = {}) => ({
      ...hit,
      ...extra,
      doc_id: doc,
      page: p,
      heading_hit: false,
      matches: n.map((i) => ({ n: i, snippet: `${doc}${p}.${i}` })),
      match_count: n.length,
    });
    // server ranking: a:211 (3), b:9, a:18 (2), a:195
    const rows = documentResultRows(
      [
        page('a', 211, [0, 1, 2]),
        page('b', 9, [0]),
        page('a', 18, [0, 1]),
        page('a', 195, [0]),
      ],
      false,
    );
    const show = (order: number[]) =>
      order.map((i) => `${rows[i].docId}${rows[i].page}.${rows[i].n}`);
    expect(show(orderResultRows(rows, 'page'))).toEqual([
      'a18.0',
      'a18.1',
      'a195.0',
      'a211.0',
      'a211.1',
      'a211.2',
      'b9.0',
    ]);
    expect(show(orderResultRows(rows, 'relevance'))).toEqual([
      'a211.0',
      'a211.1',
      'a211.2',
      'a18.0',
      'a18.1',
      'a195.0',
      'b9.0',
    ]);
  });

  it('page order puts a section-title occurrence at its place on the page', () => {
    const rows = documentResultRows([hit], false);
    const shuffled = [rows[2], rows[0], rows[1]];
    expect(
      orderResultRows(shuffled, 'page').map((i) => [
        shuffled[i].n,
        shuffled[i].star,
      ]),
    ).toEqual([
      [0, true],
      [1, false],
      [2, false],
    ]);
  });

  it('passes the chosen occurrence to the viewer', () => {
    const url = documentViewerUrl({ id: 'd1', v: 1, kind: 'pdf' }, 55, {
      query: 'bayersink',
      occurrence: 2,
    });
    expect(new URLSearchParams(new URL(url).hash.slice(1)).get('dhn')).toBe(
      '2',
    );
  });
});

describe('Documents links', () => {
  const doc = {
    id: '0a965d44ce3f',
    v: 7,
    kind: 'pdf',
    title: 'RZ/G2L Hardware',
    file: 'rzg2l.pdf',
    src: 'C:\\docs\\rzg2l.pdf',
  };

  it('opens the bridged PDF.js viewer at the page with highlight, theme and host origin', () => {
    const url = new URL(
      documentViewerUrl(doc, 1273, {
        query: 'Bit Rate',
        theme: 'dark',
        hostOrigin: 'http://localhost:3000',
      }),
    );
    expect(url.origin).toBe(new URL(DOCUMENTS_API_URL).origin);
    expect(url.pathname).toBe('/pdfjs/web/viewer.html');
    expect(url.searchParams.get('file')).toBe('/files/0a965d44ce3f.pdf?v=7');
    const hash = new URLSearchParams(url.hash.slice(1));
    expect(Object.fromEntries(hash)).toEqual({
      page: '1273',
      pagemode: 'none',
      dhq: 'Bit Rate',
      dht: 'dark',
      dho: 'http://localhost:3000',
    });
  });

  it('shows plain-text documents directly', () => {
    expect(documentViewerUrl({ ...doc, kind: 'txt' }, 1)).toBe(
      `${DOCUMENTS_API_URL}/files/0a965d44ce3f.txt?v=7`,
    );
  });

  it('builds a website link and a citation that survive copy/paste', () => {
    const link = documentShareLink(
      'http://localhost:3000',
      doc,
      1273,
      'Bit Rate',
    );
    expect(link).toBe(
      'http://localhost:3000/?view=Documents&doc=0a965d44ce3f&page=1273&q=Bit+Rate',
    );
    expect(
      documentCitation(
        doc,
        1273,
        '22. SCIFA › 22.2.8 Bit Rate Register (BRR)',
        link,
      ),
    ).toBe(
      [
        'RZ/G2L Hardware',
        'rzg2l.pdf — p. 1273 — 22. SCIFA › 22.2.8 Bit Rate Register (BRR)',
        'C:\\docs\\rzg2l.pdf',
        link,
      ].join('\n'),
    );
  });
});
