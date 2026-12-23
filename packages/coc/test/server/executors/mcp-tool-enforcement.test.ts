/**
 * MCP Tool Enforcement Unit Tests (AC-04)
 *
 * Verifies the per-repo MCP allow-list resolution used by the dashboard
 * chat/session executors:
 *   - resolveChatMcpServersForWorkspace: workspace + per-repo prefs lookup.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MCPServerConfig } from '../../../src/agents';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { setHomeDirectoryOverride, clearMcpConfigCache } from '../../../src/agents';
import { resolveChatMcpServersForWorkspace } from '../../../src/server/executors/mcp-tool-enforcement';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';

// ----------------------------------------------------------------------------
// resolveChatMcpServersForWorkspace (workspace + prefs lookup)
// ----------------------------------------------------------------------------

function makeStoreWithWorkspace(ws: WorkspaceInfo | undefined): ProcessStore {
    return {
        getWorkspaces: async () => (ws ? [ws] : []),
    } as unknown as ProcessStore;
}

describe('resolveChatMcpServersForWorkspace', () => {
    let tmpHome: string;
    let tmpWorkspace: string;
    let tmpData: string;

    beforeEach(() => {
        tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-enf-home-'));
        tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-enf-ws-'));
        tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-enf-data-'));
        setHomeDirectoryOverride(tmpHome);
        clearMcpConfigCache();

        fs.mkdirSync(path.join(tmpHome, '.copilot'), { recursive: true });
        fs.writeFileSync(
            path.join(tmpHome, '.copilot', 'mcp-config.json'),
            JSON.stringify({
                mcpServers: {
                    srv: { command: 'srv-bin' },
                },
            }),
        );
    });

    afterEach(() => {
        setHomeDirectoryOverride(null);
        clearMcpConfigCache();
        fs.rmSync(tmpHome, { recursive: true, force: true });
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
        fs.rmSync(tmpData, { recursive: true, force: true });
    });

    it('returns undefined without a workspaceId', async () => {
        const store = makeStoreWithWorkspace(undefined);
        const result = await resolveChatMcpServersForWorkspace({
            store,
            dataDir: tmpData,
            workspaceId: undefined,
            workingDirectory: tmpWorkspace,
        });
        expect(result).toBeUndefined();
    });

    it('reads enabledMcpTools from per-repo prefs and applies it', async () => {
        const ws: WorkspaceInfo = {
            id: 'ws-1',
            name: 'ws',
            rootPath: tmpWorkspace,
            enabledMcpServers: null,
        } as WorkspaceInfo;
        writeRepoPreferences(tmpData, 'ws-1', { enabledMcpTools: { srv: ['kept_tool'] } });

        const store = makeStoreWithWorkspace(ws);
        const result = await resolveChatMcpServersForWorkspace({
            store,
            dataDir: tmpData,
            workspaceId: 'ws-1',
            workingDirectory: tmpWorkspace,
        });
        expect(result!.srv.tools).toEqual(['kept_tool']);
    });

    it('honors the server-level allow-list from the workspace record', async () => {
        const ws: WorkspaceInfo = {
            id: 'ws-2',
            name: 'ws',
            rootPath: tmpWorkspace,
            enabledMcpServers: [],
        } as WorkspaceInfo;

        const store = makeStoreWithWorkspace(ws);
        const result = await resolveChatMcpServersForWorkspace({
            store,
            dataDir: tmpData,
            workspaceId: 'ws-2',
            workingDirectory: tmpWorkspace,
        });
        // Every server disabled → empty map (disable all MCP servers).
        expect(result).toEqual({});
    });

    it('still resolves via the working directory when the workspace lookup throws', async () => {
        const store = {
            getWorkspaces: async () => { throw new Error('store down'); },
        } as unknown as ProcessStore;
        const result = await resolveChatMcpServersForWorkspace({
            store,
            dataDir: tmpData,
            workspaceId: 'ws-3',
            workingDirectory: tmpWorkspace,
        });
        // Falls back to working-directory resolution; the global config still
        // resolves the configured server with all tools enabled.
        expect(result!.srv.tools).toEqual(['*']);
    });
});
