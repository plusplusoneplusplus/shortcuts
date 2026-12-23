/**
 * N-API boundary tests for canvas-extension storage and planning.
 *
 * `rust/core/tests/canvas_extensions.rs` pins the Rust core against the coc
 * TypeScript it replaced. This replays the same golden through the wrapper,
 * so the crossing (JSON text, key order, error classes, codes and V8's own
 * `JSON.parse` messages, ill-formed ids rejected before the call, the async
 * scans) is checked as callers see it.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    assertManagedPath,
    canvasMcpServerList,
    deleteGeneratedCanvasRecords,
    discoverCanvasExtensionDirectory,
    generatedExtensionKey,
    generatedOwnerRoot,
    generatedPackageRoot,
    listCanvasExtensionInstances,
    listGeneratedPackages,
    listSessionWorkspaceOwners,
    loadCanvasExtensionInstances,
    readCanvasExtensionInstance,
    readGeneratedPackage,
    readSource,
    removeManagedPath,
    sessionWorkspacePath,
    stageGeneratedPackage,
    writeGeneratedPublication,
} from '../src/canvas-extensions';
import { CanvasRecordStore } from '../src/canvas-store';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'canvas_extensions', 'golden.json'), 'utf8'),
);

function failure(error: any) {
    return { class: error.constructor.name, ...(error.code ? { code: error.code } : {}), message: error.message };
}
function attempt(fn: () => unknown) {
    try { return { ok: fn() }; } catch (error) { return { error: failure(error) }; }
}
async function attemptAsync(fn: () => Promise<unknown>) {
    try { return { ok: await fn() }; } catch (error) { return { error: failure(error) }; }
}
const unixOnly = (scenario: any) => scenario.unixOnly && process.platform === 'win32';

let root = '';
/** Windows spells `<root>/...` paths with (possibly JSON-escaped) backslashes; only those runs are normalised. */
const slashRootPaths = (text: string) =>
    text.replace(/<root>[^"\s',)}\]]*/g, (p) => p.replace(/\\\\/g, '/').replace(/\\/g, '/'));

function norm(value: any): any {
    if (typeof value === 'string') {
        let text = value.split(JSON.stringify(root).slice(1, -1)).join('<root>').split(root).join('<root>');
        if (process.platform === 'win32') text = slashRootPaths(text);
        return text.replace(/(revisions[\\/]|"revision":")[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, '$1<rev>');
    }
    if (Array.isArray(value)) return value.map(norm);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, k === 'revision' && typeof v === 'string' ? '<rev>' : norm(v)]));
    }
    return value;
}
const abs = (p: string) => p.startsWith('<root>') ? path.join(root, p.slice('<root>'.length)) : p;
function absDeep(value: any): any {
    if (typeof value === 'string') return abs(value);
    if (Array.isArray(value)) return value.map(absDeep);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, absDeep(v)]));
    return value;
}
function build(files: any[]) {
    for (const file of files) {
        const full = path.join(root, file.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (file.dir) fs.mkdirSync(full, { recursive: true });
        else if (file.link !== undefined) fs.symlinkSync(abs(file.link), full);
        else if (file.size !== undefined) fs.writeFileSync(full, Buffer.alloc(file.size, file.fill ?? 'a'));
        else fs.writeFileSync(full, file.text);
    }
}
/** macOS and Windows volumes usually ignore case. */
function caseInsensitive(): boolean {
    const probe = path.join(root, 'case-probe');
    fs.writeFileSync(probe, '');
    try { return fs.existsSync(path.join(root, 'CASE-PROBE')); } finally { fs.rmSync(probe); }
}

/**
 * The goldens were recorded on a case-sensitive volume. Where case is ignored, paths differing only
 * by case are one entry: the first spelling wins and later spellings (with their children) fold into it.
 */
function foldCase(expected: any): any {
    if (!Array.isArray(expected?.ok)) return expected;
    const seen: string[] = [];
    const ok: any[] = [];
    for (const item of expected.ok) {
        if (typeof item?.path !== 'string') { ok.push(item); continue; }
        let fixed = '';
        for (const segment of item.path.split('/')) {
            const candidate = fixed ? `${fixed}/${segment}` : segment;
            fixed = seen.find((p) => p.toLowerCase() === candidate.toLowerCase()) ?? candidate;
        }
        if (seen.includes(fixed)) continue;
        seen.push(fixed);
        ok.push({ ...item, path: fixed });
    }
    return { ok };
}

function tree(dir = root, prefix = ''): any[] {
    const out: any[] = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) out.push({ path: rel, link: true });
        else if (stat.isDirectory()) { out.push({ path: rel, dir: true }); out.push(...tree(full, rel)); }
        else {
            const bytes = fs.readFileSync(full);
            out.push(bytes.length <= 1024 ? { path: rel, text: bytes.toString('utf8') } : { path: rel, size: bytes.length });
        }
    }
    return out;
}
async function withRoot<T>(fn: () => Promise<T> | T): Promise<T> {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cext-boundary-')));
    try { return await fn(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('canvas extensions boundary', () => {
    it('path helpers match the host flavour', () => {
        const cases = golden.paths[process.platform === 'win32' ? 'win32' : 'posix']
            .filter((c: any) => c.dataDir === undefined || path.isAbsolute(c.dataDir));
        expect(cases.length).toBeGreaterThan(500);
        for (const c of cases) {
            const run = () => {
                switch (c.fn) {
                    case 'sessionWorkspacePath': return sessionWorkspacePath(c.dataDir, c.owner);
                    case 'generatedOwnerRoot': return generatedOwnerRoot(c.dataDir, c.owner);
                    case 'generatedPackageRoot': return generatedPackageRoot(c.dataDir, c.owner, c.id);
                    case 'generatedExtensionKey': return generatedExtensionKey(c.owner, c.id);
                    default: throw new Error(c.fn);
                }
            };
            expect(attempt(run), JSON.stringify(c)).toEqual(c.result);
        }
    });

    it('session owners match', async () => {
        for (const scenario of golden.sessions) {
            const result = await withRoot(async () => {
                build(scenario.files);
                return norm(await attemptAsync(() => listSessionWorkspaceOwners(path.join(root, 'data'))));
            });
            expect(result, scenario.name).toEqual(scenario.result);
        }
    });

    it('discovery matches', async () => {
        for (const scenario of golden.discovery) {
            if (unixOnly(scenario)) continue;
            const result = await withRoot(async () => {
                build(scenario.files);
                return norm(await attemptAsync(async () => [
                    ...await discoverCanvasExtensionDirectory(path.join(root, 'repo', '.github', 'extensions'), 'ws1', path.join(root, 'repo')),
                    ...await discoverCanvasExtensionDirectory(path.join(root, 'home', '.copilot', 'extensions'), 'global'),
                ]));
            });
            expect(result, scenario.name).toEqual(scenario.result);
        }
    });

    it('instance records match', () => {
        const { reads, records, loads, deletion, brokenList } = golden.instances;
        for (const c of reads) {
            const result = attempt(() => readCanvasExtensionInstance({ id: 'rec', type: c.type, content: c.content }));
            expect(result, c.content).toEqual(c.result);
            if ('ok' in result) expect(JSON.stringify(result.ok)).toBe(JSON.stringify(c.result.ok));
        }
        const storeOf = (list: any[]) => {
            const dataDir = fs.mkdtempSync(path.join(root, 'instances-'));
            list.forEach(({ content, ...record }, index) => {
                const dir = path.join(dataDir, 'repos', record.workspaceId, record.type === 'markdown' ? 'artifacts' : 'canvases', record.id);
                fs.mkdirSync(dir, { recursive: true });
                // Newest first, in list order.
                fs.writeFileSync(path.join(dir, 'canvas.json'), JSON.stringify({ ...record, title: record.id, revision: 1, updatedAt: String(9 - index) }));
                fs.writeFileSync(path.join(dir, 'artifact.md'), content);
            });
            return new CanvasRecordStore(dataDir);
        };
        const owner = { workspaceId: 'ws1', processId: 'p1' };
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-ext-boundary-')));
        try {
            const store = storeOf(records);
            for (const load of loads) {
                expect(attempt(() => loadCanvasExtensionInstances(store, owner, load.extensionKey))).toEqual(load.result);
            }
            expect(attempt(() => deleteGeneratedCanvasRecords(store, owner))).toEqual(deletion.result);
            expect(records.map((r: any) => r.id).filter((id: string) => !store.getCanvas('ws1', id))).toEqual(deletion.deleted);
            const broken = [...records, { id: 'z', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: '{"title":"x"}' }];
            expect(attempt(() => listCanvasExtensionInstances(storeOf(broken), owner))).toEqual(brokenList);
            const syntax = [{ id: 'z', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: '{"title":' }];
            expect(() => listCanvasExtensionInstances(storeOf(syntax), owner)).toThrow(SyntaxError);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('generated package scenarios match', async () => {
        const OWNER = { workspaceId: 'ws1', processId: 'p1' };
        for (const scenario of golden.generated) {
            if (unixOnly(scenario)) continue;
            await withRoot(() => {
                build(scenario.files);
                const dataDir = path.join(root, 'data');
                const ownerDir = path.join(dataDir, 'repos', 'ws1', 'canvas-ext', 'generated', `p-${Buffer.from('p1').toString('hex')}`);
                const staged: any[] = [];
                scenario.steps.forEach((step: any, index: number) => {
                    let result: any;
                    switch (step.op) {
                        case 'stage':
                            result = attempt(() => stageGeneratedPackage(dataDir, OWNER,
                                { cwd: abs('<root>/ws'), roots: [abs('<root>/ws'), abs('<root>/trusted')] }, absDeep(step.args), step.id));
                            if (result.ok) staged.push(result.ok);
                            if (step.cleanup && result.ok) fs.rmSync(ownerDir, { recursive: true, force: true });
                            break;
                        case 'list': result = attempt(() => listGeneratedPackages(dataDir, OWNER)); break;
                        case 'read': result = attempt(() => readGeneratedPackage(dataDir, OWNER, step.id) ?? null); break;
                        case 'writeFromStage':
                            result = attempt(() => { writeGeneratedPublication(dataDir, OWNER, { ...staged[step.index], status: step.status }); return null; });
                            break;
                        case 'write': result = attempt(() => { writeGeneratedPublication(dataDir, OWNER, absDeep(step.publication)); return null; }); break;
                        case 'rawPublication': {
                            const file = path.join(ownerDir, step.id, 'publication.json');
                            fs.mkdirSync(path.dirname(file), { recursive: true });
                            fs.writeFileSync(file, step.text.split('"<root>').join(`"${JSON.stringify(root).slice(1, -1)}`));
                            result = { ok: null };
                            break;
                        }
                        case 'assert': result = attempt(() => { assertManagedPath(dataDir, abs(step.target)); return null; }); break;
                        case 'remove': result = attempt(() => { removeManagedPath(dataDir, abs(step.target)); return null; }); break;
                        case 'readSource': result = attempt(() => {
                            const bytes = readSource(abs(step.source), step.roots.map(abs), step.limit);
                            return { length: bytes.length, text: bytes.length <= 64 ? bytes.toString('utf8') : undefined };
                        }); break;
                        case 'tree': result = { ok: tree() }; break;
                        default: throw new Error(step.op);
                    }
                    let expected = step.op === 'tree' && caseInsensitive() ? foldCase(scenario.results[index]) : scenario.results[index];
                    // Windows reports a path below a file as ENOENT, and the guard stops at a missing segment.
                    if (process.platform === 'win32' && step.op === 'assert' && expected?.error?.code === 'ENOTDIR') expected = { ok: null };
                    expect(norm(result), `${scenario.name} step ${index} ${JSON.stringify(step)}`).toEqual(expected);
                });
            });
        }
    });

    it('session.mcp.list mapping matches', () => {
        for (const scenario of golden.mcp) {
            if (!scenario.hasRoot) { expect(scenario.result).toEqual({ servers: [] }); continue; }
            expect(canvasMcpServerList(scenario.resolution, scenario.enabled), scenario.name).toEqual(scenario.result);
        }
    });
});
