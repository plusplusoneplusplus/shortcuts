/** The chat rules answer through the addon what the TypeScript they replaced did. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    activeChatSession, advanceChatSession, ChatRuleError, checkCompactable, checkRewindable, initializeProcessDatabase, NativeDatabase,
    NativeQueueStore, pendingSteerRefusal, planChatPatch, readAutomationSource, readPrAutoFix, readQuestionAnswers, usageAfterCompaction,
} from '../src';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Op = Record<string, any> & { op: string };
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/chat_rules/golden.json'), 'utf8')) as {
    cases: Array<{ op: Op; value: unknown }>;
};

const rules: Record<string, (op: Op) => unknown> = {
    compactGuard: op => checkCompactable(op as never),
    rewindGuard: op => checkRewindable(op as never),
    compactionUsage: op => usageAfterCompaction(op.prior, op.result, op.tokensRemoved),
    steerRefusal: op => pendingSteerRefusal(op.message, op.provider),
    answers: op => ({ answers: readQuestionAnswers(op.answers) }),
    chatPatch: op => planChatPatch(op.patch, op.metadata, op.browserEnabled),
    activeSession: op => activeChatSession(op.stored, op.provider, op.sessionId),
    advanceSession: op => advanceChatSession(op.current, op as never),
    prAutoFix: op => readPrAutoFix(op.value),
    automationSource: op => readAutomationSource(op.context),
};

function answer(op: Op): unknown {
    try {
        return rules[op.op](op) ?? null;
    } catch (error) {
        if (!(error instanceof ChatRuleError)) {throw error;}
        const { status, message, code, fields } = error;
        return { error: { status, message, code: code ?? null, ...(fields ? { fields } : {}) } };
    }
}

describe('chat rules', () => {
    it.each(Object.keys(rules))('%s matches every recorded case', name => {
        const cases = golden.cases.filter(({ op }) => op.op === name);
        expect(cases.length).toBeGreaterThan(20);
        for (const { op, value } of cases) {
            expect(answer(op), JSON.stringify(op)).toEqual(value);
        }
    });

    it('drops the finished tasks of a deleted chat', () => {
        const db = new NativeDatabase(':memory:');
        initializeProcessDatabase(db);
        const queue = new NativeQueueStore(db);
        const add = (id: string, status: string, payload: object) =>
            queue.upsertQueueTask({ id, repoId: 'r', type: 'chat', priority: 'normal', status, createdAt: 1, payload, config: {} });
        add('t1', 'completed', {});
        add('t2', 'failed', { processId: 'queue_t1' });
        add('t3', 'queued', { processId: 'queue_t1' });
        expect(queue.removeFinishedTasksOf('queue_t1')).toBe(2);
        expect(queue.getQueueTasks().map(task => task.id)).toEqual(['t3']);
        db.close();
    });
});
