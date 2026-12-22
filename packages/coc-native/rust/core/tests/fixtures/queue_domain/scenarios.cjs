// Scenarios for the queue and task-group stores' domain mapping. Each
// scenario opens a fresh in-memory database and runs its ops in order; an op
// calls a store method (`queue.*`, `groups.*`) or runs raw SQL (`sql`) to plant
// rows the stores would never write. generate-golden.cjs runs them through
// forge's pre-port TypeScript; tests/queue_domain.rs and
// packages/coc-native/test/queue-domain-boundary.test.ts replay them.
'use strict';

const T0 = 1766400000000;

function task(id, overrides) {
    return {
        id,
        repoId: 'repo-1',
        type: 'chat',
        priority: 'normal',
        status: 'queued',
        createdAt: T0,
        payload: { kind: 'chat', prompt: 'hello' },
        config: { timeout: 30000 },
        ...overrides,
    };
}

function group(overrides) {
    return {
        groupId: 'run-1',
        workspaceId: 'ws-1',
        type: 'for-each',
        title: 'Process 3 items',
        status: 'draft',
        createdAt: '2026-06-11T10:00:00.000Z',
        updatedAt: '2026-06-11T10:00:00.000Z',
        ...overrides,
    };
}

const q = (method, ...args) => ({ store: 'queue', method, args });
const g = (method, ...args) => ({ store: 'groups', method, args });
const sql = (text, ...params) => ({ store: 'sql', sql: text, params });

const INSERT_TASK =
    'INSERT INTO queue_tasks (id, repo_id, folder_path, type, priority, status, created_at, started_at, completed_at, ' +
    'display_name, process_id, error, retry_count, concurrency_mode, frozen, frozen_until, admitted, kind, queue_position, ' +
    'duration_hours, scope, payload, config, result, bot_control) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
// id, repo_id, type, priority, status, created_at, retry_count, frozen, frozen_until, admitted, kind, queue_position,
// duration_hours, scope, payload, config, result, bot_control
const rawTask = (id, o = {}) => sql(INSERT_TASK, id, o.repo_id ?? 'repo-1', o.type ?? 'chat', o.priority ?? 'normal',
    o.status ?? 'queued', o.created_at ?? T0, o.retry_count ?? 0, o.frozen ?? 0, o.frozen_until ?? null, o.admitted ?? 0,
    o.kind === undefined ? 'task' : o.kind, o.queue_position ?? null, o.duration_hours ?? null, o.scope ?? null,
    o.payload ?? '{}', o.config ?? '{}', o.result ?? null, o.bot_control ?? null);

const INSERT_GROUP =
    'INSERT INTO task_groups (workspace_id, group_id, type, title, status, hidden, origin_process_id, parent_group_id, ' +
    'created_at, updated_at, completed_at, extra) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?)';
const rawGroup = (id, o = {}) => sql(INSERT_GROUP, o.workspace_id ?? 'ws-1', id, o.type ?? 'for-each', o.title ?? null,
    o.status ?? 'running', o.hidden ?? 0, o.created_at ?? '2026-06-11T10:00:00.000Z',
    o.updated_at ?? '2026-06-11T10:00:00.000Z', o.extra === undefined ? null : o.extra);

const fullTask = task('t-full', {
    repoId: 'repo-a', folderPath: '/src', priority: 'high', status: 'running', startedAt: 1000, completedAt: 2000.5,
    displayName: 'My Task — ünïcode ✓ 😀', processId: 'proc-1', error: 'some\nerror\t"quoted"', retryCount: 3,
    concurrencyMode: 'exclusive', frozen: true, frozenUntil: T0 + 3600000, admitted: true,
    payload: { key: 'value', nested: { a: 1, b: [1, 2.5, -0, 1e21, 1e-7, null, true] }, '2': 'two', '1': 'one', z: '\u2028' },
    config: { timeout: 60000, model: 'gpt-5' },
    result: { output: 'done', lone: '\ud800x' },
    botControl: { state: 'active', source: 'teams', controllerKey: 'teams-bridge', controllerLabel: 'Teams bridge' },
});

const queueScenarios = [
    {
        name: 'queue: task round trips with every field, minimal and falsy fields',
        ops: [
            q('upsertQueueTask', fullTask),
            q('upsertQueueTask', task('t-min', { repoId: undefined })),
            q('upsertQueueTask', task('t-falsy', {
                retryCount: 0, frozen: false, admitted: false, result: null, botControl: null, displayName: '',
                processId: '', error: '', folderPath: '', startedAt: 0, completedAt: 0, frozenUntil: 0,
            })),
            q('upsertQueueTask', task('t-null-repo', { repoId: null, payload: [], config: 'cfg', result: 0 })),
            q('upsertQueueTask', task('t-empty-repo', { repoId: '', payload: 'text', config: 42, result: false })),
            q('upsertQueueTask', task('t-weird', { payload: { __proto__x: 1, 'a"b': '\u0001\u001f', '': null }, result: [] })),
            q('getQueueTasks'),
            q('getQueueTasks', 'repo-a'),
            q('getQueueTasks', '', []),
            q('getQueueItems'),
        ],
    },
    {
        name: 'queue: upsert replaces, positions order the queue',
        ops: [
            q('upsertQueueTask', task('a', { createdAt: T0 + 3 }), 2),
            q('upsertQueueTask', task('b', { createdAt: T0 + 2 }), 0),
            q('upsertQueueTask', task('c', { createdAt: T0 + 1 })),
            q('upsertQueueTask', task('d', { createdAt: T0 })),
            q('upsertQueueTask', task('e', { createdAt: T0 + 9 }), 1),
            q('getQueueTasks', 'repo-1'),
            q('upsertQueueTask', task('a', { status: 'running', startedAt: T0 + 50 }), 0),
            q('getQueueTasks', 'repo-1', ['running']),
            q('getQueueTasks', 'repo-1', ['queued', 'running']),
            q('removeQueueTask', 'b'),
            q('removeQueueTask', 'missing'),
            q('getQueueItems', 'repo-1', ['queued']),
        ],
    },
    {
        name: 'queue: pause markers',
        ops: [
            q('upsertQueueItem', { kind: 'pause-marker', id: 'pm-1', createdAt: T0 + 1, durationHours: 2 }, 'repo-1', 1),
            q('upsertQueueItem', { kind: 'pause-marker', id: 'pm-2', repoId: 'repo-x', createdAt: T0 + 2, durationHours: 0.5, scope: 'autopilot' }, 'repo-1', 2),
            q('upsertQueueItem', { kind: 'pause-marker', id: 'pm-3', createdAt: T0 + 3, scope: 'all' }, 'repo-1', 3),
            q('upsertQueueItem', { kind: 'pause-marker', id: 'pm-4', createdAt: T0 + 4, repoId: '' }, 'repo-1'),
            q('upsertQueueItem', { kind: 'pause-marker', id: 'pm-5', createdAt: T0 + 5, durationHours: 24, repoId: null }, 'repo-2', 0),
            q('upsertQueueItem', task('t-1', { createdAt: T0 }), 'ignored-repo', 0),
            q('upsertQueueItem', task('t-2', { kind: 'task', createdAt: T0 + 7 }), 'ignored-repo'),
            q('getQueueItems'),
            q('getQueueItems', 'repo-1'),
            q('getQueueItems', 'repo-x', ['queued']),
            q('getQueueTasks'),
            q('getQueueItems', undefined, ['running']),
        ],
    },
    {
        name: 'queue: rows written elsewhere',
        ops: [
            rawTask('legacy-marker', { kind: 'task', type: 'pause-marker', queue_position: 0, duration_hours: 3 }),
            rawTask('scope-weird', { kind: 'pause-marker', type: 'pause-marker', queue_position: 1, scope: 'weird' }),
            rawTask('scope-empty', { kind: 'pause-marker', type: 'pause-marker', queue_position: 2, scope: '' }),
            rawTask('legacy-task', { retry_count: 2, frozen: 2, admitted: 1, frozen_until: 5.5, result: 'null', bot_control: 'null', payload: ' {"a": 1 , "a": 2}', config: '[1, 2]' }),
            rawTask('real-number', { kind: 'task', created_at: 1.5, retry_count: 0.5, frozen: 1.0 }),
            q('getQueueItems'),
            q('getQueueTasks'),
        ],
    },
    {
        name: 'queue: invalid marker durations throw',
        ops: [
            rawTask('pm-big', { kind: 'pause-marker', type: 'pause-marker', duration_hours: 30 }),
            q('getQueueItems'),
            q('getQueueTasks'),
            q('removeQueueTask', 'pm-big'),
            rawTask('pm-zero', { kind: 'pause-marker', type: 'pause-marker', duration_hours: 0 }),
            q('getQueueItems'),
            q('removeQueueTask', 'pm-zero'),
            rawTask('pm-neg', { kind: 'pause-marker', type: 'pause-marker', duration_hours: -1.25 }),
            q('getQueueItems'),
            q('removeQueueTask', 'pm-neg'),
            rawTask('pm-text', { kind: 'pause-marker', type: 'pause-marker', duration_hours: 'abc' }),
            q('getQueueItems'),
            q('removeQueueTask', 'pm-text'),
            rawTask('pm-tiny', { kind: 'pause-marker', type: 'pause-marker', duration_hours: 1e-7 }),
            q('getQueueItems'),
        ],
    },
    {
        name: 'queue: malformed JSON columns throw',
        ops: [
            rawTask('bad-payload', { payload: '{oops' }),
            q('getQueueTasks'),
            q('getQueueItems'),
            q('removeQueueTask', 'bad-payload'),
            rawTask('bad-result', { result: '' }),
            q('getQueueTasks'),
            q('removeQueueTask', 'bad-result'),
            rawTask('bad-bot', { bot_control: 'nope' }),
            q('getQueueTasks'),
            q('removeQueueTask', 'bad-bot'),
            rawTask('marker-bad-payload', { kind: 'pause-marker', type: 'pause-marker', payload: '{oops' }),
            q('getQueueItems'),
        ],
    },
    {
        name: 'queue: clear',
        ops: [
            q('upsertQueueTask', task('a', { repoId: 'r1' })),
            q('upsertQueueTask', task('b', { repoId: 'r2' })),
            q('upsertQueueTask', task('c', { repoId: 'r2' })),
            q('clearQueueTasks', 'r2'),
            q('getQueueTasks'),
            q('clearQueueTasks'),
            q('getQueueTasks'),
        ],
    },
    {
        name: 'queue: repo state',
        ops: [
            q('getQueueRepoState', 'nope'),
            q('getAllQueueRepoStates'),
            q('setQueueRepoState', 'r1', true, { type: 'manual', at: T0, note: 'ü' }),
            q('getQueueRepoState', 'r1'),
            q('setQueueRepoState', 'r1', false),
            q('getQueueRepoState', 'r1'),
            q('setQueueControlState', 'r2', { queuePaused: true, queuePausedUntil: T0 + 5, autopilotPaused: false, taskDelayMinutes: 15, autopilotTaskDelayMinutes: 0.5 }),
            q('getQueueRepoState', 'r2'),
            q('setQueueControlState', 'r2', { queuePaused: false, autopilotPaused: true, autopilotPausedUntil: T0 + 9 }),
            q('getQueueRepoState', 'r2'),
            q('setRepoGateState', 'r3', { implementTaskId: 't-1', planPath: '/p.md', steps: [1, 2] }),
            q('getQueueRepoState', 'r3'),
            q('setQueueRepoState', 'r3', true, 'just a string'),
            q('getQueueRepoState', 'r3'),
            q('setRepoGateState', 'r3'),
            q('getQueueRepoState', 'r3'),
            q('getAllQueueRepoStates'),
            q('removeQueueRepoState', 'r1'),
            q('removeQueueRepoState', 'missing'),
            q('getAllQueueRepoStates'),
            sql('INSERT INTO queue_repo_state (repo_id, is_paused, pause_reason, queue_paused, autopilot_paused, pr_gate) VALUES (?, ?, ?, ?, ?, ?)', 'r4', 2, null, 1.0, 0, 'null'),
            q('getQueueRepoState', 'r4'),
            sql('INSERT INTO queue_repo_state (repo_id, is_paused, pause_reason) VALUES (?, ?, ?)', 'r5', 1, '{bad'),
            q('getQueueRepoState', 'r5'),
            q('getAllQueueRepoStates'),
        ],
    },
];

const groupScenarios = [
    {
        name: 'groups: create, read, upsert keeps createdAt and omitted fields',
        ops: [
            g('upsertGroup', group()),
            g('getGroup', 'ws-1', 'run-1'),
            g('getGroup', 'ws-1', 'missing'),
            g('upsertGroup', group({ createdAt: '2030-01-01T00:00:00.000Z', updatedAt: '2026-06-11T11:00:00.000Z', status: 'running', title: 'Renamed' })),
            g('upsertGroup', group({ groupId: 'full', hidden: true, originProcessId: 'p-1', parentGroupId: 'parent', completedAt: '2026-06-12T00:00:00.000Z', extra: { itemCount: 3, detailStatus: 'reducing', nested: { a: [1, 2] } } })),
            g('upsertGroup', group({ groupId: 'full', title: undefined, originProcessId: undefined, extra: undefined, hidden: false, parentGroupId: undefined, updatedAt: '2026-06-13T00:00:00.000Z' })),
            g('upsertGroup', group({ groupId: 'falsy', title: '', hidden: 0, originProcessId: '', extra: {}, completedAt: '' })),
            g('upsertGroup', group({ groupId: 'arr', extra: [1, 2], hidden: 'yes' })),
            g('upsertGroup', group({ groupId: 'nullish', title: null, extra: null, originProcessId: null })),
            g('listGroups', 'ws-1'),
            g('listGroups', 'ws-1', { includeHidden: true }),
        ],
    },
    {
        name: 'groups: updateGroup merges',
        ops: [
            g('upsertGroup', group({ extra: { itemCount: 3, b: 1, '10': 'ten', '2': 'two' } })),
            g('updateGroup', 'ws-1', 'run-1', { status: 'running', updatedAt: '2026-06-11T10:01:00.000Z', extra: { reduceStatus: 'pending', b: 2, '1': 'one', a: null } }),
            g('updateGroup', 'ws-1', 'run-1', { title: 'New', hidden: true, originProcessId: 'p-9', parentGroupId: 'pg', completedAt: '2026-06-11T10:05:00.000Z', updatedAt: '2026-06-11T10:05:00.000Z' }),
            g('updateGroup', 'ws-1', 'run-1', { hidden: false, parentGroupId: null, title: null, updatedAt: '2026-06-11T10:06:00.000Z' }),
            g('updateGroup', 'ws-1', 'run-1', { extra: null, updatedAt: '2026-06-11T10:07:00.000Z' }),
            g('updateGroup', 'ws-1', 'run-1', { extra: ['x', 'y'], updatedAt: '2026-06-11T10:08:00.000Z' }),
            g('updateGroup', 'ws-1', 'run-1', { extra: 'ab😀', updatedAt: '2026-06-11T10:09:00.000Z' }),
            g('updateGroup', 'ws-1', 'run-1', { extra: 7, updatedAt: '2026-06-11T10:10:00.000Z' }),
            g('updateGroup', 'ws-1', 'missing', { status: 'running', updatedAt: '2026-06-11T10:01:00.000Z' }),
            g('upsertGroup', group({ groupId: 'no-extra' })),
            g('updateGroup', 'ws-1', 'no-extra', { extra: { first: true }, updatedAt: '2026-06-11T10:11:00.000Z' }),
            g('updateGroup', 'ws-1', 'no-extra', { updatedAt: '2026-06-11T10:12:00.000Z' }),
            g('upsertGroup', group({ groupId: 'arr-extra', extra: ['p', 'q', 'r'] })),
            g('updateGroup', 'ws-1', 'arr-extra', { extra: { k: 1, '1': 'Q' }, updatedAt: '2026-06-11T10:13:00.000Z' }),
        ],
    },
    {
        name: 'groups: rows written elsewhere',
        ops: [
            rawGroup('bad-status', { status: 'reducing', extra: '{"keep":1}' }),
            rawGroup('bad-extra', { extra: '{not json', hidden: 2 }),
            rawGroup('num-extra', { extra: '5' }),
            rawGroup('null-extra', { extra: 'null' }),
            rawGroup('arr-extra', { extra: ' [1,{"a":2}] ' }),
            rawGroup('str-extra', { extra: '"text"' }),
            rawGroup('dup-extra', { extra: '{"a":1,"b":2,"a":3}', hidden: 1 }),
            g('listGroups', 'ws-1', { includeHidden: true }),
            g('getGroup', 'ws-1', 'bad-status'),
            g('updateGroup', 'ws-1', 'bad-status', { updatedAt: '2026-06-11T10:01:00.000Z' }),
            g('updateGroup', 'ws-1', 'bad-extra', { extra: { fresh: 1 }, updatedAt: '2026-06-11T10:02:00.000Z' }),
            g('updateGroup', 'ws-1', 'num-extra', { title: 'T', updatedAt: '2026-06-11T10:03:00.000Z' }),
            g('updateGroup', 'ws-1', 'dup-extra', { extra: { b: 9 }, updatedAt: '2026-06-11T10:04:00.000Z' }),
            g('findGroupAnywhere', 'bad-extra'),
        ],
    },
    {
        name: 'groups: children link, upsert, order',
        ops: [
            g('upsertGroup', group()),
            g('linkChild', 'ws-1', 'run-1', { role: 'generation', processId: 'p-gen', linkedAt: '2026-06-11T10:00:01.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'item', taskId: 't-1', itemKey: 'item-1', memberIndex: 2, linkedAt: '2026-06-11T10:00:02.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'item', taskId: 't-1', processId: 'p-1', linkedAt: '2026-06-11T10:00:03.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'item', taskId: 't-2', itemKey: 'item-1', memberIndex: 1, linkedAt: '2026-06-11T10:00:04.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'reduce', processId: 'p-gen', memberIndex: 0, linkedAt: '2026-06-11T10:00:05.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'iteration', itemKey: 'k', linkedAt: '2026-06-11T10:00:06.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'iteration', itemKey: 'k', memberIndex: 5, linkedAt: '2026-06-11T10:00:07.000Z' }),
            g('linkChild', 'ws-1', 'run-1', { role: 'analyzer', taskId: '', processId: '', itemKey: '', linkedAt: '2026-06-11T10:00:08.000Z' }),
            g('getChildren', 'ws-1', 'run-1'),
            g('getChildren', 'ws-1', 'missing'),
            g('getGroup', 'ws-1', 'run-1'),
            g('upsertGroup', group({ groupId: 'run-2', updatedAt: '2026-06-12T00:00:00.000Z' })),
            g('linkChild', 'ws-1', 'run-2', { role: 'item', taskId: 't-9', linkedAt: '2026-06-12T00:00:01.000Z' }),
            g('upsertGroup', group({ groupId: 'run-3', workspaceId: 'ws-2' })),
            g('linkChild', 'ws-2', 'run-3', { role: 'item', taskId: 't-1', linkedAt: '2026-06-12T00:00:02.000Z' }),
            g('listGroups', 'ws-1'),
            g('listGroups', 'ws-2'),
            g('listGroups', 'ws-3'),
        ],
    },
    {
        name: 'groups: list filters',
        ops: [
            g('upsertGroup', group({ groupId: 'fe-draft', updatedAt: '2026-06-11T10:00:01.000Z' })),
            g('upsertGroup', group({ groupId: 'fe-run', status: 'running', updatedAt: '2026-06-11T10:00:02.000Z' })),
            g('upsertGroup', group({ groupId: 'mr-done', type: 'map-reduce', status: 'completed', updatedAt: '2026-06-11T10:00:03.000Z' })),
            g('upsertGroup', group({ groupId: 'dream-hidden', type: 'dream', status: 'running', hidden: true, updatedAt: '2026-06-11T10:00:04.000Z' })),
            g('upsertGroup', group({ groupId: 'folder', type: 'chat-folder', status: 'draft', title: 'Folder', updatedAt: '2026-06-11T10:00:05.000Z' })),
            g('listGroups', 'ws-1'),
            g('listGroups', 'ws-1', { type: 'for-each' }),
            g('listGroups', 'ws-1', { status: 'running' }),
            g('listGroups', 'ws-1', { status: ['running', 'completed'] }),
            g('listGroups', 'ws-1', { status: [] }),
            g('listGroups', 'ws-1', { status: 'running', includeHidden: true }),
            g('listGroups', 'ws-1', { type: 'dream' }),
            g('listGroups', 'ws-1', { type: 'chat-folder', includeHidden: false }),
        ],
    },
    {
        name: 'groups: chat folders, membership, unlink, remove',
        ops: [
            g('upsertGroup', group({ groupId: 'f-1', type: 'chat-folder', title: 'One' })),
            g('upsertGroup', group({ groupId: 'f-2', type: 'chat-folder', title: 'Two', parentGroupId: 'f-1' })),
            g('upsertGroup', group({ groupId: 'run', type: 'for-each' })),
            g('upsertGroup', group({ groupId: 'f-1', workspaceId: 'ws-2', type: 'chat-folder', createdAt: '2026-06-10T00:00:00.000Z' })),
            g('linkChild', 'ws-1', 'f-1', { role: 'chat', processId: 'p-1', linkedAt: '2026-06-11T10:00:01.000Z' }),
            g('linkChild', 'ws-1', 'f-2', { role: 'chat', processId: 'p-2', linkedAt: '2026-06-11T10:00:02.000Z' }),
            g('linkChild', 'ws-1', 'run', { role: 'item', processId: 'p-1', linkedAt: '2026-06-11T10:00:03.000Z' }),
            g('linkChild', 'ws-1', 'f-2', { role: 'chat', processId: 'p-3', linkedAt: '2026-06-11T10:00:04.000Z' }),
            g('linkChild', 'ws-1', 'f-1', { role: 'chat', processId: 'p-3', linkedAt: '2026-06-11T10:00:05.000Z' }),
            g('findMembership', 'ws-1', 'p-1'),
            g('findMembership', 'ws-1', 'p-1', { type: 'chat-folder' }),
            g('findMembership', 'ws-1', 'p-3', { type: 'chat-folder' }),
            g('findMembership', 'ws-1', 'p-none'),
            g('findMembership', 'ws-2', 'p-1'),
            g('listMembershipsByProcess', 'ws-1'),
            g('listMembershipsByProcess', 'ws-1', { type: 'chat-folder' }),
            g('listMembershipsByProcess', 'ws-2'),
            g('findGroupAnywhere', 'f-1'),
            g('findGroupAnywhere', 'f-1', { type: 'for-each' }),
            g('findGroupAnywhere', 'f-2', { type: 'chat-folder' }),
            g('findGroupAnywhere', 'nope'),
            g('unlinkChild', 'ws-1', 'f-2', 'p-3'),
            g('unlinkChild', 'ws-1', 'f-2', 'p-3'),
            g('getChildren', 'ws-1', 'f-2'),
            g('removeGroup', 'ws-1', 'f-1'),
            g('removeGroup', 'ws-1', 'f-1'),
            g('getGroup', 'ws-1', 'f-1'),
            g('getGroup', 'ws-2', 'f-1'),
            g('findMembership', 'ws-1', 'p-3'),
            g('listGroups', 'ws-1', { includeHidden: true }),
        ],
    },
];

const scenarios = [...queueScenarios, ...groupScenarios];

/** Every row of the four tables, in a stable order. */
function snapshot(db) {
    return {
        queue_tasks: db.prepare('SELECT * FROM queue_tasks ORDER BY id').all(),
        queue_repo_state: db.prepare('SELECT * FROM queue_repo_state ORDER BY repo_id').all(),
        task_groups: db.prepare('SELECT * FROM task_groups ORDER BY workspace_id, group_id').all(),
        task_group_members: db.prepare('SELECT * FROM task_group_members ORDER BY id').all(),
    };
}

/** A result as JSON text: Maps as entry arrays, `undefined` as the string `"<undefined>"`. */
function encode(value) {
    if (value === undefined) return '"<undefined>"';
    if (value instanceof Map) return JSON.stringify([...value.entries()]);
    return JSON.stringify(value);
}

/**
 * Run every scenario. Store ops are recorded with `args` as `JSON.stringify`
 * text, so replays see each argument's keys in the order JavaScript wrote
 * them. `open()` returns `{ db, queue, groups, close() }` over a
 * fresh initialized in-memory database.
 */
function runScenarios(open) {
    return scenarios.map((scenario) => {
        const env = open();
        try {
            const results = scenario.ops.map((op) => {
                try {
                    if (op.store === 'sql') {
                        env.db.prepare(op.sql).run(...op.params);
                        return { json: 'null' };
                    }
                    const store = op.store === 'queue' ? env.queue : env.groups;
                    return { json: encode(store[op.method](...op.args)) };
                } catch (error) {
                    return { error: String(error && error.message) };
                }
            });
            const ops = scenario.ops.map((op) => (op.store === 'sql' ? op : { ...op, args: JSON.stringify(op.args) }));
            return { name: scenario.name, ops, results, tables: snapshot(env.db) };
        } finally {
            env.close();
        }
    });
}

module.exports = { scenarios, runScenarios };
