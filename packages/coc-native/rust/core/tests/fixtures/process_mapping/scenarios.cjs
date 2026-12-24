// Scenarios for the process store's row <-> domain mapping, shared by
// generate-golden.cjs (run against the pre-port forge build) and forge's
// `test/sqlite-process-store-golden.test.ts` (run against the current one).
//
// `run(SqliteProcessStore, dir)` returns one result per case. Outputs are
// tagged: a Date becomes `{ "$date": <ISO or "Invalid Date"> }`, and every ISO
// string or Date at or after the run's start becomes `<now>`.
'use strict';
const path = require('path');

const T0 = '2025-03-01T10:00:00.000Z';
const T1 = '2025-03-01T10:00:05.000Z';
const T2 = '2025-03-01T10:01:00.000Z';

function tagger(runStart) {
    const isNow = (iso) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(iso) && Date.parse(iso) >= runStart;
    const tag = (value) => {
        if (value instanceof Date) {
            if (isNaN(value.getTime())) return { $date: 'Invalid Date' };
            const iso = value.toISOString();
            return { $date: isNow(iso) ? '<now>' : iso };
        }
        if (typeof value === 'string') return isNow(value) ? '<now>' : value;
        if (Array.isArray(value)) return value.map(item => (item === undefined ? null : tag(item)));
        if (value && typeof value === 'object') {
            const out = {};
            for (const [key, item] of Object.entries(value)) {
                if (item === undefined) continue;
                out[key] = tag(item);
            }
            return out;
        }
        return value;
    };
    return tag;
}

const PROCESS_COLUMNS = ['id', 'workspace_id', 'type', 'prompt_preview', 'full_prompt', 'status', 'start_time', 'end_time',
    'error', 'result', 'result_file_path', 'raw_stdout_file_path', 'metadata', 'group_metadata', 'structured_result',
    'parent_process_id', 'sdk_session_id', 'active_provider_session', 'backend', 'working_directory', 'title',
    'custom_title', 'last_message_preview', 'token_limit', 'current_tokens', 'system_tokens', 'tool_definitions_tokens',
    'conversation_tokens', 'cumulative_token_usage', 'stale', 'data_file_path', 'archived', 'pinned_at', 'seen_at',
    'last_event_at'];
const TURN_COLUMNS = ['process_id', 'turn_index', 'role', 'content', 'timestamp', 'streaming', 'interrupted',
    'interruption_reason', 'tool_calls', 'timeline', 'images', 'historical', 'suggestions', 'token_usage',
    'paste_externalized', 'model', 'mode', 'deleted_at', 'pinned_at', 'archived', 'sdk_event_id', 'display_only',
    'compaction_summary', 'repo_group_context', 'chat_mode_context', 'provider', 'segment_id', 'relay_request_id',
    'turn_source'];
const WORKSPACE_COLUMNS = ['id', 'name', 'root_path', 'color', 'remote_url', 'description', 'enabled_mcp_servers',
    'disabled_skills', 'extra_skill_folders', 'virtual'];

const baseProcessRow = (id, over = {}) => ({
    id, workspace_id: 'ws', type: 'chat', prompt_preview: 'hi', full_prompt: 'hi there', status: 'completed',
    start_time: T0, end_time: T1, stale: 0, archived: 0, last_event_at: T1, ...over,
});
const baseTurnRow = (processId, turnIndex, over = {}) => ({
    process_id: processId, turn_index: turnIndex, role: 'assistant', content: 'text', timestamp: T0, streaming: 0,
    interrupted: 0, historical: 0, paste_externalized: 0, archived: 0, display_only: 0, timeline: '[]', ...over,
});

const tc = (over = {}) => ({ id: 'c1', name: 'bash', status: 'completed', startTime: T0, endTime: T1, args: { command: 'ls' }, result: 'out', ...over });

/** Raw process rows read back through every process read. */
const processRowCases = [
    ['minimal', { type: null, prompt_preview: null, full_prompt: null, end_time: null, last_event_at: null }],
    ['all columns', {
        error: 'boom', result: 'res', result_file_path: '/r', raw_stdout_file_path: '/o', group_metadata: '{"g":1}',
        structured_result: '{"s":true}', parent_process_id: 'parent', sdk_session_id: 'sdk-all', backend: 'copilot-sdk',
        active_provider_session: '{"provider":"claude","sessionId":"s1","segmentId":"seg"}', working_directory: '/w',
        title: 'Title', custom_title: 'Custom', last_message_preview: 'last', token_limit: 1000, current_tokens: 12.5,
        system_tokens: 3, tool_definitions_tokens: 4, conversation_tokens: 5,
        cumulative_token_usage: '{"inputTokens":10,"outputTokens":2,"cacheReadTokens":0}', stale: 1, data_file_path: '/d',
        archived: 1, pinned_at: '2025-03-02T00:00:00.000Z', seen_at: T1,
        metadata: '{"workspaceId":"ws","model":"m","2":"two","1":"one","__codeReviewMetadata":{"a":1},"__discoveryMetadata":{"b":2},"__codeReviewGroupMetadata":{"c":3},"__pendingMessages":[{"id":"pm1","text":"x"}],"__pendingAskUser":[{"id":"q"}],"__pendingAskUserAnswer":{"id":"q","answer":"y"},"__decisions":[{"id":"d1"}]}',
    }],
    ['metadata empty object', { metadata: '{}' }],
    ['metadata only envelope keys', { metadata: '{"__pendingMessages":[],"__decisions":[],"__codeReviewMetadata":null}' }],
    ['metadata decisions not array', { metadata: '{"x":1,"__decisions":{"id":"d"}}' }],
    ['metadata invalid', { metadata: '{nope', group_metadata: 'bad', active_provider_session: '[', cumulative_token_usage: 'x' }],
    ['metadata null literal', { metadata: 'null', group_metadata: 'null', active_provider_session: 'null', cumulative_token_usage: '0' }],
    ['metadata duplicate keys', { metadata: '{"a":1,"b":2,"a":3}' }],
    ['metadata unicode', { metadata: '{"t":"é 🎉 \\ud800 \\u2028","n":1e21,"f":0.1,"big":12345678901234567890}' }],
    ['dates odd', { end_time: '', last_event_at: 'not a date', start_time: '2025-03-01T10:00:00Z' }],
    ['numbers as text', { token_limit: 0, current_tokens: -1, stale: 2, archived: 0, pinned_at: '' }],
    ['empty strings', { type: '', prompt_preview: '', full_prompt: '', error: '', title: '', backend: '', sdk_session_id: '' }],
];

/** Raw turn rows read back through every turn read. */
const turnRowCases = [
    ['minimal', { content: null, timeline: null }],
    ['flags and columns', {
        role: 'user', streaming: 1, interrupted: 1, interruption_reason: 'stop', images: '["a.png"]', historical: 1,
        suggestions: '["s1","s2"]', token_usage: '{"inputTokens":1}', paste_externalized: 1, model: 'gpt', mode: 'ask',
        deleted_at: T2, pinned_at: T1, archived: 1, sdk_event_id: 'ev', display_only: 1, compaction_summary: 'sum',
        repo_group_context: 'rg', chat_mode_context: 'cm', provider: 'claude', segment_id: 'seg', relay_request_id: 'rr',
        turn_source: '{"kind":"trigger","id":"t"}',
    }],
    ['empty optional strings', {
        model: '', mode: '', compaction_summary: '', repo_group_context: '', chat_mode_context: '', provider: '',
        segment_id: '', relay_request_id: '', turn_source: '', sdk_event_id: '', deleted_at: '', pinned_at: '',
    }],
    ['json literals', { images: 'null', suggestions: '5', token_usage: 'null', turn_source: 'null', tool_calls: 'null', timeline: '{}' }],
    ['json invalid', { images: '[', suggestions: '{', token_usage: 'x', turn_source: 'nope', tool_calls: '[{', timeline: 'oops' }],
    ['tool calls full', {
        tool_calls: JSON.stringify([
            tc({ parentToolCallId: 'p', progressMessage: 'pm', approvalOutcome: 'approved', error: 'e',
                permissionRequest: { kind: 'shell', timestamp: T0, resource: 'r', operation: 'o', extra: 1 },
                permissionResult: { approved: false, timestamp: T1, reason: 'no', extra: 2 }, extra: 'dropped' }),
            tc({ id: 'c2', endTime: undefined, result: undefined }),
        ]),
    }],
    ['tool calls odd items', {
        tool_calls: JSON.stringify([null, 5, 'str', true, [1, 2], {}, { id: null, name: null, status: null, args: null, result: null },
            { startTime: 'bad', endTime: 'bad' }, { startTime: 0, endTime: 0 }, { startTime: 1700000000000, endTime: '' },
            { permissionRequest: 'yes', permissionResult: 1 }, { permissionRequest: {}, permissionResult: { timestamp: 'x' } },
            { permissionRequest: 0, permissionResult: '' }, { permissionRequest: null, permissionResult: false },
            { id: 7, name: { n: 1 }, status: 'running', args: [1], result: { r: 1 } },
            { id: 'u', result: 'lone \udc00 \ud83c\udf89', args: { s: '\u2028', big: 12345678901234567890, e: 1e21 } },
            { id: 'dup', id2: 1, name: 'a', name2: 2 }]),
    }],
    ['tool calls empty array', { tool_calls: '[]' }],
    ['tool calls only skipped', { tool_calls: '[null, 1, "x"]' }],
    ['tool calls not array', { tool_calls: '{"id":"x"}' }],
    ['timeline items', {
        timeline: JSON.stringify([
            { type: 'content', timestamp: T0, content: 'c', contentOffset: 0, timelineIndex: 1, eventOffset: 2, extra: 1 },
            { type: 'tool-start', timestamp: T1, toolCall: tc() },
            { type: 'tool-complete', timestamp: 'bad', toolCall: 'str' },
            { type: 'x', toolCall: [1] },
            { type: 'compaction', timestamp: T2, compaction: { tokensBefore: 1 }, goalCheck: { ok: true } },
            { type: 'y', timestamp: 0, compaction: 0, goalCheck: '', toolCall: null },
            { timestamp: 1700000000000, content: null, steeringId: null },
            null, 3, 'bare', [1],
        ]),
    }],
    ['user steering', {
        role: 'user', timeline: JSON.stringify([{ type: 'content', timestamp: T0, steeringId: 's0' },
            { type: 'steering', timestamp: T0, steeringId: '' }, { type: 'steering', timestamp: T0, steeringId: 's1' },
            { type: 'steering', timestamp: T0, steeringId: 's2' }]),
    }],
    ['user steering escaped type', { role: 'user', timeline: '[{"type":"\\u0073teering","timestamp":"' + T0 + '","steeringId":7}]' }],
    ['assistant steering ignored', { timeline: JSON.stringify([{ type: 'steering', timestamp: T0, steeringId: 's1' }]) }],
    ['odd timestamp', { timestamp: 'garbage' }],
    ['numeric flags', { streaming: 2, interrupted: -1, historical: 0, archived: 5 }],
];

const workspaceRowCases = [
    ['minimal', { color: null, remote_url: null, description: null, enabled_mcp_servers: null, disabled_skills: null, extra_skill_folders: null, virtual: 0 }],
    ['full', { color: '#fff', remote_url: 'https://example.invalid/r.git', description: 'd', enabled_mcp_servers: '["a"]', disabled_skills: '["s"]', extra_skill_folders: '["/x"]', virtual: 1 }],
    ['json odd', { enabled_mcp_servers: 'null', disabled_skills: '{', extra_skill_folders: '[]', virtual: 3 }],
];

const fullTurn = (turnIndex, over = {}) => ({
    role: 'assistant', content: `turn ${turnIndex}`, timestamp: new Date(T1), turnIndex, timeline: [], ...over,
});

const processInputs = [
    ['minimal', { id: 'w-min', type: 'chat', promptPreview: 'p', fullPrompt: 'full', status: 'running', startTime: new Date(T0) }],
    ['everything', {
        id: 'w-all', type: 'clarification', promptPreview: 'pp', fullPrompt: 'fp', status: 'completed', startTime: new Date(T0),
        endTime: new Date(T1), error: 'e', result: 'r', resultFilePath: '/r', rawStdoutFilePath: '/o',
        metadata: { workspaceId: 'ws-all', type: 'chat', model: 'm', 2: 'two', 1: 'one', nested: { d: new Date(T2) } },
        groupMetadata: { g: 1 }, codeReviewMetadata: { a: 1 }, discoveryMetadata: { b: 2 }, codeReviewGroupMetadata: { c: 3 },
        structuredResult: '{"x":1}', parentProcessId: 'par', sdkSessionId: 'sdk', activeProviderSession: { provider: 'claude', sessionId: 's' },
        backend: 'copilot-sdk', workingDirectory: '/w', title: 't', customTitle: 'ct', lastMessagePreview: 'lm',
        tokenLimit: 100, currentTokens: 1.5, systemTokens: 1, toolDefinitionsTokens: 2, conversationTokens: 3,
        cumulativeTokenUsage: { inputTokens: 1, outputTokens: 2 }, stale: true, dataFilePath: '/d', archived: true,
        pendingMessages: [{ id: 'pm', text: 'x' }], pendingAskUser: [{ id: 'q' }], pendingAskUserAnswer: { id: 'q' },
        decisions: [{ id: 'd' }], lastEventAt: new Date(T2), pinnedAt: T1,
        conversationTurns: [
            fullTurn(0, { role: 'user', content: 'hello', images: ['i'], suggestions: [], tokenUsage: { inputTokens: 3 },
                streaming: false, interrupted: true, interruptionReason: 'r', historical: true, pasteExternalized: true,
                model: 'm', mode: 'ask', sdkEventId: 'ev', displayOnly: true, compactionSummary: 'cs', repoGroupContext: 'rg',
                chatModeContext: 'cm', provider: 'claude', segmentId: 'sg', relayRequestId: '', turnSource: { kind: 'k' },
                deletedAt: new Date(T2), pinnedAt: new Date(T1), archived: true, optimisticId: 'o', steered: true }),
            fullTurn(1, {
                toolCalls: [
                    { ...tc(), startTime: new Date(T0), endTime: new Date(T1), parentToolCallId: 'p', progressMessage: 'pm',
                        approvalOutcome: 'approved', error: undefined, extra: 'dropped',
                        permissionRequest: { kind: 'k', timestamp: new Date(T0), resource: 'r', operation: 'o', extra: 1 },
                        permissionResult: { approved: true, timestamp: new Date(T1), reason: 'ok', extra: 2 } },
                    { ...tc({ id: 'c2' }), startTime: new Date(T0), endTime: null, args: null, result: null },
                ],
                timeline: [
                    { type: 'content', timestamp: new Date(T0), content: 'a', contentOffset: 0, extra: 1 },
                    { type: 'tool-start', timestamp: new Date(T0), toolCall: { ...tc(), startTime: new Date(T0), endTime: undefined } },
                    { type: 'tool-complete', timestamp: new Date(T1), toolCall: { ...tc(), startTime: new Date(T0), endTime: new Date(T1) } },
                    { type: 'compaction', timestamp: new Date(T1), compaction: null, goalCheck: { ok: 1 }, steeringId: 's', timelineIndex: 2, eventOffset: 3 },
                ],
            }),
            fullTurn(2, { images: '', suggestions: null, tokenUsage: 0, turnSource: null, content: undefined, timeline: undefined }),
        ],
    }],
    ['metadata empty object', { id: 'w-meta-empty', status: 'queued', startTime: new Date(T0), metadata: {} }],
    ['metadata falsy extras', { id: 'w-falsy', status: 'queued', startTime: new Date(T0), pendingMessages: [], decisions: [], codeReviewMetadata: null }],
    ['metadata only folded', { id: 'w-folded', status: 'queued', startTime: new Date(T0), pendingAskUser: [{ id: 'q' }] }],
    ['metadata with envelope keys', { id: 'w-env', status: 'queued', startTime: new Date(T0), metadata: { __pendingMessages: ['kept'], a: 1 }, pendingMessages: [{ id: 'new' }] }],
];

/** [name, updates or function of the process] applied in order to one process. */
const updateSteps = [
    ['status and dates', { status: 'completed', endTime: new Date(T2), startTime: new Date(T1) }],
    ['end time null', { endTime: null }],
    ['custom title empty', { customTitle: '', lastMessagePreview: '' }],
    ['custom title set', { customTitle: 'Named', lastMessagePreview: 'preview', title: 't' }],
    ['flags', { stale: true, archived: false }],
    ['flags off', { stale: false, archived: true }],
    ['json columns', { activeProviderSession: { provider: 'codex', sessionId: 'x', segmentId: 's' }, cumulativeTokenUsage: { inputTokens: 5 }, groupMetadata: { g: 2 } }],
    ['json columns null', { activeProviderSession: null, cumulativeTokenUsage: null, groupMetadata: null }],
    ['bare sdk session id', { sdkSessionId: 'only-sdk' }],
    ['binding first', { activeProviderSession: { provider: 'claude', sessionId: 'a', segmentId: 'g' } }],
    ['bare sdk session id moves binding', { sdkSessionId: 'moved' }],
    ['sdk with binding', { sdkSessionId: 'both', activeProviderSession: { provider: 'copilot', sessionId: 'both' } }],
    ['metadata replace', { metadata: { workspaceId: 'ws-u', mode: 'ask', 1: 'x' } }],
    ['folded add', { pendingMessages: [{ id: 'm1' }], pendingAskUser: [{ id: 'q1' }], decisions: [{ id: 'd1' }], codeReviewMetadata: { c: 1 } }],
    ['metadata replace keeps folded', { metadata: { workspaceId: 'ws-u', mode: 'plan' } }],
    ['folded clear', { pendingMessages: [], decisions: [], pendingAskUser: undefined, codeReviewMetadata: null }],
    ['metadata undefined clears', { metadata: undefined }],
    ['pending answer only', { pendingAskUserAnswer: { id: 'q1', answer: 'a' }, discoveryMetadata: { d: 1 }, codeReviewGroupMetadata: { g: 1 } }],
    ['pending messages string', { pendingMessages: 'xy' }],
    ['everything cleared', { pendingAskUserAnswer: undefined, discoveryMetadata: undefined, codeReviewGroupMetadata: undefined, pendingMessages: undefined }],
    ['scalars', { type: 'chat', promptPreview: 'pp2', fullPrompt: 'fp2', error: 'err', result: 'res', resultFilePath: '/r2', rawStdoutFilePath: '/o2',
        structuredResult: 's', parentProcessId: 'pp', backend: 'claude', workingDirectory: '/w2', tokenLimit: 7, currentTokens: 2.5,
        systemTokens: 1, toolDefinitionsTokens: 2, conversationTokens: 3, dataFilePath: '/d2', pinnedAt: T2 }],
    ['nulls', { error: null, result: null, title: null, tokenLimit: null, pinnedAt: null, type: null }],
    ['empty', {}],
    ['only conversation turns ignored', { conversationTurns: [] }],
];

const workspaceInputs = [
    ['minimal', { id: 'wsa', name: 'A', rootPath: '/a' }],
    ['full', { id: 'wsb', name: 'B', rootPath: '/b', color: 'red', remoteUrl: 'https://example.invalid/b', description: 'd',
        enabledMcpServers: ['m'], disabledSkills: ['s'], extraSkillFolders: ['/x'], virtual: true }],
    ['null mcp', { id: 'wsc', name: 'C', rootPath: '/c', enabledMcpServers: null, disabledSkills: undefined, virtual: false }],
];
const workspaceUpdates = [
    ['wsa', { name: 'A2', color: 'blue', enabledMcpServers: ['x', 'y'], disabledSkills: [], virtual: true }],
    ['wsa', { enabledMcpServers: null, disabledSkills: undefined, extraSkillFolders: ['/e'] }],
    ['wsa', { enabledMcpServers: undefined, extraSkillFolders: null, virtual: false, remoteUrl: 'r', description: 'dd', rootPath: '/a2' }],
    ['wsb', {}],
    ['missing', { name: 'x' }],
];

const autocompleteSeeds = [
    // [id, workspace, fullPrompt, startTime, archived, user follow-ups [content, timestamp, archived, deleted]]
    ['ac1', 'wsA', 'Fix the build please', '2025-01-01T00:00:00.000Z', 0, [['fix the tests', '2025-01-02T00:00:00.000Z', 0, null], ['Fix the build please', '2025-01-03T00:00:00.000Z', 0, null]]],
    ['ac2', 'wsA', 'fix the build now', '2025-01-04T00:00:00.000Z', 0, [['100% done_ok \\ yes', '2025-01-05T00:00:00.000Z', 0, null]]],
    ['ac3', 'wsB', 'Explain ÉCOLE École', '2025-01-06T00:00:00.000Z', 0, [['explain école twice', '2025-01-07T00:00:00.000Z', 0, null], ['archived turn', '2025-01-08T00:00:00.000Z', 1, null]]],
    ['ac4', 'wsB', 'Fix the build please', '2025-01-09T00:00:00.000Z', 1, [['deleted turn text', '2025-01-10T00:00:00.000Z', 0, '2025-01-11T00:00:00.000Z']]],
    ['ac5', 'wsA', '   ', '2025-01-12T00:00:00.000Z', 0, [['🎉 party time', '2025-01-13T00:00:00.000Z', 0, null], ['ΣΑΣ final sigma', '2025-01-14T00:00:00.000Z', 0, null]]],
];
const completionPrefixes = ['fix', 'Fix the', 'FIX THE BUILD', '  fix the b', '\u00a0\ufefffix', '\u0085fix', 'fi', 'f', '', '   ',
    '100%', '100% done_', 'done_', '\\', 'explain', 'EXPLAIN é', 'Explain ÉCOLE', '🎉', '🎉 p', 'σας', 'ΣΑΣ', 'x'.repeat(501),
    'Fix the build please', 'nothing matches here', 'arch', 'dele'];
const contextQueries = [
    ['fix', { workspaceId: 'wsA' }],
    ['fix', { workspaceId: 'wsA', processId: 'ac1' }],
    ['', { workspaceId: 'wsA', limit: 2 }],
    ['  Fix', { includeGlobalHistory: true }],
    ['fix', {}],
    ['FIX', { workspaceId: 'wsB', limit: 0 }],
    ['explain é', { workspaceId: 'wsB', limit: 100 }],
    ['ΣΑΣ', { workspaceId: 'wsA', limit: 3.7 }],
    ['100%', { workspaceId: 'wsA', processId: 'ac2', includeGlobalHistory: true }],
    ['🎉', { workspaceId: 'wsA', processId: 'missing' }],
];

function insertRow(db, table, row) {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map(c => row[c]));
}

function rawRow(db, table, columns, where, ...params) {
    const rows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE ${where}`).all(...params);
    return rows.map(row => Object.fromEntries(columns.map(column => [column, row[column]])));
}

async function run(SqliteProcessStore, dir) {
    const runStart = Date.now() - 1000;
    const tag = tagger(runStart);
    const out = {};
    let n = 0;
    const open = () => new SqliteProcessStore({ dbPath: path.join(dir, `s${n++}.db`) });

    // Reads of raw rows.
    {
        const store = open();
        const db = store.getDatabase();
        const reads = [];
        for (const [name, over] of processRowCases) {
            const id = `p-${reads.length}`;
            const row = baseProcessRow(id, over);
            if (row.sdk_session_id === undefined) row.sdk_session_id = `sdk-${id}`;
            insertRow(db, 'processes', row);
            const turns = [
                baseTurnRow(id, 0, { tool_calls: JSON.stringify([tc()]), timeline: JSON.stringify([{ type: 'tool-complete', timestamp: T1, toolCall: tc() }]) }),
                baseTurnRow(id, 1, { role: 'user', pinned_at: T2 }),
            ];
            for (const turn of turns) insertRow(db, 'conversation_turns', turn);
            reads.push({
                name,
                row,
                turns,
                getProcess: tag(await store.getProcess(id)),
                getProcessInfo: tag(await store.getProcessInfo(id)),
                bySdk: row.sdk_session_id ? tag(store.getProcessBySdkSessionId(row.sdk_session_id)) : null,
                history: tag(await store.getProcessHistory(id, undefined, { limit: 1 })),
            });
        }
        out.processRows = reads;
        out.getAllProcesses = {
            all: tag(await store.getAllProcesses()),
            excludeConversation: tag(await store.getAllProcesses({ exclude: ['conversation'] })),
            excludeToolCalls: tag(await store.getAllProcesses({ exclude: ['toolCalls'], ids: ['p-0', 'p-1'] })),
        };
        store.close();
    }
    {
        const store = open();
        const db = store.getDatabase();
        insertRow(db, 'processes', baseProcessRow('t'));
        out.turnProcessRow = baseProcessRow('t');
        const turns = [];
        turnRowCases.forEach(([name, over], index) => {
            const row = baseTurnRow('t', index, over);
            insertRow(db, 'conversation_turns', row);
            turns.push({ name, row });
        });
        db.prepare('UPDATE conversation_turns SET pinned_at = ? WHERE pinned_at IS NULL').run(T2);
        const all = await store.getConversationTurns('t');
        const pinned = store.getPinnedTurns('t');
        const viaProcess = (await store.getProcess('t')).conversationTurns;
        turns.forEach((turn, index) => {
            turn.getConversationTurns = tag(all.find(t => t.turnIndex === index));
            turn.getPinnedTurns = tag(pinned.find(t => t.turnIndex === index));
            turn.getProcess = tag(viaProcess.find(t => t.turnIndex === index));
        });
        out.turnRows = turns;
        store.close();
    }
    {
        const store = open();
        const db = store.getDatabase();
        out.workspaceRows = [];
        for (const [name, over] of workspaceRowCases) {
            const row = { id: `w-${name}`, name, root_path: `/${name}`, ...over };
            insertRow(db, 'workspaces', row);
            out.workspaceRows.push({ name, row });
        }
        const read = await store.getWorkspaces();
        for (const item of out.workspaceRows) item.read = tag(read.find(w => w.id === item.row.id));
        store.close();
    }

    // Writes.
    {
        const store = open();
        const db = store.getDatabase();
        out.processWrites = [];
        for (const [name, input] of processInputs) {
            await store.addProcess(input);
            const { conversationTurns, ...head } = input;
            out.processWrites.push({
                name,
                headJson: JSON.stringify(head),
                turnsJson: JSON.stringify(conversationTurns ?? []),
                process: rawRow(db, 'processes', PROCESS_COLUMNS, 'id = ?', input.id),
                turns: rawRow(db, 'conversation_turns', TURN_COLUMNS, 'process_id = ? ORDER BY turn_index', input.id),
                read: tag(await store.getProcess(input.id)),
            });
        }
        const updateBase = { id: 'u', type: 'chat', promptPreview: 'p', fullPrompt: 'f', status: 'running', startTime: new Date(T0),
            metadata: { workspaceId: 'ws-u', keep: 1 }, sdkSessionId: 'orig', pendingAskUser: [{ id: 'q0' }] };
        await store.addProcess(updateBase);
        out.updateBaseJson = JSON.stringify(updateBase);
        out.updates = [];
        for (const [name, updates] of updateSteps) {
            const events = [];
            store.onProcessChange = (e) => events.push(e.type);
            let error;
            try { await store.updateProcess('u', updates, (await store.getProcess('u'))?.metadata); } catch (err) { error = String(err.message); }
            store.onProcessChange = undefined;
            out.updates.push({
                name,
                updatesJson: JSON.stringify(updates),
                presentKeys: Object.keys(updates),
                events,
                ...(error ? { error } : {}),
                process: rawRow(db, 'processes', PROCESS_COLUMNS, 'id = ?', 'u'),
            });
        }
        out.workspaceWrites = [];
        for (const [name, ws] of workspaceInputs) {
            await store.registerWorkspace(ws);
            out.workspaceWrites.push({ name, input: ws, row: rawRow(db, 'workspaces', WORKSPACE_COLUMNS, 'id = ?', ws.id) });
        }
        out.workspaceUpdates = [];
        for (const [id, updates] of workspaceUpdates) {
            const result = await store.updateWorkspace(id, updates);
            out.workspaceUpdates.push({ id, updatesJson: JSON.stringify(updates), presentKeys: Object.keys(updates), result: tag(result) ?? null, row: rawRow(db, 'workspaces', WORKSPACE_COLUMNS, 'id = ?', id) });
        }
        store.close();
    }

    // Fork, reset, append, pending messages, truncate.
    {
        const store = open();
        const db = store.getDatabase();
        const source = {
            id: 'src', type: 'chat', promptPreview: 'Source prompt', fullPrompt: 'Source prompt full', status: 'running', startTime: new Date(T0),
            title: 'Source title', customTitle: 'Custom', lastMessagePreview: 'lmp', backend: 'claude', workingDirectory: '/src',
            sdkSessionId: 'sdk-src', activeProviderSession: { provider: 'claude', sessionId: 'sdk-src' }, tokenLimit: 9,
            metadata: { workspaceId: 'ws-src', forkSourceId: 'older', model: 'm', stoppedChatResume: { a: 1 }, rewindHistory: [1],
                botControl: { b: 1 }, additionalInstructions: 'x', autoCompact: { enabled: true, thresholdTokens: 5000, extra: 1 },
                compaction: { c: 1 }, rewind: { r: 1 }, reasoningEffort: 'high', provider: 'copilot' },
            pendingMessages: [{ id: 'pm' }], pendingAskUser: [{ id: 'q' }], decisions: [{ id: 'd' }],
            conversationTurns: [
                fullTurn(0, { role: 'user', content: 'first' }),
                fullTurn(1, { content: 'reply', toolCalls: [{ ...tc(), startTime: new Date(T0), endTime: new Date(T1) }],
                    timeline: [{ type: 'tool-complete', timestamp: new Date(T1), toolCall: { ...tc(), startTime: new Date(T0), endTime: new Date(T1) } }] }),
                fullTurn(2, { role: 'user', content: 'second **bold** question' }),
                fullTurn(3, { content: 'reply 2' }),
            ],
        };
        const setup = [source,
            { id: 'untitled', status: 'completed', startTime: new Date(T0), promptPreview: '', metadata: { workspaceId: 'w' } },
            { id: 'bare', status: 'completed', startTime: new Date(T0) }];
        out.forkSetup = [];
        for (const input of setup) {
            await store.addProcess(input);
            const { conversationTurns, ...head } = input;
            out.forkSetup.push({ headJson: JSON.stringify(head), turnsJson: JSON.stringify(conversationTurns ?? []) });
        }
        out.forks = [];
        const forkCases = [
            ['plain', 'src', 'f1', undefined, undefined],
            ['up to 1', 'src', 'f2', 1, undefined],
            ['keep title + options', 'src', 'f3', 2, { keepTitle: true, workspaceId: 'ws-new', workingDirectory: '/new' }],
            ['string bound copies all', 'src', 'f4', 'session-id', {}],
            ['untitled source', 'untitled', 'f5', undefined, undefined],
            ['bare source keep title', 'bare', 'f6', undefined, { keepTitle: true }],
        ];
        for (const [name, from, to, upTo, options] of forkCases) {
            const events = [];
            store.onProcessChange = (e) => events.push(e.type);
            const forked = await store.forkProcess(from, to, upTo, options);
            store.onProcessChange = undefined;
            out.forks.push({ name, from, to, upTo: upTo ?? null, options: options ?? null, events, forked: tag(forked), row: tag(rawRow(db, 'processes', PROCESS_COLUMNS, 'id = ?', to)),
                turns: tag(rawRow(db, 'conversation_turns', TURN_COLUMNS, 'process_id = ? ORDER BY turn_index', to)) });
        }
        let missing;
        try { await store.forkProcess('nope', 'f9'); } catch (err) { missing = String(err.message); }
        out.forkMissing = missing;

        out.appends = [];
        const appendCases = [
            ['user turn', 'f1', { role: 'user', content: 'a **new** question' }, undefined],
            ['assistant with updates', 'f1', { content: 'answer' }, { additionalUpdates: { status: 'completed', pendingMessages: [{ id: 'z' }] } }],
            ['updates fn', 'f1', { role: 'user', content: 'third' }, { additionalUpdates: 'fn' }],
            ['missing process', 'nope', { content: 'x' }, undefined],
            ['filter streaming', 'f2', { content: 'y', streaming: true }, { filterStreaming: true }],
        ];
        for (const [name, id, turnOver, options] of appendCases) {
            let seen;
            const opts = options?.additionalUpdates === 'fn'
                ? { additionalUpdates: (current) => { seen = current; return { title: `${current.title}!`, decisions: [{ id: 'dd' }] }; } }
                : options;
            const result = await store.appendConversationTurn(id, (turnIndex) => fullTurn(turnIndex, turnOver), opts);
            out.appends.push({ name, result: tag(result) ?? null, seen: tag(seen) ?? null, row: tag(rawRow(db, 'processes', PROCESS_COLUMNS, 'id = ?', id)) });
        }
        out.pending = [];
        out.pending.push(tag(await store.appendPendingMessage('f1', { id: 'p1', text: 'one' })));
        out.pending.push(tag(await store.appendPendingMessage('f1', { id: 'p2', text: 'two' })));
        out.pending.push(tag(await store.removePendingMessage('f1', 'p1')));
        out.pending.push(tag(await store.removePendingMessage('f1', 'p2')));
        out.pending.push(tag(await store.appendPendingMessage('nope', { id: 'p' })) ?? null);
        out.pendingRow = tag(rawRow(db, 'processes', ['metadata'], 'id = ?', 'f1'));

        out.truncates = [];
        out.truncates.push(tag(await store.truncateConversationTurns('f3', 2)));
        out.truncates.push(tag(await store.truncateConversationTurns('f3', 0)));
        out.truncates.push(tag(await store.truncateConversationTurns('nope', 0)) ?? null);
        out.truncateRow = tag(rawRow(db, 'processes', PROCESS_COLUMNS, 'id = ?', 'f3'));

        out.resets = [];
        const resetCases = [
            ['plain', 'src', undefined],
            ['with provider', 'f4', { provider: 'codex', model: 'gpt-x', reasoningEffort: 'low' }],
            ['provider only', 'f1', { provider: 'claude' }],
            ['no binding', 'bare', undefined],
            ['missing', 'nope', undefined],
        ];
        for (const [name, id, start] of resetCases) {
            const result = await store.resetConversation(id, start);
            out.resets.push({ name, result, row: tag(rawRow(db, 'processes', PROCESS_COLUMNS, 'id = ?', id)),
                turns: db.prepare('SELECT COUNT(*) AS n FROM conversation_turns WHERE process_id = ?').get(id).n });
        }
        db.prepare('UPDATE processes SET metadata = ? WHERE id = ?').run('{"autoCompact":{"enabled":"yes","thresholdTokens":1},"model":"m"}', 'f2');
        await store.resetConversation('f2');
        out.resetOddAutoCompact = rawRow(db, 'processes', ['metadata'], 'id = ?', 'f2');
        store.close();
    }

    // Prompt autocomplete.
    {
        const store = open();
        const db = store.getDatabase();
        out.autocompleteRows = { processes: [], turns: [] };
        for (const [id, ws, prompt, start, archived, turns] of autocompleteSeeds) {
            const row = baseProcessRow(id, { workspace_id: ws, full_prompt: prompt, start_time: start, archived });
            insertRow(db, 'processes', row);
            out.autocompleteRows.processes.push(row);
            turns.forEach(([content, timestamp, turnArchived, deleted], index) => {
                const turn = baseTurnRow(id, index, { role: 'user', content, timestamp, archived: turnArchived, deleted_at: deleted });
                insertRow(db, 'conversation_turns', turn);
                out.autocompleteRows.turns.push(turn);
            });
        }
        out.completions = completionPrefixes.map(prefix => ({
            prefix,
            best: store.getBestPromptCompletion(prefix),
            min1: store.getBestPromptCompletion(prefix, { minPrefixLen: 1 }),
        }));
        out.contexts = contextQueries.map(([prefix, opts]) => ({ prefix, opts, result: store.getPromptAutocompleteContext(prefix, opts) }));
        out.recentPrompts = [store.getRecentUserPrompts('wsA'), store.getRecentUserPrompts('wsA', { limit: 2 }), store.getRecentUserPrompts('')];
        store.close();
    }
    return out;
}

module.exports = { run, tagger, PROCESS_COLUMNS, TURN_COLUMNS, WORKSPACE_COLUMNS, T0, T1, T2 };
