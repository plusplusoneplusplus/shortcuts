import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
    claudeCliArgs,
    claudeExceptionLog,
    claudeToolInventory,
    createRuntimeToolInventory,
    findClaudeCatalogModel,
    getCopilotContextTierForModel,
    loadNativeAgentRules,
    readClaudeCliModels,
    resolveModelForProvider,
} from '../src/agent-rules';
import { createClaudeRun } from '../src/claude-cli';

interface GoldenCase { op: string; args: unknown; answer?: unknown; error?: string }
const fixture = (name: string) => JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', name, 'golden.json'), 'utf8'),
);
const golden: GoldenCase[] = [...fixture('agent_rules'), ...fixture('agent_tools'), ...fixture('agent_wsl'), ...fixture('agent_sessions'), ...fixture('claude_query').rules, ...fixture('codex_service').rules];

describe('agent rules through the addon', () => {
    it('answers every recorded case as the TypeScript did', () => {
        const { agentRule } = loadNativeAgentRules();
        for (const { op, args, answer, error } of golden) {
            if (error !== undefined) {
                expect(() => agentRule(op, JSON.stringify(args)), `${op} ${JSON.stringify(args)}`).toThrow(error);
                continue;
            }
            expect(agentRule(op, JSON.stringify(args)) ?? undefined, `${op} ${JSON.stringify(args)}`).toBe(JSON.stringify(answer));
        }
    });

    it('leaves callbacks, environment and WSL objects out of the CLI flags', () => {
        const wsl: Record<string, unknown> = {};
        wsl.self = wsl;
        const options = { model: 'opus', canUseTool: () => true, hooks: { Stop: [] }, env: { SECRET: 's' }, wsl };
        expect(claudeCliArgs(options)).toEqual(['--model=opus', '--permission-prompt-tool=stdio']);
        expect(() => claudeCliArgs({ plugins: [{ type: 'remote' }] } as object)).toThrow('Unsupported plugin type: remote');
    });

    it('follows a run to its end', () => {
        const run = createClaudeRun(true);
        run.input();
        expect(run.message('{"type":"system","subtype":"session_state_changed","state":"running"}')).toEqual({ deliver: true });
        expect(run.message('{"type":"result","is_error":true,"errors":["boom"]}')).toEqual({ deliver: true, ceiling: 'arm' });
        expect(run.ended).toBe(false);
        expect(run.exitError('exited')).toBe('Claude Code returned an error result: boom');
        expect(run.message('{"type":"system","subtype":"session_state_changed","state":"idle"}').ceiling).toBe('clear');
        expect(run.ended).toBe(true);
        expect(run.exitError('Claude Code process exited with code 0')).toBeNull();
    });

    it('returns the caller\'s own catalog entry', () => {
        const catalog = [{ id: 'default', description: 'Sonnet 4.6' }, { id: 'opus' }];
        expect(findClaudeCatalogModel(catalog, 'claude-opus-4-7')).toBe(catalog[1]);
        expect(findClaudeCatalogModel(catalog, 'gpt-5.5')).toBeUndefined();
    });

    it('handles absent models', () => {
        expect(resolveModelForProvider('claude', undefined)).toEqual({ coerced: false });
        expect(getCopilotContextTierForModel(undefined)).toBeUndefined();
    });

    it('tells a line that is no model answer from a malformed answer', () => {
        expect(readClaudeCliModels('not json')).toBeUndefined();
        expect(readClaudeCliModels('{"type":"system"}')).toBeUndefined();
    });

    it('survives schemas that JSON cannot hold', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        const tool = { name: 'loop', description: 'd', inputSchema: cyclic };
        expect(claudeToolInventory({ tools: ['mcp__coc_llm_tools__loop'] }, [tool]).tools.every(t => t.inputSchema === undefined)).toBe(true);
        const inventory = createRuntimeToolInventory('copilot', [{ ...tool, source: 'coc' }], [{ source: 'coc', status: 'complete' }]);
        expect(inventory).toMatchObject({ tools: [], truncated: true });
    });

    it('redacts the request texts from a thrown error', () => {
        const fields = claudeExceptionLog(
            Object.assign(new Error('failed on my secret prompt', { cause: 'token-abcdef' }), { code: 'E1' }),
            { mcpServerNames: ['docs'] },
            { prompt: 'my secret prompt', mcpServers: { docs: { env: { KEY: 'token-abcdef' } } } },
        );
        expect(fields).toMatchObject({ mcpServerNames: ['docs'] });
        const text = JSON.stringify(fields);
        expect(text).toContain('E1');
        expect(text).not.toContain('my secret prompt');
        expect(text).not.toContain('token-abcdef');
    });
});
