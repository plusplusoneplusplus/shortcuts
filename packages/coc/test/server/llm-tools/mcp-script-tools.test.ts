/**
 * Tests for the run_tool_script MCP scope with the connections in this
 * process, and for its SDK sessions and tool filter.
 */
import { describe, it, expect, vi } from 'vitest';
import * as os from 'os';
import { createExcludedMcpToolFilter, McpScriptScope } from '../../../src/server/llm-tools/mcp-script-tools';
import * as sdkMcp from '../../../src/server/llm-tools/sdk-mcp-client';
import { mcpScriptScopeSuite } from './mcp-script-scope-suite';

mcpScriptScopeSuite('McpScriptScope');

describe('SDK-backed extension HTTP MCP dispatch', () => {
    it.each(['success', 'failure', 'denied'] as const)(
        'uses SDK metadata, policy-filtered raw names and complete %s results without script-token lookup', async resultType => {
        const result = {
            resultType, textResultForLlm: 'Complete text',
            ...(resultType === 'success' ? {} : { error: 'Visible failure' }),
            structuredContent: { rows: [{ value: 1 }] },
            binaryResultsForLlm: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
            toolTelemetry: { properties: { marker: 'preserved' } },
        };
        const execute = vi.fn(async () => result);
        const session: sdkMcp.SdkMcpSession = {
            disconnect: vi.fn(async () => {}),
            rpc: {
                mcp: { list: vi.fn(async () => ({ servers: [] })), listTools: vi.fn(async () => ({ tools: [] })) },
                tools: {
                    initializeAndValidate: vi.fn(async () => ({})),
                    getCurrentMetadata: vi.fn(async () => ({ tools: [
                        { name: 'native-model-read', description: 'Read', mcpServerName: 'native', mcpToolName: 'read',
                            input_schema: { type: 'object' } },
                        { name: 'native-model-secret', description: 'Secret', mcpServerName: 'native', mcpToolName: 'secret' },
                    ] })),
                    execute,
                },
            },
        };
        const invoke = vi.spyOn(sdkMcp, 'withSdkMcpSession').mockImplementation(async (_options, body) => body(session));
        try {
            const s = new McpScriptScope({ servers: { native: { type: 'http', url: 'https://example.test/mcp', tools: ['read'] } },
                completeResults: true, workingDirectory: os.tmpdir() });
            expect(await s.listTools('native')).toEqual([{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]);
            expect(JSON.parse(await s.callTool('native', 'read', { query: 'sample' }))).toEqual(result);
            expect(execute).toHaveBeenCalledExactlyOnceWith({ name: 'native-model-read', arguments: { query: 'sample' } });
            expect(invoke.mock.calls[0][0].workingDirectory).toBe(os.tmpdir());
            await expect(s.callTool('native', 'secret', {})).rejects.toThrow('tool-not-allowed');
            expect(invoke).toHaveBeenCalledTimes(2);
        } finally { invoke.mockRestore(); }
    });
});

describe('createExcludedMcpToolFilter', () => {
    it('is undefined when nothing is excluded', () => {
        expect(createExcludedMcpToolFilter(undefined)).toBeUndefined();
        expect(createExcludedMcpToolFilter([])).toBeUndefined();
    });

    it('matches Copilot, Claude and slash names but not bare or other-server names', () => {
        const allowed = createExcludedMcpToolFilter(['a-x', 'mcp__a__y', 'a/z', 'w', 'b-w'])!;
        expect([allowed('a', 'x'), allowed('a', 'y'), allowed('a', 'z')]).toEqual([false, false, false]);
        expect(allowed('a', 'w')).toBe(true);
        expect(allowed('b', 'x')).toBe(true);
    });
});
