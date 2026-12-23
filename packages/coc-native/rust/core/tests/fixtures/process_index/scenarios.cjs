// Scenarios for the process store's chat lists, pending messages and
// truncation, shared by generate-golden.cjs (run against the pre-port forge
// build) and forge's `test/sqlite-process-store-index-golden.test.ts` (run
// against the current one). `run(SqliteProcessStore, dir)` returns one result
// per section; times at or after the run's start read `<now>`.
'use strict';
const path = require('path');

const at = (minute, second = 0) => new Date(Date.UTC(2025, 2, 1, 10, minute, second)).toISOString();

function tagger(runStart) {
    return value => JSON.parse(JSON.stringify(value ?? null, (_key, item) =>
        typeof item === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item) && Date.parse(item) >= runStart ? '<now>' : item));
}

const process_ = (id, minute, over = {}) => ({
    id, workspace_id: 'ws', type: 'chat', prompt_preview: `ask ${id}`, status: 'completed',
    start_time: at(minute), end_time: at(minute, 30), last_event_at: at(minute, 30), stale: 0, archived: 0, ...over,
});
const text = content => ({ type: 'content', timestamp: at(0), content });
const tool = (type, name, over = {}) => ({ type, timestamp: at(0), toolCall: { id: `${name}-1`, name, status: 'completed', startTime: at(0), args: {}, ...over } });
const turn = (process_id, turn_index, role, content, over = {}) => ({
    process_id, turn_index, role, content, timestamp: at(turn_index), streaming: 0, interrupted: 0, historical: 0,
    paste_externalized: 0, archived: 0, display_only: 0, ...over, timeline: JSON.stringify(over.timeline ?? []),
});

const PROCESSES = [
    process_('bare', 1, { type: null, prompt_preview: null, end_time: null, last_event_at: null, status: 'queued' }),
    process_('full', 2, {
        error: 'boom', parent_process_id: 'bare', title: 'Title', custom_title: '', last_message_preview: 'last',
        pinned_at: at(50), metadata: JSON.stringify({
            compaction: { state: 'running', 2: 'b', 1: 'a' }, botControl: { mode: 'auto', n: 1.5 }, mode: 'ask', workItemId: 'wi-1', sessionCategory: 'chat',
            threadResolution: { resolved: true, at: at(3), by: 'x' }, liveStatus: { text: '  Reading files\u00a0' },
            usageLimitRetry: { firesAt: at(9), resetsAt: at(8), n: 1 }, __pendingAskUser: [{ id: 'q', detached: true }, { id: 'r' }],
            __decisions: [{ id: 'd1', state: 'open' }, { id: 'd2', state: 'closed' }],
        }),
    }),
    process_('odd', 3, {
        archived: 1, pinned_at: at(51), type: '', error: '', metadata: JSON.stringify({
            compaction: 'text', botControl: null, mode: 5, workItemId: null, threadResolution: { resolved: 'yes', at: at(3) },
            liveStatus: { text: '   ' }, usageLimitRetry: { firesAt: 5 }, __decisions: [], __pendingAskUser: [{ id: 'q' }],
        }),
    }),
    process_('odd2', 4, {
        pinned_at: at(49), start_time: '2025-03-01T10:04:00Z', end_time: '2025-03-01T10:03:00.5Z', metadata: JSON.stringify({
            compaction: 7, botControl: 'x', threadResolution: { resolved: false, at: at(4) }, usageLimitRetry: { firesAt: at(9), resetsAt: 5 }, liveStatus: { text: 9 },
        }),
    }),
    process_('tools', 5),
    process_('plain', 6, { status: 'failed' }),
    process_('note', 7, { status: 'running', end_time: null, metadata: JSON.stringify({ __pendingAskUser: [{ id: 'q' }, { id: 'r' }] }) }),
    process_('silent', 8, { status: 'running', end_time: null }),
    process_('long', 9, { status: 'cancelled' }),
    process_('hidden', 10),
    process_('waiting', 11, { status: 'cancelling' }),
    process_('emoji', 12),
    process_('other', 13, { workspace_id: 'ws2' }),
];

const TURNS = [
    turn('tools', 0, 'user', 'do it'),
    turn('tools', 1, 'assistant', 'Looking.\n\nAll **done**: see [the PR](https://example.test/1).', {
        timeline: [text('Looking.\n\n'), tool('tool-complete', 'bash'), text('All **done**: see [the PR](https://example.test/1).')],
    }),
    turn('plain', 0, 'user', 'why'),
    turn('plain', 1, 'assistant', '# Result\n\n- It `broke` because of a | b\n'),
    turn('note', 0, 'user', 'first'),
    turn('note', 1, 'assistant', 'First answer.'),
    turn('note', 2, 'user', 'second'),
    turn('note', 3, 'assistant', 'Checking the logs. Now the', { streaming: 1, timeline: [text('Checking the logs.'), tool('tool-start', 'bash', { args: { description: 'List' } }), text('Now the')] }),
    turn('long', 0, 'user', 'q'),
    turn('long', 1, 'assistant', 'The real answer.'),
    ...Array.from({ length: 9 }, (_, i) => turn('long', i + 2, 'system', `row ${i}`, { display_only: 1 })),
    turn('hidden', 0, 'user', 'q'),
    turn('hidden', 1, 'assistant', 'Shown opening', { interrupted: 1 }),
    turn('waiting', 0, 'user', 'q'),
    turn('waiting', 1, 'assistant', 'Being *cancelled* now'),
    turn('emoji', 0, 'user', 'q'),
    turn('emoji', 1, 'assistant', 'x'.repeat(199) + '😀 tail'),
];

async function run(SqliteProcessStore, dir) {
    const runStart = Date.now();
    const tag = tagger(runStart);
    const store = new SqliteProcessStore({ dbPath: path.join(dir, 'index.db') });
    const db = store.getDatabase();
    const insert = (table, row) => db.prepare(
        `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`,
    ).run(...Object.values(row));
    try {
        for (const row of PROCESSES) insert('processes', row);
        for (const row of TURNS) insert('conversation_turns', row);
        db.prepare('UPDATE processes SET last_event_at = NULL WHERE id = ?').run('bare');
        insert('task_groups', { workspace_id: 'ws', group_id: 'folder-1', type: 'chat-folder', status: 'running', created_at: at(0), updated_at: at(0) });
        insert('task_group_members', { workspace_id: 'ws', group_id: 'folder-1', process_id: 'plain', role: 'member', linked_at: at(0) });

        const out = {};
        const summaries = async filter => tag(await store.getProcessSummaries(filter));
        const page = async (name, filter) => { out[name] = await summaries(filter); };
        await page('summaries: all');
        await page('summaries: cached');
        store.emitProcessOutput('note', 'chunk');
        store.emitProcessOutput('plain', 'chunk');
        await page('summaries: output seen on a running chat', { workspaceId: 'ws', status: 'running' });
        db.prepare('UPDATE conversation_turns SET content = ?, timeline = ? WHERE process_id = ? AND turn_index = 3').run(
            'Checking the logs. Now the fix. Then', JSON.stringify([text('Checking the logs.'), tool('tool-complete', 'bash'), text('Now the fix.'), tool('tool-start', 'edit'), text('Then')]), 'note');
        await page('summaries: streamed note', { workspaceId: 'ws', status: ['running'] });
        db.prepare('UPDATE conversation_turns SET content = ? WHERE process_id = ? AND turn_index = 1').run('Another answer', 'plain');
        await page('summaries: preview kept until the chat moves', { ids: ['plain'] });
        db.prepare('UPDATE processes SET last_event_at = ? WHERE id = ?').run(at(20), 'plain');
        await page('summaries: preview read again', { ids: ['plain'] });
        await page('summaries: page', { workspaceId: 'ws', archived: false, limit: 2, offset: 1 });
        await page('summaries: since, type and parent', { since: new Date(at(2)), until: new Date(at(6)), type: 'chat', parentProcessId: 'bare' });
        await page('summaries: none', { status: [] });

        out.pinned = tag(store.getPinnedProcesses('ws'));
        out['pinned: none'] = tag(store.getPinnedProcesses('ws2'));
        out.recent = tag(await store.listRecentProcesses({ workspaceId: 'ws', limit: 50 }));
        out['recent: filtered'] = tag(await store.listRecentProcesses({ includeArchived: true, excludeProcessId: 'tools', since: new Date(at(3)), until: new Date(at(8)), limit: 3, offset: 1 }));
        out.heads = tag(await store.listProcessHeads({ workspaceId: 'ws' }));
        out['heads: filtered'] = tag(await store.listProcessHeads({ workspaceId: 'ws', status: ['running', 'failed'] }));
        out.nextTurnIndex = [await store.getNextTurnIndex('long'), await store.getNextTurnIndex('bare'), await store.getNextTurnIndex('missing')];

        const events = [];
        store.onProcessChange = event => events.push([event.type, event.process?.id ?? null, tag(event.process?.pendingMessages)]);
        const m = (id, over = {}) => ({ id, content: `say ${id}`, createdAt: at(1), ...over });
        out.pending = {
            append: tag(await store.appendPendingMessage('full', m('m1', { images: ['data:x'], model: undefined }))),
            second: tag(await store.appendPendingMessage('full', m('m2', { content: 'é "q" \ud83d' }))),
            unknown: tag(await store.removePendingMessage('full', 'nope')),
            remove: tag(await store.removePendingMessage('full', 'm1')),
            stored: tag(db.prepare('SELECT metadata FROM processes WHERE id = ?').get('full')),
            last: tag(await store.removePendingMessage('full', 'm2')),
            emptied: tag(db.prepare('SELECT metadata FROM processes WHERE id = ?').get('full')),
            noMetadata: tag(await store.appendPendingMessage('tools', m('m3'))),
            missing: tag(await store.appendPendingMessage('missing', m('m4'))),
        };
        const activity = id => {
            const row = db.prepare('SELECT last_event_at, last_message_preview, history_revision FROM processes WHERE id = ?').get(id);
            return row ? tag([row.last_event_at, row.last_message_preview, row.history_revision]) : null;
        };
        out.truncate = {};
        for (const [name, id, from] of [['tail', 'note', 2], ['nothing', 'note', 50], ['everything', 'note', 0], ['missing', 'missing', 0]]) {
            out.truncate[name] = { result: tag(await store.truncateConversationTurns(id, from)), activity: activity(id) };
        }
        out.events = events;
        return out;
    } finally {
        store.close();
    }
}

module.exports = { run };
