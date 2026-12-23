/**
 * Made-up chats for the tests that compare coc-server's answers with Node's:
 * one for each thing a chat can carry.
 */
import type { AIProcess, ConversationTurn, SqliteProcessStore } from '@plusplusoneplusplus/forge';

export type Loose = Record<string, unknown>;

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5, 67);
export const at = (seconds: number) => new Date(T0 + seconds * 1000);
export const iso = (seconds: number) => at(seconds).toISOString();

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const question = (questionId: string, over: Loose = {}) => ({ questionId, turnIndex: 0, question: `${questionId}?`, type: 'select', options: [{ value: 'a', label: 'A' }], ...over });
const call = (name: string, args: Loose, over: Loose = {}) => ({
    type: 'tool-complete', timestamp: at(3), toolCall: { id: `${name}-1`, name, status: 'completed', startTime: at(2), endTime: at(3), args, result: 'ok', ...over },
});
export const reply = (over: Loose) => ({ role: 'assistant', content: 'Done.', timeline: [], ...over });
export const ended = { status: 'completed', endTime: at(50), lastEventAt: at(50) };

/** One chat for each thing a chat can carry. */
export const CHATS: Record<string, Loose> = {
    bare: {},
    finished: { ...ended, title: 'Generated', lastMessagePreview: '<chat-style>\nshort\n</chat-style>\n\nWhat is new', parentProcessId: 'bare' },
    failed: { ...ended, status: 'failed', customTitle: ' Mine ', error: 'Working directory /tmp/x does not exist or is not a directory' },
    cancelled: { ...ended, status: 'cancelled', archived: true, pinnedAt: iso(3) },
    running: { status: 'running', pinnedAt: iso(9), lastEventAt: at(70), metadata: { mode: 'autopilot', liveStatus: ' Reading ' } },
    queued: { status: 'queued', promptPreview: '<attached_file name="only.txt" type="text/plain">\nhi\n</attached_file>' },
    untitled: { promptPreview: '   ' },
    long: { ...ended, lastMessagePreview: 'wörld '.repeat(60), pinnedAt: iso(4) },
    settings: { ...ended, metadata: {
        mode: 'ask', provider: 'claude', model: 'm-1', reasoningEffort: 'high', zeta: { b: 1, a: [true, null, 'x', 1.5] }, 10: 'ten', 2: 'two', botControl: { state: 'x' },
        notePath: 'plans/a.md', noteTitle: 'A', autoCompact: { enabled: true, thresholdTokens: 120000, paused: { reason: 'failed' }, lastResult: { outcome: 'compacted', at: iso(20) } },
        compaction: { state: 'completed', taskId: 't', priorStatus: 'completed', startedAt: iso(10), completedAt: iso(12), messagesRemoved: 12, tokensRemoved: 3400.5, summary: 'S' },
    } },
    oddSettings: { ...ended, metadata: { mode: 'other', autoCompact: { enabled: true, thresholdTokens: 1.5 }, notePath: '', noteTitle: 'No path', restartResume: { wakeupId: 'w', firesAt: iso(5), attempt: 1, fired: true }, usageLimitRetry: { firesAt: iso(5) } } },
    usageLimit: { ...ended, status: 'failed', error: 'You hit your limit', metadata: { usageLimitRetry: { wakeupId: 'w', firesAt: iso(500), resetsAt: iso(480), attempt: 2 } } },
    restarted: { ...ended, status: 'failed', metadata: { restartResume: { wakeupId: 'w', firesAt: iso(600), attempt: 1 } } },
    context: { ...ended, cumulativeTokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, tokenLimit: 200000, currentTokens: 71000 } },
    overfull: { ...ended, cumulativeTokenUsage: { totalTokens: 3, tokenLimit: 100, currentTokens: 900 } },
    asking: { status: 'running', pendingAskUser: [question('q1', { batchId: 'b1', recommended: 0 }), question('q2', { batchId: 'b2' }), question('q3', { batchId: 'b1', type: 'yes-no' })] },
    posted: { ...ended, pendingAskUser: [question('q4', { detached: true, batchId: 'b3', type: 'text' })] },
    leftover: { ...ended, pendingAskUser: [question('q5')] },
    deciding: { ...ended, decisions: [{ id: 'dec_1', question: 'Which?', options: [{ label: 'A', consequence: 'c' }], recommended: 0, state: 'open', createdAt: iso(5) }] },
    waiting: { status: 'running', pendingMessages: [
        { id: 'm1', content: '<chat-style>\nshort\n</chat-style>\n\nNext', createdAt: iso(30), mode: 'ask', images: [PNG, 'not an image'], fileAttachmentMeta: [{ name: 'i.png', mimeType: 'image/png', size: 5, category: 'image' }, { name: 'a.txt', mimeType: 'text/plain', size: 12.4, category: 'text' }] },
        { id: 'm2', content: 'And then', createdAt: iso(31) },
    ] },
    resolved: { ...ended, metadata: { threadResolution: { resolved: true, at: iso(60) } } },
    reopened: { ...ended, metadata: { threadResolution: { resolved: false, at: iso(60) } } },
    movedOn: { ...ended, lastEventAt: at(90), metadata: { threadResolution: { resolved: true, at: iso(60) } } },
    checklist: { ...ended, conversationTurns: [
        reply({ timeline: [call('mcp__coc_llm_tools__update_checklist', { title: 'Plan', steps: [{ text: 'one', status: 'done' }, { text: 'two', status: 'in_progress' }, { text: 'three', status: 'pending' }] }), call('Read', { path: 'x' })] }),
    ] },
    tasks: { ...ended, conversationTurns: [
        reply({ model: 'late-model', provider: 'codex', timeline: [call('TaskCreate', { subject: 'First' }, { id: 'a', result: 'Task #1 created' }), call('TaskCreate', { subject: 'Second' }, { id: 'b', result: 'Task #2 created' }), call('TaskUpdate', { taskId: '1', status: 'completed' }, { id: 'c' })] }),
        reply({ content: 'Then', model: 'later-model' }),
    ] },
    storedCalls: { ...ended, conversationTurns: [reply({ toolCalls: [call('TodoWrite', { todos: [{ content: 'a', status: 'completed', activeForm: 'A' }, { content: 'b', status: 'in_progress', activeForm: 'B' }] }).toolCall] })] },
};

/** Store a chat of a workspace; its first turn is the user's. */
export async function addChat(store: SqliteProcessStore, id: string, workspaceId: string, { metadata, conversationTurns = [], ...fields }: Loose): Promise<string> {
    await store.addProcess({
        id, type: 'chat', promptPreview: `Prompt of ${id}`, fullPrompt: id, status: 'completed', startTime: at(0), ...fields,
        metadata: { type: 'chat', workspaceId, ...metadata as object },
        conversationTurns: [{ role: 'user', content: 'Hi', timeline: [] }, ...conversationTurns as Loose[]].map((turn, turnIndex) => ({ turnIndex, timestamp: at(turnIndex), ...turn })) as unknown as ConversationTurn[],
    } as unknown as AIProcess);
    return id;
}

/** The same "random" numbers on every run: `next(n)` is below `n`. */
export function numbers(seed: number): (n: number) => number {
    return n => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor(seed / 65536) % n;
    };
}

/** A chat put together from a few of `chats` at random. */
export function mixed(next: (n: number) => number, chats: Loose[]): Loose {
    const parts = Array.from({ length: 1 + next(3) }, () => chats[next(chats.length)]);
    return {
        ...Object.assign({}, ...parts) as Loose, metadata: Object.assign({}, ...parts.map(part => part.metadata ?? {})) as Loose,
        lastEventAt: at(next(100)), archived: next(5) === 0, pinnedAt: next(6) ? undefined : iso(next(20)),
    };
}
