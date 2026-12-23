/**
 * N-API boundary tests for preferences.
 *
 * `rust/core/tests/preferences.rs` pins the Rust core against the TypeScript
 * it replaced (coc's `server/preferences/*.ts`). This replays the same golden
 * through the wrapper, so the JSON crossing (`undefined` input, `undefined`
 * slots, V8 key order, numbers, the file paths the wrapper builds) is checked
 * as callers see it. Values are compared as `JSON.stringify` text, so key
 * order counts.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    applyGlobalPreferencesPatch,
    applyRepoPreferencesPatch,
    normalizeGlobalPreferencesForRead,
    PREFERENCES_FILE_NAME,
    readGlobalPreferences,
    readPreferences,
    readRepoPreferences,
    resolveDefaultModel,
    updatePreferences,
    updateRepoPreferences,
    validateGlobalPreferences,
    validatePerRepoPreferences,
    writePreferences,
    writeRepoPreferences,
    type DefaultModelMode,
    type PreferencesToolPolicy,
} from '../src/preferences';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'preferences', 'golden.json'), 'utf8'),
);

const policy = (name: string): PreferencesToolPolicy => golden.policies[name];
const input = (text: string): any => (text === 'undefined' ? undefined : JSON.parse(text));
const text = (value: unknown): string => (value === undefined ? 'undefined' : JSON.stringify(value));

describe('preferences golden (through the wrapper)', () => {
    let tmp: string;
    beforeEach(() => {
        tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-boundary-')));
    });
    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('validates per-repo preferences', () => {
        for (const c of golden.validateRepo) {
            expect(text(validatePerRepoPreferences(input(c.input), policy(c.policy))), c.input).toBe(c.output);
        }
    });

    it('validates and normalizes global preferences', () => {
        for (const c of golden.validateGlobal) {
            expect(text(validateGlobalPreferences(input(c.input))), c.input).toBe(c.output);
        }
        for (const c of golden.normalizeGlobal) {
            expect(text(normalizeGlobalPreferencesForRead(input(c.input))), c.input).toBe(c.output);
        }
    });

    it('merges patches', () => {
        for (const c of golden.mergeRepo) {
            const r = applyRepoPreferencesPatch(input(c.existing), input(c.patch), policy(c.policy));
            expect(text(r.preferences), `${c.existing} + ${c.patch}`).toBe(c.preferences);
            expect(text(r.patch), `${c.existing} + ${c.patch}`).toBe(c.returnedPatch);
        }
        for (const c of golden.mergeGlobal) {
            const r = applyGlobalPreferencesPatch(input(c.existing), input(c.patch));
            expect(text(r.preferences), `${c.existing} + ${c.patch}`).toBe(c.preferences);
            expect(text(r.patch), `${c.existing} + ${c.patch}`).toBe(c.returnedPatch);
        }
    });

    it('reads the global file', () => {
        golden.readGlobal.forEach((c: any, n: number) => {
            const dir = path.join(tmp, `g${n}`);
            fs.mkdirSync(dir);
            if (c.file !== null) fs.writeFileSync(path.join(dir, PREFERENCES_FILE_NAME), c.file);
            expect(text(readPreferences(dir)), String(c.file)).toBe(c.preferences);
            expect(text(readGlobalPreferences(dir)), String(c.file)).toBe(c.global);
        });
    });

    it('reads repo files and resolves default models', () => {
        const modes: Array<DefaultModelMode | undefined> = [undefined, 'task', 'ask', 'note', 'schedule', 'followUp', 'memory', 'quickAsk'];
        golden.readRepo.forEach((c: any, n: number) => {
            const dir = path.join(tmp, `r${n}`);
            if (c.file !== null) {
                fs.mkdirSync(path.join(dir, 'repos', 'ws'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'repos', 'ws', PREFERENCES_FILE_NAME), c.file);
            }
            const p = policy(c.policy);
            expect(text(readRepoPreferences(dir, 'ws', p)), String(c.file)).toBe(c.preferences);
            expect(modes.map(m => resolveDefaultModel(dir, 'ws', m, p) ?? null), String(c.file)).toEqual(c.defaultModel);
        });
    });

    it('writes files byte for byte', () => {
        golden.writeGlobal.forEach((c: any, n: number) => {
            const dir = path.join(tmp, `wg${n}`, 'nested');
            writePreferences(dir, input(c.data));
            expect(fs.readFileSync(path.join(dir, PREFERENCES_FILE_NAME), 'utf8'), c.data).toBe(c.file);
            expect(fs.existsSync(path.join(dir, `${PREFERENCES_FILE_NAME}.tmp`))).toBe(false);
        });
        golden.writeRepo.forEach((c: any, n: number) => {
            const dir = path.join(tmp, `wr${n}`);
            const written = writeRepoPreferences(dir, 'ws', input(c.data), policy(c.policy));
            const file = fs.readFileSync(path.join(dir, 'repos', 'ws', PREFERENCES_FILE_NAME), 'utf8');
            expect(file, c.data).toBe(c.file);
            expect(JSON.stringify(written, null, 2)).toBe(file);
        });
    });

    it('changes a file from what it holds, again when another write got in first', async () => {
        const p = policy('coc');
        writeRepoPreferences(tmp, 'ws', { lastDepth: 'deep' }, p);
        const seen: unknown[] = [];
        const written = await updateRepoPreferences(tmp, 'ws', current => {
            seen.push(current);
            if (seen.length === 1) {writeRepoPreferences(tmp, 'ws', { ...current, filesViewMode: 'tree' }, p);}
            return { ...current, defaultModel: ' m ', nope: 1 } as typeof current;
        }, p);
        expect(seen).toEqual([{ lastDepth: 'deep' }, { lastDepth: 'deep', filesViewMode: 'tree' }]);
        expect(written).toEqual({ lastDepth: 'deep', filesViewMode: 'tree', defaultModel: ' m ' });
        expect(readRepoPreferences(tmp, 'ws', p)).toEqual(written);

        await updatePreferences(tmp, file => ({ ...file, global: { ...file.global, theme: 'dark' } }));
        await updatePreferences(tmp, file => ({ ...file, global: { ...file.global, language: 'en' } }));
        expect(readPreferences(tmp)).toEqual({ global: { theme: 'dark', language: 'en' } });
        // Another key of the file stays when `global` changes.
        await updatePreferences(tmp, file => ({ ...file, globalDisabledSkills: ['a'] }));
        await updatePreferences(tmp, file => ({ ...file, global: { ...file.global, theme: 'light' } }));
        const text = fs.readFileSync(path.join(tmp, PREFERENCES_FILE_NAME), 'utf8');
        expect(text).toBe(JSON.stringify({ global: { theme: 'light', language: 'en' }, globalDisabledSkills: ['a'] }, null, 2));
        fs.writeFileSync(path.join(tmp, PREFERENCES_FILE_NAME), 'not json');
        await updatePreferences(tmp, file => { expect(file).toEqual({}); return {}; });
        await expect(updatePreferences(tmp, () => { throw new Error('refused'); })).rejects.toThrow('refused');
        await expect(updatePreferences(tmp, file => {
            writePreferences(tmp, { global: { gitGroupOrder: [String(Math.random())] } });
            return file;
        })).rejects.toThrow(/kept changing/);
    });

    it('sends undefined values the way JSON.stringify drops them', () => {
        const p = policy('coc');
        expect(validatePerRepoPreferences(undefined, p)).toEqual({});
        expect(validatePerRepoPreferences({ lastModel: undefined, lastDepth: 'deep' }, p)).toEqual({ lastDepth: 'deep' });
        expect(applyRepoPreferencesPatch(undefined, undefined, p)).toEqual({ preferences: {}, patch: {} });
        expect(applyGlobalPreferencesPatch(undefined, { theme: 'dark' }).preferences).toEqual({ theme: 'dark' });
    });

    it('reports write failures with the Node error code', () => {
        const blocker = path.join(tmp, 'blocker');
        fs.writeFileSync(blocker, 'x');
        expect(() => writePreferences(blocker, {})).toThrow(/^(EEXIST|ENOTDIR)/);
    });
});
