import { sendError, sendJSON } from '../core/api-handler';
import { parseBodyOrReject } from '../shared/handler-utils';
import type { Route } from '../types';
import { readRepoPreferences, writeRepoPreferences } from './repository';
import type { PerRepoPreferences, SkillUsageEntry } from './schema';

/**
 * Skill usage tracking under a workspace's preferences. Reading and writing
 * the preferences themselves is SettingService (USER / WORKSPACE scope).
 */
export function registerPreferencesRoutes(routes: Route[], dataDir: string): void {
    // ------------------------------------------------------------------
    // GET /api/workspaces/:id/preferences/skill-usage — Read skill usage
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/preferences\/skill-usage$/,
        handler: async (req, res, match) => {
            const parsed = new URL(req.url ?? '/', 'http://localhost');
            const skillName = parsed.searchParams.get('skillName') ?? undefined;
            const since = parsed.searchParams.get('since') ?? undefined;

            if (since && Number.isNaN(Date.parse(since))) {
                return sendError(res, 400, '`since` must be an ISO date-time string');
            }

            const repoId = decodeURIComponent(match![1]);
            const usageMap = readRepoPreferences(dataDir, repoId).skillUsageMap ?? {};
            const usage: SkillUsageEntry[] = Object.entries(usageMap)
                .filter(([name]) => !skillName || name === skillName)
                .filter(([, timestamp]) => !since || timestamp >= since)
                .sort((a, b) => b[1].localeCompare(a[1]))
                .map(([name, timestamp]) => ({ skillName: name, timestamp }));

            sendJSON(res, 200, { usage });
        },
    });

    // ------------------------------------------------------------------
    // PATCH /api/workspaces/:id/preferences/skill-usage — Record a skill usage
    // ------------------------------------------------------------------
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/workspaces\/([^/]+)\/preferences\/skill-usage$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!body || typeof body.skillName !== 'string' || body.skillName.length === 0) {
                return sendError(res, 400, '`skillName` is required');
            }

            const repoId = decodeURIComponent(match![1]);
            const skillName: string = body.skillName;
            const existingRepo = readRepoPreferences(dataDir, repoId);
            const timestamp = new Date().toISOString();
            const usageMap = { ...(existingRepo.skillUsageMap ?? {}), [skillName]: timestamp };
            const merged: PerRepoPreferences = { ...existingRepo, skillUsageMap: usageMap };
            writeRepoPreferences(dataDir, repoId, merged);
            sendJSON(res, 200, { skillName, timestamp });
        },
    });

    // ------------------------------------------------------------------
    // GET /api/workspaces/:id/preferences/commit-skill-usage — Read commit-scoped skill usage
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/preferences\/commit-skill-usage$/,
        handler: async (req, res, match) => {
            const parsed = new URL(req.url ?? '/', 'http://localhost');
            const skillName = parsed.searchParams.get('skillName') ?? undefined;
            const since = parsed.searchParams.get('since') ?? undefined;

            if (since && Number.isNaN(Date.parse(since))) {
                return sendError(res, 400, '`since` must be an ISO date-time string');
            }

            const repoId = decodeURIComponent(match![1]);
            const usageMap = readRepoPreferences(dataDir, repoId).commitSkillUsageMap ?? {};
            const usage: SkillUsageEntry[] = Object.entries(usageMap)
                .filter(([name]) => !skillName || name === skillName)
                .filter(([, timestamp]) => !since || timestamp >= since)
                .sort((a, b) => b[1].localeCompare(a[1]))
                .map(([name, timestamp]) => ({ skillName: name, timestamp }));

            sendJSON(res, 200, { usage });
        },
    });

    // ------------------------------------------------------------------
    // PATCH /api/workspaces/:id/preferences/commit-skill-usage — Record a commit-scoped skill usage
    // ------------------------------------------------------------------
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/workspaces\/([^/]+)\/preferences\/commit-skill-usage$/,
        handler: async (req, res, match) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!body || typeof body.skillName !== 'string' || body.skillName.length === 0) {
                return sendError(res, 400, '`skillName` is required');
            }

            const repoId = decodeURIComponent(match![1]);
            const skillName: string = body.skillName;
            const existingRepo = readRepoPreferences(dataDir, repoId);
            const timestamp = new Date().toISOString();
            const usageMap = { ...(existingRepo.commitSkillUsageMap ?? {}), [skillName]: timestamp };
            const merged: PerRepoPreferences = { ...existingRepo, commitSkillUsageMap: usageMap };
            writeRepoPreferences(dataDir, repoId, merged);
            sendJSON(res, 200, { skillName, timestamp });
        },
    });
}
