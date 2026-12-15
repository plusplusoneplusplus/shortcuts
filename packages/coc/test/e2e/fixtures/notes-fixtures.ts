/**
 * Provides an in-memory notes store and a Playwright `page.route` layer that
 * serves the notes read/write endpoints from mocked data — no real note files
 * on disk. This is the mock-data tier: it mirrors the request/response shapes of
 * FileService (packages/coc/src/server/rpc/file-service.ts, notes root) and
 * the notes image routes.
 *
 * Create a FRESH store per test (see `createNotesStore`) so specs stay
 * parallel-safe — never share a module-global mutable store.
 *
 * Routing strategy: the mock serves FileService calls on a NOTES root (tree,
 * read, save, create, rename, delete, order, search; recorded under the old
 * REST route keys) and the image POST/GET routes from mocked data, and serves hermetic defaults for the
 * auxiliary GETs the Notes page fires on load (roots, git status, comments).
 * Every other `/notes/**` request is passed through to the real server via
 * `route.continue()`.
 */

import type { Page } from '@playwright/test';

// ── Contract shapes (mirror coc-shared contracts/notes.ts) ───────────────────

export type NoteNodeType = 'notebook' | 'section' | 'page';

export interface NoteTreeNode {
    name: string;
    path: string;
    type: NoteNodeType;
    children?: NoteTreeNode[];
    lastModifiedAt?: string;
}

export interface NoteSearchMatch {
    line: number;
    text: string;
}

export interface NoteSearchResult {
    path: string;
    matches: NoteSearchMatch[];
}

/** Which documented notes route a recorded request hit. */
export type NotesRouteKey =
    | 'tree'
    | 'content-get'
    | 'content-put'
    | 'page-post'
    | 'path-patch'
    | 'path-delete'
    | 'order-put'
    | 'search'
    | 'image-post'
    | 'image-get';

/** A single intercepted documented request, captured for assertions. */
export interface RecordedNotesRequest {
    key: NotesRouteKey;
    method: string;
    url: string;
    query: Record<string, string>;
    /** Parsed JSON body for POST/PUT/PATCH; `null` for GET/DELETE. */
    body: unknown;
}

/** An injected fault served instead of the normal response for one route. */
export interface NotesFault {
    status: number;
    /** JSON body to return. Omit for an empty object. */
    body?: unknown;
    /** When true, the fault is cleared after it is served once. */
    once?: boolean;
}

export interface NotesStoreSeed {
    /** Initial tree returned by GET notes/tree. */
    tree: NoteTreeNode[];
    /** Map of note path -> markdown for GET notes/content. Missing paths 404. */
    content?: Record<string, string>;
    /** Absolute notes root path echoed in tree/content responses. */
    notesRoot?: string;
    /** System folder names (protected in the sidebar). Defaults to []. */
    systemFolders?: string[];
    /** Hits returned by GET notes/search. Defaults to []. */
    searchResults?: NoteSearchResult[];
    /** Base mtime for content responses; increments on each save. */
    mtime?: number;
    /**
     * Bytes served by the mocked image GET route for any attachment path.
     * Defaults to a tiny (invalid) placeholder PDF that forces the pdf.js
     * renderer to fall back to the native iframe. Pass a real PDF buffer (see
     * fixtures/pdf-fixtures.ts) to exercise the pdf.js text-layer path instead.
     */
    pdfBytes?: Buffer;
}

const DEFAULT_MTIME = 1_700_000_000_000;
const DEFAULT_NOTES_ROOT = '/mock/notes';

/** Deterministic attachment path returned by the mocked image upload (POST). */
export const MOCK_UPLOADED_PDF_PATH = '.attachments/uploaded.pdf';

/** A tiny, deliberately unparseable PDF served by the mocked image GET route. */
const MOCK_PDF_BYTES = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    'utf-8',
);

// ── Tree helpers ─────────────────────────────────────────────────────────────

function cloneTree(nodes: NoteTreeNode[]): NoteTreeNode[] {
    return nodes.map((n) => ({
        ...n,
        children: n.children ? cloneTree(n.children) : undefined,
    }));
}

/** Forward-slash dirname (`''` when the path has no parent). */
function parentOf(notePath: string): string {
    const idx = notePath.lastIndexOf('/');
    return idx === -1 ? '' : notePath.slice(0, idx);
}

function baseNameOf(notePath: string): string {
    const idx = notePath.lastIndexOf('/');
    return idx === -1 ? notePath : notePath.slice(idx + 1);
}

function findNode(nodes: NoteTreeNode[], notePath: string): NoteTreeNode | null {
    for (const node of nodes) {
        if (node.path === notePath) return node;
        if (node.children) {
            const found = findNode(node.children, notePath);
            if (found) return found;
        }
    }
    return null;
}

function removeFromTree(nodes: NoteTreeNode[], notePath: string): NoteTreeNode[] {
    return nodes
        .filter((n) => n.path !== notePath)
        .map((n) => (n.children ? { ...n, children: removeFromTree(n.children, notePath) } : n));
}

/** Rewrite a node's path (and its descendants') from one prefix to another. */
function reprefixPaths(node: NoteTreeNode, oldPrefix: string, newPrefix: string): void {
    node.path = newPrefix + node.path.slice(oldPrefix.length);
    if (node.children) {
        for (const child of node.children) reprefixPaths(child, oldPrefix, newPrefix);
    }
}

// ── The in-memory store ──────────────────────────────────────────────────────

export class NotesStore {
    tree: NoteTreeNode[];
    content: Map<string, string>;
    notesRoot: string;
    systemFolders: string[];
    searchResults: NoteSearchResult[];
    mtime: number;
    pdfBytes: Buffer;

    /** Every intercepted documented request, in arrival order. */
    readonly requests: RecordedNotesRequest[] = [];

    private readonly faults = new Map<NotesRouteKey, NotesFault>();
    private readonly delays = new Map<NotesRouteKey, number>();

    constructor(seed: NotesStoreSeed) {
        this.tree = cloneTree(seed.tree);
        this.content = new Map(Object.entries(seed.content ?? {}));
        this.notesRoot = seed.notesRoot ?? DEFAULT_NOTES_ROOT;
        this.systemFolders = seed.systemFolders ?? [];
        this.searchResults = seed.searchResults ?? [];
        this.mtime = seed.mtime ?? DEFAULT_MTIME;
        this.pdfBytes = seed.pdfBytes ?? MOCK_PDF_BYTES;
    }

    // ── Fault / delay injection (for error and loading-state coverage) ───────

    /** Serve `fault` for the next matching request(s) on `key`. */
    failRoute(key: NotesRouteKey, fault: NotesFault): void {
        this.faults.set(key, fault);
    }

    clearFault(key: NotesRouteKey): void {
        this.faults.delete(key);
    }

    /** Delay the response for `key` by `ms` (for loading-state coverage). */
    delayRoute(key: NotesRouteKey, ms: number): void {
        this.delays.set(key, ms);
    }

    clearDelay(key: NotesRouteKey): void {
        this.delays.delete(key);
    }

    /** Internal: read (and consume, when `once`) the fault for a route. */
    takeFault(key: NotesRouteKey): NotesFault | undefined {
        const fault = this.faults.get(key);
        if (fault?.once) this.faults.delete(key);
        return fault;
    }

    /** Internal: current artificial delay (ms) for a route. */
    getDelay(key: NotesRouteKey): number {
        return this.delays.get(key) ?? 0;
    }

    // ── Request query helpers ────────────────────────────────────────────────

    requestsFor(key: NotesRouteKey): RecordedNotesRequest[] {
        return this.requests.filter((r) => r.key === key);
    }

    lastRequest(key: NotesRouteKey): RecordedNotesRequest | undefined {
        const matching = this.requestsFor(key);
        return matching[matching.length - 1];
    }

    // ── Tree mutations (mirror what the write handlers do on disk) ───────────

    insertNode(parentPath: string, node: NoteTreeNode): void {
        if (parentPath === '') {
            this.tree.push(node);
            return;
        }
        const parent = findNode(this.tree, parentPath);
        if (parent) {
            parent.children = parent.children ?? [];
            parent.children.push(node);
        } else {
            this.tree.push(node);
        }
    }

    removeNode(notePath: string): void {
        this.tree = removeFromTree(this.tree, notePath);
    }

    renameNode(oldPath: string, newPath: string): void {
        const node = findNode(this.tree, oldPath);
        if (!node) return;
        reprefixPaths(node, oldPath, newPath);
        node.name = baseNameOf(newPath);
        // Move content for the renamed page (and any descendant pages).
        for (const [key, value] of [...this.content.entries()]) {
            if (key === oldPath || key.startsWith(oldPath + '/')) {
                this.content.delete(key);
                this.content.set(newPath + key.slice(oldPath.length), value);
            }
        }
    }
}

/** Create a fresh per-test notes store from a plain seed object. */
export function createNotesStore(seed: NotesStoreSeed): NotesStore {
    return new NotesStore(seed);
}

// ── The Playwright route layer ───────────────────────────────────────────────

/**
 * Install the mocked notes API on `page`. Serves notes FileService calls and
 * attachment bytes from `store`, serves hermetic defaults for the auxiliary GETs the
 * Notes page fires (roots, git status, comments), and passes everything else on
 * `/notes/**` through to the real server.
 */
export async function mockNotesApi(page: Page, store: NotesStore): Promise<void> {
    await mockNotesFileService(page, store);
    await mockNotesRaw(page, store);
    await page.route('**/api/workspaces/*/notes/**', async (route) => {
        const request = route.request();
        const method = request.method();
        const parsed = new URL(request.url());
        const notesIdx = parsed.pathname.indexOf('/notes');
        const suffix = parsed.pathname.slice(notesIdx + '/notes'.length); // '/tree', '/content', ...
        const respondJson = (status: number, body: unknown) =>
            route.fulfill({
                status,
                contentType: 'application/json',
                body: JSON.stringify(body),
            });

        return handleAuxiliary(route, method, suffix, respondJson);
    });
}

/**
 * Attachment bytes: `GET /api/raw?root=notes&...` serves the store's PDF bytes
 * for any requested path so the embed resolves without a real file on disk
 * (a tiny placeholder by default, which drives the iframe fallback; a real PDF
 * drives pdf.js). Other roots go to the real server.
 */
async function mockNotesRaw(page: Page, store: NotesStore): Promise<void> {
    await page.route('**/api/raw?*', async (route) => {
        const request = route.request();
        const parsed = new URL(request.url());
        if (request.method() !== 'GET' || parsed.searchParams.get('root') !== 'notes') return route.continue();
        const delay = store.getDelay('image-get');
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        store.requests.push({
            key: 'image-get', method: 'GET', url: request.url(),
            query: Object.fromEntries(parsed.searchParams.entries()), body: null,
        });
        const fault = store.takeFault('image-get');
        if (fault) {
            return route.fulfill({ status: fault.status, contentType: 'application/json', body: JSON.stringify(fault.body ?? {}) });
        }
        return route.fulfill({ status: 200, contentType: 'application/pdf', body: store.pdfBytes });
    });
}

// ── FileService (NOTES root) ─────────────────────────────────────────────────

/** Connect error code names for the HTTP statuses a fault names. */
const CONNECT_CODE: Record<number, string> = {
    400: 'invalid_argument', 403: 'permission_denied', 404: 'not_found', 409: 'aborted', 500: 'internal', 503: 'unavailable',
};

const FILE_METHOD_KEYS: Record<string, NotesRouteKey> = {
    ListFiles: 'tree', GetFile: 'content-get', CreateFile: 'page-post', DeleteFile: 'path-delete', SearchFiles: 'search',
};

interface FileRequest {
    path?: string;
    isDir?: boolean;
    content?: string;
    binary?: boolean;
    baseRevision?: string;
    file?: { path?: string; order?: string[] };
    updateMask?: string | { paths?: string[] };
    query?: string;
}

/** The `data:` MIME type of an uploaded attachment, from the name the client sent. */
function attachmentMime(path: string): string {
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
    if (ext === 'pdf') return 'application/pdf';
    return `image/${ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext}`;
}

function maskOf(req: FileRequest): string[] {
    const mask = req.updateMask;
    if (typeof mask === 'string') return mask.split(',').filter(Boolean);
    return mask?.paths ?? [];
}

/**
 * Serve FileService calls on a NOTES root from `store`. Each call is recorded
 * under the old REST route key with the old REST query/body shape, so specs
 * keep asserting `requestsFor('content-put')`, `query.path`, `body.content`...
 * A 409 fault on `content-put` answers ABORTED and the next GetFile of that
 * note returns the fault's `currentContent`/`currentMtime` (what the client
 * reads to show the conflict).
 */
async function mockNotesFileService(page: Page, store: NotesStore): Promise<void> {
    let conflict: { content: string; mtime: number } | null = null;
    await page.route('**/rpc/coc.v1.FileService/*', async (route) => {
        const request = route.request();
        const method = new URL(request.url()).pathname.split('/').pop() ?? '';
        let req: FileRequest & { root?: { kind?: string } } = {};
        try {
            req = request.postData() ? request.postDataJSON() : {};
        } catch {
            req = {};
        }
        if (req.root?.kind !== 'ROOT_KIND_NOTES') return route.continue();
        const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        const fail = (status: number, message: string) =>
            route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: CONNECT_CODE[status] ?? 'internal', message }) });

        const path = req.path ?? '';
        const mask = maskOf(req);
        // Note chat bindings live on the real server (they are chat state, not files).
        if ((req as { noteChats?: boolean }).noteChats === true || mask.includes('noteChat') || mask.includes('note_chat')) return route.continue();
        const key: NotesRouteKey | undefined = method === 'UpdateFile'
            ? (mask.includes('content') ? 'content-put' : mask.includes('path') ? 'path-patch' : 'order-put')
            : method === 'CreateFile' && req.binary ? 'image-post' : FILE_METHOD_KEYS[method];
        if (!key) return route.continue();

        // The old REST request this call replaces.
        const wsId = (req.root as { id?: string }).id ?? '';
        const restShape: Record<NotesRouteKey, { query: Record<string, string>; body: unknown }> = {
            'tree': { query: {}, body: null },
            'content-get': { query: { path }, body: null },
            'content-put': { query: {}, body: { path, content: req.content ?? '', ...(req.baseRevision ? { expectedMtime: Number(req.baseRevision) } : {}) } },
            'page-post': { query: {}, body: { path, type: req.isDir ? (path.includes('/') ? 'section' : 'notebook') : 'page' } },
            'path-patch': { query: {}, body: { oldPath: path, newPath: req.file?.path ?? '' } },
            'path-delete': { query: { path }, body: null },
            'order-put': { query: {}, body: { parentPath: path, order: req.file?.order ?? [] } },
            'search': { query: { q: req.query ?? '' }, body: null },
            'image-post': { query: {}, body: { data: `data:${attachmentMime(path)};base64,${req.content ?? ''}` } },
            'image-get': { query: {}, body: null },
        };

        const delay = store.getDelay(key);
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        // A text search is the second half of one notes search; record the search once.
        const textSearch = method === 'SearchFiles' && (req as { content?: unknown }).content === true;
        if (!textSearch) {
            store.requests.push({ key, method: request.method(), url: `/api/workspaces/${encodeURIComponent(wsId)}/notes`, ...restShape[key] });
        }

        const fault = textSearch ? undefined : store.takeFault(key);
        if (fault) {
            const body = (fault.body ?? {}) as { error?: string; currentContent?: string; currentMtime?: number };
            if (key === 'content-put' && fault.status === 409) {
                conflict = { content: body.currentContent ?? '', mtime: body.currentMtime ?? store.mtime };
            }
            return fail(fault.status, body.error ?? 'error');
        }

        const pageFile = (p: string, mtime = store.mtime) => ({ path: p, name: baseNameOf(p), revision: String(mtime) });
        switch (key) {
            case 'tree': {
                const files: unknown[] = [];
                const walk = (nodes: NoteTreeNode[]) => {
                    for (const n of nodes) {
                        const isDir = n.type !== 'page';
                        files.push({
                            path: n.path, name: n.name,
                            ...(isDir ? { isDir: true } : {}),
                            ...(isDir && store.systemFolders.includes(n.path) ? { system: true } : {}),
                            ...(n.lastModifiedAt ? { updatedAt: n.lastModifiedAt } : {}),
                        });
                        if (isDir) walk(n.children ?? []);
                    }
                };
                walk(store.tree);
                return json({ files, rootPath: store.notesRoot });
            }
            case 'content-get': {
                if (!path) return fail(400, 'path is required');
                if (conflict) {
                    const now = conflict;
                    conflict = null;
                    return json({ file: pageFile(path, now.mtime), content: now.content, mimeType: 'text/markdown' });
                }
                if (!store.content.has(path)) return fail(404, 'File not found');
                return json({ file: pageFile(path), content: store.content.get(path), mimeType: 'text/markdown' });
            }
            case 'content-put':
                store.content.set(path, req.content ?? '');
                store.mtime += 1;
                return json({ file: pageFile(path) });
            case 'page-post': {
                const type: NoteNodeType = req.isDir ? (path.includes('/') ? 'section' : 'notebook') : 'page';
                const effectivePath = type === 'page' && !path.endsWith('.md') ? `${path}.md` : path;
                store.insertNode(parentOf(effectivePath), {
                    name: baseNameOf(effectivePath), path: effectivePath, type, ...(type === 'page' ? {} : { children: [] }),
                });
                if (type === 'page') store.content.set(effectivePath, '');
                return json({ file: { ...pageFile(effectivePath), ...(req.isDir ? { isDir: true, revision: '' } : {}) } });
            }
            case 'path-patch': {
                const newPath = req.file?.path ?? '';
                const isFile = store.content.has(path) || path.endsWith('.md');
                const effectiveNew = isFile && !newPath.endsWith('.md') ? `${newPath}.md` : newPath;
                store.renameNode(path, effectiveNew);
                return json({ file: { path: effectiveNew, name: baseNameOf(effectiveNew) } });
            }
            case 'path-delete':
                store.removeNode(path);
                store.content.delete(path);
                return json({});
            case 'order-put':
                return json({ file: { path, name: baseNameOf(path), isDir: true, order: req.file?.order ?? [] } });
            case 'image-post':
                // Deterministic path so specs can assert the inserted node's URL.
                return json({ file: { path: MOCK_UPLOADED_PDF_PATH, name: baseNameOf(MOCK_UPLOADED_PDF_PATH) } });
            case 'search': {
                const results = store.searchResults.flatMap(r => r.matches
                    .filter(m => (textSearch ? m.line > 0 : m.line === 0))
                    .map(m => ({ path: r.path, line: m.line, text: m.text })));
                return json({ results });
            }
            default:
                return route.continue();
        }
    });
}

/**
 * Serve hermetic defaults for the auxiliary notes GETs the page fires on load,
 * so the mock does not depend on the real server's (empty) notes directory.
 * Anything else falls through to the real server.
 */
function handleAuxiliary(
    route: import('@playwright/test').Route,
    method: string,
    suffix: string,
    respondJson: (status: number, body: unknown) => Promise<void>,
): Promise<void> {
    if (method === 'GET' && suffix === '/roots') {
        return respondJson(200, {
            roots: [{ rootId: 'default', label: 'Notes', isDefault: true }],
            maxAdditionalRoots: 5,
        });
    }
    if (method === 'GET' && suffix === '/git/status') {
        return respondJson(200, {
            initialized: false,
            branch: '',
            clean: true,
            staged: [],
            unstaged: [],
            untracked: [],
            totalChanges: 0,
        });
    }
    if (method === 'GET' && suffix === '/comments') {
        return respondJson(200, { threads: {} });
    }
    return route.continue();
}
