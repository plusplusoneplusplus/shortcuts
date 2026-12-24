import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { PartSchema, ToolCallStatus, type Part } from '../src/gen/coc/v1/chat_pb';
import { addToolMeanings, threadResultFromJson } from '../src/tool-meaning';

let next = 0;
const { SUCCEEDED, FAILED, RUNNING } = ToolCallStatus;
const call = (name: string, input: unknown, output: unknown = '', status = SUCCEEDED) => create(PartSchema, {
    id: `tool-${++next}`,
    kind: { case: 'toolCall', value: { name, status, inputJson: JSON.stringify(input), output: typeof output === 'string' ? output : JSON.stringify(output) } },
});
const meaning = (part: Part) => part.kind.case === 'toolCall' ? part.kind.value.meaning : undefined;
const only = (part: Part) => { addToolMeanings([part]); return meaning(part); };

describe('addToolMeanings', () => {
    it('leaves other tools alone, also another server\'s tool of the same name', () => {
        expect(only(call('Bash', { command: 'ls' }))).toBeUndefined();
        expect(only(call('mcp__slack__send_message', { content: 'hi' }))).toBeUndefined();
    });

    it('reads a finished reaction, answer and decision card, under either provider\'s name', () => {
        expect(only(call('mcp__coc_llm_tools__react', { emoji: ' 👀 ' }))?.reaction).toBe('👀');
        expect(only(call('coc_llm_tools-task_complete', { summary: 'From input' }))?.summary).toBe('From input');
        expect(only(call('task_complete', { summary: 'From input' }, 'All done.'))?.summary).toBe('All done.');
        expect(only(call('request_decision', {}, '{"decision_id":"dec_1"}'))?.decisionId).toBe('dec_1');
        expect(only(call('propose_linked_pull_requests', {}, '{"decision_id":"dec_2"}'))?.decisionId).toBe('dec_2');
        expect(only(call('react', { emoji: '👀' }, '', FAILED))).toBeUndefined();
        expect(only(call('task_complete', { summary: 'x' }, '', RUNNING))).toBeUndefined();
    });

    it('names the chat a call started or wrote to', () => {
        expect(only(call('start_thread', { title: 'CI' }))?.relay).toBeUndefined();
        expect(only(call('start_thread', { title: 'CI' }, { thread: 't1' }))).toMatchObject({ chatIds: ['t1'], chatTitle: 'CI' });
        expect(only(call('send_message', { thread: 't1', content: ' Go on ' }, { thread: 't1', processId: 'p1', title: 'CI' })))
            .toMatchObject({ chatIds: ['t1', 'p1'], chatTitle: 'CI', relay: { stopped: false, toProjectChat: false, text: 'Go on', error: '' } });
        expect(only(call('send_message', { content: 'Done' }, { orchestrator: true, processId: 'p0' }))?.relay)
            .toMatchObject({ toProjectChat: true, deliveryKey: '' });
        expect(only(call('cancel_thread', { thread: 't1' }))?.relay).toMatchObject({ stopped: true, text: '', error: '' });
        expect(only(call('send_to_conversation', { action: 'cancel', processId: 'p1' }))?.relay?.stopped).toBe(true);
    });

    it('says why a call did not go through', () => {
        const error = (part: Part) => only(part)?.relay?.error;
        expect(error(call('send_message', { thread: 't1', content: 'x' }, { error: 'No such thread' }))).toBe('No such thread');
        expect(error(call('send_message', { thread: 't1', content: 'x' }, 'Timed out', FAILED))).toBe('Timed out');
        expect(error(call('send_message', { thread: 't1', content: 'x' }, '', FAILED))).toBe('Not sent');
        expect(error(call('cancel_thread', { thread: 't1' }, { ok: false }, FAILED))).toBe('Not stopped');
        expect(error(call('send_message', { thread: 't1', content: 'x' }, '', RUNNING))).toBe('');
    });

    it('settles a send that never started by the same message going through later', () => {
        const rejected = { error: 'busy', dispatchState: 'not-started' };
        const send = (thread: string, content: string, output: unknown) => call('send_message', { thread, content }, output);
        const parts = [
            send('t1', 'Go', rejected), send('t2', 'Go', rejected), send('t1', 'Stop', rejected),
            send('t1', 'Go', { thread: 't1', turnIndex: 4 }), send('t1', 'Go', rejected),
        ];
        addToolMeanings(parts);
        expect(parts.map(p => meaning(p)?.relay?.retried)).toEqual([true, false, false, false, false]);
        expect(meaning(parts[0])?.relay?.error).toBe('busy');
    });

    it('gives the same message to several chats one delivery key', () => {
        const parts = ['a', 'b', 'c'].map(thread => call('send_message', { thread, content: thread === 'c' ? 'Other' : 'Same' }, { thread }));
        addToolMeanings(parts);
        const keys = parts.map(p => meaning(p)?.relay?.deliveryKey);
        expect(keys[0]).toBeTruthy();
        expect(keys[0]).toBe(keys[1]);
        expect(keys[2]).not.toBe(keys[0]);
    });

    it('leaves a call the user refused as a plain tool call', () => {
        const part = call('send_message', { thread: 't1', content: 'x' }, 'Denied', FAILED);
        addToolMeanings([part], new Set([part.id]));
        expect(meaning(part)).toBeUndefined();
    });
});

describe('threadResultFromJson', () => {
    it('reads a finished thread', () => {
        expect(threadResultFromJson({
            title: 'CI', outcome: 'completed', summary: ' Green. ', thread: { processId: 'p1', threadId: 't1' },
            pullRequests: [{ name: 'PR 7', url: 'https://example.com/7', state: 'merged' }, { url: 'nameless' }, null],
        })).toMatchObject({
            title: 'CI', text: 'Green.', outcome: 'completed', problem: '', chatIds: ['p1', 't1'],
            pullRequests: [{ name: 'PR 7', url: 'https://example.com/7', state: 'merged' }],
        });
    });

    it('shows the question of a waiting thread, and why another one stopped', () => {
        const entry = { summary: 'Which one?', reason: 'Needs input', askBatchId: 'b1' };
        expect(threadResultFromJson({ ...entry, outcome: 'waiting' })).toMatchObject({ text: 'Which one?', askBatchId: 'b1', problem: '' });
        expect(threadResultFromJson({ ...entry, outcome: 'failed' })).toMatchObject({ text: 'Needs input', askBatchId: '', problem: 'Failed' });
        expect(threadResultFromJson({ outcome: 'capped' }).problem).toBe('Stopped at its limit');
        expect(threadResultFromJson({ outcome: 'odd' }).problem).toBe('odd');
    });

    it('is empty for an unreadable result', () => {
        expect(threadResultFromJson({})).toMatchObject({ title: '', text: '', outcome: 'completed', chatIds: [] });
    });
});
