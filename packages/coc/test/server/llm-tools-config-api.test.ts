/**
 * Tests for the llm-tools-config API routes:
 * - GET /api/workspaces/:id/llm-tools-config
 * - PUT /api/workspaces/:id/llm-tools-config
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../src/server/shared/router';
import { registerApiRoutes } from '../../src/server/core/api-handler';
import type { Route } from '../../src/server/types';
import { createMockProcessStore } from './helpers/mock-process-store';
import { getEffectiveLlmToolRegistry, getEffectiveDefaultDisabledTools } from '../../src/server/llm-tools/llm-tool-registry';

// ============================================================================
// Mock loadDefaultMcpConfig (required by registerApiRoutes)
// ============================================================================

const mockLoadDefaultMcpConfig = vi.hoisted(() => vi.fn());
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, loadDefaultMcpConfig: mockLoadDefaultMcpConfig };
});

// ============================================================================
// Test Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json: () => any; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyStr = Buffer.concat(chunks).toString('utf-8');
                    resolve({
                        status: res.statusCode || 0,
                        body: bodyStr,
                        json: () => JSON.parse(bodyStr),
                        headers: res.headers,
                    });
                });
            },
        );
        req.on('error', reject);
        if (options.body) { req.write(options.body); }
        req.end();
    });
}

// ============================================================================
// Test Suite
// ============================================================================

describe('LLM Tools Config API endpoints', () => {
    let server: http.Server;
    let port: number;
    let mockStore: ReturnType<typeof createMockProcessStore>;
    let tmpDir: string;

    const WORKSPACE_ID = 'ws-llm-tools-1';
    // AC-04: a repo group is an ordinary registry workspace with a `group-` id and
    // no git checkout, so it must ride the same per-workspace routes as a repo.
    const GROUP_ID = 'group-llm-tools-demo';

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tools-api-'));
        // Create the repos directory structure for preferences
        fs.mkdirSync(path.join(tmpDir, 'repos', WORKSPACE_ID), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'repos', GROUP_ID), { recursive: true });

        const groupWorkspace = { id: GROUP_ID, name: 'LLM Tools Group', rootPath: path.join(tmpDir, 'repos', GROUP_ID) };
        mockStore = createMockProcessStore({
            initialWorkspaces: [
                { id: WORKSPACE_ID, name: 'LLM Tools Project', rootPath: '/projects/llm-tools' },
                groupWorkspace,
            ],
        });
        (mockStore as any).searchConversations = vi.fn();
        (mockStore.getWorkspaces as any).mockResolvedValue([
            { id: WORKSPACE_ID, name: 'LLM Tools Project', rootPath: '/projects/llm-tools' },
            groupWorkspace,
        ]);

        mockLoadDefaultMcpConfig.mockReturnValue({ mcpServers: {} });

        const routes: Route[] = [];
        registerApiRoutes(routes, mockStore, undefined, tmpDir);
        const handleRequest = createRouter({ routes, spaHtml: '<html></html>' });
        server = http.createServer(handleRequest);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as any).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        (mockStore as any).searchConversations = vi.fn();
        // Clean preferences files between tests
        const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
        if (fs.existsSync(prefsPath)) fs.unlinkSync(prefsPath);
        const groupPrefsPath = path.join(tmpDir, 'repos', GROUP_ID, 'preferences.json');
        if (fs.existsSync(groupPrefsPath)) fs.unlinkSync(groupPrefsPath);
        const globalPrefsPath = path.join(tmpDir, 'preferences.json');
        if (fs.existsSync(globalPrefsPath)) fs.unlinkSync(globalPrefsPath);
    });

    const base = () => `http://127.0.0.1:${port}`;

    // ========================================================================
    // GET /api/workspaces/:id/llm-tools-config
    // ========================================================================

    describe('GET /api/workspaces/:id/llm-tools-config', () => {
        it('returns 404 when workspace not found', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/llm-tools-config`);
            expect(res.status).toBe(404);
        });

        // AC-04: short-lived HTTP cache so a cold reload within the TTL skips the round-trip.
        it('sets a short-lived private Cache-Control header on the 200', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            expect(res.headers['cache-control']).toBe('private, max-age=60');
        });

        it('does not set Cache-Control on the 404 unknown-workspace response', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/llm-tools-config`);
            expect(res.status).toBe(404);
            expect(res.headers['cache-control']).toBeUndefined();
        });

        it('returns all tools from the registry', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.tools).toHaveLength(getEffectiveLlmToolRegistry({ cronEnabled: false, llmToolSystemOneEnabled: true, toolScriptingEnabled: true, queryPullRequestToolEnabled: true }).length);
            const names = data.tools.map((t: any) => t.name);
            expect(names).toContain('tavily_web_search');
            expect(names).toContain('suggest_follow_ups');
            expect(names).toContain('run_tool_script');
            expect(names).toContain('system_one');
            expect(names).not.toContain('get_work_item');
            expect(names).not.toContain('create_update_work_item');
            expect(names).not.toContain('create_bug');
            expect(names).not.toContain('scheduleWakeup');
            expect(names).toContain('query_pull_request');
        });

        it('returns registry defaults when no preferences are set', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.disabledLlmTools).toEqual(getEffectiveDefaultDisabledTools());
            expect(data.disabledLlmTools).toContain('tavily_web_search');
            for (const name of ['sentinel_jobs']) {
                expect(data.disabledLlmTools).toContain(name);
                expect(data.tools.find((t: any) => t.name === name)?.enabledByDefault).toBe(false);
            }
            expect(data.disabledLlmTools).not.toContain('create_update_work_item');
            expect(data.disabledLlmTools).not.toContain('get_work_item');
            expect(data.disabledLlmTools).not.toContain('create_bug');
        });

        it('returns custom disabled list from preferences', async () => {
            // Pre-write preferences
            const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
            fs.writeFileSync(prefsPath, JSON.stringify({ disabledLlmTools: ['memory', 'ask_user'] }));

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.disabledLlmTools).toEqual(['memory', 'ask_user']);
        });

        it('filters stale create_bug from saved disabled-tool preferences', async () => {
            const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
            fs.writeFileSync(prefsPath, JSON.stringify({ disabledLlmTools: ['create_bug', 'ask_user'] }));

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            expect(res.json().disabledLlmTools).toEqual(['ask_user']);
        });

        it('returns empty disabled list when explicitly set to empty', async () => {
            fs.writeFileSync(
                path.join(tmpDir, 'preferences.json'),
                JSON.stringify({ global: { } }),
            );
            const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
            fs.writeFileSync(prefsPath, JSON.stringify({ disabledLlmTools: [] }));

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.disabledLlmTools).toEqual([]);
        });

        it('each tool entry has required metadata', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            const data = res.json();
            for (const tool of data.tools) {
                expect(tool.name).toBeTruthy();
                expect(tool.label).toBeTruthy();
                expect(tool.description).toBeTruthy();
                expect(typeof tool.enabledByDefault).toBe('boolean');
            }
        });

        it('attaches compact param metadata derived from tool schemas', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            const data = res.json();
            const byName = (n: string) => data.tools.find((t: any) => t.name === n);

            // Single required array param -> compact `[...]` shape.
            expect(byName('suggest_follow_ups').params).toEqual([
                { name: 'suggestions', type: '[...]', required: true },
            ]);

            // Mixed required/optional primitives preserve declaration order.
            expect(byName('get_conversation').params).toEqual([
                { name: 'processId', type: 'string', required: true },
                { name: 'maxChars', type: 'number', required: false },
                { name: 'includeToolCalls', type: 'boolean', required: false },
                { name: 'fromTurn', type: 'number', required: false },
                { name: 'toTurn', type: 'number', required: false },
            ]);

            // Array param on an always-present tool -> compact `[...]` shape.
            // (Object `{...}` and typeless `any` derivation are covered by the
            // llm-tool-parameters unit tests.)
            const askUser = byName('ask_user').params as Array<{ name: string; type: string; required: boolean }>;
            expect(askUser.find(p => p.name === 'questions')).toEqual({ name: 'questions', type: '[...]', required: true });
        });

        it('preserves the existing tool contract fields unchanged', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            const data = res.json();
            const registryBase = getEffectiveLlmToolRegistry({ cronEnabled: false });
            for (const expected of registryBase) {
                const tool = data.tools.find((t: any) => t.name === expected.name);
                expect(tool).toBeTruthy();
                expect(tool.label).toBe(expected.label);
                expect(tool.description).toBe(expected.description);
                expect(tool.enabledByDefault).toBe(expected.enabledByDefault);
            }
        });

        it('reports conversation retrieval availability from the process store', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.json().conversationRetrievalAvailable).toBe(true);
        });

        it('reports conversation retrieval unavailable when the store cannot search conversations', async () => {
            delete (mockStore as any).searchConversations;

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);

            expect(res.json().conversationRetrievalAvailable).toBe(false);
        });
    });

    // ========================================================================
    // PUT /api/workspaces/:id/llm-tools-config
    // ========================================================================

    describe('PUT /api/workspaces/:id/llm-tools-config', () => {
        it('returns 404 when workspace not found', async () => {
            const res = await request(`${base()}/api/workspaces/unknown-ws/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: [] }),
            });
            expect(res.status).toBe(404);
        });

        it('returns 400 when disabledLlmTools field is absent', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({}),
            });
            expect(res.status).toBe(400);
            expect(res.json().error).toContain('disabledLlmTools');
        });

        it('returns 400 when disabledLlmTools is not an array', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: 'tavily_web_search' }),
            });
            expect(res.status).toBe(400);
        });

        it('returns 400 when disabledLlmTools array contains non-string items', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['tavily_web_search', 42] }),
            });
            expect(res.status).toBe(400);
        });

        it('saves disabledLlmTools and returns updated config', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['tavily_web_search', 'memory'] }),
            });
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.disabledLlmTools).toEqual(['tavily_web_search', 'memory']);
            expect(data.tools).toHaveLength(getEffectiveLlmToolRegistry({ cronEnabled: false, llmToolSystemOneEnabled: true, toolScriptingEnabled: true, queryPullRequestToolEnabled: true }).length);
            expect(data.conversationRetrievalAvailable).toBe(true);
            // The PUT response carries the same additive param metadata as GET.
            const followUps = data.tools.find((t: any) => t.name === 'suggest_follow_ups');
            expect(followUps.params).toEqual([{ name: 'suggestions', type: '[...]', required: true }]);
        });

        it('persists disabledLlmTools to disk', async () => {
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['ask_user'] }),
            });

            const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
            const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf-8'));
            expect(prefs.disabledLlmTools).toEqual(['ask_user']);
        });

        it('saves empty array to enable all tools', async () => {
            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: [] }),
            });
            expect(res.status).toBe(200);
            expect(res.json().disabledLlmTools).toEqual([]);
        });

        it('preserves other preferences when updating disabledLlmTools', async () => {
            // Pre-set some other prefs
            const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
            fs.writeFileSync(prefsPath, JSON.stringify({ lastModel: 'gpt-4', disabledLlmTools: ['tavily_web_search'] }));

            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['memory'] }),
            });

            const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf-8'));
            expect(prefs.lastModel).toBe('gpt-4');
            expect(prefs.disabledLlmTools).toEqual(['memory']);
        });

        it('filters stale create_bug when saving disabled-tool preferences', async () => {
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['suggest_follow_ups', 'create_bug'] }),
            });

            const res = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            expect(res.json().disabledLlmTools).toEqual(['suggest_follow_ups']);

            const prefsPath = path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');
            const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf-8'));
            expect(prefs.disabledLlmTools).toEqual(['suggest_follow_ups']);
        });
    });

    // ========================================================================
    // approvalRequiredLlmTools (opt-in approval gate setting)
    // ========================================================================

    describe('approvalRequiredLlmTools', () => {
        const url = () => `${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`;
        const prefsPath = () => path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json');

        it('GET defaults to no required approvals and flags gateable tools', async () => {
            const res = await request(url());
            expect(res.status).toBe(200);
            const data = res.json();
            expect(data.approvalRequiredLlmTools).toEqual([]);
            const byName = new Map(data.tools.map((t: any) => [t.name, t]));
            expect(byName.get('mcp_call')).toMatchObject({ enabledByDefault: true, approvalGateable: true });
            expect(data.disabledLlmTools).not.toContain('mcp_call');
            expect(data.disabledLlmTools).not.toContain('run_tool_script');
            expect((byName.get('send_to_conversation') as any).approvalGateable).toBe(true);
            expect((byName.get('ask_user') as any).approvalGateable).toBe(false);
            expect((byName.get('suggest_follow_ups') as any).approvalGateable).toBe(false);
        });

        it('PUT with only approvalRequiredLlmTools saves it and leaves disabledLlmTools untouched', async () => {
            fs.writeFileSync(prefsPath(), JSON.stringify({ disabledLlmTools: ['tavily_web_search'] }));
            const res = await request(url(), {
                method: 'PUT',
                body: JSON.stringify({ approvalRequiredLlmTools: ['send_to_conversation'] }),
            });
            expect(res.status).toBe(200);
            expect(res.json().approvalRequiredLlmTools).toEqual(['send_to_conversation']);
            expect(res.json().disabledLlmTools).toEqual(['tavily_web_search']);

            const prefs = JSON.parse(fs.readFileSync(prefsPath(), 'utf-8'));
            expect(prefs.approvalRequiredLlmTools).toEqual(['send_to_conversation']);
            expect(prefs.disabledLlmTools).toEqual(['tavily_web_search']);
        });

        it('PUT with only disabledLlmTools leaves approvalRequiredLlmTools untouched', async () => {
            fs.writeFileSync(prefsPath(), JSON.stringify({ approvalRequiredLlmTools: ['get_conversation'] }));
            await request(url(), { method: 'PUT', body: JSON.stringify({ disabledLlmTools: [] }) });
            const prefs = JSON.parse(fs.readFileSync(prefsPath(), 'utf-8'));
            expect(prefs.approvalRequiredLlmTools).toEqual(['get_conversation']);
        });

        it('drops ask_user and suggest_follow_ups from the saved list', async () => {
            const res = await request(url(), {
                method: 'PUT',
                body: JSON.stringify({ approvalRequiredLlmTools: ['ask_user', 'suggest_follow_ups', 'send_to_conversation'] }),
            });
            expect(res.json().approvalRequiredLlmTools).toEqual(['send_to_conversation']);
        });

        it('rejects a non-array approvalRequiredLlmTools', async () => {
            const res = await request(url(), {
                method: 'PUT',
                body: JSON.stringify({ approvalRequiredLlmTools: 'send_to_conversation' }),
            });
            expect(res.status).toBe(400);
        });

        it('rejects non-string approvalRequiredLlmTools items', async () => {
            const res = await request(url(), {
                method: 'PUT',
                body: JSON.stringify({ approvalRequiredLlmTools: [1] }),
            });
            expect(res.status).toBe(400);
        });

        it('keeps the setting independent per workspace', async () => {
            await request(url(), {
                method: 'PUT',
                body: JSON.stringify({ approvalRequiredLlmTools: ['send_to_conversation'] }),
            });
            const other = await request(`${base()}/api/workspaces/${GROUP_ID}/llm-tools-config`);
            expect(other.json().approvalRequiredLlmTools).toEqual([]);
        });

        it('PUT persists explicit mcp_call approval on and off', async () => {
            const off = await request(url(), { method: 'PUT', body: JSON.stringify({ approvalRequiredLlmTools: ['get_conversation'] }) });
            expect(off.json().approvalRequiredLlmTools).toEqual(['get_conversation']);
            expect(JSON.parse(fs.readFileSync(prefsPath(), 'utf-8'))).toMatchObject({
                approvalRequiredLlmTools: ['get_conversation'], approvalOptOutLlmTools: [],
            });
            expect((await request(url())).json().approvalRequiredLlmTools).toEqual(['get_conversation']);

            const on = await request(url(), { method: 'PUT', body: JSON.stringify({ approvalRequiredLlmTools: ['get_conversation', 'mcp_call'] }) });
            expect(on.json().approvalRequiredLlmTools).toEqual(['get_conversation', 'mcp_call']);
            expect(JSON.parse(fs.readFileSync(prefsPath(), 'utf-8')).approvalOptOutLlmTools).toEqual([]);
            expect((await request(url())).json().approvalRequiredLlmTools).toEqual(['get_conversation', 'mcp_call']);

            await request(url(), { method: 'PUT', body: JSON.stringify({ disabledLlmTools: [] }) });
            expect((await request(url())).json().approvalRequiredLlmTools).toEqual(['get_conversation', 'mcp_call']);
            const cleared = await request(url(), { method: 'PUT', body: JSON.stringify({ approvalRequiredLlmTools: [] }) });
            expect(cleared.json().approvalRequiredLlmTools).toEqual([]);
            expect((await request(url())).json().approvalRequiredLlmTools).toEqual([]);
        });
    });

    // ========================================================================
    // AC-04: repo-group workspaces
    // ========================================================================

    describe('repo-group workspaces', () => {
        const groupPrefsPath = () => path.join(tmpDir, 'repos', GROUP_ID, 'preferences.json');

        it('keeps independent opt-in tool choices for group and member owners', async () => {
            const repoUrl = `${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`;
            const groupUrl = `${base()}/api/workspaces/${GROUP_ID}/llm-tools-config`;
            expect((await request(groupUrl)).json().disabledLlmTools).toContain('tavily_web_search');
            expect((await request(groupUrl)).json().disabledLlmTools).toContain('sentinel_jobs');

            for (const disabledLlmTools of [['sentinel_jobs'], ['tavily_web_search'], []]) {
                const put = await request(groupUrl, {
                    method: 'PUT', body: JSON.stringify({ disabledLlmTools }),
                });
                expect(put.status).toBe(200);
                expect(put.json().disabledLlmTools).toEqual(disabledLlmTools);
                expect((await request(groupUrl)).json().disabledLlmTools).toEqual(disabledLlmTools);
                expect((await request(repoUrl)).json().disabledLlmTools).toEqual(getEffectiveDefaultDisabledTools());
            }
            await request(repoUrl, {
                method: 'PUT', body: JSON.stringify({ disabledLlmTools: ['tavily_web_search', 'sentinel_jobs'] }),
            });
            expect((await request(repoUrl)).json().disabledLlmTools).toEqual(['tavily_web_search', 'sentinel_jobs']);
            expect((await request(groupUrl)).json().disabledLlmTools).toEqual([]);
        });

        it('GET returns the tool registry for a group id', async () => {
            const res = await request(`${base()}/api/workspaces/${GROUP_ID}/llm-tools-config`);
            expect(res.status).toBe(200);
            expect(res.json().tools).toHaveLength(getEffectiveLlmToolRegistry({ cronEnabled: false, llmToolSystemOneEnabled: true, toolScriptingEnabled: true, queryPullRequestToolEnabled: true }).length);
        });

        it('PUT round-trips disabledLlmTools through the group preferences file', async () => {
            const put = await request(`${base()}/api/workspaces/${GROUP_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['ask_user', 'memory'] }),
            });
            expect(put.status).toBe(200);
            expect(put.json().disabledLlmTools).toEqual(['ask_user', 'memory']);

            // Written under ~/.coc/repos/<groupId>/preferences.json, not the group root.
            const prefs = JSON.parse(fs.readFileSync(groupPrefsPath(), 'utf-8'));
            expect(prefs.disabledLlmTools).toEqual(['ask_user', 'memory']);

            const get = await request(`${base()}/api/workspaces/${GROUP_ID}/llm-tools-config`);
            expect(get.status).toBe(200);
            expect(get.json().disabledLlmTools).toEqual(['ask_user', 'memory']);
        });

        // Group settings must affect only the group's own chats — a member repo
        // that happens to share the server keeps whatever it had.
        it('does not touch a repo workspace preferences file', async () => {
            await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['tavily_web_search'] }),
            });
            await request(`${base()}/api/workspaces/${GROUP_ID}/llm-tools-config`, {
                method: 'PUT',
                body: JSON.stringify({ disabledLlmTools: ['memory'] }),
            });

            const repoPrefs = JSON.parse(fs.readFileSync(path.join(tmpDir, 'repos', WORKSPACE_ID, 'preferences.json'), 'utf-8'));
            expect(repoPrefs.disabledLlmTools).toEqual(['tavily_web_search']);
            const repoGet = await request(`${base()}/api/workspaces/${WORKSPACE_ID}/llm-tools-config`);
            expect(repoGet.json().disabledLlmTools).toEqual(['tavily_web_search']);
        });
    });
});


describe('installed canvas extension live settings', () => {
    let server: http.Server;
    let baseUrl: string;
    let tmpDir: string;
    let enabled: boolean;
    const names = ['list_canvas_capabilities', 'manage_canvas', 'invoke_canvas_action'];

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-extension-settings-'));
        const store = createMockProcessStore({ initialWorkspaces: [
            { id: 'repo', name: 'Repo', rootPath: tmpDir },
            { id: 'group-demo', name: 'Group', rootPath: tmpDir },
        ] });
        const routes: Route[] = [];
        registerApiRoutes(routes, store, undefined, tmpDir, undefined, undefined, false, () => ({
            canvasExtensionsEnabled: enabled, canvasEnabled: false, excalidrawEnabled: false,
            kustoEnabled: false, chatStyleSelectorEnabled: false, chatProviderSwitchingEnabled: false,
            defaultChatStyle: 'default',
        }));
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as import('net').AddressInfo).port}`;
    });
    beforeEach(() => { enabled = false; });
    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('GET and PUT follow live changes for repos and groups while ordinary canvases stay off', async () => {
        for (const value of [false, true, false]) {
            enabled = value;
            for (const workspaceId of ['repo', 'group-demo']) {
                const url = `${baseUrl}/api/workspaces/${workspaceId}/llm-tools-config`;
                for (const options of [{}, { method: 'PUT', body: JSON.stringify({ disabledLlmTools: [] }) }]) {
                    const res = await request(url, options);
                    expect(res.status).toBe(200);
                    const tools = res.json().tools;
                    for (const name of names) expect(tools.some((t: any) => t.name === name)).toBe(value);
                    expect(tools.some((t: any) => t.name === 'write_artifact')).toBe(false);
                    if (value) {
                        expect(tools.find((t: any) => t.name === 'list_canvas_capabilities').params).toEqual([]);
                        const manage = tools.find((t: any) => t.name === 'manage_canvas').params;
                        expect(manage).toContainEqual({ name: 'action', type: 'string', required: true });
                        expect(manage).toContainEqual({ name: 'input', type: '{...}', required: false });
                    }
                }
            }
        }
    });

    it('keeps disabled extension tools scoped to their workspace', async () => {
        enabled = true;
        const repo = `${baseUrl}/api/workspaces/repo/llm-tools-config`;
        const group = `${baseUrl}/api/workspaces/group-demo/llm-tools-config`;
        await request(repo, { method: 'PUT', body: JSON.stringify({ disabledLlmTools: ['manage_canvas'] }) });
        await request(group, { method: 'PUT', body: JSON.stringify({ disabledLlmTools: [] }) });
        expect((await request(repo)).json().disabledLlmTools).toEqual(['manage_canvas']);
        expect((await request(group)).json().disabledLlmTools).toEqual([]);
        enabled = false;
        const hidden = (await request(repo)).json();
        expect(hidden.tools.some((t: any) => names.includes(t.name))).toBe(false);
        expect(hidden.disabledLlmTools).toEqual(['manage_canvas']);
        enabled = true;
        expect((await request(repo)).json().disabledLlmTools).toEqual(['manage_canvas']);
    });
});
