import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
    claudeExceptionLog,
    claudeToolInventory,
    createRuntimeToolInventory,
    findClaudeCatalogModel,
    getCopilotContextTierForModel,
    loadNativeAgentRules,
    readClaudeCliModels,
    resolveModelForProvider,
} from '../src/agent-rules';

interface GoldenCase { op: string; args: unknown; answer?: unknown }
const golden: GoldenCase[] = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'agent_rules', 'golden.json'), 'utf8'),
);

describe('agent rules through the addon', () => {
    it('answers every recorded case as the TypeScript did', () => {
        const { agentRule } = loadNativeAgentRules();
        for (const { op, args, answer } of golden) {
            expect(agentRule(op, JSON.stringify(args)) ?? undefined, `${op} ${JSON.stringify(args)}`).toBe(JSON.stringify(answer));
        }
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
