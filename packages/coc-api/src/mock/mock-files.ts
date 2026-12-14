import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { FileSchema, FileService, RootKind, type File, type Root } from '../gen/coc/v1/file_pb';
import { codePointRange } from '../search';
import { fuzzy, type MockRepo } from './mock-repo';

/** One root's files in the mock: text (or base64 for binary paths) by path, plus empty folders and metadata. */
interface MockRoot {
    files: Record<string, string>;
    dirs: Set<string>;
    meta: Map<string, { revision: number; updatedAt: Date; pinned?: boolean }>;
    order: Map<string, string[]>;
}

const BINARY = /\.(png|jpe?g|gif|webp|pdf)$/i;

/** Every match of `query` in the raw line, as code-point ranges of that same text. */
function matchesIn(text: string, query: string, caseSensitive: boolean) {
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
): ServiceImpl<typeof FileService> {
    const roots = new Map<string, MockRoot>();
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
            if (root.name) {throw new ConnectError(`notes root ${root.name} not found`, Code.NotFound);}
            made = fresh(notes[root.id] ?? (notes[root.id] = {}));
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

    return {
        listFiles(req) {
            const r = rootOf(req.root);
            const dir = clean(req.path);
            if (dir && !isDir(r, dir)) {throw new ConnectError(`folder ${dir} not found`, Code.NotFound);}
            // A repo's recursive listing is its files only, like the real server's file index.
            if (req.recursive && req.root?.kind === RootKind.REPO) {return { files: children(r, dir, true).filter(f => !f.isDir) };}
            return { files: children(r, dir, req.recursive) };
        },
        getFile(req) {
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
    };
}
