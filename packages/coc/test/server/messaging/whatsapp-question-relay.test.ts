import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboundWAMessage } from '@plusplusoneplusplus/coc-connector/whatsapp';
import { WhatsAppBindings } from '../../../src/server/messaging/whatsapp-bindings';
import { WhatsAppCommandRouter, type WhatsAppRouterDeps } from '../../../src/server/messaging/whatsapp-command-router';
import { createWhatsAppQuestionTransport } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppNotConnectedError } from '../../../src/server/messaging/whatsapp-messaging-manager';
import { AskUserQuestionRelayHub, QUESTION_RELAY_TEXT } from '../../../src/server/messaging/ask-user-relay';
import { createAskUserTool, type AskUserPostedResult, type AskUserQuestion } from '../../../src/server/llm-tools/ask-user-tool';
import { createPostedAnswers } from './helpers/posted-answers';
import { getRepoDataPath } from '../../../src/server/paths';
import { TaskQueueManager } from '@plusplusoneplusplus/forge';

describe('WhatsApp ask_user question relay', () => {
    let dir: string;
    let bindings: WhatsAppBindings;
    let send: ReturnType<typeof vi.fn>;
    let react: ReturnType<typeof vi.fn>;
    let enqueue: ReturnType<typeof vi.fn>;
    let connected: boolean;
    let hub: AskUserQuestionRelayHub;
    let router: WhatsAppCommandRouter;
    let sent = 0;
    let answers: ReturnType<typeof createPostedAnswers>;
    const store = {
        getWorkspaces: vi.fn().mockResolvedValue([{ id: 'ws-a', name: 'Alpha' }]),
        getAllProcesses: vi.fn().mockResolvedValue([]),
        getProcess: vi.fn().mockResolvedValue(undefined),
        updateProcess: vi.fn().mockResolvedValue(undefined),
    };
    const inbound = (text: string, messageId: string, quotedMessageId?: string): InboundWAMessage => ({
        chatJid: 'group@g.us', senderJid: 'group@g.us', fromMe: true, messageId, text,
        ...(quotedMessageId ? { quotedMessageId } : {}),
    });

    function makeHub() {
        const next = new AskUserQuestionRelayHub({ store: store as any, submitAnswers: (...args) => answers.submit(...args) });
        next.register(createWhatsAppQuestionTransport({
            bindings, connected: () => connected, groupJid: () => 'group@g.us', send,
        }));
        return next;
    }

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-question-relay-'));
        bindings = new WhatsAppBindings(dir);
        await bindings.restore(store);
        bindings.selectRepo('ws-a');
        connected = true;
        sent = 0;
        answers = createPostedAnswers();
        store.getProcess.mockImplementation(async (id: string) => answers.process(id));
        send = vi.fn(async () => `sent-${++sent}`);
        react = vi.fn().mockResolvedValue(undefined);
        const queue = new TaskQueueManager();
        enqueue = vi.fn(async (workspaceId, prompt, mode, processId, id) => queue.enqueue({
            id, repoId: workspaceId, processId, type: 'chat', priority: 'normal', config: {},
            payload: { kind: 'chat', workspaceId, prompt, mode: mode ?? 'ask', relayRequestId: id },
        }).id);
        hub = makeHub();
        router = new WhatsAppCommandRouter({
            store: store as unknown as WhatsAppRouterDeps['store'], bindings, groupJid: () => 'group@g.us',
            enqueue, getTask: id => queue.getTask(id), send, react, questions: hub,
        });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    /** Start a WhatsApp request, then have its turn call ask_user. */
    async function askFromRequest(questions: AskUserQuestion[], mode: 'ask' | 'autopilot' = 'ask') {
        await router.handle(inbound('please help', 'request'));
        const [, , , processId, taskId] = enqueue.mock.calls.at(-1)!;
        const emitted: string[] = [];
        const tool = createAskUserTool({
            computeTurnIndex: () => 1,
            emitQuestions: (payloads, control) => {
                emitted.push(...payloads.map(p => p.questionId));
                if (!control) answers.post(processId, payloads);
                // Mirrors the executor: only Ask turns carry a relay request id.
                if (mode === 'ask') hub.relay({ processId, requestId: taskId, questions: payloads.filter(p => !p.approval), control });
            },
        });
        const { batchId } = await tool.tool.handler({ questions }) as AskUserPostedResult;
        return { tool, result: answers.resultFor(batchId), batchId, processId, emitted };
    }

    async function askFromJob(processId = 'job', requestId = 'job-turn') {
        const emitted: string[] = [];
        const tool = createAskUserTool({
            computeTurnIndex: () => 1,
            emitQuestions: (questions, control) => {
                emitted.push(...questions.map(q => q.questionId));
                answers.post(processId, questions);
                hub.relay({ processId, requestId, origin: { connector: 'whatsapp', chatKey: 'group@g.us' }, questions, control });
            },
        });
        const { batchId } = await tool.tool.handler({ questions: [{ question: 'Color?', type: 'text' }] }) as AskUserPostedResult;
        return { tool, result: answers.resultFor(batchId), batchId, emitted };
    }

    it.each([4000, 4020, 4050, 4090])('keeps the whole reply hint in the final chunk at draft length %s', async length => {
        const { result } = await askFromRequest([{ type: 'textarea', question: 'Review', defaultValue: 'x'.repeat(length) }]);
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        const parts = send.mock.calls.map(([text]) => text as string);
        expect(parts.at(-1)).toContain('Reply "send" to use this draft, reply with your full edited text, or "skip"');
        expect(parts.every(part => part.length <= 4096)).toBe(true);
        await router.handle(inbound('send', 'draft-answer', `sent-${sent}`));
        expect((await result)[0]).toMatchObject({ edited: false });
    });

    it('chunks long drafts with the hint last and accepts send unchanged', async () => {
        const draft = 'Hi Alex,\n' + 'Full draft line\n'.repeat(700);
        const { result } = await askFromRequest([{ type: 'textarea', question: 'Review this draft', defaultValue: draft }]);
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        const parts = send.mock.calls.map(([text]) => text as string).filter(text => text.includes('Review this draft') || text.includes('> ') || text.includes('"send"'));
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.every(part => part.length <= 4096)).toBe(true);
        expect(parts.join('')).toContain(draft.split('\n').map(line => `> ${line}`).join('\n'));
        expect(parts.at(-1)).toContain('Reply "send"');
        await router.handle(inbound('send', 'draft-answer', `sent-${sent}`));
        expect((await result)[0]).toMatchObject({ answer: draft, edited: false });
    });

    it('relays jobs without connector receipts, keeps selection, and answers two jobs by question id', async () => {
        bindings.selectTopic('ws-a', 'dispatcher');
        const a = await askFromJob('job-a');
        const b = await askFromJob('job-b');
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(2));
        expect(send.mock.calls[0][1]).toBeUndefined();
        expect(bindings.isKnownMessage('sent-1')).toBe(true);
        await router.handle(inbound('select repo Alpha', 'select'));
        await router.handle(inbound('blue', 'answer-b', 'sent-2'));
        await router.handle(inbound('red', 'answer-a', 'sent-1'));
        expect((await b.result)[0].answer).toBe('blue');
        expect((await a.result)[0].answer).toBe('red');
        expect(enqueue).not.toHaveBeenCalled();
        expect(bindings.topic('ws-a')).toBeNull();
    });

    it('keeps a disconnected job question in the dashboard and does not re-post on reconnect', async () => {
        connected = false;
        const { batchId } = await askFromJob();
        await new Promise(resolve => setTimeout(resolve, 0));
        connected = true;
        expect(send).not.toHaveBeenCalled();
        expect(answers.openBatches).toEqual([batchId]);
    });

    it('reports a job question answered in the dashboard as already answered', async () => {
        const { batchId } = await askFromJob();
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        answers.answerElsewhere(batchId);
        await router.handle(inbound('red', 'late-job', 'sent-1'));
        expect(send).toHaveBeenLastCalledWith(QUESTION_RELAY_TEXT.alreadyAnswered, 'late-job');
        expect(enqueue).not.toHaveBeenCalled();
    });

    it('posts the question quoted under the original request and takes a quote-reply as the answer', async () => {
        const { result } = await askFromRequest([{
            question: 'Which database?', type: 'select',
            options: [{ value: 'pg', label: 'Postgres' }, { value: 'lite', label: 'SQLite' }],
        }]);
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith(
            '*Which database?*\n1. Postgres\n2. SQLite\n\nReply: 1-2, your own answer, or "skip"', 'request'));
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        expect(bindings.isKnownMessage('sent-1')).toBe(true);
        const receipts = JSON.parse(fs.readFileSync(getRepoDataPath(dir, 'ws-a', 'whatsapp-native-bindings.json'), 'utf8'));
        expect(receipts[0].questionIds).toEqual(['sent-1']);

        await router.handle(inbound('sqlite', 'answer', 'sent-1'));
        expect((await result)[0].answer).toBe('lite');
        expect(react).toHaveBeenCalledWith('answer');
        expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it.each(['select', 'multi-select', 'yes-no', 'confirm'] as const)('delivers a clarification for %s once without enqueueing a turn', async type => {
        const clarification = "i need you to explain this, i don't think we have cloud or local";
        const { result, batchId } = await askFromRequest([{
            question: 'How should we transcribe?', type,
            ...(type === 'select' || type === 'multi-select' ? { options: [
                { value: 'cloud', label: 'Cloud' }, { value: 'local', label: 'Local' }, { value: 'both', label: 'Both' },
            ] } : {}),
        }]);
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        const reply = inbound(`  ${clarification}  `, 'clarification', 'sent-1');
        await router.handle(reply);
        expect((await result)[0]).toMatchObject({ answer: clarification, skipped: false });
        expect(await answers.submit('', batchId, [])).toBe(false);
        await router.handle(reply);
        expect(react.mock.calls.filter(([id]) => id === 'clarification')).toHaveLength(1);
        expect(send).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(hub.pendingCount()).toBe(0);
    });

    it.each(['releasing', 'released'] as const)('does not answer a pending question after its binding is %s', async releaseState => {
        const { result } = await askFromRequest([{ question: 'Proceed?', type: 'yes-no' }]);
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        const binding = bindings.entries()[0];
        binding.releaseState = releaseState;
        bindings.update(binding);
        await router.handle(inbound('yes', 'after-release', 'sent-1'));
        // The question stays open for the dashboard.
        expect(answers.openBatches).toHaveLength(1);
        void result;
        expect(react).not.toHaveBeenCalledWith('after-release');
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenLastCalledWith(QUESTION_RELAY_TEXT.inactive, 'after-release');
    });

    it('sends a batch sequentially and accepts a plain message while exactly one question is pending', async () => {
        const { result } = await askFromRequest([
            { question: 'Proceed?', type: 'yes-no' },
            { question: 'Name?', type: 'text' },
        ]);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        expect(send.mock.calls[0][0]).toBe('(Question 1 of 2)\n*Proceed?*\n\nReply: yes / no, your own answer, or "skip"');
        await router.handle(inbound('y', 'a1'));
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        expect(send.mock.calls[1]).toEqual(['(Question 2 of 2)\n*Name?*\n\nReply: your answer or "skip"', 'request']);
        await router.handle(inbound('widget', 'a2'));
        expect((await result).map(r => r.answer)).toEqual([true, 'widget']);
        expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('routes a plain message as a new request when no question is pending', async () => {
        await router.handle(inbound('first', 'request'));
        await router.handle(inbound('second', 'next'));
        expect(enqueue).toHaveBeenCalledTimes(2);
    });

    it('rejects invalid input with the hint and keeps the question pending', async () => {
        await askFromRequest([{ question: 'Proceed?', type: 'confirm' }]);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        await router.handle(inbound('   ', 'bad', 'sent-1'));
        expect(send).toHaveBeenLastCalledWith('Please reply with your answer.\nReply: yes / no, your own answer, or "skip"', 'bad');
        expect(hub.pendingCount()).toBe(1);
        expect(answers.openBatches).toHaveLength(1);
    });

    it('replies "already answered" when the dashboard answered first', async () => {
        const { batchId } = await askFromRequest([{ question: 'Proceed?', type: 'yes-no' }]);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        answers.answerElsewhere(batchId);
        await router.handle(inbound('yes', 'late', 'sent-1'));
        expect(send).toHaveBeenLastCalledWith(QUESTION_RELAY_TEXT.alreadyAnswered, 'late');
        expect(react).not.toHaveBeenCalledWith('late');
        expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('leaves the question in the dashboard when the connector is disconnected', async () => {
        connected = false;
        await askFromRequest([{ question: 'Proceed?', type: 'yes-no' }]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(send).toHaveBeenCalledTimes(0);
        expect(answers.openBatches).toHaveLength(1);
    });

    it('leaves the question in the dashboard when the send throws', async () => {
        await router.handle(inbound('please help', 'request'));
        send.mockRejectedValueOnce(new WhatsAppNotConnectedError());
        const [, , , processId, taskId] = enqueue.mock.calls[0];
        const tool = createAskUserTool({
            computeTurnIndex: () => 1,
            emitQuestions: (payloads, control) => {
                answers.post(processId, payloads);
                hub.relay({ processId, requestId: taskId, questions: payloads, control });
            },
        });
        await tool.tool.handler({ questions: [{ question: 'Q?', type: 'text' }] });
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(hub.pendingCount()).toBe(0);
        expect(answers.openBatches).toHaveLength(1);
    });

    it('does not relay an autopilot turn', async () => {
        await askFromRequest([{ question: 'Proceed?', type: 'yes-no' }], 'autopilot');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(send).toHaveBeenCalledTimes(0);
        expect(answers.openBatches).toHaveLength(1);
    });

    it('does not relay approval prompts', async () => {
        await router.handle(inbound('please help', 'request'));
        const [, , , processId, taskId] = enqueue.mock.calls[0];
        const tool = createAskUserTool({
            computeTurnIndex: () => 1,
            emitQuestions: (payloads, control) => {
                const questions = payloads.filter(p => !p.approval);
                if (questions.length) hub.relay({ processId, requestId: taskId, questions, control });
            },
        });
        const decision = tool.askApproval({ kind: 'dangerous-command', command: 'rm -rf /', ruleId: 'r', description: 'd', matchedSegment: 'rm' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(send).not.toHaveBeenCalled();
        tool.cancelAll();
        expect(await decision).toBe('deny');
    });

    it('keeps a posted question answerable after its turn ends; after a restart a quote-reply gets "no longer active"', async () => {
        const { tool, result } = await askFromRequest([{ question: 'Name?', type: 'text' }]);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(hub.pendingCount()).toBe(1));
        tool.cancelAll();
        expect(hub.pendingCount()).toBe(1);
        await router.handle(inbound('Ada', 'answer', 'sent-1'));
        expect((await result)[0].answer).toBe('Ada');
        expect(enqueue).toHaveBeenCalledTimes(1);

        const restoredBindings = new WhatsAppBindings(dir);
        await restoredBindings.restore(store);
        bindings = restoredBindings;
        const restartedHub = makeHub();
        const restarted = new WhatsAppCommandRouter({
            store: store as unknown as WhatsAppRouterDeps['store'], bindings: restoredBindings,
            groupJid: () => 'group@g.us', enqueue, send, react, questions: restartedHub,
        });
        await restarted.handle(inbound('too late again', 'late-2', 'sent-1'));
        expect(send).toHaveBeenLastCalledWith(QUESTION_RELAY_TEXT.inactive, 'late-2');
        expect(enqueue).toHaveBeenCalledTimes(1);
    });
});
