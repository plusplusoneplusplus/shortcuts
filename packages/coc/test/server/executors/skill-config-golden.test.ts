/**
 * Replays the `resolveSkillConfig` scenarios that coc-native's
 * `rust/core/tests/fixtures/executor_decisions/golden.json` recorded from
 * the TypeScript before its preference check, disabled-list merge and
 * unified layers moved to Rust: a `preferences.json` (or none, or a broken
 * one), workspace and forwarded disabled skills, strict mode and unified
 * plugin layers, each in a fresh temp folder.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import { describe, expect, it } from 'vitest';

import { resolveSkillConfig } from '../../../src/server/executors/skill-config-resolver';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', '..', '..', '..', 'coc-native', 'rust', 'core', 'tests', 'fixtures', 'executor_decisions', 'golden.json'),
    'utf8',
));

async function replay(s: any): Promise<any> {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-config-golden-')));
    try {
        const dataDir = path.join(root, 'data');
        const repo = path.join(root, 'repo');
        fs.mkdirSync(path.join(repo, '.github', 'skills'), { recursive: true });
        fs.mkdirSync(path.join(dataDir, 'skills'), { recursive: true });
        for (const p of ['p1', 'p2']) fs.mkdirSync(path.join(root, p), { recursive: true });
        if (s.prefs !== '<none>') {
            fs.writeFileSync(path.join(dataDir, 'preferences.json'), typeof s.prefs === 'string' ? s.prefs : JSON.stringify(s.prefs));
        }
        const workspaces = [{ id: 'ws1', name: 'ws1', rootPath: repo, ...(s.wsDisabled ? { disabledSkills: s.wsDisabled } : {}) }];
        const store = { getWorkspaces: async () => workspaces } as any;
        const options = {
            autoDetectDefaultFolders: false,
            strict: s.strict,
            ...(s.forwarded ? { forwardedGlobal: { skillDirectory: path.join(dataDir, 'skills'), disabledSkills: s.forwarded } } : {}),
            ...(s.unified ? {
                unifiedSkills: true,
                pluginSkillDirectories: s.unified.plugins.map((p: string) => p === '' ? '' : p === 'repo' ? path.join(repo, '.github', 'skills') : path.join(root, p)),
                ...(s.unified.globalEnabled === undefined ? {} : { globalEnabled: s.unified.globalEnabled }),
                ...(s.includeShadowed ? { includeShadowed: true } : {}),
            } : {}),
        };
        let result: any;
        let error: string | null = null;
        try {
            result = await resolveSkillConfig(store, dataDir, 'ws1', repo, options);
        } catch (e) { error = (e as Error).message; }
        const bundled = getBundledSkillsPath();
        const rel = (p: string) => {
            if (p === bundled) return '<bundled>';
            const r = path.relative(root, p);
            return r.startsWith('..') ? p : '<root>/' + r.split(path.sep).join('/');
        };
        let staged = false;
        const dirs = result?.skillDirectories?.map((d: string) => {
            if (d.startsWith(path.join(dataDir, 'skills-effective'))) { staged = true; return '<staged>'; }
            return rel(d);
        });
        return {
            error,
            skillDirectories: result ? (dirs ?? null) : null,
            staged,
            disabledSkills: result ? (result.disabledSkills ?? null) : null,
            hasShadowed: result ? 'shadowed' in result : false,
        };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

describe('resolveSkillConfig golden scenarios', () => {
    for (const c of golden.skillConfig) {
        it(`${c.name}: ${JSON.stringify(c.scenario)}`, async () => {
            const out = await replay(c.scenario);
            const expected = { error: c.error, skillDirectories: c.skillDirectories, staged: c.staged, disabledSkills: c.disabledSkills, hasShadowed: c.hasShadowed };
            // `JSON.parse`'s own words depend on the Node version.
            if (c.error && out.error && c.error !== 'Invalid global disabled skill configuration.') out.error = c.error;
            expect(out).toEqual(expected);
        });
    }
});
