import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error untyped .mjs build helper
import { COMPLETE_MARKER, outputDir, publishStaged, checkStaged } from '../scripts/output-dir.mjs';

describe('native output dir staging', () => {
    const dirs: string[] = [];
    const tmp = () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'output-dir-'));
        dirs.push(dir);
        return dir;
    };
    afterEach(() => {
        delete process.env.COC_NATIVE_STAGE_DIR;
        for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('writes to the package root unless a stage is set', () => {
        const root = tmp();
        expect(outputDir(root)).toBe(root);
        process.env.COC_NATIVE_STAGE_DIR = path.join(root, 'stage');
        expect(outputDir(root)).toBe(path.join(root, 'stage'));
        expect(fs.existsSync(path.join(root, 'stage'))).toBe(true);
    });

    it('moves a complete stage into the root and removes it', () => {
        const root = tmp();
        const stage = path.join(root, 'stage');
        fs.mkdirSync(stage);
        fs.writeFileSync(path.join(root, 'addon.node'), 'old');
        fs.writeFileSync(path.join(stage, 'addon.node'), 'new');
        fs.writeFileSync(path.join(stage, COMPLETE_MARKER), '');

        expect(publishStaged(stage, root)).toEqual(['addon.node']);
        expect(fs.readFileSync(path.join(root, 'addon.node'), 'utf8')).toBe('new');
        expect(fs.existsSync(path.join(root, COMPLETE_MARKER))).toBe(false);
        expect(fs.existsSync(stage)).toBe(false);
    });

    it('discards a stage that never finished', () => {
        const root = tmp();
        const stage = path.join(root, 'stage');
        fs.mkdirSync(stage);
        fs.writeFileSync(path.join(root, 'addon.node'), 'old');
        fs.writeFileSync(path.join(stage, 'addon.node'), 'partial');

        expect(publishStaged(stage, root)).toEqual([]);
        expect(fs.readFileSync(path.join(root, 'addon.node'), 'utf8')).toBe('old');
        expect(fs.existsSync(stage)).toBe(false);
    });

    it('checks that every expected binary is staged or already current', () => {
        const root = tmp();
        const stage = path.join(root, '.native-stage');
        fs.mkdirSync(stage);
        fs.writeFileSync(path.join(stage, 'a.node'), 'x');
        fs.writeFileSync(path.join(root, 'b'), 'x');
        expect(checkStaged(stage, root, ['a.node', 'b', 'coc-server'])).toEqual({
            staged: ['a.node'], current: ['b'], missing: ['coc-server'],
        });
    });
});
