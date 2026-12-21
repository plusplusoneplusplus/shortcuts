import { describe, expect, it } from 'vitest';
import {
    codexCatalogModels,
    codexNormalizeModel,
    codexRateLimitsQuota,
    createCodexExecTurn,
} from '../src/index';

describe('Codex service through the addon', () => {
    it('reads a turn: session, inventory, reply text, usage', () => {
        const turn = createCodexExecTurn(1000);
        expect(turn.push(JSON.stringify({ type: 'thread.started', thread_id: 't1' }), 5)).toEqual([
            { kind: 'sessionId', text: 't1' },
            { kind: 'inventory' },
        ]);
        expect(turn.push(JSON.stringify({ type: 'agent_message.delta', item_id: 'm', delta: 'Hi' }), 5))
            .toEqual([{ kind: 'chunk', text: 'Hi' }]);
        expect(turn.push(JSON.stringify({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Hi there' } }), 5))
            .toEqual([{ kind: 'chunk', text: ' there' }]);
        turn.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } }), 5);
        expect(turn.response).toBe('Hi there');
        expect(JSON.parse(turn.tokenUsage!)).toEqual({
            inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
            totalTokens: 10, turnCount: 1, tokenLimit: 1000, currentTokens: 10,
        });
        expect(turn.finish()).toEqual([]);
    });

    it('reports failures and refuses non-JSON input', () => {
        const turn = createCodexExecTurn();
        expect(turn.tokenUsage).toBeNull();
        expect(turn.push(JSON.stringify({ type: 'turn.failed', error: { message: 'quota' } }), 1))
            .toEqual([{ kind: 'inventory' }, { kind: 'fail', text: 'quota' }]);
        expect(() => turn.push('{', 1)).toThrow('event is not JSON');
        expect(() => turn.enriched('nope', 1)).toThrow('parameters is not JSON');
        expect(turn.enriched('{}', 1)).toEqual([]);
    });

    it('stamps tool records with the given clock', () => {
        const turn = createCodexExecTurn();
        turn.push(JSON.stringify({ type: 'item.started', item: { id: 'c', type: 'commandExecution', command: 'ls', status: 'inProgress' } }), 10);
        expect(turn.activeToolCount).toBe(1);
        turn.push(JSON.stringify({ type: 'item.completed', item: { id: 'c', type: 'commandExecution', command: 'ls', exitCode: 0, status: 'completed' } }), 20);
        expect(turn.activeToolCount).toBe(0);
        expect(JSON.parse(turn.toolCalls)).toMatchObject([{ id: 'c', name: 'shell', status: 'completed', startTime: 10, endTime: 20 }]);
    });

    it('normalizes models, maps the catalog and the quota', () => {
        expect(codexNormalizeModel(undefined)).toBeUndefined();
        expect(codexNormalizeModel('claude-opus-4.6')).toBeUndefined();
        expect(codexNormalizeModel('gpt-5.2')).toBe('gpt-5.2');
        expect(codexCatalogModels('{"models":[]}')).toEqual([{ id: 'codex-default', name: 'Codex Provider Default' }]);
        expect(() => codexCatalogModels('not json')).toThrow('codex debug models output is not JSON');
        expect(codexRateLimitsQuota(undefined)).toEqual({ quotaSnapshots: {} });
        expect(codexRateLimitsQuota({ rateLimits: { limitId: 'x', primary: { usedPercent: 40 } } }).quotaSnapshots.five_hour)
            .toMatchObject({ usedRequests: 40, remainingPercentage: 0.6 });
    });
});
