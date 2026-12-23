import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { registerGlobalSkillRoutes } from './helpers/skill-rpc-routes';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { skillCache, workspaceSkillCacheKey } from '../../src/server/skills/skill-handler';
import { loadConfigFile, updateConfigFile, writeConfigFile } from '../../src/config';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { Route } from '../../src/server/types';
import { getRepoDataPath, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { ENDEV_STATUS_CACHE_FILE, ENDEV_XDPU_SKILL_NAME } from '../../src/server/endev/endev-detector';

// ============================================================================
// Test Helpers
// ============================================================================

function createMockResponse(): {
    res: http.ServerResponse;
    getStatusCode: () => number;
    getBody: () => any;
} {
    let statusCode = 0;
    let body = '';

    const res = {
        writeHead: vi.fn((code: number) => { statusCode = code; }),
        end: vi.fn((data?: string) => { if (data) body = data; }),
    } as unknown as http.ServerResponse;

    return {
        res,
        getStatusCode: () => statusCode,
        getBody: () => { try { return JSON.parse(body); } catch { return body; } },
    };
}

function makeRequest(method: string, url: string, body?: any): http.IncomingMessage {
    const req = Object.assign(
        new (require('events').EventEmitter)(),
        { method, url }
    ) as unknown as http.IncomingMessage;

    if (body !== undefined) {
        process.nextTick(() => {
            (req as any).emit('data', Buffer.from(JSON.stringify(body)));
            (req as any).emit('end');
        });
    } else {
        process.nextTick(() => (req as any).emit('end'));
    }

    return req;
}

async function dispatchRoute(
    routes: Route[],
    method: string,
    url: string,
    body?: any
): Promise<{ statusCode: number; body: any }> {
    const { res, getStatusCode, getBody } = createMockResponse();
    const req = makeRequest(method, url, body);
    // Real router matches on pathname (query stripped); mirror that here so the
    // handler still sees the full url (with query) via req.url.
    const pathname = url.split('?')[0];

    for (const route of routes) {
        const pattern = route.pattern;
        let match: RegExpMatchArray | null = null;

        if (typeof pattern === 'string') {
            if (pattern === pathname) match = [pathname];
        } else {
            match = pathname.match(pattern);
        }

        if (match && route.method === method) {
            await route.handler(req, res, match);
            return { statusCode: getStatusCode(), body: getBody() };
        }
    }

    return { statusCode: 404, body: { error: 'No route matched' } };
}

// ============================================================================
// Tests
// ============================================================================

describe('registerGlobalSkillRoutes', () => {
    let routes: Route[];
    let store: ReturnType<typeof createMockProcessStore>;
    let dataDir: string;
    let globalSkillsDir: string;
    let configPath: string;
    const workspaceId = 'ws-test-global';
    let workspaceDir: string;
    const cacheKey = () => workspaceSkillCacheKey({ id: workspaceId, rootPath: workspaceDir }, dataDir);

    beforeEach(() => {
        skillCache.clear();
        routes = [];
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-skill-api-'));
        globalSkillsDir = path.join(dataDir, 'skills');
        fs.mkdirSync(globalSkillsDir, { recursive: true });
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-skill-ws-'));
        // Point config-file reads/writes at a hermetic temp path (not ~/.coc/config.yaml).
        configPath = path.join(dataDir, 'config.yaml');
        store = createMockProcessStore({
            initialWorkspaces: [{
                id: workspaceId,
                name: 'Test Workspace',
                rootPath: workspaceDir,
            } as WorkspaceInfo],
        });
        store.getWorkspaces = vi.fn(async () => [{
            id: workspaceId,
            name: 'Test Workspace',
            rootPath: workspaceDir,
        } as WorkspaceInfo]);
        registerGlobalSkillRoutes(routes, store, dataDir, {
            loadConfigFile,
            updateConfigFile,
            getConfigFilePath: () => configPath,
        });
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(workspaceDir, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // GET /api/skills — list global skills
    // -----------------------------------------------------------------------

    describe('GET /api/skills', () => {
        it('returns empty array when no skills installed', async () => {
            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills');
            expect(statusCode).toBe(200);
            expect(body.skills).toEqual([]);
        });

        it('returns installed global skills', async () => {
            const skillDir = path.join(globalSkillsDir, 'my-global-skill');
            fs.mkdirSync(skillDir);
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: my-global-skill\ndescription: A test skill\nversion: 1.0\n---\n# Test\nHello');

            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills');
            expect(statusCode).toBe(200);
            expect(body.skills).toHaveLength(1);
            expect(body.skills[0].name).toBe('my-global-skill');
            expect(body.skills[0].description).toBe('A test skill');
            expect(body.skills[0].version).toBe('1.0');
            expect(body.skills[0]).not.toHaveProperty('promptBody');
            const detail = await dispatchRoute(routes, 'GET', '/api/skills/my-global-skill');
            expect(detail.body.skill.promptBody).toContain('Hello');
        });

        it('sorts skills by usage when preferences exist', async () => {
            // Create two skills
            const skillA = path.join(globalSkillsDir, 'aaa-skill');
            const skillB = path.join(globalSkillsDir, 'bbb-skill');
            fs.mkdirSync(skillA);
            fs.mkdirSync(skillB);
            fs.writeFileSync(path.join(skillA, 'SKILL.md'), '# aaa-skill\nDescription A');
            fs.writeFileSync(path.join(skillB, 'SKILL.md'), '# bbb-skill\nDescription B');

            // Write usage preferences (bbb used more recently)
            const prefs = { globalSkillUsage: { 'bbb-skill': '2026-01-02T00:00:00Z', 'aaa-skill': '2026-01-01T00:00:00Z' } };
            fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify(prefs));

            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills');
            expect(statusCode).toBe(200);
            expect(body.skills).toHaveLength(2);
            expect(body.skills[0].name).toBe('bbb-skill');
            expect(body.skills[1].name).toBe('aaa-skill');
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/skills/:name — get skill detail
    // -----------------------------------------------------------------------

    describe('GET /api/skills/:name', () => {
        it('returns skill detail', async () => {
            const skillDir = path.join(globalSkillsDir, 'test-skill');
            fs.mkdirSync(skillDir);
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: test-skill\ndescription: Test\nversion: 2.0\n---\n# Prompt\nDo the thing');
            fs.mkdirSync(path.join(skillDir, 'references'));
            fs.writeFileSync(path.join(skillDir, 'references', 'ref.md'), 'reference content');

            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/test-skill');
            expect(statusCode).toBe(200);
            expect(body.skill.name).toBe('test-skill');
            expect(body.skill.version).toBe('2.0');
            expect(body.skill.references).toContain('ref.md');
        });

        it('returns 404 for non-existent skill', async () => {
            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/nonexistent');
            expect(statusCode).toBe(404);
            expect(body.error).toBeTruthy();
        });

        it('rejects reserved route names', async () => {
            const { statusCode } = await dispatchRoute(routes, 'GET', '/api/skills/bundled');
            expect(statusCode).toBe(200); // bundled route matches first
        });
    });

    // -----------------------------------------------------------------------
    // DELETE /api/skills/:name — delete global skill
    // -----------------------------------------------------------------------

    describe('DELETE /api/skills/:name', () => {
        it('deletes an existing skill', async () => {
            const skillDir = path.join(globalSkillsDir, 'to-delete');
            fs.mkdirSync(skillDir);
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# To Delete\nTest');

            const { statusCode } = await dispatchRoute(routes, 'DELETE', '/api/skills/to-delete');
            expect(statusCode).toBe(204);
            expect(fs.existsSync(skillDir)).toBe(false);
        });

        it('returns 404 for non-existent skill', async () => {
            const { statusCode } = await dispatchRoute(routes, 'DELETE', '/api/skills/missing');
            expect(statusCode).toBe(404);
        });

        it('rejects path traversal', async () => {
            const { statusCode } = await dispatchRoute(routes, 'DELETE', '/api/skills/..%2F..%2Fetc');
            expect(statusCode).toBe(400);
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/skills/config — get global config
    // -----------------------------------------------------------------------

    describe('GET /api/skills/config', () => {
        it('returns empty disabled list when no preferences', async () => {
            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/config');
            expect(statusCode).toBe(200);
            expect(body.globalDisabledSkills).toEqual([]);
            expect(body.globalSkillsDir).toBeTruthy();
        });

        it('returns disabled skills from preferences', async () => {
            const prefs = { globalDisabledSkills: ['skill-a', 'skill-b'] };
            fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify(prefs));

            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/config');
            expect(statusCode).toBe(200);
            expect(body.globalDisabledSkills).toEqual(['skill-a', 'skill-b']);
        });

        it('defaults folder-source fields when no config file exists', async () => {
            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/config');
            expect(statusCode).toBe(200);
            expect(body.globalExtraFolders).toEqual([]);
            expect(body.autoDetectDefaultFolders).toBe(true);
        });

        it('returns configured globalExtraFolders and autoDetectDefaultFolders from the config file', async () => {
            writeConfigFile(configPath, {
                skills: { globalExtraFolders: ['/team/skills', '~/my-skills'], autoDetectDefaultFolders: false },
            } as any);

            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/config');
            expect(statusCode).toBe(200);
            expect(body.globalExtraFolders).toEqual(['/team/skills', '~/my-skills']);
            expect(body.autoDetectDefaultFolders).toBe(false);
        });

        it('falls back to safe defaults when the config file is malformed', async () => {
            fs.writeFileSync(configPath, ':\n  not: [valid: yaml');

            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/config');
            expect(statusCode).toBe(200);
            expect(body.globalExtraFolders).toEqual([]);
            expect(body.autoDetectDefaultFolders).toBe(true);
        });
    });

    // -----------------------------------------------------------------------
    // PUT /api/skills/config — update global config
    // -----------------------------------------------------------------------

    describe('PUT /api/skills/config', () => {
        it('saves disabled skills to preferences', async () => {
            const { statusCode, body } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: ['skill-x'] }
            );
            expect(statusCode).toBe(200);
            expect(body.globalDisabledSkills).toEqual(['skill-x']);

            // Verify written to disk
            const prefs = JSON.parse(fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf-8'));
            expect(prefs.globalDisabledSkills).toEqual(['skill-x']);
        });

        it('rejects invalid payload', async () => {
            const { statusCode } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: 'not-an-array' }
            );
            expect(statusCode).toBe(400);
        });

        it('rejects missing field', async () => {
            const { statusCode } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { something: 'else' }
            );
            expect(statusCode).toBe(400);
        });

        it('persists globalExtraFolders to the config file and echoes them back', async () => {
            const { statusCode, body } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: [], globalExtraFolders: ['/team/skills', '~/extra'] }
            );
            expect(statusCode).toBe(200);
            expect(body.globalExtraFolders).toEqual(['/team/skills', '~/extra']);

            // Verify it round-trips through the config file.
            const written = loadConfigFile(configPath);
            expect(written?.skills?.globalExtraFolders).toEqual(['/team/skills', '~/extra']);
        });

        it('persists autoDetectDefaultFolders toggle to the config file', async () => {
            const { statusCode, body } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: [], autoDetectDefaultFolders: false }
            );
            expect(statusCode).toBe(200);
            expect(body.autoDetectDefaultFolders).toBe(false);
            expect(loadConfigFile(configPath)?.skills?.autoDetectDefaultFolders).toBe(false);
        });

        it('invalidates cached workspace skill lists when folder sources change', async () => {
            skillCache.set(cacheKey(), {
                skills: [{ name: 'stale-skill', source: 'repo' }],
                refreshing: false,
                lastUpdated: Date.now(),
            });

            await dispatchRoute(routes, 'PUT', '/api/skills/config', {
                globalDisabledSkills: [],
                autoDetectDefaultFolders: false,
            });

            expect(skillCache.has(cacheKey())).toBe(false);
        });

        it('preserves unrelated config fields when updating folder sources', async () => {
            writeConfigFile(configPath, {
                skills: { autoUpdate: false, globalExtraFolders: ['/old'] },
            } as any);

            await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: [], globalExtraFolders: ['/new'] }
            );

            const written = loadConfigFile(configPath);
            expect(written?.skills?.autoUpdate).toBe(false);
            expect(written?.skills?.globalExtraFolders).toEqual(['/new']);
        });

        it('does not write the config file when no folder fields are provided', async () => {
            await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: ['skill-x'] }
            );
            expect(fs.existsSync(configPath)).toBe(false);
        });

        it('rejects non-array globalExtraFolders', async () => {
            const { statusCode } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: [], globalExtraFolders: '/single' }
            );
            expect(statusCode).toBe(400);
        });

        it('rejects globalExtraFolders with non-string items', async () => {
            const { statusCode } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: [], globalExtraFolders: ['/ok', 42] }
            );
            expect(statusCode).toBe(400);
        });

        it('rejects non-boolean autoDetectDefaultFolders', async () => {
            const { statusCode } = await dispatchRoute(
                routes, 'PUT', '/api/skills/config',
                { globalDisabledSkills: [], autoDetectDefaultFolders: 'yes' }
            );
            expect(statusCode).toBe(400);
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/skills/effective-paths — structured effective search order
    // -----------------------------------------------------------------------

    describe('GET /api/skills/effective-paths', () => {
        it('returns global-only paths when no workspace is given', async () => {
            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/effective-paths');
            expect(statusCode).toBe(200);
            expect(body.workspaceId).toBeUndefined();
            expect(Array.isArray(body.paths)).toBe(true);
            // Managed global dir is present and every path is global-scoped.
            const managed = body.paths.find((p: any) => p.source === 'managed-global');
            expect(managed).toBeTruthy();
            expect(managed.path).toBe(globalSkillsDir);
            expect(body.paths.every((p: any) => p.scope === 'global')).toBe(true);
            // No workspace-scoped repo path leaks into the global-only view.
            expect(body.paths.some((p: any) => p.source === 'repo')).toBe(false);
        });

        it('reports managed-global status/skillCount from the filesystem', async () => {
            const skillDir = path.join(globalSkillsDir, 'a-skill');
            fs.mkdirSync(skillDir);
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# a-skill\nDesc');

            const { body } = await dispatchRoute(routes, 'GET', '/api/skills/effective-paths');
            const managed = body.paths.find((p: any) => p.source === 'managed-global');
            expect(managed.status).toBe('available');
            expect(managed.skillCount).toBe(1);
        });

        it('includes workspace-scoped repo path when a valid workspace is given', async () => {
            const repoSkillsDir = path.join(workspaceDir, '.github', 'skills', 'repo-skill');
            fs.mkdirSync(repoSkillsDir, { recursive: true });
            fs.writeFileSync(path.join(repoSkillsDir, 'SKILL.md'), '# repo-skill\nDesc');

            const { statusCode, body } = await dispatchRoute(
                routes, 'GET', `/api/skills/effective-paths?workspaceId=${workspaceId}`
            );
            expect(statusCode).toBe(200);
            expect(body.workspaceId).toBe(workspaceId);
            const repo = body.paths.find((p: any) => p.source === 'repo');
            expect(repo).toBeTruthy();
            expect(repo.scope).toBe('workspace');
            expect(repo.status).toBe('available');
            expect(repo.skillCount).toBe(1);
            // Repo-local is ordered before managed-global.
            const repoIdx = body.paths.findIndex((p: any) => p.source === 'repo');
            const managedIdx = body.paths.findIndex((p: any) => p.source === 'managed-global');
            expect(repoIdx).toBeLessThan(managedIdx);
        });

        it('reports each live repo-group member .github/skills for a group id (AC-02)', async () => {
            const memberA = fs.mkdtempSync(path.join(os.tmpdir(), 'group-member-a-'));
            const memberB = fs.mkdtempSync(path.join(os.tmpdir(), 'group-member-b-'));
            try {
                const skillsA = path.join(memberA, '.github', 'skills', 'alpha');
                fs.mkdirSync(skillsA, { recursive: true });
                fs.writeFileSync(path.join(skillsA, 'SKILL.md'), '# alpha\nDesc');
                // memberB has no .github/skills at all.

                const groupStore = createMockProcessStore({
                    initialWorkspaces: [
                        { id: 'ws-member-a', name: 'Member A', rootPath: memberA } as WorkspaceInfo,
                        { id: 'ws-member-b', name: 'Member B', rootPath: memberB } as WorkspaceInfo,
                    ],
                });
                const group = await createRepoGroup(dataDir, groupStore, {
                    name: 'Team',
                    members: ['ws-member-a', 'ws-member-b'],
                });

                const groupRoutes: Route[] = [];
                registerGlobalSkillRoutes(groupRoutes, groupStore, dataDir, {
                    loadConfigFile,
                    updateConfigFile,
                    getConfigFilePath: () => configPath,
                });

                const { statusCode, body } = await dispatchRoute(
                    groupRoutes, 'GET', `/api/skills/effective-paths?workspaceId=${group.id}`
                );
                expect(statusCode).toBe(200);
                expect(body.workspaceId).toBe(group.id);

                const members = body.paths.filter((p: any) => p.source === 'repo-group-member');
                expect(members).toHaveLength(2);
                expect(members[0]).toMatchObject({
                    path: path.join(memberA, '.github', 'skills'),
                    scope: 'workspace',
                    status: 'available',
                    skillCount: 1,
                    sourceRepoId: 'ws-member-a',
                    sourceRepoName: 'Member A',
                });
                expect(members[1]).toMatchObject({
                    path: path.join(memberB, '.github', 'skills'),
                    status: 'missing',
                    sourceRepoId: 'ws-member-b',
                });
                // Members come before the managed global directory.
                expect(body.paths.findIndex((p: any) => p.source === 'repo-group-member'))
                    .toBeLessThan(body.paths.findIndex((p: any) => p.source === 'managed-global'));
            } finally {
                fs.rmSync(memberA, { recursive: true, force: true });
                fs.rmSync(memberB, { recursive: true, force: true });
            }
        });

        it('reports no repo-group-member paths for an ordinary workspace', async () => {
            const { body } = await dispatchRoute(
                routes, 'GET', `/api/skills/effective-paths?workspaceId=${workspaceId}`
            );
            expect(body.paths.some((p: any) => p.source === 'repo-group-member')).toBe(false);
        });

        it('falls back to global-only for an unknown workspace id', async () => {
            const { statusCode, body } = await dispatchRoute(
                routes, 'GET', '/api/skills/effective-paths?workspaceId=nonexistent'
            );
            expect(statusCode).toBe(200);
            expect(body.workspaceId).toBeUndefined();
            expect(body.paths.some((p: any) => p.source === 'repo')).toBe(false);
        });

        it('reflects configured globalExtraFolders with source/status from config', async () => {
            const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-extra-'));
            // A non-existent but absolute host path on the current platform, so it
            // resolves to `missing` rather than being skipped as unresolvable.
            const missingDir = path.join(os.tmpdir(), `global-extra-missing-${Date.now()}`);
            try {
                writeConfigFile(configPath, {
                    skills: { globalExtraFolders: [extraDir, missingDir], autoDetectDefaultFolders: false },
                } as any);

                const { body } = await dispatchRoute(routes, 'GET', '/api/skills/effective-paths');
                const configured = body.paths.filter((p: any) => p.source === 'configured');
                expect(configured).toHaveLength(2);
                expect(configured.find((p: any) => p.path === extraDir).status).toBe('no-skills');
                expect(configured.find((p: any) => p.path === missingDir).status).toBe('missing');
                // auto-detect disabled → no auto-detected entries surface.
                expect(body.paths.some((p: any) => p.source === 'auto-detected')).toBe(false);
            } finally {
                fs.rmSync(extraDir, { recursive: true, force: true });
            }
        });

        it('is not swallowed by the /skills/:name catch-all route', async () => {
            // Ensure a global skill literally named would-be-detail does not shadow the diagnostic.
            const { statusCode, body } = await dispatchRoute(routes, 'GET', '/api/skills/effective-paths');
            expect(statusCode).toBe(200);
            expect(body).toHaveProperty('paths');
            expect(body).not.toHaveProperty('skill');
        });
    });

    // -----------------------------------------------------------------------
    // POST /api/skills/install — install skills globally
    // -----------------------------------------------------------------------

    describe('POST /api/skills/install', () => {
        it('installs bundled skills', async () => {
            const { statusCode, body } = await dispatchRoute(
                routes, 'POST', '/api/skills/install',
                { source: 'bundled', skills: [], replace: false }
            );
            // Result depends on bundled skills availability; we just verify no crash
            expect(statusCode).toBe(200);
            expect(body).toHaveProperty('installed');
        });

        it('replaces existing skills when replace is true', async () => {
            // First install
            await dispatchRoute(
                routes, 'POST', '/api/skills/install',
                { source: 'bundled', replace: true }
            );

            // Second install with replace: true should succeed and overwrite
            const { statusCode, body } = await dispatchRoute(
                routes, 'POST', '/api/skills/install',
                { source: 'bundled', replace: true }
            );
            expect(statusCode).toBe(200);
            expect(body).toHaveProperty('installed');
            expect(body.skipped).toBe(0);
        });

        it('skips existing skills when replace is false', async () => {
            // First install
            const first = await dispatchRoute(
                routes, 'POST', '/api/skills/install',
                { source: 'bundled', replace: true }
            );
            const installedCount = first.body.installed;

            // Second install with replace: false should skip all
            const { statusCode, body } = await dispatchRoute(
                routes, 'POST', '/api/skills/install',
                { source: 'bundled', replace: false }
            );
            expect(statusCode).toBe(200);
            if (installedCount > 0) {
                expect(body.skipped).toBeGreaterThan(0);
                expect(body.installed).toBe(0);
            }
        });
    });

    // -----------------------------------------------------------------------
    // GET /api/workspaces/:id/skills/all — merged skills
    // -----------------------------------------------------------------------

    describe('GET /api/workspaces/:id/skills/all', () => {
        beforeEach(() => {
            writeConfigFile(configPath, { skills: { autoDetectDefaultFolders: false } } as any);
        });

        it('returns global and repo skills with source annotations', async () => {
            // Create a global skill
            const globalSkill = path.join(globalSkillsDir, 'global-skill');
            fs.mkdirSync(globalSkill);
            fs.writeFileSync(path.join(globalSkill, 'SKILL.md'), '# Global Skill\nGlobal description');

            // Create a repo skill
            const repoSkillsDir = path.join(workspaceDir, '.github', 'skills', 'repo-skill');
            fs.mkdirSync(repoSkillsDir, { recursive: true });
            fs.writeFileSync(path.join(repoSkillsDir, 'SKILL.md'), '# Repo Skill\nRepo description');

            const { statusCode, body } = await dispatchRoute(
                routes, 'GET', `/api/workspaces/${workspaceId}/skills/all`
            );
            expect(statusCode).toBe(200);
            expect(body.global).toHaveLength(1);
            expect(body.global[0].name).toBe('global-skill');
            expect(body.global[0].source).toBe('global');
            expect(body.repo).toHaveLength(1);
            expect(body.repo[0].name).toBe('repo-skill');
            expect(body.repo[0].source).toBe('repo');
            expect(body.merged).toHaveLength(2);
            // Names and frontmatter only: the `/` menu does not need SKILL.md bodies.
            for (const skill of [...body.global, ...body.repo, ...body.merged]) {
                expect(skill).not.toHaveProperty('promptBody');
            }
        });

        it('repo skill overrides global skill with same name', async () => {
            // Create same-named skill in both global and repo
            const globalSkill = path.join(globalSkillsDir, 'shared-skill');
            fs.mkdirSync(globalSkill);
            fs.writeFileSync(path.join(globalSkill, 'SKILL.md'), '# Shared\nGlobal version');

            const repoSkillsDir = path.join(workspaceDir, '.github', 'skills', 'shared-skill');
            fs.mkdirSync(repoSkillsDir, { recursive: true });
            fs.writeFileSync(path.join(repoSkillsDir, 'SKILL.md'), '# Shared\nRepo version');

            const { statusCode, body } = await dispatchRoute(
                routes, 'GET', `/api/workspaces/${workspaceId}/skills/all`
            );
            expect(statusCode).toBe(200);
            // merged should have only one "shared-skill" — from repo
            expect(body.merged).toHaveLength(1);
            expect(body.merged[0].source).toBe('repo');
        });

        it('returns 404 for unknown workspace', async () => {
            const { statusCode } = await dispatchRoute(
                routes, 'GET', '/api/workspaces/nonexistent/skills/all'
            );
            expect(statusCode).toBe(404);
        });

        it('serves repeat requests from the skill cache until it is cleared', async () => {
            const first = path.join(globalSkillsDir, 'first-skill');
            fs.mkdirSync(first);
            fs.writeFileSync(path.join(first, 'SKILL.md'), '# First\nFirst description');
            const url = `/api/workspaces/${workspaceId}/skills/all`;

            const cold = await dispatchRoute(routes, 'GET', url);
            expect(cold.body.merged.map((s: any) => s.name)).toEqual(['first-skill']);
            expect(skillCache.has(cacheKey())).toBe(true);

            // A new skill on disk is not rescanned while the cache is fresh.
            const second = path.join(globalSkillsDir, 'second-skill');
            fs.mkdirSync(second);
            fs.writeFileSync(path.join(second, 'SKILL.md'), '# Second\nSecond description');
            const warm = await dispatchRoute(routes, 'GET', url);
            expect(warm.body.merged.map((s: any) => s.name)).toEqual(['first-skill']);

            skillCache.clear();
            const reloaded = await dispatchRoute(routes, 'GET', url);
            expect(reloaded.body.merged.map((s: any) => s.name).sort()).toEqual(['first-skill', 'second-skill']);
        });

        it('hides EnDev-xDpu from /skills/all when the workspace is ineligible', async () => {
            const globalSkill = path.join(globalSkillsDir, ENDEV_XDPU_SKILL_NAME);
            fs.mkdirSync(globalSkill);
            fs.writeFileSync(path.join(globalSkill, 'SKILL.md'), '# EnDev xDPU');
            const statusPath = getRepoDataPath(dataDir, workspaceId, ENDEV_STATUS_CACHE_FILE);
            fs.mkdirSync(path.dirname(statusPath), { recursive: true });
            fs.writeFileSync(statusPath, JSON.stringify({
                workspaceId,
                workspaceRoot: workspaceDir,
                eligible: false,
                reason: 'not-native-wsl',
                nativeWsl: false,
                xDpuWorkspace: true,
                hasSetupFiles: true,
                setupFiles: ['.endev'],
                checkedAt: new Date().toISOString(),
                cached: false,
            }));

            const { statusCode, body } = await dispatchRoute(
                routes, 'GET', `/api/workspaces/${workspaceId}/skills/all`
            );
            const names = body.merged.map((s: any) => s.name);

            expect(statusCode).toBe(200);
            expect(names).not.toContain(ENDEV_XDPU_SKILL_NAME);
        });

        it('shows EnDev-xDpu and EnDev plugin skills from /skills/all when the workspace is eligible', async () => {
            const globalSkill = path.join(globalSkillsDir, ENDEV_XDPU_SKILL_NAME);
            fs.mkdirSync(globalSkill);
            fs.writeFileSync(path.join(globalSkill, 'SKILL.md'), '# EnDev xDPU');
            const pluginSkillFolder = path.join(workspaceDir, '.endev', 'copilot', 'skills');
            const pluginSkill = path.join(pluginSkillFolder, 'endev-plugin-skill');
            fs.mkdirSync(pluginSkill, { recursive: true });
            fs.writeFileSync(path.join(pluginSkill, 'SKILL.md'), '# EnDev Plugin Skill');
            const statusPath = getRepoDataPath(dataDir, workspaceId, ENDEV_STATUS_CACHE_FILE);
            fs.mkdirSync(path.dirname(statusPath), { recursive: true });
            fs.writeFileSync(statusPath, JSON.stringify({
                workspaceId,
                workspaceRoot: workspaceDir,
                eligible: true,
                reason: 'eligible',
                nativeWsl: true,
                xDpuWorkspace: true,
                hasSetupFiles: true,
                setupFiles: ['.endev'],
                pluginSkillFolder,
                checkedAt: new Date().toISOString(),
                cached: false,
            }));

            const { statusCode, body } = await dispatchRoute(
                routes, 'GET', `/api/workspaces/${workspaceId}/skills/all`
            );
            const names = body.merged.map((s: any) => s.name);

            expect(statusCode).toBe(200);
            expect(names).toContain(ENDEV_XDPU_SKILL_NAME);
            expect(names).toContain('endev-plugin-skill');
        });
    });
});
