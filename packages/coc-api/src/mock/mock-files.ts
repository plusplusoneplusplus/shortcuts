import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { FileSchema, FileService, FileView, PreviewKind, RootInfoSchema, RootKind, RootSchema, type File, type FilePreviewSchema, type Root } from '../gen/coc/v1/file_pb';
import { codePointRange } from '../search';
import { mockServerFs } from './mock-server-fs';
import { fuzzy, type MockRepo } from './mock-repo';
import { mockProjectSearch, type MockProjectMember } from './mock-project-search';

/** One root's files in the mock: text (or base64 for binary paths) by path, plus empty folders and metadata. */
interface MockRoot {
    files: Record<string, string>;
    dirs: Set<string>;
    meta: Map<string, { revision: number; updatedAt: Date; pinned?: boolean }>;
    order: Map<string, string[]>;
}

export const BINARY = /\.(png|jpe?g|gif|webp|pdf)$/i;

/** Every match of `query` in the raw line, as code-point ranges of that same text. */
export function matchesIn(text: string, query: string, caseSensitive: boolean) {
    const hay = caseSensitive ? text : text.toLowerCase();
    const needle = caseSensitive ? query : query.toLowerCase();
    const ranges = [];
    for (let i = hay.indexOf(needle); needle && i >= 0; i = hay.indexOf(needle, i + needle.length)) {
        ranges.push(codePointRange(text, i, i + needle.length));
    }
    return ranges;
}

export function defaultMockNotes(): Record<string, Record<string, string>> {
    return {
        'repo-shortcuts': {
            'Plans/Launch.md': '# Launch\n\n- Ship the API\n- Ship the app\n',
            'Plans/Ideas.md': '# Ideas\n\nOne event stream for everything.\n',
            'Journal/2026-12-14.md': '# Monday\n\nMoved files onto FileService.\n',
        },
        'proj-coc': {
            'Roadmap.md': '# Roadmap\n\nFiles, then the dashboard.\n',
        },
    };
}

export function defaultMockProjectFiles(): Record<string, Record<string, string>> {
    return {
        'proj-coc': {
            'brief.md': '# Brief\n\nWhat the project is for.\n',
            'data/metrics.csv': 'day,chats\nmon,12\ntue,18\n',
        },
    };
}

const clean = (p: string) => p.replace(/^\/+|\/+$/g, '');
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export function createMockFileService(
    repos: Record<string, MockRepo>,
    notes: Record<string, Record<string, string>> = defaultMockNotes(),
    projectFiles: Record<string, Record<string, string>> = defaultMockProjectFiles(),
    projectMembers: (projectId: string) => MockProjectMember[] | undefined = () => undefined,
): ServiceImpl<typeof FileService> {
    const roots = new Map<string, MockRoot>();
    /** Folders added as notes roots, by repo id. */
    const addedNotesRoots = new Map<string, string[]>();
    const MAX_ADDED_ROOTS = 10;
    const notesRootInfo = (id: string, name: string) => create(RootInfoSchema, {
        root: create(RootSchema, { kind: RootKind.NOTES, id, name }),
        label: name || 'Notes',
        isDefault: !name,
    });
    const notesOnly = (kind: RootKind, id: string) => {
        if (kind !== RootKind.NOTES) {throw new ConnectError('only notes roots are named', Code.InvalidArgument);}
        if (!id) {throw new ConnectError('id is required', Code.InvalidArgument);}
        if (!repos[id]) {throw new ConnectError(`repo ${id} not found`, Code.NotFound);}
        return addedNotesRoots.get(id) ?? [];
    };
    /** Note and section chat bindings by notes root id, then path. */
    const noteChats = new Map<string, Map<string, { chatId: string; createdAt: Date }>>();
    const noteChatsOf = (root: Root | undefined) => {
        if (root?.kind !== RootKind.NOTES) {throw new ConnectError('note chats are on notes roots', Code.InvalidArgument);}
        if (!root.id) {throw new ConnectError('root.id is required', Code.InvalidArgument);}
        let map = noteChats.get(root.id);
        if (!map) { map = new Map(); noteChats.set(root.id, map); }
        return map;
    };
    const noteChatFile = (path: string, bound?: { chatId: string; createdAt: Date }) => create(FileSchema, {
        path, name: path.slice(path.lastIndexOf('/') + 1),
        ...(bound ? { noteChat: { chatId: bound.chatId, createdAt: timestampFromDate(bound.createdAt) } } : {}),
    });
    const fresh = (files: Record<string, string>): MockRoot => ({ files, dirs: new Set(), meta: new Map(), order: new Map() });

    const rootOf = (root: Root | undefined): MockRoot => {
        if (!root?.id) {throw new ConnectError('root.id is required', Code.InvalidArgument);}
        const key = `${root.kind}:${root.id}:${root.name}`;
        const known = roots.get(key);
        if (known) {return known;}
        let made: MockRoot | undefined;
        if (root.kind === RootKind.REPO) {
            const repo = repos[root.id];
            if (!repo) {throw new ConnectError(`repo ${root.id} not found`, Code.NotFound);}
            made = fresh(repo.files);
        } else if (root.kind === RootKind.NOTES) {
            if (root.name && !(addedNotesRoots.get(root.id) ?? []).includes(root.name)) {
                throw new ConnectError(`notes root ${root.name} not found`, Code.NotFound);
            }
            made = root.name ? fresh({}) : fresh(notes[root.id] ?? (notes[root.id] = {}));
        } else if (root.kind === RootKind.PROJECT_FILES) {
            made = fresh(projectFiles[root.id] ?? (projectFiles[root.id] = {}));
        } else {
            throw new ConnectError('root.kind is required', Code.InvalidArgument);
        }
        roots.set(key, made);
        return made;
    };

    const metaOf = (r: MockRoot, path: string) => {
        let m = r.meta.get(path);
        if (!m) { m = { revision: 1, updatedAt: new Date(Date.UTC(2026, 11, 14, 9)) }; r.meta.set(path, m); }
        return m;
    };
    const isDir = (r: MockRoot, path: string) => path === '' || r.dirs.has(path) || Object.keys(r.files).some(p => p.startsWith(`${path}/`));
    const fileOf = (r: MockRoot, path: string): File => {
        const dir = isDir(r, path);
        const m = metaOf(r, path);
        return create(FileSchema, {
            path, name: nameOf(path), isDir: dir, size: BigInt(dir ? 0 : r.files[path]?.length ?? 0),
            revision: dir ? '' : String(m.revision), updatedAt: timestampFromDate(m.updatedAt), pinned: m.pinned ?? false, order: r.order.get(path) ?? [],
        });
    };
    const exists = (r: MockRoot, path: string) => path in r.files || isDir(r, path);
    const touch = (r: MockRoot, path: string) => { const m = metaOf(r, path); m.revision++; m.updatedAt = new Date(); };

    /** One folder's entries, folders first (or the folder's explicit order); recursive lists depth first. */
    const children = (r: MockRoot, dir: string, recursive: boolean): File[] => {
        const prefix = dir ? `${dir}/` : '';
        const names = new Set<string>();
        for (const p of [...Object.keys(r.files), ...r.dirs]) {
            if (p.startsWith(prefix) && p !== dir) {names.add(p.slice(prefix.length).split('/')[0]);}
        }
        const order = r.order.get(dir) ?? [];
        const rank = (name: string) => { const i = order.indexOf(name); return i < 0 ? order.length : i; };
        const sorted = [...names].map(n => fileOf(r, prefix + n))
            .sort((a, b) => rank(a.name) - rank(b.name) || Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
        return recursive ? sorted.flatMap(f => f.isDir ? [f, ...children(r, f.path, true)] : [f]) : sorted;
    };

    function previewFile(req: { repoId: string; path: string; lines?: number }): MessageInitShape<typeof FilePreviewSchema> {
            const repo = repos[req.repoId];
            if (!repo) {throw new ConnectError(`repo ${req.repoId} not found`, Code.NotFound);}
            const path = clean(req.path);
            if (!path) {throw new ConnectError('path is required', Code.InvalidArgument);}
            if (path.split('/').includes('..') || req.path.startsWith('/')) {throw new ConnectError('Access denied: path is outside workspace', Code.PermissionDenied);}
            const name = nameOf(path);
            const text = repo.files[path];
            if (text === undefined) {
                const children = new Map<string, boolean>();
                for (const p of Object.keys(repo.files).filter(p => p.startsWith(`${path}/`))) {
                    const rest = p.slice(path.length + 1);
                    const child = rest.split('/')[0];
                    children.set(child, (children.get(child) ?? false) || rest.includes('/'));
                }
                if (children.size === 0) {throw new ConnectError('File not found', Code.NotFound);}
                const entries = [...children].map(([n, isDir]) => ({ name: n, isDir }))
                    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
                return { kind: PreviewKind.DIRECTORY, path, resolvedRepoId: req.repoId, name, entries: entries.slice(0, 30), totalEntries: entries.length, truncated: entries.length > 30 };
            }
            if (BINARY.test(path)) {throw new ConnectError('Binary files are not supported', Code.InvalidArgument);}
            const all = text.split('\n');
            if (all.at(-1) === '') {all.pop();}
            const max = Math.min(req.lines ?? 20, 500);
            return {
                kind: PreviewKind.FILE, path, resolvedRepoId: req.repoId, name, size: BigInt(text.length),
                lines: max === 0 ? all : all.slice(0, max), totalLines: all.length, truncated: max > 0 && all.length > max,
                language: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '',
                mtimeMs: 0, ...(max === 0 ? { content: text } : {}),
            };
        }
    function resolveFile(req: { repoId: string; path: string; html: boolean; identity: boolean }): MessageInitShape<typeof FilePreviewSchema> {
            const repo = repos[req.repoId];
            if (!repo) {throw new ConnectError(`repo ${req.repoId} not found`, Code.NotFound);}
            const path = clean(req.path);
            if (!path) {throw new ConnectError('path is required', Code.InvalidArgument);}
            if (req.identity) {
                if (path.split('/').includes('..') || req.path.startsWith('/')) {throw new ConnectError('Cannot confirm file identity. Retry opening the file.', Code.InvalidArgument);}
                const spelled = Object.keys(repo.files).find(p => p.toLowerCase() === path.toLowerCase());
                if (!spelled) {throw new ConnectError('Cannot confirm file identity. Retry opening the file.', Code.InvalidArgument);}
                return { path: spelled };
            }
            if (path.split('/').includes('..') || req.path.startsWith('/')) {throw new ConnectError('Access denied: path is outside workspace', Code.PermissionDenied);}
            if (req.html && !/\.html?$/i.test(path)) {throw new ConnectError('Unsupported HTML type', Code.InvalidArgument);}
            const text = repo.files[path];
            const isDir = text === undefined && Object.keys(repo.files).some(p => p.startsWith(`${path}/`));
            if (text === undefined && !isDir) {throw new ConnectError('File not found', Code.NotFound);}
            if (req.html && isDir) {throw new ConnectError('Unsupported HTML type', Code.InvalidArgument);}
            return { kind: isDir ? PreviewKind.DIRECTORY : PreviewKind.FILE, path, resolvedRepoId: req.repoId, name: nameOf(path), size: BigInt(text?.length ?? 0) };
        }

    return {
        listFiles(req) {
            if (req.root?.kind === RootKind.SERVER) {return mockServerFs.list(req.path, req.showHidden);}
            if (req.noteChats) {return { files: [...noteChatsOf(req.root)].map(([path, bound]) => noteChatFile(path, bound)) };}
            const r = rootOf(req.root);
            const dir = clean(req.path);
            if (dir && !isDir(r, dir)) {throw new ConnectError(`folder ${dir} not found`, Code.NotFound);}
            // A repo's recursive listing is its files only, like the real server's file index.
            if (req.recursive && req.root?.kind === RootKind.REPO) {return { files: children(r, dir, true).filter(f => !f.isDir) };}
            return { files: children(r, dir, req.recursive) };
        },
        getFile(req) {
            if (req.view !== FileView.UNSPECIFIED) {
                if (req.root?.kind !== RootKind.REPO) {throw new ConnectError('file views take a repo root', Code.InvalidArgument);}
                const at = { repoId: req.root.id, path: req.path };
                return {
                    preview: req.view === FileView.PREVIEW ? previewFile({ ...at, lines: req.lines })
                        : resolveFile({ ...at, html: req.view === FileView.HTML, identity: req.view === FileView.IDENTITY }),
                };
            }
            if (req.root?.kind === RootKind.SERVER) {return mockServerFs.get(req.path);}
            const r = rootOf(req.root);
            const path = clean(req.path);
            const content = r.files[path];
            if (content === undefined) {
                throw new ConnectError(isDir(r, path) ? `${path} is a folder` : `file ${path} not found`, isDir(r, path) ? Code.InvalidArgument : Code.NotFound);
            }
            const binary = BINARY.test(path);
            return { file: fileOf(r, path), content, binary, mimeType: binary ? 'image/png' : path.endsWith('.md') ? 'text/markdown' : 'text/plain' };
        },
        createFile(req) {
            const r = rootOf(req.root);
            const path = clean(req.path);
            if (!path) {throw new ConnectError('path is required', Code.InvalidArgument);}
            if (req.binary && req.root?.kind === RootKind.NOTES) {
                // An attachment: stored under a fresh name in the root's attachment folder.
                const ext = path.includes('.') ? path.slice(path.lastIndexOf('.')) : '';
                const stored = `.attachments/${Math.random().toString(36).slice(2, 10)}${ext}`;
                r.files[stored] = req.content;
                touch(r, stored);
                return { file: fileOf(r, stored) };
            }
            if (exists(r, path)) {throw new ConnectError(`${path} already exists`, Code.AlreadyExists);}
            if (req.isDir) {
                if (req.root?.kind === RootKind.REPO) {throw new ConnectError('folders can\'t be created in a repo root', Code.InvalidArgument);}
                r.dirs.add(path);
            } else {
                r.files[path] = req.content;
                touch(r, path);
            }
            return { file: fileOf(r, path) };
        },
        updateFile(req) {
            if (req.updateMask?.paths.includes('note_chat')) {
                if (req.updateMask.paths.length > 1) {throw new ConnectError('note_chat is updated on its own', Code.InvalidArgument);}
                const map = noteChatsOf(req.root);
                const segments = req.path.replace(/\\/g, '/').split('/').filter(Boolean);
                if (req.path.startsWith('/') || segments.length === 0 || segments.some(s => s === '.' || s === '..')) {
                    throw new ConnectError('path must be a relative note or folder path', Code.InvalidArgument);
                }
                const path = segments.join('/');
                const chatId = req.file?.noteChat?.chatId.trim() ?? '';
                if (!chatId) { map.delete(path); return { file: noteChatFile(path) }; }
                const bound = { chatId, createdAt: new Date() };
                map.set(path, bound);
                return { file: noteChatFile(path, bound) };
            }
            const r = rootOf(req.root);
            let path = clean(req.path);
            if (!exists(r, path)) {throw new ConnectError(`${path} not found`, Code.NotFound);}
            const mask = req.updateMask?.paths ?? [];
            if (mask.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            for (const field of mask) {
                if (field === 'content') {
                    if (isDir(r, path)) {throw new ConnectError(`${path} is a folder`, Code.InvalidArgument);}
                    if (req.baseRevision && req.baseRevision !== String(metaOf(r, path).revision)) {
                        throw new ConnectError(`${path} changed since revision ${req.baseRevision}`, Code.Aborted);
                    }
                    r.files[path] = req.content;
                    touch(r, path);
                } else if (field === 'path') {
                    const to = clean(req.file?.path ?? '');
                    if (!to) {throw new ConnectError('file.path is required', Code.InvalidArgument);}
                    if (exists(r, to)) {throw new ConnectError(`${to} already exists`, Code.AlreadyExists);}
                    for (const p of Object.keys(r.files).filter(p => p === path || p.startsWith(`${path}/`))) {
                        r.files[to + p.slice(path.length)] = r.files[p];
                        delete r.files[p];
                    }
                    for (const d of [...r.dirs].filter(d => d === path || d.startsWith(`${path}/`))) {
                        r.dirs.delete(d);
                        r.dirs.add(to + d.slice(path.length));
                    }
                    const m = r.meta.get(path);
                    if (m) { r.meta.delete(path); r.meta.set(to, m); }
                    path = to;
                } else if (field === 'pinned') {
                    if (req.root?.kind !== RootKind.PROJECT_FILES) {throw new ConnectError('only project files can be pinned', Code.InvalidArgument);}
                    metaOf(r, path).pinned = req.file?.pinned ?? false;
                } else if (field === 'order') {
                    if (req.root?.kind !== RootKind.NOTES || !isDir(r, path)) {throw new ConnectError('order is for notes folders', Code.InvalidArgument);}
                    r.order.set(path, [...(req.file?.order ?? [])]);
                } else {
                    throw new ConnectError(`can't update ${field}`, Code.InvalidArgument);
                }
            }
            return { file: fileOf(r, path) };
        },
        deleteFile(req) {
            const r = rootOf(req.root);
            const path = clean(req.path);
            if (!path) {throw new ConnectError('path is required', Code.InvalidArgument);}
            if (!exists(r, path)) {throw new ConnectError(`${path} not found`, Code.NotFound);}
            for (const p of Object.keys(r.files).filter(p => p === path || p.startsWith(`${path}/`))) {delete r.files[p];}
            for (const d of [...r.dirs].filter(d => d === path || d.startsWith(`${path}/`))) {r.dirs.delete(d);}
            r.meta.delete(path);
            return {};
        },
        searchFiles(req) {
            if (req.root?.kind === RootKind.PROJECT) {return mockProjectSearch(req, projectMembers(req.root.id), repos);}
            const r = rootOf(req.root);
            if (!req.query) {throw new ConnectError('query is required', Code.InvalidArgument);}
            const under = clean(req.path);
            const entries = Object.entries(r.files).filter(([p]) => !under || p.startsWith(`${under}/`));
            if (!req.content) {
                const limit = Math.min(req.limit > 0 ? req.limit : 50, 500);
                const results = entries.flatMap(([path]) => {
                    const highlights = fuzzy(path, req.query);
                    return highlights ? [{ path, line: 0, text: nameOf(path), highlights }] : [];
                }).sort((a, b) => a.highlights.length - b.highlights.length || a.path.length - b.path.length);
                return { results: results.slice(0, limit), truncated: results.length > limit };
            }
            if (req.root?.kind === RootKind.PROJECT_FILES) {throw new ConnectError('project files are searched by name', Code.InvalidArgument);}
            const limit = Math.min(req.limit > 0 ? req.limit : 200, 500);
            const results = entries.filter(([p]) => !BINARY.test(p)).flatMap(([path, content]) => content.split('\n').flatMap((text, i) => {
                const highlights = matchesIn(text, req.query, req.caseSensitive);
                return highlights.length > 0 ? [{ path, line: i + 1, text, highlights }] : [];
            }));
            return { results: results.slice(0, limit), truncated: results.length > limit };
        },
        listRoots(req) {
            const added = notesOnly(req.kind, req.id);
            return {
                roots: [notesRootInfo(req.id, ''), ...added.map(name => notesRootInfo(req.id, name))],
                maxAdditional: MAX_ADDED_ROOTS,
            };
        },
        createRoot(req) {
            const added = notesOnly(req.kind, req.id);
            const path = clean(req.path.replace(/\\/g, '/'));
            if (!path || path.split('/').includes('..')) {throw new ConnectError('path must be a folder inside the repo', Code.InvalidArgument);}
            if (added.includes(path)) {throw new ConnectError(`Root '${path}' is already configured.`, Code.AlreadyExists);}
            if (added.length >= MAX_ADDED_ROOTS) {throw new ConnectError(`Maximum of ${MAX_ADDED_ROOTS} additional roots allowed.`, Code.InvalidArgument);}
            addedNotesRoots.set(req.id, [...added, path]);
            return { root: notesRootInfo(req.id, path) };
        },
        replaceText(req) {
            if (req.root?.kind !== RootKind.REPO) {throw new ConnectError('text is replaced in repo roots', Code.InvalidArgument);}
            if (!req.query) {throw new ConnectError('Missing required field: query', Code.InvalidArgument);}
            const r = rootOf(req.root);
            let replacedMatches = 0;
            let replacedFiles = 0;
            const skipped: { path: string; reason: string; message: string }[] = [];
            for (const f of req.files) {
                if (!f.path || f.path.split('/').includes('..')) {throw new ConnectError('Invalid path: directory traversal not allowed', Code.InvalidArgument);}
                if (f.targets.length === 0) {throw new ConnectError(`File "${f.path}" needs at least one target`, Code.InvalidArgument);}
            }
            for (const f of req.files) {
                const text = r.files[f.path];
                if (text === undefined) { skipped.push({ path: f.path, reason: 'missing', message: 'The file no longer exists.' }); continue; }
                const lines = text.split('\n');
                if (f.targets.some(t => t.line < 1 || lines[t.line - 1] !== t.text)) {
                    skipped.push({ path: f.path, reason: 'stale', message: 'The file changed since the search.' });
                    continue;
                }
                // Right to left, so earlier columns on a line stay valid.
                for (const t of [...f.targets].sort((a, b) => b.line - a.line || b.startColumn - a.startColumn)) {
                    const line = lines[t.line - 1];
                    lines[t.line - 1] = line.slice(0, t.startColumn) + req.replacement + line.slice(t.endColumn);
                    replacedMatches++;
                }
                r.files[f.path] = lines.join('\n');
                touch(r, f.path);
                replacedFiles++;
            }
            return { replacedMatches, replacedFiles, skipped };
        },
        runCanvas() {
            throw new ConnectError('canvases run in an artifacts root', Code.InvalidArgument);
        },
        revealFile(req) {
            if (req.root?.kind !== RootKind.REPO) {throw new ConnectError('files are revealed from repo roots', Code.InvalidArgument);}
            const path = clean(req.path);
            if (!path) {throw new ConnectError('path is required', Code.InvalidArgument);}
            rootOf(req.root);
            if (path.split('/').includes('..')) {throw new ConnectError('Invalid path: directory traversal not allowed', Code.InvalidArgument);}
            return {};
        },
        deleteRoot(req) {
            const root = req.root;
            const name = clean(root?.name ?? '');
            if (root?.kind === RootKind.NOTES && !name) {throw new ConnectError('Cannot remove the default managed root.', Code.InvalidArgument);}
            const added = notesOnly(root?.kind ?? RootKind.UNSPECIFIED, root?.id ?? '');
            if (!added.includes(name)) {throw new ConnectError(`Root '${name}' is not configured.`, Code.NotFound);}
            addedNotesRoots.set(root!.id, added.filter(n => n !== name));
            for (const key of [...roots.keys()].filter(k => k === `${RootKind.NOTES}:${root!.id}:${name}`)) {roots.delete(key);}
            return {};
        },
    };
}
