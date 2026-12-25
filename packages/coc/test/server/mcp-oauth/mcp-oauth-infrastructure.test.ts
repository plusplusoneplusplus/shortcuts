import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setHomeDirectoryOverride } from '../../../src/agents';
import { createMcpOauthOps } from '../../../src/server/mcp-oauth/mcp-oauth-ops';
import { createMcpOauthInfrastructure, nativeTeamsMcpServerUrls } from '../../../src/server/mcp-oauth/mcp-oauth-infrastructure';

describe('createMcpOauthInfrastructure', () => {
    it('without coc-server says why no sign-in can start', async () => {
        const infra = createMcpOauthInfrastructure();
        expect(infra.refreshTimer).toBeUndefined();
        const refusal = 'MCP sign-ins need CoC\'s Rust server';
        await expect(infra.manager.addPending({ requestId: '1', serverName: 's', serverUrl: 'u' })).rejects.toThrow(refusal);
        await expect(infra.manager.listPending()).rejects.toThrow(refusal);
        // Asked before the server's config is read and before a stored sign-in is cleared.
        await expect(createMcpOauthOps({ manager: infra.manager, aiService: { createClient: async () => { throw new Error('not asked'); } } as never }).start!({ serverName: 's', force: true })).rejects.toThrow(refusal);
        infra.dispose();
    });

    describe('with autoRefresh', () => {
        let tmpHome: string;

        beforeEach(() => {
            tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-infra-autoref-'));
        });

        afterEach(() => {
            try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
        });

        it('starts a refresh timer when autoRefresh.enabled is true', () => {
            const infra = createMcpOauthInfrastructure({
                autoRefresh: { enabled: true, homeDir: tmpHome, intervalMs: 60_000, runOnStart: false },
            });
            try {
                expect(infra.refreshTimer).toBeDefined();
                expect(typeof infra.refreshTimer!.stop).toBe('function');
                expect(typeof infra.refreshTimer!.runNow).toBe('function');
            } finally {
                infra.dispose();
            }
        });

        it('does not start a refresh timer when autoRefresh.enabled is false', () => {
            const infra = createMcpOauthInfrastructure({
                autoRefresh: { enabled: false, homeDir: tmpHome },
            });
            expect(infra.refreshTimer).toBeUndefined();
            infra.dispose();
        });

        it('dispose stops the refresh timer', async () => {
            const infra = createMcpOauthInfrastructure({
                autoRefresh: { enabled: true, homeDir: tmpHome, intervalMs: 60_000, runOnStart: false },
            });
            expect(infra.refreshTimer).toBeDefined();
            infra.dispose();
            // After dispose, runNow should still work (manager + cache are pure)
            // but no new ticks should fire — covered by the timer test suite.
            const result = await infra.refreshTimer!.runNow();
            expect(result.dedup.groups).toBe(0);
        });
    });

    describe('nativeTeamsMcpServerUrls', () => {
        let tmpHome: string;

        beforeEach(() => {
            tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-infra-teams-'));
            setHomeDirectoryOverride(tmpHome);
        });

        afterEach(() => {
            setHomeDirectoryOverride(null);
            fs.rmSync(tmpHome, { recursive: true, force: true });
        });

        it('lists only the configured Microsoft Teams HTTP server', () => {
            fs.mkdirSync(path.join(tmpHome, '.copilot'), { recursive: true });
            fs.writeFileSync(path.join(tmpHome, '.copilot', 'mcp-config.json'), JSON.stringify({
                mcpServers: {
                    'Microsoft Teams': { type: 'http', url: 'https://teams.example.com/mcp' },
                    Other: { type: 'http', url: 'https://other.example.com/mcp' },
                    Local: { type: 'stdio', command: 'node' },
                },
            }));
            expect(nativeTeamsMcpServerUrls()).toEqual(['https://teams.example.com/mcp']);
        });

        it('is empty without an MCP config', () => {
            expect(nativeTeamsMcpServerUrls()).toEqual([]);
        });
    });
});
