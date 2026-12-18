/**
 * readInstalledSkills (the non-blocking skill folder reader) and
 * getCachedWorkspaceSkills (shared, stale-while-revalidate skill cache).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import {
    readInstalledSkills,
    getCachedWorkspaceSkills,
    loadSkillsForWorkspace,
    skillCache,
    workspaceSkillCacheKey,
    SKILL_CACHE_TTL_MS,
} from '../../src/server/skills/skill-handler';
import { readSkillFolder } from '@plusplusoneplusplus/coc-native';
import { createMockProcessStore } from './helpers/mock-process-store';

// Count native folder scans; the reads themselves stay real.
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return { ...actual, readSkillFolder: vi.fn(actual.readSkillFolder) };
});

import type { WorkspaceInfo } from '@plusplusoneplusplus/forge';

function writeSkill(root: string, name: string, content: string, extras: { references?: string[]; scripts?: string[] } = {}): void {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
    for (const [sub, files] of Object.entries(extras)) {
        fs.mkdirSync(path.join(dir, sub), { recursive: true });
        for (const file of files ?? []) fs.writeFileSync(path.join(dir, sub, file), 'x');
    }
}

describe('readInstalledSkills', () => {
    let tmpDir: string;

    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-async-')); });
    afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

    it('reads each skill folder with its frontmatter and file lists', async () => {
        writeSkill(tmpDir, 'alpha', '---\nname: alpha\ndescription: Alpha skill\nversion: 1.2.0\nvariables: [a, b]\n---\nBody text', {
            references: ['z.md', 'a.md'],
            scripts: ['run.sh'],
        });
        writeSkill(tmpDir, 'beta', '# Beta\nBeta description');
        // Not skills: a folder without SKILL.md and a loose file.
        fs.mkdirSync(path.join(tmpDir, 'not-a-skill'));
        fs.writeFileSync(path.join(tmpDir, 'README.md'), 'hi');
        // A subfolder inside references is not a file.
        fs.mkdirSync(path.join(tmpDir, 'beta', 'references', 'nested'), { recursive: true });

        const asyncSkills = await readInstalledSkills(tmpDir);
        expect(asyncSkills.map(s => s.name).sort()).toEqual(['alpha', 'beta']);
        const alpha = asyncSkills.find(s => s.name === 'alpha')!;
        expect(alpha).toMatchObject({ description: 'Alpha skill', version: '1.2.0', variables: ['a', 'b'], references: ['a.md', 'z.md'], scripts: ['run.sh'] });
        expect(asyncSkills.find(s => s.name === 'beta')!.references).toEqual([]);
    });

    it('returns an empty list for a missing folder', async () => {
        expect(await readInstalledSkills(path.join(tmpDir, 'missing'))).toEqual([]);
    });
});

describe('getCachedWorkspaceSkills', () => {
    let tmpDir: string;
    let ws: WorkspaceInfo;
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        skillCache.clear();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-cache-'));
        const root = path.join(tmpDir, 'repo');
        fs.mkdirSync(root, { recursive: true });
        ws = { id: 'ws-cache', name: 'Cache', rootPath: root } as WorkspaceInfo;
        store = createMockProcessStore({ initialWorkspaces: [ws] });
        store.getWorkspaces = vi.fn(async () => [ws]);
        writeSkill(path.join(root, '.github', 'skills'), 'one', '# One\nOne');
    });

    afterEach(() => {
        vi.useRealTimers();
        skillCache.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const dataDir = () => path.join(tmpDir, 'data');
    const cacheKey = () => workspaceSkillCacheKey(ws, dataDir());
    const options = { autoDetectDefaultFolders: false };

    it('isolates cached workspace ids when their repository roots differ', async () => {
        const other = { ...ws, rootPath: path.join(tmpDir, 'other-repo') };
        writeSkill(path.join(other.rootPath, '.github', 'skills'), 'other', '# Other\nOther');
        const first = await getCachedWorkspaceSkills(ws, dataDir(), store, options);
        const second = await getCachedWorkspaceSkills(other, dataDir(), store, options);
        expect(first.map(skill => skill.name)).toEqual(['one']);
        expect(second.map(skill => skill.name)).toEqual(['other']);
        expect(await getCachedWorkspaceSkills(ws, dataDir(), store, options)).toBe(first);
    });

    it('isolates concurrent loads of equal workspace ids across server data directories', async () => {
        const otherDataDir = path.join(tmpDir, 'other-data');
        writeSkill(path.join(dataDir(), 'skills'), 'first-global', '# First\nFirst');
        writeSkill(path.join(otherDataDir, 'skills'), 'second-global', '# Second\nSecond');
        const [first, second] = await Promise.all([
            getCachedWorkspaceSkills(ws, dataDir(), store, options),
            getCachedWorkspaceSkills(ws, otherDataDir, store, options),
        ]);
        expect(first.map(skill => skill.name).sort()).toEqual(['first-global', 'one']);
        expect(second.map(skill => skill.name).sort()).toEqual(['one', 'second-global']);
    });

    it('shares one scan between concurrent cold requests and caches it', async () => {
        const scan = vi.mocked(readSkillFolder);
        scan.mockClear();
        const [a, b] = await Promise.all([
            getCachedWorkspaceSkills(ws, dataDir(), store, options),
            getCachedWorkspaceSkills(ws, dataDir(), store, options),
        ]);
        const scans = scan.mock.calls.length;
        expect(scans).toBeGreaterThan(0);
        expect(a).toBe(b);
        expect(a.map(s => s.name)).toEqual(['one']);
        expect(skillCache.get(cacheKey())?.skills).toBe(a);

        // A single cold load scans each folder once; a second load would double the count.
        scan.mockClear();
        skillCache.clear();
        await getCachedWorkspaceSkills(ws, dataDir(), store, options);
        expect(scan.mock.calls.length).toBe(scans);
    });

    it('serves a stale entry at once and refreshes it in the background', async () => {
        await getCachedWorkspaceSkills(ws, dataDir(), store, options);
        writeSkill(path.join(ws.rootPath, '.github', 'skills'), 'two', '# Two\nTwo');
        skillCache.get(cacheKey())!.lastUpdated = Date.now() - SKILL_CACHE_TTL_MS - 1;

        const stale = await getCachedWorkspaceSkills(ws, dataDir(), store, options);
        expect(stale.map(s => s.name)).toEqual(['one']);

        await vi.waitFor(() => expect(skillCache.get(cacheKey())?.skills.map(s => s.name).sort()).toEqual(['one', 'two']));
    });

    it('reads every skill folder at once and shares folders between workspaces', async () => {
        writeSkill(path.join(dataDir(), 'skills'), 'global-one', '# Global\nGlobal');
        const extra = path.join(tmpDir, 'extra');
        writeSkill(extra, 'extra-one', '# Extra\nExtra');
        const other = { id: 'ws-other', name: 'Other', rootPath: path.join(tmpDir, 'other') } as WorkspaceInfo;
        fs.mkdirSync(other.rootPath, { recursive: true });
        const scan = vi.mocked(readSkillFolder);
        const actual = scan.getMockImplementation()!;
        let inFlight = 0;
        let peak = 0;
        scan.mockClear();
        scan.mockImplementation(async (folder: string) => {
            inFlight++; peak = Math.max(peak, inFlight);
            await new Promise(resolve => setTimeout(resolve, 20));
            try { return await actual(folder); } finally { inFlight--; }
        });
        try {
            const opts = { ...options, globalExtraFolders: [extra] };
            // One workspace alone: its repo, global and extra folders are read together.
            await loadSkillsForWorkspace(ws, dataDir(), store, opts);
            expect(peak).toBeGreaterThanOrEqual(3);
            scan.mockClear();
            const [mine, theirs] = await Promise.all([
                loadSkillsForWorkspace(ws, dataDir(), store, opts),
                loadSkillsForWorkspace(other, dataDir(), store, opts),
            ]);
            expect(mine.map(s => s.name).sort()).toEqual(['extra-one', 'global-one', 'one']);
            expect(theirs.map(s => s.name).sort()).toEqual(['extra-one', 'global-one']);
            expect(mine.find(s => s.name === 'one')?.source).toBe('repo');
            expect(mine.find(s => s.name === 'global-one')?.source).toBe('global');
            // Each caller tags its own copies.
            expect(mine.find(s => s.name === 'global-one')).not.toBe(theirs.find(s => s.name === 'global-one'));
            const globalReads = scan.mock.calls.filter(([folder]) => folder === path.join(dataDir(), 'skills')).length;
            expect(globalReads).toBe(1);
        } finally {
            scan.mockImplementation(actual);
        }
    });
});
