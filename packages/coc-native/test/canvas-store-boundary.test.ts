/**
 * N-API boundary tests for the canvas record store.
 *
 * `rust/core/tests/canvas_store.rs` pins the Rust core against the coc
 * TypeScript it replaced. This replays the same golden through the wrapper,
 * so the crossing (JSON text in both directions, key order, thrown error
 * classes and codes, the comments callback, corruption reports, the async
 * listing) is checked as callers see it.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    CanvasRecordStore,
    createEmptyKustoState,
    generateCanvasId,
    hasEncodedPathEscape,
    isSafeCanvasFilePath,
    isValidCanvasId,
    loadNativeCanvasStore,
    normaliseExcalidrawScene,
    normalizeCanvasLanguage,
    parseKustoState,
    readVersionMeta,
    type CanvasCorruptionReport,
} from '../src/canvas-store';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'canvas_store', 'golden.json'), 'utf8'),
);

function normalizer(dataDir: string) {
    const ISO = /\b(20[2-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\b/g;
    const normalize = (value: any): any => {
        if (typeof value === 'string') {
            return value.split(dataDir).join('<data>').replace(/\\/g, '/')
                .replace(/(\.tmp-[^'/]*-)[0-9a-f]{8}/g, '$1<rand>')
                .replace(/(generated-title-)[0-9a-f]{6}/g, '$1<rand>')
                .replace(ISO, (all: string, year: string) => (Number(year) >= 2025 ? '<now>' : all));
        }
        if (Array.isArray(value)) return value.map(normalize);
        if (value && typeof value === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value)) out[k] = normalize(v);
            return out;
        }
        return value;
    };
    return normalize;
}

function tree(dir: string, prefix = ''): Array<[string, string | null]> {
    const out: Array<[string, string | null]> = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) out.push([rel, '<link>']);
        else if (stat.isDirectory()) { out.push([`${rel}/`, null]); out.push(...tree(full, rel)); }
        else out.push([rel, fs.readFileSync(full, 'utf8')]);
    }
    return out;
}

function errorOf(fn: () => unknown): { value?: unknown; error?: string } {
    try { return { value: fn() }; } catch (error) { return { error: (error as Error).message }; }
}

async function runStep(store: CanvasRecordStore, dataDir: string, step: any): Promise<Record<string, unknown>> {
    // The golden stores staging suffixes as `<rand>`, which Windows refuses
    // in file names; write a fixed hex suffix the normaliser maps back.
    const abs = (rel: string) => path.join(dataDir, ...rel.replace(/<rand>/g, '0badc0de').split('/'));
    const filter = step.processId ? { processId: step.processId } : undefined;
    switch (step.op) {
        case 'create': return errorOf(() => store.createCanvas(step.input));
        case 'update': return errorOf(() => store.updateCanvas(step.ws, step.id, step.input));
        case 'get': return { value: store.getCanvas(step.ws, step.id) };
        case 'list': return { value: store.listCanvases(step.ws, filter) };
        case 'listArtifacts': return { value: store.listArtifacts(step.ws, filter) };
        case 'listArtifactsAsync': return { value: await store.listArtifactsAsync(step.ws, filter) };
        case 'versions': return { value: store.listVersions(step.ws, step.id) };
        case 'version': return { value: store.getVersion(step.ws, step.id, step.revision) };
        case 'comments': return { value: store.readComments(step.ws, step.id) };
        case 'setComments': {
            let seen: unknown = null;
            const value = store.updateComments(step.ws, step.id, comments => {
                seen = comments;
                return step.comments === 'seen' ? comments : step.comments;
            });
            return { value, seen };
        }
        case 'delete': return errorOf(() => { store.deleteCanvas(step.ws, step.id); return null; });
        case 'move': return errorOf(() => store.moveProcessRecords(step.from, step.to, new Set(step.processIds)));
        case 'find': return { value: store.findWorkspaceIds(step.id) };
        case 'write': fs.mkdirSync(path.dirname(abs(step.path)), { recursive: true }); fs.writeFileSync(abs(step.path), step.content); return {};
        case 'mkdir': fs.mkdirSync(abs(step.path), { recursive: true }); return {};
        case 'rm': fs.rmSync(abs(step.path), { recursive: true, force: true }); return {};
        case 'rename': fs.renameSync(abs(step.from), abs(step.path)); return {};
        case 'symlink':
            fs.mkdirSync(abs(step.target), { recursive: true });
            fs.mkdirSync(path.dirname(abs(step.path)), { recursive: true });
            fs.symlinkSync(abs(step.target), abs(step.path));
            return {};
        case 'tree': return { value: tree(dataDir) };
        case 'versionMeta': {
            const file = path.join(dataDir, `${step.index}.json`);
            fs.writeFileSync(file, step.content);
            try { return { value: readVersionMeta(file) }; } catch (error) { return { error: (error as Error).constructor.name }; }
        }
        default: throw new Error(`unknown op ${step.op}`);
    }
}

describe('canvas store capability', () => {
    it('loads', () => {
        expect(typeof loadNativeCanvasStore().NativeCanvasStore).toBe('function');
    });

    it('applies the id and path rules like coc did', () => {
        for (const [id, valid] of golden.isValidCanvasId) expect(isValidCanvasId(id), id).toBe(valid);
        for (const [raw, out] of golden.normalizeCanvasLanguage) expect(normalizeCanvasLanguage(raw) ?? null, raw).toBe(out);
        for (const [title, prefix] of golden.generateCanvasIdPrefix) {
            const id = generateCanvasId(title);
            expect(id.slice(0, -6), title).toBe(prefix);
            expect(id.slice(-6)).toMatch(/^[0-9a-f]{6}$/);
            expect(isValidCanvasId(id)).toBe(true);
        }
        for (const [raw, out] of golden.hasEncodedPathEscape) expect(hasEncodedPathEscape(raw), raw).toBe(out);
        for (const [raw, out] of golden.isSafeCanvasFilePath) expect(isSafeCanvasFilePath(raw), raw).toBe(out);
        expect(isValidCanvasId(5)).toBe(false);
        expect(isSafeCanvasFilePath(null)).toBe(false);
        expect(normalizeCanvasLanguage(undefined)).toBeUndefined();
    });

    it('normalises Excalidraw scenes like coc did', () => {
        for (const c of golden.normaliseExcalidrawScene) {
            const result = normaliseExcalidrawScene('raw' in c ? c.raw : c.object);
            expect(result, JSON.stringify(c).slice(0, 120)).toEqual(c.result);
            if (result.ok) expect(Object.keys(result.scene)).toEqual(Object.keys(c.result.scene));
        }
    });

    it('parses Kusto state like coc did', () => {
        for (const c of golden.parseKustoState) {
            const state = parseKustoState(c.content);
            expect(state).toEqual(c.state);
            expect(JSON.stringify(state)).toBe(JSON.stringify(c.state));
        }
        for (const c of golden.createEmptyKustoState) {
            expect(JSON.stringify(createEmptyKustoState(c.seed ?? undefined))).toBe(JSON.stringify(c.state));
        }
    });

    for (const scenario of golden.scenarios) {
        it.skipIf(scenario.unixOnly && process.platform === 'win32')(`replays the ${scenario.name} scenario`, async () => {
            const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-boundary-')));
            const reports: CanvasCorruptionReport[] = [];
            const store = new CanvasRecordStore(dataDir, { onCorruption: report => reports.push(report) });
            const normalize = normalizer(dataDir);
            try {
                for (const [index, step] of scenario.steps.entries()) {
                    const result = await runStep(store, dataDir, step);
                    const label = `${scenario.name} step ${index} ${JSON.stringify(step).slice(0, 160)}`;
                    const taken = reports.splice(0).map(({ workspaceId, role, errorClass, canvasId, file, errorCode }) => ({
                        workspaceId, role, errorClass,
                        ...(canvasId ? { canvasId } : {}), ...(file ? { file } : {}), ...(errorCode ? { errorCode } : {}),
                    }));
                    if (step.quiet) {
                        expect(result.error, label).toBeUndefined();
                        expect(taken, label).toEqual([]);
                        continue;
                    }
                    for (const [key, value] of Object.entries(result)) {
                        // Text comparison: key order is part of the contract.
                        expect(JSON.stringify(normalize(value)), `${label}: ${key}`).toBe(JSON.stringify(step[key]));
                    }
                    expect(JSON.stringify(taken), `${label}: reports`).toBe(JSON.stringify(step.reports));
                }
            } finally {
                fs.rmSync(dataDir, { recursive: true, force: true });
            }
        });
    }

    it('throws the TypeScript error classes and Node codes', () => {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-boundary-')));
        try {
            const store = new CanvasRecordStore(dataDir);
            expect(() => store.createCanvas({ workspaceId: 'ws', title: 't', content: 'x', id: 'Bad' })).toThrow(Error);
            try {
                store.createCanvas({ workspaceId: 'ws', title: 't', content: 'x', id: 'bad' });
                store.createCanvas({ workspaceId: 'ws', title: 't', content: 'x', id: 'bad' });
            } catch (error) {
                expect(error).toBeInstanceOf(Error);
                expect((error as Error).message).toBe('Canvas already exists');
            }
            const file = path.join(dataDir, 'not-json.json');
            fs.writeFileSync(file, 'garbage');
            expect(() => readVersionMeta(file)).toThrow(SyntaxError);
            try { readVersionMeta(path.join(dataDir, 'missing.json')); } catch (error) {
                expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
            }
            // A throwing comments callback propagates as is and leaves no lock behind.
            const boom = new Error('callback failed');
            expect(() => store.updateComments('ws', 'bad', () => { throw boom; })).toThrow(boom);
            expect(store.isHeld('ws', 'bad')).toBe(false);
            expect(fs.readdirSync(path.join(dataDir, 'repos', 'ws', 'canvases', '.locks'))).toEqual([]);
            // The callback runs inside the record's lock.
            store.updateComments('ws', 'bad', comments => { expect(store.isHeld('ws', 'bad')).toBe(true); return comments; });
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('refuses a user save and a comment the record does not take', () => {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-boundary-')));
        try {
            const store = new CanvasRecordStore(dataDir);
            const { id } = store.createCanvas({ workspaceId: 'ws', title: 'Doc', content: 'a b' });
            expect(store.saveCanvas('ws', id, { edits: [{ oldText: 'b', newText: 'c' }], expectedRevision: 1 }))
                .toMatchObject({ kind: 'ok', canvas: { content: 'a c', revision: 2, lastEditor: 'user' } });
            expect(store.saveCanvas('ws', id, { content: 'x', expectedRevision: 1 }))
                .toMatchObject({ kind: 'revision-conflict', currentRevision: 2, canvas: { content: 'a c' } });
            expect(store.saveCanvas('ws', id, {})).toMatchObject({ kind: 'invalid' });
            expect(store.saveCanvas('ws', 'missing', { title: 'x' })).toEqual({ kind: 'not-found' });

            const added = store.addComment('ws', id, { selectedText: ' a ', comment: ' why? ' });
            expect(added).toMatchObject({ ok: true, comment: { selectedText: 'a', comment: 'why?', status: 'open' } });
            expect(added.ok && store.readComments('ws', id)).toEqual([added.ok && added.comment]);
            expect(store.addComment('ws', id, { comment: ' ' })).toEqual({ ok: false, reason: 'invalid', error: 'Missing required field: comment' });
            expect(store.addComment('ws', 'missing', { comment: 'x' })).toEqual({ ok: false, reason: 'not-found' });
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});
