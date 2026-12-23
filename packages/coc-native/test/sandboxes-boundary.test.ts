/** The sandbox operations over the built addon: the golden cases, sync and async. */

import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { getFileCategory, runSandboxOp, runSandboxOpSync, ThreadRunReports } from '../src';

interface GoldenCase {
    op: string;
    args: object;
    host: Record<string, { $throw?: string } | undefined>;
    calls: Array<{ op: string; args: unknown[] }>;
    result?: unknown;
    error?: string;
    fails?: boolean;
}

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/sandboxes/golden.json'), 'utf8')
    .replace(/<([a-z])\*(\d+)>/g, (_, letter, length) => letter.repeat(Number(length)))) as { now: string; cases: GoldenCase[] };

describe('native sandbox operations', () => {
    it.each([
        ['async', runSandboxOp],
        ['sync', (op: string, args: object, host: Record<string, () => unknown>, context: object) => runSandboxOpSync(op, args, context, host)],
    ] as const)('answer as the TypeScript did (%s)', async (_, run) => {
        for (const entry of golden.cases) {
            const calls: GoldenCase['calls'] = [];
            const host = Object.fromEntries(['git', 'ai', 'command', 'log'].map(op => [op, (...args: unknown[]) => {
                calls.push({ op, args });
                const answer = entry.host[op];
                if (answer?.$throw) throw new Error(answer.$throw);
                return answer;
            }]));
            const at = `${entry.op} ${JSON.stringify(entry.args).slice(0, 200)}`;
            let result: unknown;
            let error: string | undefined;
            try {
                result = await run(entry.op, entry.args, host, { now: golden.now });
            } catch (err) {
                error = (err as Error).message;
            }
            if (entry.fails) {
                expect(error, at).toBeTruthy();
                continue;
            }
            expect(result, at).toEqual(entry.result);
            expect(error, at).toBe(entry.error);
            expect(calls, at).toEqual(entry.calls);
        }
    });

    it('raises the very error the chat store raised, and keeps the reporter usable', async () => {
        const failure = new Error('database is locked');
        let broken = true;
        const reports = new ThreadRunReports({ parent: () => { if (broken) throw failure; } });
        const report = { projectId: 'p', parentProcessId: 'c', key: 'k', summary: '', link: {} };
        await expect(reports.report(report, { nowMs: 0 })).rejects.toBe(failure);
        broken = false;
        expect(await reports.report(report, { nowMs: 0 })).toMatchObject({ state: 'failed' });
        await reports.endPass({ nowMs: 0, batching: {}, running: [] });
    });

    it('classifies files by MIME type, then by name', () => {
        const category = (mime: string, ...names: string[]) => names.map(name => getFileCategory(mime, name));
        expect(category('image/png', 'a.txt', 'x')).toEqual(['image', 'image']);
        expect(category('text/x-log', 'a.bin')).toEqual(['text']);
        expect(category('application/json', 'a')).toEqual(['text']);
        expect(category('application/octet-stream', 'a.TS', 'Dockerfile', 'dir/Makefile', 'a.b.zip', 'noext', '')).toEqual(['text', 'text', 'text', 'binary', 'binary', 'binary']);
        expect(category('application/pdf', 'dir/Makefile', 'a.md')).toEqual(['binary', 'text']);
    });
});
