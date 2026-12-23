/**
 * N-API boundary test for whole dream runs: replays
 * `rust/core/tests/fixtures/dream_run/golden.json` (what coc's TypeScript run
 * did) through `DreamStore.run`, so its requests, answers, thrown errors and
 * stored lists are checked as coc sees them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DreamStore, type DreamChatTurn, type DreamRunHost, type DreamRunJob } from '../src/dreams';
import { NativeDatabase } from '../src/sqlite';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any[] = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'dream_run', 'golden.json'), 'utf8'),
);

const toTurn = (turn: any): DreamChatTurn => ({
    ...turn, timestamp: new Date(turn.timestamp), ...(turn.deletedAt ? { deletedAt: new Date(turn.deletedAt) } : {}), timeline: [],
});

/** The job coc's queue task becomes. */
function jobOf({ payload: { kind: _kind, ...payload }, config, processId }: any): DreamRunJob {
    return { ...payload, ...(config.model ? { model: config.model } : {}), ...(processId ? { parentProcessId: processId } : {}) };
}

describe('dream runs', () => {
    for (const scenario of golden) {
        it(`runs like the TypeScript did: ${scenario.name}`, async () => {
            const db = new NativeDatabase(':memory:');
            let asked: unknown[] = [];
            let steps: any[] = [];
            const thrown = new Set<unknown>();
            const fail = (message: string): never => {
                const error = new Error(message);
                thrown.add(error);
                throw error;
            };
            const turns = new Map<string, any[] | undefined>(scenario.chats.map((c: any) => [c.entry.id, c.turns]));
            const store = new DreamStore({ db, onRunChanged: run => asked.push({ changed: run }) });
            const host: DreamRunHost = {
                listChats: async query => {
                    asked.push({ chats: query });
                    return scenario.readError ? fail(scenario.readError) : scenario.chats.map((c: any) => c.entry);
                },
                readTurns: async id => {
                    asked.push({ turns: id });
                    return turns.get(id)?.map(toTurn);
                },
                runStep: async (request, onProcessStarted) => {
                    asked.push({ step: { ...request, systemPrompt: `system:${request.purpose}` } });
                    const step = steps.shift();
                    if (step.wipe) db.exec("DELETE FROM documents WHERE collection = 'dreams'");
                    if (step.started) onProcessStarted(step.started);
                    return step.error ? fail(step.error) : { processId: step.processId, response: step.response };
                },
            };
            try {
                for (const run of scenario.runs) {
                    asked = [];
                    steps = [...run.steps];
                    for (const [id, more] of Object.entries<any[]>(run.addTurns ?? {})) turns.set(id, [...turns.get(id)!, ...more]);
                    store.setClockForTesting(run.nowMs, run.suffixes);
                    const outcome = await store.run(jobOf(run.task), host).then(result => ({ result }), (error: Error) => ({ error }));
                    if (run.error) {
                        const { error } = outcome as { error: Error };
                        expect(error.message).toBe(run.error);
                        // The caller gets its own error object back.
                        if ([...thrown].some(e => (e as Error).message === run.error)) expect(thrown).toContain(error);
                    } else {
                        expect(JSON.stringify((outcome as any).result)).toBe(JSON.stringify(run.result));
                    }
                    expect(asked).toEqual(run.asked);
                    expect(db.prepare("SELECT id, json FROM documents WHERE collection = 'dreams' ORDER BY id").all()).toEqual(run.rows);
                }
            } finally {
                db.close();
            }
        });
    }
});
