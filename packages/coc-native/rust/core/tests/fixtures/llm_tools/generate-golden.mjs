#!/usr/bin/env node
// Records what the pre-port TypeScript LLM tools (coc `server/llm-tools`)
// answered, as golden.json:
//
//   node generate-golden.mjs <the pre-port llm-tools folder>
//
// Each case gives a tool the model's args and a host whose operations answer
// from `host` (a value, or `{ $throw, name? }`; no answer is `undefined`), and
// records the operations called, in order, and the result or error. The old
// tools took stores and callbacks instead of a host, so ADAPTERS builds those
// on top of it; the modules they imported directly are stubbed in STUBS. The
// clock stands at NOW and random ids are written as `<id>`.
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: generate-golden.mjs <pre-port llm-tools folder>');
const here = path.dirname(fileURLToPath(import.meta.url));
const { build } = createRequire(path.join(root, 'x.js'))('esbuild');

const NOW = Date.parse('2026-03-04T05:06:07.089Z');
const RealDate = Date;
globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return NOW; }
};

let host;
const h = (op, ...args) => host(op, args);
globalThis.h = h;

const STUBS = {
    '../../agents': 'export const defineTool = (name, config) => ({ name, ...config });',
    '@plusplusoneplusplus/forge': 'export const getProcessInfo = async (store, id) => store.getProcess(id);',
    '../comments/page-comments': `
        export const MAX_PAGE_COMMENT_LENGTH = 40;
        export const notifyPageCommentsChanged = () => {};
        export class PageCommentStore {
            update(ws, id, change) { const next = change(h('pageComments.list')); if (next) h('pageComments.save', next); }
        }`,
    '../pad/pad-store': `
        export const MAX_PAD_KEY_LENGTH = 80, MAX_PAD_VALUE_LENGTH = 2000;
        export class ChatPadStore {}
        export class PadValidationError extends Error { name = 'PadValidationError'; }
        globalThis.PadValidationError = PadValidationError;`,
    '../streaming/sse-handler': 'export const emitPadUpdated = (store, id, { editor, changedRowIds, ...pad }) => h("pad.updated", pad, changedRowIds);',
    '../workspaces/repo-group-workspace': `
        export const readRepoGroup = () => ({ threadMarks: new Proxy({}, { get: (_, id) => h('threads.mark', id) }) });
        export const updateRepoGroupThreads = async (dir, id, { mark }) => h('threads.setMark', mark);`,
    '../servers/server-list': 'export const LIST_REMOTE_SERVERS_DESCRIPTION = "";',
    '../servers/server-actions': 'export const UPDATE_REMOTE_SERVER_DESCRIPTION = "", REMOTE_SERVER_ACTIONS = ["reconnect"];',
    '../servers/sandbox-actions': 'export const MANAGE_SANDBOX_DESCRIPTION = "", SANDBOX_ACTIONS = ["list", "close", "delete"];',
    '../cron/cron-types': 'export const MIN_CRON_INTERVAL_MS = 10000, MIN_WAKEUP_DELAY_MS = 1000, DEFAULT_CRON_TTL_MS = 259200000;',
};

async function load(file) {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tools-')), 'tool.cjs');
    await build({
        entryPoints: [path.join(root, file)], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error',
        plugins: [{
            name: 'stubs',
            setup(b) {
                b.onResolve({ filter: /.*/ }, ({ path: id }) => id in STUBS ? { path: id, namespace: 'stub' } : undefined);
                b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path: id }) => ({ contents: STUBS[id] }));
            },
        }],
    });
    return createRequire(import.meta.url)(out);
}

const [react, followUps, checklist, resolveComment, pageComment, pad, decisions, cron, serverList, serverUpdate, sandbox, addRepo, instructions, threads] =
    await Promise.all([
        'react-tool', 'suggest-follow-ups-tool', 'checklist-tool', 'resolve-comment-tool', 'page-comment-tools', 'pad-tools', 'decision-tools',
        'cron-tools', 'list-remote-servers-tool', 'update-remote-server-tool', 'manage-sandbox-tool', 'add-sandbox-repo-tool',
        'update-project-instructions-tool', 'thread-reminder-tool',
    ].map(name => load(`${name}.ts`)));

const processId = 'chat-1';
const decisionStore = {
    getProcess: async () => { const list = h('decisions.load'); return list ? { decisions: list } : undefined; },
    updateProcess: async (_, { decisions: list }) => h('decisions.save', list),
};
const cronDeps = {
    processId,
    store: { insert: c => h('cron.insert', c), getById: id => h('cron.get', id), update: c => h('cron.update', c), getByProcess: () => h('cron.ofChat') },
    executor: { armTimer: c => h('cron.arm', c), disarmTimer: id => h('cron.disarm', id) },
    resolveWorkspaceId: async () => h('cron.workspaceId'),
    emit: event => h('cron.changed', event),
    enqueueWakeup: wakeup => h('wakeup.enqueue', wakeup),
};
const threadDeps = { dataDir: '', projectId: 'p', sandboxThreads: async () => h('threads.sandboxLinks') };
const run = tool => args => tool.handler(args, {});
const ADAPTERS = {
    react: run(react.createReactTool()),
    suggest_follow_ups: run(followUps.createSuggestFollowUpsTool()),
    update_checklist: run(checklist.createChecklistTool()),
    resolve_comment: args => {
        const { tool, getResolutions } = resolveComment.createResolveCommentTool();
        const result = tool.handler(args, {});
        for (const entry of getResolutions()) h('comments.resolved', ...entry);
        return result;
    },
    reply_page_comment: run(pageComment.createReplyPageCommentTool({ dataDir: '', workspaceId: 'ws', processId })),
    pad_set: run(pad.createPadSetTool({
        workspaceId: 'ws', processId, processStore: {}, padStore: { setValue: (ws, id, key, value) => h('pad.set', key, value) },
    }).tool),
    request_decision: run(decisions.createRequestDecisionTool({ processId, store: decisionStore })),
    close_decision: run(decisions.createCloseDecisionTool({ processId, store: decisionStore })),
    'decisions.answer': async ({ id, chosen }) => {
        const card = await decisions.updateDecisions(decisionStore, processId, list => {
            const result = decisions.settleDecision(list, id, { chosen, by: 'user' }, new Date().toISOString());
            return { decisions: list, result };
        });
        return decisions.decisionMessage(card, chosen);
    },
    'decisions.postAuthRefusal': ({ reason }) => decisions.postAuthRefusal(decisionStore, processId, reason),
    'decisions.clearAuthRefusal': () => decisions.clearAuthRefusal(decisionStore, processId),
    'decisions.authRefusalReason': ({ provider, step }) => decisions.authRefusalReason(provider, step),
    cron: run(cron.createCronTool(cronDeps).tool),
    'cron.parseDuration': ({ input }) => cron.parseDuration(input),
    scheduleWakeup: run(cron.createScheduleWakeupTool(cronDeps).tool),
    list_remote_servers: run(serverList.createListRemoteServersTool(async () => h('servers.list'), () => h('servers.projectDefault')).tool),
    update_remote_server: run(serverUpdate.createUpdateRemoteServerTool(async (server, action) => h('servers.update', server, action)).tool),
    manage_sandbox: run(sandbox.createManageSandboxTool(async args => h('sandboxes.manage', args)).tool),
    add_sandbox_repo: run(addRepo.createAddSandboxRepoTool({
        workspaceId: 'ws', available: [], sandboxRepos: { add: async (ws, repo) => h('sandboxes.addRepo', repo) },
    })),
    update_project_instructions: run(instructions.createUpdateProjectInstructionsTool({
        projectId: 'p', instructions: { read: () => h('instructions.read'), write: async (id, text) => h('instructions.write', text) },
    })),
    set_thread_reminder: run(threads.createSetThreadReminderTool(threadDeps)),
    set_thread_resolved: run(threads.createResolveProjectThreadTool(threadDeps)),
};

const fail = (message, name) => ({ $throw: message, ...(name ? { name } : {}) });
const long = n => 'x'.repeat(n);
const step = (text, status = 'pending') => ({ text, status });
const options = [{ label: 'A', consequence: 'a happens' }, { label: ' B ', consequence: 'b happens' }];
const card = (id, more = {}) => ({ id, question: 'Q?', options: options.map(o => ({ ...o, label: o.label.trim() })), recommended: 0, state: 'open', createdAt: '2026-03-01T00:00:00.000Z', ...more });
const refusal = card('dec_r', { kind: 'not-authorized', question: 'old reason', options: [] });
const savedCron = (id, more = {}) => ({
    id, processId, description: 'd', intervalMs: 60000, status: 'active', createdAt: '2026-03-01T00:00:00.000Z', lastTickAt: null,
    nextTickAt: '2026-03-05T00:00:00.000Z', tickCount: 2, consecutiveFailures: 0, expiresAt: '2026-03-06T00:00:00.000Z', pausedReason: null,
    prompt: 'p', model: null, ...more,
});
const comment = (id, more = {}) => ({ id, comment: 'c', status: 'open', createdAt: '2026-03-01T00:00:00.000Z', ...more });
const newCron = { action: 'create', description: 'watch', interval: '5m', prompt: 'go' };

/** [tool, args, host answers] */
const CASES = [
    ...['🎉', ' 👍 ', '', 'ok', '1️⃣', '🎉 🎉', '👨‍👩‍👧‍👦', '👨‍👩‍👧‍👦👨‍👩‍👧‍👦', '!', '\uFEFF🎉', 5, null].map(emoji => ['react', { emoji }]),
    ['react', {}],
    ['suggest_follow_ups', { suggestions: ['a', 'b', 'c'] }],
    ['suggest_follow_ups', {}],
    ['update_checklist', { title: 't', steps: [step('a', 'done'), step(' b ', 'in_progress'), step('c')] }],
    ['update_checklist', { steps: [step(long(200))] }],
    ['update_checklist', { steps: [step(long(201))] }],
    ['update_checklist', { steps: [step('🎉'.repeat(101))] }],
    ['update_checklist', { steps: [null] }],
    ['update_checklist', { steps: [step('  ')] }],
    ['update_checklist', { steps: [step('a', 'doing')] }],
    ['update_checklist', { steps: [{ text: 'a' }] }],
    ['update_checklist', { steps: [] }],
    ['update_checklist', { steps: 'a' }],
    ['update_checklist', { steps: Array(31).fill(step('a')) }],
    ['resolve_comment', { commentId: 'c1', summary: 's' }],
    ['reply_page_comment', { commentId: 'c1', text: ' done ' }, { 'pageComments.list': [comment('c0'), comment('c1')] }],
    ['reply_page_comment', { commentId: 'c1', text: long(50), fixed: true }, { 'pageComments.list': [comment('c1', { replies: [{ id: 'r' }] })] }],
    ['reply_page_comment', { commentId: 'c1', text: 'ok', fixed: true }, { 'pageComments.list': [comment('c1', { status: 'resolved' })] }],
    ['reply_page_comment', { commentId: 'c9', text: 'ok' }, { 'pageComments.list': [comment('c1')] }],
    ['reply_page_comment', { commentId: 'c1', text: '  ' }],
    ['reply_page_comment', { text: 'ok' }],
    ['pad_set', { key: 'Tenant', value: 'contoso' }, { 'pad.set': { pad: { rows: [] }, action: 'added', row: { id: 'r1', key: 'Tenant' } } }],
    ['pad_set', { key: ' tenant ', value: '' }, { 'pad.set': { pad: { rows: [] }, action: 'deleted', row: { id: 'r1', key: 'Tenant' } } }],
    ['pad_set', { key: ' tenant ', value: '' }, { 'pad.set': { pad: { rows: [] }, action: 'unchanged' } }],
    ['pad_set', { key: 5 }, { 'pad.set': fail('value is too long', 'PadValidationError') }],
    ['pad_set', {}, { 'pad.set': fail('disk full') }],
    ['request_decision', { question: ' Q? ', options, recommended: 1, reason: ' because ' }, { 'decisions.load': [card('dec_1')] }],
    ['request_decision', { question: long(400), options: [{ label: long(90), consequence: long(400) }, { label: 'B' }, { label: ' ' }], recommended: '0' }, { 'decisions.load': [] }],
    ['request_decision', { question: 'Q?', options, recommended: 0 }],
    ['request_decision', { question: 'Q?', options, recommended: 0 }, { 'decisions.load': [], 'decisions.save': fail('locked') }],
    ['request_decision', { options, recommended: 0 }],
    ['request_decision', { question: 'Q?', options: [options[0]], recommended: 0 }],
    ['request_decision', { question: 'Q?', options: Array(5).fill(options[0]), recommended: 0 }],
    ['request_decision', { question: 'Q?', options: 'a', recommended: 0 }],
    ...[2, -1, 0.5, 'x'].map(recommended => ['request_decision', { question: 'Q?', options, recommended }]),
    ['request_decision', { question: 'Q?', options }],
    ['close_decision', { decision_id: 'dec_1', chose: 1 }, { 'decisions.load': [card('dec_0'), card('dec_1')] }],
    ['close_decision', { decision_id: 'dec_1' }, { 'decisions.load': [card('dec_1')] }],
    ['close_decision', { decision_id: 'dec_1', chose: null }, { 'decisions.load': [card('dec_1')] }],
    ['close_decision', { decision_id: 'dec_1', chose: 2 }, { 'decisions.load': [card('dec_1')] }],
    ['close_decision', { decision_id: 'dec_1' }, { 'decisions.load': [card('dec_1', { state: 'answered' })] }],
    ['close_decision', { decision_id: 'dec_9' }, { 'decisions.load': [card('dec_1')] }],
    ['close_decision', { decision_id: 'dec_1' }],
    ['close_decision', {}],
    ['decisions.answer', { id: 'dec_1', chosen: 1 }, { 'decisions.load': [card('dec_1')] }],
    ['decisions.answer', { id: 'dec_1', chosen: 1 }, { 'decisions.load': [card('dec_1', { state: 'closed' })] }],
    ['decisions.postAuthRefusal', { reason: 'new reason' }, { 'decisions.load': [card('dec_1')] }],
    ['decisions.postAuthRefusal', { reason: 'new reason' }, { 'decisions.load': [refusal] }],
    ['decisions.postAuthRefusal', { reason: 'new reason' }, { 'decisions.load': [{ ...refusal, state: 'closed' }] }],
    ['decisions.postAuthRefusal', { reason: 'new reason' }],
    ['decisions.clearAuthRefusal', {}, { 'decisions.load': [card('dec_1'), refusal] }],
    ['decisions.clearAuthRefusal', {}, { 'decisions.load': [card('dec_1')] }],
    ['decisions.clearAuthRefusal', {}],
    ...['github', 'ado'].flatMap(provider => ['push', 'pull-request'].map(s => ['decisions.authRefusalReason', { provider, step: s }])),
    ['cron', newCron, { 'cron.workspaceId': 'ws' }],
    ['cron', { ...newCron, interval: 15000, ttl: '1.5h', model: 'm' }],
    ['cron', { ...newCron, ttl: 'soon' }],
    ['cron', { ...newCron, ttl: '' }],
    ['cron', { ...newCron, interval: '9.5s' }],
    ['cron', { ...newCron, interval: 'often' }],
    ['cron', { ...newCron, interval: undefined }],
    ['cron', { ...newCron, prompt: ' ' }],
    ['cron', { ...newCron, description: 5 }],
    ['cron', newCron, { 'cron.insert': fail('too many crons') }],
    ['cron', newCron, { 'cron.arm': fail('no timer') }],
    ['cron', newCron, { 'cron.changed': fail('socket closed') }],
    ['cron', newCron, { 'cron.workspaceId': fail('no chat') }],
    ['cron', { action: 'cancel', cronId: 'cron_1' }, { 'cron.get': savedCron('cron_1') }],
    ['cron', { action: 'cancel', cronId: 'cron_1' }, { 'cron.get': savedCron('cron_1', { status: 'cancelled' }) }],
    ['cron', { action: 'cancel', cronId: 'cron_1' }, { 'cron.get': savedCron('cron_1', { processId: 'other' }) }],
    ['cron', { action: 'cancel', cronId: 'cron_1' }],
    ['cron', { action: 'cancel' }],
    ['cron', { action: 'list' }, { 'cron.ofChat': [savedCron('cron_1'), savedCron('cron_2', { status: 'paused', pausedReason: 'r' })] }],
    ['cron', { action: 'list', status: 'paused' }, { 'cron.ofChat': [savedCron('cron_1'), savedCron('cron_2', { status: 'paused' })] }],
    ['cron', { action: 'pause' }],
    ['cron', {}],
    ...['30s', '1sec', '2 seconds', '5M', '1min', '1h', '2hr', '1.5hours', '1d', '3days', '500ms', '7milliseconds', '5000', ' 30s ', '0.1m', '1.0005s',
        '1e3', '0x10', 'abc', '', '30x', '-5s', '0', '.5h', 5000, 1.5, 2.4].map(input => ['cron.parseDuration', { input }]),
    ['scheduleWakeup', { prompt: 'p', delay: '30s' }, { 'cron.workspaceId': 'ws' }],
    ['scheduleWakeup', { prompt: 'p', delay: 1500, model: 'm' }],
    ['scheduleWakeup', { prompt: 'p', delay: '500ms' }],
    ['scheduleWakeup', { prompt: 'p', delay: 'later' }],
    ['scheduleWakeup', { prompt: 'p', delay: '1m' }, { 'wakeup.enqueue': fail('queue closed') }],
    ['list_remote_servers', {}, { 'servers.list': [{ id: 'local' }, { id: 'r1', label: 'R' }], 'servers.projectDefault': 'r1' }],
    ['list_remote_servers', {}, { 'servers.list': [{ id: 'local' }] }],
    ['list_remote_servers', {}, { 'servers.list': fail('offline') }],
    ['update_remote_server', { server: 'r1', action: 'reconnect' }, { 'servers.update': { status: 'online' } }],
    ['update_remote_server', { server: 'r9', action: 'reconnect' }, { 'servers.update': fail('unknown server') }],
    ['manage_sandbox', { action: 'list' }, { 'sandboxes.manage': { sandboxes: [] } }],
    ['manage_sandbox', { action: 'close', sandbox: 's1' }, { 'sandboxes.manage': fail('chats are running') }],
    ['add_sandbox_repo', { repo: 'docs' }, { 'sandboxes.addRepo': { repo: { name: 'docs', path: '/s/docs', readOnly: true, extra: 1 }, added: true } }],
    ['add_sandbox_repo', { repo: 'docs' }, { 'sandboxes.addRepo': { repo: { name: 'docs', path: '/s/docs', readOnly: false, setup: { command: 'npm ci', ok: true } }, added: false } }],
    ['add_sandbox_repo', { repo: 'nope' }, { 'sandboxes.addRepo': fail('no such repo') }],
    ['update_project_instructions', { instructions: 'Be brief.' }, { 'instructions.read': 'Old.' }],
    ['update_project_instructions', { instructions: '  ' }, { 'instructions.read': 'Old.' }],
    ['update_project_instructions', { instructions: long(8000) }],
    ['update_project_instructions', { instructions: long(8001) }],
    ['update_project_instructions', { instructions: long(16001) }],
    ['update_project_instructions', { instructions: 5 }],
    ['update_project_instructions', { instructions: 'x' }, { 'instructions.read': fail('project not found') }],
    ['set_thread_reminder', { thread_id: ' t1 ', days: 2.9 }, { 'threads.setMark': true }],
    ['set_thread_reminder', { thread_id: 't1', days: 0 }, { 'threads.setMark': true, 'threads.mark': { resolved: false } }],
    ['set_thread_reminder', { thread_id: 't1', days: 3 }, { 'threads.mark': { resolved: true } }],
    ['set_thread_reminder', { thread_id: 't1', days: 3 }],
    ...[31, -1, '3', undefined].map(days => ['set_thread_reminder', { thread_id: 't1', days }]),
    ['set_thread_reminder', { days: 3 }],
    ['set_thread_resolved', { thread_id: 'chat-9' }, { 'threads.setMark': true, 'threads.sandboxLinks': [{ id: 's1', processId: 'chat-9' }] }],
    ['set_thread_resolved', { thread_id: 's1', resolved: false }, { 'threads.setMark': true, 'threads.sandboxLinks': [{ id: 's1' }] }],
    ['set_thread_resolved', { thread_id: 't1' }, { 'threads.setMark': true, 'threads.sandboxLinks': fail('offline') }],
    ['set_thread_resolved', { thread_id: 't1' }],
    ['set_thread_resolved', {}],
];

const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const golden = [];
for (const [tool, args, answers = {}] of CASES) {
    const calls = [];
    host = (op, given) => {
        calls.push({ op, args: plain(given) });
        const answer = answers[op];
        if (answer?.$throw) {
            throw answer.name === 'PadValidationError' ? new globalThis.PadValidationError(answer.$throw) : new Error(answer.$throw);
        }
        return plain(answer);
    };
    const entry = { tool, args: plain(args), host: plain(answers), calls };
    try {
        entry.result = plain(await ADAPTERS[tool](plain(args)));
    } catch (error) {
        entry.error = error.message;
    }
    golden.push(entry);
}
const text = JSON.stringify({ now: NOW, processId, maxCommentLength: 40, cases: golden }, null, 1)
    .replace(/\b(dec_|cron_|wakeup_)[0-9a-f]{12,16}\b/g, '$1<id>')
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, '<id>');
fs.writeFileSync(path.join(here, 'golden.json'), `${text}\n`);
console.log(`${golden.length} cases`);
