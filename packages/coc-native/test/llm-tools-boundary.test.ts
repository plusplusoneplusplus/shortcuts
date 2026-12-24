/** The LLM tools over the built addon: the golden cases, and errors across the boundary. */

import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { llmToolDefinition, runLlmTool, runLlmToolSync, type LlmToolHost } from '../src';

interface GoldenCase {
    tool: string;
    args: unknown;
    host: Record<string, unknown>;
    context?: object;
    calls: Array<{ op: string; args: unknown[] }>;
    result?: unknown;
    error?: string;
}

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/llm_tools/golden.json'), 'utf8')
    .replace(/<x\*(\d+)>/g, (_, length) => 'x'.repeat(Number(length)))) as {
    now: number; processId: string; maxCommentLength: number; reads: string[]; cases: GoldenCase[];
};
const context = { nowMs: golden.now, processId: golden.processId, maxLength: golden.maxCommentLength };

/** Random ids written as the golden does. */
const plain = (value: unknown): unknown => value === undefined ? undefined : JSON.parse(JSON.stringify(value)
    .replace(/\b(dec_|cron_|wakeup_)[0-9a-f]{12,16}\b/g, '$1<id>')
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, '<id>'));

function goldenHost({ host }: GoldenCase) {
    const calls: GoldenCase['calls'] = [];
    const operations = new Proxy<LlmToolHost>({}, {
        get: (_, op: string) => (...args: unknown[]) => {
            if (!golden.reads.includes(op)) calls.push({ op, args });
            const recorded = host[op] as { $by?: Record<string, unknown> } | undefined;
            const answer = (recorded?.$by ? recorded.$by[args.find(arg => (arg as string) in recorded.$by!) as string] : recorded) as { $throw?: string; name?: string } | undefined;
            if (typeof answer?.$throw === 'string') throw Object.assign(new Error(answer.$throw), answer.name ? { name: answer.name } : {});
            return answer;
        },
    });
    return { calls, operations };
}

describe('native LLM tools', () => {
    it.each([['async', runLlmTool], ['sync', runLlmToolSync]] as const)('answers as the TypeScript tools did (%s)', async (_, run) => {
        for (const entry of golden.cases) {
            const { calls, operations } = goldenHost(entry);
            const at = `${entry.tool} ${JSON.stringify(entry.args).slice(0, 200)}`;
            let result: unknown;
            let error: string | undefined;
            try {
                // The plan of a question, which coc then carried out.
                const op = entry.tool === 'ask_user' ? 'askUser.plan' : entry.tool;
                result = await run(op, entry.args, { ...context, ...entry.context }, operations);
            } catch (err) {
                error = (err as Error).message;
            }
            expect(plain(result), at).toEqual(entry.result);
            expect(error, at).toBe(entry.error);
            expect(plain(calls), at).toEqual(entry.calls);
        }
    });

    it('rethrows the very error a host operation raised', async () => {
        const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        const host = { 'pad.set': () => { throw failure; } };
        await expect(runLlmTool('pad_set', { key: 'k' }, {}, host)).rejects.toBe(failure);
        expect(() => runLlmToolSync('pad_set', { key: 'k' }, {}, host)).toThrow(failure);
    });

    it('waits for asynchronous host operations', async () => {
        const host = { 'servers.list': async () => { await new Promise(resolve => setTimeout(resolve, 5)); return [{ id: 'local' }]; }, 'servers.projectDefault': () => undefined };
        expect(await runLlmTool('list_remote_servers', {}, {}, host)).toEqual({ servers: [{ id: 'local' }] });
    });

    it('names an unknown tool or host operation', async () => {
        expect(() => llmToolDefinition('nope')).toThrow('no native definition for LLM tool nope');
        await expect(runLlmTool('nope', {})).rejects.toThrow('unknown LLM tool: nope');
        await expect(runLlmTool('pad_set', {})).rejects.toThrow('native call host has no operation pad.set');
    });
});
