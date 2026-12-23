/**
 * N-API boundary tests for project files, the My Work notes and the server's
 * own folders.
 *
 * `rust/core/tests/workspaces.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrappers, so the crossing
 * (error classes, `undefined` results, the local day) is checked as callers
 * see it, files on disk included.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as myWork from '../src/my-work';
import * as projectFiles from '../src/project-files';
import * as serverFolders from '../src/server-folders';
import { createRepoGroup, projectFilesRoot } from '../src/repo-groups';

/* eslint-disable @typescript-eslint/no-explicit-any */
const FIXTURE = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'workspaces');
const { drive } = createRequire(__filename)(path.join(FIXTURE, 'drive.cjs'));
const golden: { scenarios: any[] } = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'golden.json'), 'utf8'));

let root: string;

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'workspaces-')));
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
});

/** Project file ops go through a real project, whose folder links to the scenario's. */
async function filesApi(dir: string, op: any): Promise<unknown> {
    switch (op.op) {
        case 'resolve': return projectFiles.resolveProjectFilePath(dir, op.path);
        case 'read': return projectFiles.projectFileForRead(dir, op.path);
        case 'storage': return projectFiles.projectFilesStorage(dir);
        case 'contextSection': return projectFiles.projectFilesContextSection(dir, op.pinned);
    }
    const dataDir = path.join(root, '.coc');
    const file = path.join(dataDir, 'repos', 'group-g', 'group.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"name":"g","members":[]}');
    // The project's files folder is `dir` for this op.
    const files = projectFilesRoot(dataDir, 'group-g');
    if (fs.existsSync(dir)) fs.symlinkSync(dir, files, 'junction');
    try {
        const ops = projectFiles.createProjectFileOps({ dataDir });
        switch (op.op) {
            case 'list': return ops.list('group-g', op.path).entries;
            case 'walk': return ops.walk('group-g', op.path).entries;
            case 'find': return ops.entry('group-g', op.path)?.entry;
            case 'write': return ops.write('group-g', op.path, op.bytes ? Buffer.alloc(op.bytes) : Buffer.from(op.text));
            case 'createFolder': return ops.createFolder('group-g', op.path);
            case 'move': {
                const { from, to } = await ops.move('group-g', op.from, op.to);
                return { from, to };
            }
            case 'remove': return (await ops.remove('group-g', op.path)).removed;
            default: throw new Error(`unknown op ${op.op}`);
        }
    } catch (error: any) {
        error.message = error.message.replaceAll(files, dir);
        throw error;
    } finally {
        if (fs.existsSync(files) && !fs.existsSync(dir)) fs.renameSync(files, dir);
        fs.rmSync(dataDir, { recursive: true });
    }
}

const api = {
    ...myWork,
    ...projectFiles,
    ...serverFolders,
    files: filesApi,
    text: ({ api: _, ...op }: any) => myWork.runMyWorkText(op),
    async browse(dir: string, showHidden?: boolean) {
        const { path, parent, entries } = await serverFolders.browseServerFolder(dir, showHidden);
        return { path, parent, entries };
    },
    readFile: serverFolders.readServerFile,
    discover: serverFolders.findUnregisteredRepos,
};

function mapStrings(value: any, change: (text: string) => string): any {
    if (typeof value === 'string') return change(value);
    if (Array.isArray(value)) return value.map(item => mapStrings(item, change));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, change)]));
    return value;
}

function snapshot(rel = '', out: Record<string, string> = {}): Record<string, string> {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            out[`${next}/`] = '';
            snapshot(next, out);
        } else {
            out[next] = entry.isFile() ? fs.readFileSync(path.join(root, next), 'utf-8') : '<LINK>';
        }
    }
    return out;
}

function link(target: string, at: string): boolean {
    try {
        fs.symlinkSync(target, at, 'dir');
        return true;
    } catch {
        return false; // Windows without the privilege
    }
}

describe('folders and notes replay the pre-port golden', () => {
    const scenarios = golden.scenarios.filter(s => !(s.posix && process.platform === 'win32'));
    it.each(scenarios)('$name', async ({ files, links, times, now, ops }) => {
        for (const [name, content] of Object.entries<any>(files)) {
            const target = path.join(root, name);
            fs.mkdirSync(name.endsWith('/') ? target : path.dirname(target), { recursive: true });
            if (name.endsWith('/')) continue;
            fs.writeFileSync(target, typeof content === 'string' ? content
                : content.base64 ? Buffer.from(content.base64, 'base64') : content.repeat.repeat(content.count));
        }
        for (const [name, target] of Object.entries<string>(links ?? {})) {
            if (!link(path.join(root, target), path.join(root, name))) return;
        }
        for (const [name, ms] of Object.entries<number>(times)) fs.utimesSync(path.join(root, name), ms / 1000, ms / 1000);
        const [year, month, day, hour] = now;
        vi.setSystemTime(new Date(year, month, day, hour));
        const set = Object.values<number>(times).map(ms => new Date(ms).toISOString());
        const mask = (value: unknown) => {
            const masked = mapStrings(value, text => text.includes(root) ? text.replaceAll(root, '<ROOT>').replaceAll('\\', '/') : text);
            return JSON.parse(JSON.stringify(masked ?? null), (key, v) =>
                key === 'modifiedAt' && !set.includes(v) ? '<TIME>' : key === 'freeBytes' ? '<FREE>'
                    : key === 'content' && v.length > 9000 ? `<${v.length} characters>` : v);
        };
        let before = snapshot();
        for (const step of ops) {
            const actual: { result?: unknown; error?: unknown } = {};
            try {
                actual.result = mask(await drive(api, root, mapStrings(step.op, text => text.replaceAll('<ROOT>', root))));
            } catch (error: any) {
                actual.error = mask({ message: error.message, code: error.code, status: error.status });
            }
            const label = JSON.stringify(step.op).slice(0, 200);
            expect(actual, label).toEqual({ result: step.result, error: step.error });
            const after = snapshot();
            const changed = Object.fromEntries([
                ...Object.entries(after).filter(([k, v]) => before[k] !== v),
                ...Object.keys(before).filter(k => !(k in after)).map(k => [k, null]),
            ]);
            expect(changed, label).toEqual(step.changed ?? {});
            before = after;
        }
    });
});

describe('workspace wrappers', () => {
    it('throws the error classes callers check', async () => {
        const files = path.join(root, 'files');
        expect(() => projectFiles.resolveProjectFilePath(files, '../x')).toThrow(projectFiles.ProjectFilePathError);
        expect(() => projectFiles.projectFileForRead(files, 'x')).toThrow(projectFiles.ProjectFileNotFoundError);
        expect(() => projectFiles.createProjectFileOps({ dataDir: root }).list('group-none', '')).toThrow(projectFiles.ProjectNotFoundError);
        await expect(serverFolders.readServerFile(files)).rejects.toThrow(serverFolders.ServerFsError);
        await expect(serverFolders.findUnregisteredRepos('', [])).rejects.toThrow(serverFolders.DiscoverReposError);
    });

    it('keeps pins with a moved or deleted file and tells only about changes', async () => {
        const store = { getWorkspaces: async () => [], registerWorkspace: async () => undefined };
        const { id } = await createRepoGroup(root, store, { name: 'App', members: [] });
        const told: string[] = [];
        const ops = projectFiles.createProjectFileOps({ dataDir: root, onPinsChanged: group => told.push(group) });
        ops.write(id, 'a.md', Buffer.from('a'));
        ops.write(id, 'b.md', Buffer.from('b'));
        await expect(ops.pin(id, 'none.md', true)).rejects.toThrow(projectFiles.ProjectFileNotFoundError);
        expect(await ops.pin(id, './a.md', true)).toEqual(['a.md']);
        expect(told).toEqual([id]);
        expect(await ops.move(id, 'b.md', 'c.md')).toEqual({ from: 'b.md', to: 'c.md', pinnedFiles: ['a.md'] });
        expect(told).toHaveLength(1);
        expect((await ops.move(id, 'a.md', 'docs/a.md')).pinnedFiles).toEqual(['docs/a.md']);
        expect(ops.entry(id, 'docs/a.md')?.pinned).toBe(true);
        expect(await ops.remove(id, 'docs')).toEqual({ removed: 'docs', pinnedFiles: [] });
        expect(told).toHaveLength(3);
    });
});
