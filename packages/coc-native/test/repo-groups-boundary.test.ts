/**
 * N-API boundary tests for repo groups (projects).
 *
 * `rust/core/tests/repo_groups.rs` pins the Rust core against the TypeScript
 * it replaced. This replays the same golden through the wrapper, so the
 * crossing (error classes, `undefined` results, the default clock, what the
 * registry learns) is checked as callers see it, files on disk included.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as access from '../src/project-access';
import * as chatContext from '../src/project-chat-context';
import * as context from '../src/project-context';
import * as extensions from '../src/project-extensions';
import * as remoteRefs from '../src/remote-repo-refs';
import * as api from '../src/repo-groups';

/* eslint-disable @typescript-eslint/no-explicit-any */
const FIXTURE = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'repo_groups');
const { createStore, drive } = createRequire(__filename)(path.join(FIXTURE, 'drive.cjs'));
const allApis = { ...api, ...access, ...chatContext, ...context, ...extensions, ...remoteRefs };
const golden: {
    scenarios: Array<{ name: string; dataDir?: string; files: Record<string, string>; links?: Record<string, string>; workspaces: any[]; ops: any[] }>;
    values: Array<{ fn: string; args: unknown[]; result: unknown }>;
} = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'golden.json'), 'utf8'));
const contextGolden: Pick<typeof golden, 'scenarios'> = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'context-golden.json'), 'utf8'));

let root: string;
const builtinOs: typeof os = createRequire(__filename)('node:os');
const { hostname, homedir } = builtinOs;

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-groups-')));
    builtinOs.hostname = () => 'test-host';
    builtinOs.homedir = () => path.join(root, 'home');
    syncBuiltinESMExports();
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    Object.assign(builtinOs, { hostname, homedir });
    syncBuiltinESMExports();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
});

function mapStrings(value: any, change: (text: string) => string): any {
    if (typeof value === 'string') return change(value);
    if (Array.isArray(value)) return value.map(item => mapStrings(item, change));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, change)]));
    return value;
}
const fill = (value: any) => mapStrings(value, text => text.replaceAll('<DATA>', root));
const mask = (value: any) => mapStrings(value, text => text.includes(root) ? text.replaceAll(root, '<DATA>').replaceAll('\\', '/') : text);

function snapshot(rel = '', out: Record<string, string> = {}): Record<string, string> {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        // The empty lock file came with the port.
        if (entry.name === 'project-files.lock') continue;
        const next = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) snapshot(next, out);
        else if (entry.isFile()) out[next] = fs.readFileSync(path.join(root, next), 'utf-8');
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

describe('repo groups replay the pre-port golden', () => {
    it.each([...golden.scenarios, ...contextGolden.scenarios])('$name', async ({ dataDir, files, links, workspaces, ops }) => {
        for (const [name, text] of Object.entries(files)) {
            const target = path.join(root, name);
            fs.mkdirSync(name.endsWith('/') ? target : path.dirname(target), { recursive: true });
            if (!name.endsWith('/')) fs.writeFileSync(target, text);
        }
        for (const [name, target] of Object.entries(links ?? {})) {
            if (!link(path.join(root, target), path.join(root, name))) return;
        }
        const store = createStore(fill(workspaces));
        let before = snapshot();
        for (const step of ops) {
            vi.setSystemTime(new Date(step.now));
            const actual: { result?: unknown; error?: unknown } = {};
            try {
                actual.result = mask(await drive(allApis, path.join(root, dataDir ?? ''), store, fill(step.op)));
            } catch (error: any) {
                const { statusCode, code, details } = error;
                // coc turns the conflict into its APIError.
                const name = error instanceof api.RepoGroupConflictError ? 'APIError' : error.name;
                actual.error = mask({ name, message: error.message, statusCode, code, details });
            }
            const label = JSON.stringify(step.op).slice(0, 200);
            expect(actual, label).toEqual({ result: step.result, error: step.error });
            const after = snapshot();
            const changed = Object.fromEntries(Object.entries(after).filter(([k, v]) => before[k] !== v));
            expect(changed, label).toEqual(step.changed ?? {});
            before = after;
        }
    });

    it('parses values', () => {
        for (const { fn, args, result } of golden.values) {
            expect((api as any)[fn](...args) ?? null, `${fn}(${JSON.stringify(args)})`).toEqual(result);
        }
    });
});

describe('repo groups wrapper', () => {
    const repo = (id: string) => ({ id, name: id, rootPath: root });

    it('registers a created group and renames it in the registry', async () => {
        const store = createStore([repo('a')]);
        const group = await api.createRepoGroup(root, store, { name: 'App', members: ['a'] });
        expect(store.list).toContainEqual({ id: 'group-app', name: 'App', rootPath: path.join(root, 'repos', 'group-app'), virtual: true });
        await api.updateRepoGroup(root, store, group.id, { name: 'Next' });
        expect(store.list.at(-1).name).toBe('Next');
    });

    it('keeps an orchestrator whose chat is queued or still exists', async () => {
        const store = createStore([repo('a')]);
        await api.createRepoGroup(root, store, { name: 'App', members: ['a'] });
        const claim = (id: string, queued: string[] = []) => api.claimRepoGroupOrchestrator(root, store, 'group-app', id, q => queued.includes(q));
        expect(await claim('p1')).toBe('p1');
        expect(await claim('p2', ['p1'])).toBe('p1');
        store.getProcess = async (id: string) => (id === 'p1' ? {} : undefined);
        expect(await claim('p2')).toBe('p1');
        store.getProcess = async () => undefined;
        expect(await claim('p2')).toBe('p2');
    });

    it('serialises changes to one data dir and leaves the file alone when told to', async () => {
        const store = createStore([repo('a')]);
        await api.createRepoGroup(root, store, { name: 'App', members: ['a'] });
        await Promise.all(Array.from({ length: 10 }, (_, i) =>
            api.updateRepoGroupPinnedFiles(root, 'group-app', { pin: `f${i}`, pinned: true })));
        expect(api.readRepoGroup(root, 'group-app')?.pinnedFiles).toHaveLength(10);
        expect((await api.mutateRepoGroup(root, 'group-app', () => undefined))?.name).toBe('App');
        await expect(api.mutateRepoGroup(root, 'group-app', () => { throw new Error('no'); })).rejects.toThrow('no');
        expect((await api.mutateRepoGroup(root, 'group-app', async file => ({ ...file, name: 'B' })))?.name).toBe('B');
    });
});
