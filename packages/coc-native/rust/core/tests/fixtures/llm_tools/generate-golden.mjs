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
// clock stands at NOW and random ids are written as `<id>`. `context` is what
// the server binds for one case. A long run of `x` is written as `<x*length>`.
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: generate-golden.mjs <pre-port llm-tools folder>');
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(root, 'x.js'));
const { build } = require('esbuild');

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
    '../workspaces/project-access': 'export const PROJECT_ACCESS_OPTIONS = [], projectAccessQuestion = () => "", projectAccessOf = () => undefined;',
    '../servers/workspace-directory': `
        export const buildRemoteCloneKey = (server, workspace) => 'remote:' + encodeURIComponent(server) + ':' + encodeURIComponent(workspace);
        export const parseRemoteCloneKey = key => {
            const [, server, workspace] = /^remote:([^:]+):(.+)$/.exec(key ?? '') ?? [];
            try { return server ? { serverId: decodeURIComponent(server), workspaceId: decodeURIComponent(workspace) } : null; } catch { return null; }
        };`,
    '../cron/cron-types': 'export const MIN_CRON_INTERVAL_MS = 10000, MIN_WAKEUP_DELAY_MS = 1000, DEFAULT_CRON_TTL_MS = 259200000;',
};

async function load(file) {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tools-')), 'tool.cjs');
    await build({
        entryPoints: [path.join(root, file)], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error',
        plugins: [{
            name: 'stubs',
            setup(b) {
                b.onResolve({ filter: /^@plusplusoneplusplus\/coc-native$/ }, ({ path: id }) => ({ path: require.resolve(id), external: true }));
                b.onResolve({ filter: /.*/ }, ({ path: id }) => id in STUBS ? { path: id, namespace: 'stub' } : undefined);
                b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path: id }) => ({ contents: STUBS[id] }));
            },
        }],
    });
    return createRequire(import.meta.url)(out);
}

const [react, followUps, checklist, resolveComment, pageComment, pad, decisions, cron, serverList, serverUpdate, sandbox, addRepo, instructions, threads, ask, askValidation, askClose, askResume, askAnswers, searchChats, getChat, workspaceList] =
    await Promise.all([
        'react-tool', 'suggest-follow-ups-tool', 'checklist-tool', 'resolve-comment-tool', 'page-comment-tools', 'pad-tools', 'decision-tools',
        'cron-tools', 'list-remote-servers-tool', 'update-remote-server-tool', 'manage-sandbox-tool', 'add-sandbox-repo-tool',
        'update-project-instructions-tool', 'thread-reminder-tool',
        'ask-user-tool', 'ask-user-answer-validation', 'ask-user-close', 'ask-user-resume', 'ask-user-answers',
        'search-conversations-tool', 'get-conversation-tool', 'list-workspaces-tool',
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
/** An `ask_user` whose `plan` collects what it did instead of doing it. */
function askUser({ canClose, sensitive, interactive, turnIndex }) {
    const plan = {};
    const handle = ask.createAskUserTool({
        computeTurnIndex: () => turnIndex,
        isInteractive: () => interactive,
        isSensitiveInputEnabled: () => sensitive,
        emitQuestions: async (payloads, control) => { Object.assign(plan, { payloads }); handle.control = control; },
        ...(canClose ? { closeQuestions: async requests => { plan.close = requests; } } : {}),
    });
    return { plan, handle };
}
const settled = () => new Promise(resolve => setImmediate(resolve));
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

Object.assign(ADAPTERS, {
    ask_user: async (args, context) => {
        const { plan, handle } = askUser(context);
        await Promise.race([handle.tool.handler(args, {}).then(result => { plan.result = result; }), settled()]);
        return plan;
    },
    'askUser.approval': async (args, context) => {
        const { plan, handle } = askUser(context);
        void handle.askApproval(args);
        await settled();
        return plan.payloads[0];
    },
    'askUser.validate': ({ questions, answers }) => askValidation.validateAskUserAnswers(
        new Map(questions.map(({ questionId, type, ...sensitive }) => [questionId, { type, ...(type === 'sensitive-input' ? { sensitive } : {}) }])), answers),
    'askUser.response': async ({ questionId, type, defaultValue, kind, answer, note }) => {
        // A `sensitive-input` beside the question makes the tool hold both.
        const { plan, handle } = askUser({ sensitive: true, interactive: true, turnIndex: 0 });
        const secret = { question: 's', type: 'sensitive-input', sink: 'browser.cookies', sinkArgs: { domain: 'example.com' } };
        const held = handle.tool.handler({ questions: [type === 'sensitive-input' ? secret : { question: 'q', type, defaultValue }, secret] }, {});
        await settled();
        const [id, other] = plan.payloads.map(p => p.questionId);
        const { sink, domain, ...receipt } = answer ?? {};
        const done = {
            answered: () => handle.answerQuestion(id, answer),
            skipped: () => handle.skipQuestion(id),
            cancelled: () => { handle.cancelAll(); return true; },
            unavailable: () => handle.control.resolveUnavailable(id),
            deferred: () => handle.answerQuestions([{ questionId: id, deferred: true, note }, { questionId: other, skipped: true }]),
            receipt: () => handle.answerQuestions([{ questionId: id, receipt }, { questionId: other, skipped: true }]),
        }[kind]();
        if (!done) return null;
        handle.cancelAll();
        return { ...(await held)[0], questionId };
    },
    'askUser.parseReceipt': ({ receipt }) => askValidation.parseSensitiveInputReceipt(receipt),
    'askUser.close': ({ pending, requests }) => askClose.closeAskUserQuestions(pending, requests),
    'askUser.openBlock': ({ pending }) => askClose.buildOpenQuestionsBlock(pending),
    'askUser.answerRecord': ({ pending, batchId, answers, submittedAt }) => askResume.buildPendingAskUserAnswerRecord(pending, batchId, answers, submittedAt),
    'askUser.resumeMessage': ({ record }) => askResume.buildAskUserResumeMessage(record),
    'askUser.notes': ({ batchId, answers }) => askAnswers.notesFromAnswerRecord(batchId, answers),
    'askUser.addNotes': ({ existing, notes }) => askAnswers.metadataWithAskUserAnswers({ metadata: { askUserAnswers: existing } }, notes).askUserAnswers,
    'askUser.answeredResult': ({ result, notes }) => {
        const turn = { role: 'assistant', toolCalls: [{ name: 'ask_user', result }] };
        const answered = askAnswers.withAskUserAnswers(turn, notes);
        return answered === turn ? undefined : answered.toolCalls[0].result;
    },
    'askUser.answeredQuestions': ({ questions, result }) => askAnswers.answeredQuestionsOf({ name: 'ask_user', args: { questions }, result }),
});

const when = (able, operation) => able ? operation : undefined;
Object.assign(ADAPTERS, {
    search_conversations: (args, { can = {}, workspaceId, currentProcessId }) => run(searchChats.createSearchConversationsTool({
        workspaceId, currentProcessId,
        store: {
            searchConversations: when(can.search, async (query, filter) => h('chats.search', query, filter)),
            listRecentProcesses: when(can.recent, async filter => h('chats.recent', filter)),
            getProcessSummaries: when(can.summaries, async filter => h('chats.summaries', filter)),
            getConversationTurns: when(can.turns, async id => h('chats.turns', id)),
            getProcess: when(can.process, async id => h('chats.process', id)),
            getWorkspaces: async () => { const id = args.workspaceId ?? workspaceId; return [{ id, name: h('workspaces.name', id) }]; },
        },
        summarizer: when(can.summarize, async (...given) => h('chats.summarize', ...given)),
        directory: {
            list: async () => ({ entries: [h('directory.entry', args.workspaceId)].filter(Boolean) }),
            getRemoteChatSummaries: when(can.remoteSummaries, async (...given) => h('directory.chatSummaries', ...given)),
        },
        getDashboardDiscovery: () => ({ searchChats: async (workspace, request) => h('dashboard.searchChats', workspace, request) }),
    }).tool)(args),
    get_conversation: (args, { can = {} }) => {
        let process;
        return run(getChat.createGetConversationTool({
            store: {
                getProcess: when(can.process, async id => (process ??= { value: h('chats.process', id) }).value),
                getConversationTurns: when(can.turns, async id => h('chats.turns', id)),
            },
            directory: { getRemoteChatTurns: when(can.remoteTurns, async (...given) => h('directory.chatTurns', ...given)) },
            remoteThread: when(can.remoteThread, id => h('threads.remote', id)),
        }).tool)(args);
    },
    'conversations.stripMarks': ({ text }) => searchChats.stripMarkTags(text),
    'conversations.excerpt': ({ text, query, max }) => searchChats.truncateAroundMatches(text, query, max),
    'conversations.compact': ({ turns, maxChars, includeToolCalls }) => getChat.compactTranscript(turns, maxChars, includeToolCalls),
    list_workspaces: async (args, { workspaceId }) => {
        // The old tool asked for one git summary at a time.
        const targets = [];
        const result = await run(workspaceList.createListWorkspacesTool({
            workspaceId,
            directory: {
                list: async () => h('directory.list'),
                getGitSummary: async target => host.answers['workspaces.git'][targets.push(target) - 1],
            },
            getDashboardDiscovery: () => ({ listWorkspaces: async id => h('dashboard.workspaces', id) }),
        }).tool)(args);
        if (targets.length > 0) h('workspaces.git', targets);
        return result;
    },
});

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

// --- ask_user ---
const live = { canClose: true, sensitive: true, interactive: true, turnIndex: 4 };
const asking = (questions, more = {}) => ['ask_user', { questions }, {}, { ...live, ...more }];
const select = (labels, more = {}) => ({ question: 'Which?', type: 'select', options: labels.map((label, i) => ({ value: `v${i}`, label })), ...more });
const textarea = more => ({ question: 'Edit', type: 'textarea', ...more });
const sensitive = (sinkArgs, more = {}) => ({ question: 'Cookies?', type: 'sensitive-input', sink: 'browser.cookies', sinkArgs, ...more });
const KiB32 = 32 * 1024;
const receiptOf = more => ({ ok: true, sink: 'browser.cookies', domain: 'example.com', count: 3, ...more });
const descriptors = [
    { questionId: 'q1', type: 'text' }, { questionId: 'q2', type: 'textarea' },
    { questionId: 'q3', type: 'sensitive-input', sink: 'browser.cookies', domain: 'example.com' },
];
const validate = (at, answer) => ['askUser.validate', { questions: [descriptors[at]], answers: [{ questionId: descriptors[at].questionId, ...answer }] }];
const RECEIPTS = [{ ok: true, count: 3 }, { ok: true, count: 0 }, { ok: true, count: -1 }, { ok: true, count: 1.5 }, { ok: true, count: '3' }, { ok: true, count: 2 ** 53 }, { ok: true },
    { ok: true, count: 3, value: 'secret' }, { ok: false, reason: 'import-failed' }, { ok: false, reason: 'invalid-input' }, { ok: false, reason: 'the cookie was abc' }, { ok: false },
    { ok: false, reason: 'import-failed', count: 1 }, { ok: 'true', count: 1 }, {}, [], null, 'x', undefined];
const open = (questionId, more = {}) => ({ questionId, batchId: 'b1', question: `Q "${questionId}"?`, type: 'text', turnIndex: 1, index: 0, batchSize: 1, detached: true, ...more });
const pendingQuestions = [open('q1'), open('q2'), open('q3', { detached: false }), open('q4', { approval: { kind: 'llm-tool' } })];
const close = (pending, ...requests) => ['askUser.close', { pending, requests }];
const openSelect = open('s1', { type: 'select', options: [{ value: 'a', label: 'Option A' }, { value: 'b', label: 'b' }] });
const openTextarea = open('t1', { type: 'textarea', defaultValue: 'draft\r\nline' });
const openSecret = open('c1', { type: 'sensitive-input', sink: 'browser.cookies', sinkArgs: { domain: 'example.com' } });
const record = (pending, answers, batchId = 'b1') => ['askUser.answerRecord', { pending, batchId, answers, submittedAt: '2026-03-01T00:00:00.000Z' }];
const entry = (question, answer, more = {}) => ({ questionId: 'q', question, answer, skipped: false, deferred: false, ...more });
const resume = (...answers) => ['askUser.resumeMessage', { record: { batchId: 'b1', answers, submittedAt: '' } }];
const posted = (questionIds, more = {}) => ({ status: 'posted', batchId: 'b1', questionIds, guidance: 'g', ...more });
const answeredCard = (questions, answers, more = {}) => ['askUser.answeredQuestions', {
    questions, result: { status: 'answered', questionIds: questions.map((_, i) => `q${i}`), answers: answers.map((a, i) => ({ questionId: `q${i}`, ...a })), ...more },
}];

const ASK_USER_CASES = [
    asking([{ question: 'Name?', type: 'text', defaultValue: 'x', extra: 1 }]),
    asking([select(['A', 'B'], { recommended: 1 }), { question: 'Sure?', type: 'yes-no' }, textarea({ defaultValue: 'draft' })]),
    asking([sensitive({ domain: ' example.com ', viewId: 'v1' }), select(['A (recommended)', 'B'])]),
    asking([sensitive({ domain: 'example.com', viewId: '' }, { options: [], defaultValue: 'x' })]),
    asking([{ question: 'Name?', type: 'text' }, sensitive({ domain: 'example.com' })], { interactive: false }),
    asking([sensitive({ domain: 'example.com' })], { sensitive: false }),
    asking([sensitive({ domain: 'example.com' }, { sink: 'elsewhere' })]),
    asking([sensitive({ domain: '  ' })]),
    asking([sensitive(undefined)]),
    asking([sensitive({ domain: 'example.com', viewId: 5 })]),
    asking([textarea({ options: [] })]),
    asking([textarea({ defaultValue: ['a'] })]),
    asking([textarea({ defaultValue: null })]),
    asking([textarea({ defaultValue: long(KiB32) })]),
    asking([textarea({ defaultValue: `${long(KiB32 - 1)}é` })]),
    asking([]),
    asking('Name?'),
    asking(undefined),
    ...[['A (recommended)', 'B'], ['A', 'B [ Recommended ]'], ['A', 'B — recommended'], ['A', 'B - Recommended '], ['A', 'recommended B'], ['A (recommended)', 'B (recommended)'],
        ['(recommended)', 'B'], ['A  (recommended)  now   then', 'B'], ['A-recommended', 'B'], ['A – recommended', 'B']].map(labels => asking([select(labels)])),
    ...[-1, null, 0, 1, 2, 0.5, '0', -2].map(recommended => asking([select(['A (recommended)', 'B'], { recommended })])),
    asking([select([], { recommended: 7 })]),
    asking([{ question: 'Which?', type: 'select', options: [{ value: 'a' }, { value: 'b', label: 'B (recommended)', description: 'd' }] }]),
    ...[
        [{ questionId: ' q1 ', answer: 'yes' }, { questionId: 'q2' }], [], 'q1', [{ questionId: ' ' }], [{ questionId: 'q1', answer: 5 }], [null],
    ].map(requests => ['ask_user', { close: requests }, {}, live]),
    ['ask_user', { close: [{ questionId: 'q1', answer: 'yes' }] }, {}, { ...live, canClose: false }],
    ['ask_user', { close: [{ questionId: 'q1', answer: 'yes' }], questions: [] }, {}, live],
    ['askUser.approval', { kind: 'dangerous-command', command: 'rm -rf x', ruleId: 'rm', description: 'd', matchedSegment: 'rm -rf x' }, {}, live],
    ['askUser.approval', { kind: 'llm-tool', toolName: 't', label: 'Tool', argsJson: '{}' }, {}, live],
    ...RECEIPTS.map(receipt => ['askUser.parseReceipt', { receipt }]),
    ...RECEIPTS.map(receipt => validate(2, { receipt })),
    ...[{ answer: 'a' }, { answer: false }, {}, { answer: null }, { skipped: true }, { skipped: true, answer: 'a', note: 'n' }, { deferred: true, note: ' why ' }, { reason: 'needs-context', note: ' ' },
        { skipped: true, deferred: true }, { answer: 'a', note: 5 }, { answer: 'a', note: null }, { answer: 'a', note: ' n ' }, { skipped: true, reason: 'unavailable' }, { answer: 'a', receipt: { ok: true, count: 1 } },
        { skipped: 'true', answer: 'a' }, { answer: 'a', reason: 'user-skipped' }].map(answer => validate(0, answer)),
    ...[{ answer: 'a' }, { answer: '' }, { answer: ['a'] }, { answer: long(KiB32) }, { answer: long(KiB32 + 1) }, { skipped: true, answer: '' }].map(answer => validate(1, answer)),
    ...[{ answer: 'a' }, { skipped: true }, { skipped: true, reason: 'unavailable' }, { reason: 'unavailable' }, { deferred: true }, { skipped: true, receipt: { ok: true, count: 1 } }].map(answer => validate(2, answer)),
    ['askUser.validate', { questions: [{ ...descriptors[2], sink: 'elsewhere' }], answers: [{ questionId: 'q3', receipt: { ok: true, count: 1 } }] }],
    ['askUser.validate', { questions: [{ ...descriptors[2], domain: '' }], answers: [{ questionId: 'q3', receipt: { ok: true, count: 1 } }] }],
    ['askUser.validate', { questions: descriptors.slice(0, 2), answers: [{ questionId: 'q1', answer: 'a' }, { questionId: 'q2', answer: 'b' }] }],
    ['askUser.validate', { questions: descriptors.slice(0, 2), answers: [{ questionId: 'q1', answer: 'a' }, { questionId: 'q1', answer: 'b' }] }],
    ['askUser.validate', { questions: descriptors.slice(0, 2), answers: [{ questionId: 'q1', answer: 'a' }, { questionId: 'q9', answer: 'b' }] }],
    ['askUser.validate', { questions: descriptors.slice(0, 2), answers: [{ questionId: 'q1', answer: 'a' }] }],
    ['askUser.validate', { questions: [], answers: [] }],
    ...[
        { type: 'text', kind: 'answered', answer: 'a' }, { type: 'multi-select', kind: 'answered', answer: ['a', 'b'] }, { type: 'yes-no', kind: 'answered', answer: true },
        ...['draft', 'draft\n', 'other'].map(answer => ({ type: 'textarea', defaultValue: 'draft', kind: 'answered', answer })),
        { type: 'textarea', defaultValue: 'a\r\nb', kind: 'answered', answer: 'a\nb' }, { type: 'textarea', kind: 'answered', answer: 'new' }, { type: 'textarea', kind: 'answered', answer: '' },
        { type: 'sensitive-input', kind: 'answered', answer: 'secret' }, { type: 'sensitive-input', kind: 'receipt', answer: receiptOf() },
        { type: 'text', kind: 'skipped' }, { type: 'textarea', kind: 'skipped' }, { type: 'text', kind: 'cancelled' }, { type: 'text', kind: 'unavailable' }, { type: 'sensitive-input', kind: 'unavailable' },
        { type: 'text', kind: 'deferred' }, { type: 'textarea', kind: 'deferred', note: ' why ' }, { type: 'text', kind: 'deferred', note: ' ' },
    ].map(args => ['askUser.response', { questionId: 'q1', ...args }]),
    close(pendingQuestions, { questionId: 'q1', answer: ' yes ' }),
    close(pendingQuestions, { questionId: 'q1', answer: 'yes' }, { questionId: 'q1', answer: 'again' }, { questionId: 'q2' }),
    close(pendingQuestions, { questionId: 'q1' }, { questionId: 'q1', answer: 'yes' }, { questionId: 'q2', answer: ' ' }, { questionId: 'q2' }),
    close(pendingQuestions, { questionId: 'q3', answer: 'yes' }, { questionId: 'q4', answer: 'yes' }, { questionId: 'q9' }, { questionId: 'q9' }),
    close([open('q1')], { questionId: 'q1', answer: 'yes' }),
    close(undefined, { questionId: 'q1', answer: 'yes' }),
    ['askUser.openBlock', { pending: pendingQuestions }],
    ['askUser.openBlock', { pending: pendingQuestions.slice(2) }],
    ['askUser.openBlock', {}],
    record([open('q1'), open('x', { batchId: 'b2' })], [{ questionId: 'q1', answer: 'a', note: ' n ' }]),
    record([open('q1')], [{ questionId: 'q1', answer: 'a' }], 'b9'),
    record([open('q1')], [{ questionId: 'q1' }]),
    ...[true, false, ['a', 'b'], 5, null].map(answer => record([open('q1')], [{ questionId: 'q1', answer }])),
    ...['a', 'b', 'typed', ['a', 'b'], ['b']].map(answer => record([openSelect], [{ questionId: 's1', answer }])),
    record([openSelect, openTextarea], [{ questionId: 's1', skipped: true }, { questionId: 't1', deferred: true, note: 'why' }]),
    ...['draft\nline', 'changed', ''].map(answer => record([openTextarea], [{ questionId: 't1', answer }])),
    record([openSecret], [{ questionId: 'c1', receipt: { ok: true, count: 3 } }]),
    record([openSecret], [{ questionId: 'c1', receipt: { ok: false, reason: 'import-failed' } }]),
    record([openSecret], [{ questionId: 'c1', skipped: true, reason: 'unavailable' }]),
    record([openSecret], [{ questionId: 'c1', answer: 'secret' }]),
    resume(entry('Q1?', 'a')),
    resume(entry('Q1?', 'a', { answerLabel: 'Option A' }), entry('Q2?', ['a', 'b'], { answerLabel: ['Option A', 'b'] }), entry('Q3?', ['a', 'b'])),
    resume(entry('Q1?', null, { skipped: true }), entry('Q2?', null, { deferred: true, note: 'why' }), entry('Q3?', null, { deferred: true })),
    resume(entry('Add it?', 'allow', { answerLabel: 'Allow', outcome: 'The repo was added.' })),
    ['askUser.notes', { batchId: 'b1', answers: [entry('Q?', 'a'), entry('Q?', 'x', { skipped: true }), entry('Q?', 'x', { deferred: true })] }],
    ['askUser.notes', { batchId: 'b1', answers: [entry('Q?', null, { skipped: true })] }],
    ['askUser.notes', { batchId: 'b1', answers: [] }],
    ['askUser.addNotes', { existing: [{ questionId: 'a', answer: '1' }, { questionId: 'b', answer: '2' }], notes: [{ questionId: 'a', answer: '3' }] }],
    ['askUser.addNotes', { existing: Array.from({ length: 200 }, (_, i) => ({ questionId: `n${i}`, answer: null })), notes: [{ questionId: 'a', answer: '3' }] }],
    ...[
        [posted(['a', 'b', 'c', 5, 'z']), [{ questionId: 'a', answer: ['x'] }, { questionId: 'b', answer: null, skipped: true }, { questionId: 'c', answer: null, deferred: true }]],
        [JSON.stringify(posted(['a'])), [{ questionId: 'a', answer: 'old' }, { questionId: 'a', answer: 'new', inChat: true }]],
        [posted(['a']), [{ questionId: 'b', answer: 'x' }]], [posted('a'), [{ questionId: 'a', answer: 'x' }]], [posted(['a'], { status: 'closed' }), [{ questionId: 'a', answer: 'x' }]],
        ['not json', [{ questionId: 'a', answer: 'x' }]], [undefined, [{ questionId: 'a', answer: 'x' }]], [[1], [{ questionId: 'a', answer: 'x' }]],
    ].map(([result, notes]) => ['askUser.answeredResult', { result, notes }]),
    answeredCard([select(['A', '']), select(['A', 'B'], { type: 'multi-select' }), { question: 'Sure?', type: 'yes-no' }, { question: 'Go?', type: 'confirm' }, { question: 'Name?' }],
        [{ answer: 'v1' }, { answer: ['v0', 'v1', 'x'] }, { answer: 'TRUE' }, { answer: false }, { answer: 'x' }]),
    answeredCard([{ question: 'Sure?', type: 'yes-no' }, { question: 'Go?', type: 'confirm' }, { question: 'Name?', type: 'text' }], [{ answer: 'maybe' }, { skipped: true }, { deferred: true }]),
    answeredCard([{ question: 'Name?', type: 'text' }, 'x', { question: 5 }, { question: 'Null?', type: 'text' }], [{}, { answer: 'a' }, { answer: 'a' }, { answer: null }]),
    answeredCard([JSON.stringify({ question: 'Name?', type: 'text' })], [{ answer: 5 }]),
    answeredCard([{ question: 'Name?', type: 'text' }], [{ answer: 'a' }], { status: 'posted' }),
    answeredCard([{ question: 'Name?', type: 'text' }], [{ answer: 'a' }], { answers: 'a' }),
];

// --- chats and workspaces ---
const everything = { search: true, recent: true, summaries: true, turns: true, process: true, remoteSummaries: true, remoteTurns: true };
const inWorkspace = (can = everything, more = {}) => ({ workspaceId: 'ws', currentProcessId: 'me', can, ...more });
const hit = (processId, more = {}) => ({
    processId, turnIndex: 0, snippet: 'use <mark>SQLite</mark> <b>here</b>', processTitle: `Chat ${processId}`, promptPreview: `p ${processId}`,
    processStatus: 'completed', startTime: '2026-03-01T00:00:00.000Z', ...more,
});
const chat = (id, more = {}) => ({ id, workspaceId: 'ws', status: 'completed', type: 'chat', startTime: '2026-03-01T00:00:00.000Z', promptPreview: `p ${id}`, title: `Chat ${id}`, ...more });
const summariesOf = (entries, total = entries.length) => ({ 'chats.summaries': { entries, total } });
const find = (args, answers, context = inWorkspace()) => ['search_conversations', args, answers, context];
const REMOTE = 'remote:srv%201:ws%2Fr';
const online = { id: REMOTE, name: 'Repo', server: 'Mac', serverIdentity: 'srv-id', online: true };
const turn = (turnIndex, role, content, more = {}) => ({ turnIndex, role, content, ...more });
const call = (name, args, more = {}) => ({ name, args, status: 'completed', ...more });
const talk = [turn(0, 'user', 'Fix SQLite'), turn(1, 'assistant', 'Done 🎉')];
const target = { serverIdentity: 'srv-id', workspaceId: 'w1' };
const dashboard = (more, answers = {}, context) => find({ source: 'dashboard', target, title: ' Fix ', ...more }, answers, context);
const seen = { target, serverLabel: 'Mac', workspaceLabel: 'Repo', serverKind: 'remote', verification: 'verified' };
const words = n => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const compact = (turns, maxChars, includeToolCalls = true) => ['conversations.compact', { turns, maxChars, includeToolCalls }];
const busy = Array.from({ length: 12 }, (_, i) => turn(i, i % 2 ? 'assistant' : 'user', `${i} ${words(i % 3 ? 5 : 20)} ${i % 3 ? '' : long(1500)} é🎉`, {
    toolCalls: [
        call('Read', { file_path: `/src/${i}.ts` }, { result: `${words(6)} ${long(1000)}` }), call('Bash', { command: `npm  test\n--${words(20)}` }, { result: `${long(2000)} ${words(6)}` }),
        call('Grep', { pattern: 'x' }, { status: 'failed', error: `${words(4)} ${long(1000)}` }),
    ],
}));
const getting = (args, answers, can = everything) => ['get_conversation', { processId: 'c1', ...args }, answers, { can }];
const repo = (id, more = {}) => ({ id, name: `Repo ${id}`, type: 'repo', server: 'local', serverKind: 'local', online: true, ...more });
const listing = { entries: [repo('a'), repo('b', { online: false, server: 'Mac' }), { ...repo('g'), type: 'group', members: [{ id: 'a', name: 'Repo a' }] }], servers: [{ name: 'local', online: true, serverId: 's0' }] };
const visible = (workspaceId, more = {}) => ({ workspaceId, workspaceLabel: `Label ${workspaceId}`, serverLabel: 'Mac', type: 'repo', online: true, ...more });

const CHAT_CASES = [
    find({ query: ' sqlite ', limit: 5, offset: 2 }, { 'chats.search': { results: [hit('a'), hit('me'), hit('b', { processTitle: '' })], total: 9 } }),
    find({ query: 'x', workspaceId: 'other', limit: 500, offset: -3, include_archived: true, since: '2026-03-01T00:00:00-07:00', until: '2026-03-02' }, { 'chats.search': { results: [], total: 0 } }),
    find({ query: 'x', limit: 0 }, { 'chats.search': { results: [], total: 0 } }),
    find({ query: 'x' }, {}, inWorkspace({})),
    find({ query: 'x' }, { 'chats.search': fail('bad fts query') }),
    find({ query: 'x', since: 'yesterday' }),
    find({ query: 'x', until: ' ' }, { 'chats.search': { results: [], total: 0 } }),
    find({ source: 'elsewhere' }), find({ source: null }), find({ target }), find({ source: 'registered', query: 'x' }, { 'chats.search': { results: [hit('a')], total: 1 } }),
    ...[{ ...everything, summarize: true }, everything, { search: true, process: true }, { search: true }].flatMap(can => [
        find({ query: 'sqlite', summarize: true }, {
            'chats.search': { results: [hit('a'), hit('a'), hit('b', { processTitle: undefined })], total: 3 }, 'chats.turns': talk, 'chats.summarize': 'Summary.', 'chats.process': { conversationTurns: talk },
        }, inWorkspace(can)),
        find({ query: 'sqlite', summarize: true }, {
            'chats.search': { results: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => hit(id)), total: 6 }, 'chats.turns': [turn(0, 'user', words(200))], 'chats.summarize': fail('no model'),
            'chats.process': { conversationTurns: [] },
        }, inWorkspace(can)),
    ]),
    find({ query: 'sqlite', summarize: true }, { 'chats.search': { results: [hit('a', { promptPreview: '' })], total: 1 }, 'chats.turns': [] }),
    ...[everything, { recent: true }, { summaries: true }, {}].flatMap(can => [
        find({}, { 'chats.recent': [chat('a', { archived: true, endTime: 'e' }), chat('b', { title: '', lastEventAt: 'l' })], ...summariesOf([chat('a'), chat('me'), chat('b', { activityAt: 'x', lastEventAt: 'l' })]) }, inWorkspace(can)),
        find({ limit: 1, offset: 1, since: '2026-03-01T00:00:00Z', include_archived: true }, { 'chats.recent': [chat('a', { promptPreview: long(501) }), chat('b')], ...summariesOf([chat('a'), chat('b')], 7) }, inWorkspace(can, { currentProcessId: undefined })),
    ]),
    find({ title: 'FIX', limit: 2, offset: 1 }, {
        'workspaces.name': 'My repo',
        ...summariesOf([chat('a', { title: 'fix a' }), chat('b', { customTitle: 'Fix b', title: 'z' }), chat('me', { title: 'fix' }), chat('c', { title: '', promptPreview: 'prefix c' }), chat('d', { title: 'fix d', archived: true }),
            chat('e', { title: 'fix e', type: 'task' }), chat('f', { title: 'fix f', workspaceId: 'other' }), chat('g', { title: 'fix g' }), chat('h', { title: 'fix h' })]),
    }),
    find({ title: 'fix', include_archived: true }, summariesOf([chat('d', { title: 'fix d', archived: true })])),
    find({ title: 'fix' }, summariesOf([chat('a', { title: 'fix' })], 450)),
    find({ title: 'fix' }, summariesOf([], 450)),
    find({ title: ' ' }), find({ title: 'x', query: 'y' }), find({ title: 'x' }, {}, inWorkspace(everything, { workspaceId: undefined })), find({ title: 'x' }, {}, inWorkspace({})),
    find({ title: 'x' }, { 'chats.summaries': fail('locked') }),
    find({ title: 'fix', workspaceId: REMOTE }, { 'directory.entry': online, 'directory.chatSummaries': { entries: [chat('a', { workspaceId: 'ws/r', title: 'Fix' }), chat('me', { workspaceId: 'ws/r', title: 'fix' })], total: 250, target: { serverIdentity: 'new-id', api: 2 } } }),
    find({ title: 'fix', workspaceId: REMOTE }, { 'directory.entry': { ...online, serverIdentity: undefined }, 'directory.chatSummaries': { entries: [], total: 0 } }),
    find({ title: 'fix', workspaceId: REMOTE }, { 'directory.entry': online, 'directory.chatSummaries': fail('ECONNREFUSED 10.0.0.1') }),
    find({ title: 'fix', workspaceId: REMOTE }, { 'directory.entry': { ...online, online: false } }), find({ title: 'fix', workspaceId: REMOTE }),
    find({ title: 'fix', workspaceId: REMOTE }, {}, inWorkspace({ summaries: true })), find({ title: 'fix', workspaceId: 'remote:oops' }),
    dashboard({}, { 'dashboard.searchChats': { ...seen, conversations: [{ processId: 'a', title: 'Fix a', extra: 1 }], total: 1 } }),
    dashboard({ limit: 1, offset: 2 }, { 'dashboard.searchChats': { ...seen, conversations: [{ processId: 'a', title: 'Fix a' }], total: 5 } }),
    dashboard({}, { 'dashboard.searchChats': fail('socket closed') }), dashboard({}, {}, inWorkspace(everything, { workspaceId: undefined })),
    ...[{ target: undefined }, { target: [] }, { target: { ...target, extra: 1 } }, { target: { serverIdentity: 'x' } }, { target: { ...target, workspaceId: ' ' } }, { target: { ...target, workspaceId: long(513) } }, { title: undefined },
        { title: ' ' }, { workspaceId: 'ws' }, { query: '' }, { since: null }, { summarize: false }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { offset: -1 }, { offset: null }].map(more => dashboard(more)),
    ...['Hello <mark>world</mark>!', '<mark>a</mark><mark>b', 'plain'].map(text => ['conversations.stripMarks', { text }]),
    ...[['short', 'x', 100], [words(80), 'word40', 60], [words(80), 'WORD40 word41', 60], [words(80), 'nothing word70', 60], [words(80), 'nothing', 60], [words(80), 'word0', 60], [words(80), 'word79', 60], [`🎉é${words(30)}`, 'WORD9', 41]]
        .map(([text, query, max]) => ['conversations.excerpt', { text, query, max }]),
    ...[100_000, 30_000, 12_000, 9000, 6000, 3000, 1000].flatMap(max => [compact(busy, max), compact(busy, max, false)]),
    compact([], 1000), compact([turn(0, 'user', 'x', { deletedAt: '2026-03-01' }), turn(1, 'assistant', undefined)], 1000), compact(talk, 1), compact([...talk, turn(2, 'user', words(30))], 60),
    ...[['Read', { path: 'a' }], ['edit', { notebook_path: 'n', x: 'y' }], ['Write', { content: 'c' }], ['Write', { file_path: '', content: 'c' }], ['Glob', { pattern: '*' }], ['Bash', { command: ' a \u00a0\n b ' }], ['WebFetch', { url: 'u' }], ['WebSearch', { query: long(81) }],
        ['Other', { n: 1, empty: '', s: 'v' }], ['Other', {}], ['Other', undefined], ['TaskCreate', { a: ['x'] }]].map(([name, args]) => compact([turn(0, 'assistant', 'a', { toolCalls: [call(name, args, { result: 'r', error: name === 'Glob' ? 'e' : undefined })] })], 1000)),
    getting({}, { 'chats.process': { title: 'T', promptPreview: 'p', status: 'completed', startTime: '2026-03-01T00:00:00.000Z' }, 'chats.turns': talk }),
    getting({ maxChars: 1 }, { 'chats.process': { promptPreview: 'p' }, 'chats.turns': busy }), getting({ maxChars: 1e6, includeToolCalls: false }, { 'chats.turns': busy }), getting({ includeToolCalls: null }, { 'chats.turns': busy }),
    ...[{ fromTurn: 3 }, { toTurn: 3 }, { fromTurn: 2, toTurn: 4 }, { fromTurn: 0, toTurn: 99 }, { fromTurn: 50 }].map(range => getting(range, { 'chats.turns': busy })),
    getting({}, {}), getting({}, { 'chats.process': { conversationTurns: talk } }, { process: true }), getting({}, {}, {}), getting({}, { 'chats.turns': fail('locked') }),
    getting({ workspaceId: 'ws' }, { 'chats.turns': talk }),
    getting({ workspaceId: REMOTE }, { 'directory.chatTurns': { title: 'R', status: 'running', startTime: 's', turns: talk, totalTurns: 40 } }),
    getting({ workspaceId: REMOTE }, { 'directory.chatTurns': { turns: talk, totalTurns: 2 } }), getting({ workspaceId: REMOTE }), getting({ workspaceId: REMOTE }, { 'directory.chatTurns': fail('ECONNREFUSED 10.0.0.1') }),
    getting({ workspaceId: REMOTE }, {}, { turns: true }), getting({ workspaceId: 'remote:oops' }),
    getting({}, { 'threads.remote': { serverId: 'srv 1', workspaceId: 'ws/r' }, 'directory.chatTurns': { turns: talk, totalTurns: 2 } }, { ...everything, remoteThread: true }),
    getting({}, { 'chats.process': { title: 'T' }, 'chats.turns': talk }, { ...everything, remoteThread: true }), getting({}, { 'chats.turns': talk }, { ...everything, remoteThread: true }),
    ...[{}, { query: ' REPO A ' }, { query: 'mac' }, { query: 'nope' }, { query: '' }, { source: 'registered' }].map(args => ['list_workspaces', args, { 'directory.list': listing, 'workspaces.git': [{ state: 'clean', branch: 'main' }] }, {}]),
    ['list_workspaces', {}, { 'directory.list': { entries: Array.from({ length: 60 }, (_, i) => repo(`r${i}`, { online: i % 2 === 0 })), servers: [] }, 'workspaces.git': Array(25).fill({ state: 'unavailable' }) }, {}],
    ['list_workspaces', {}, { 'directory.list': fail('offline') }, {}],
    ...[{ query: 5 }, { query: null }, { source: 'x' }, { source: 'dashboard' }].map(args => ['list_workspaces', args, {}, {}]),
    ['list_workspaces', { source: 'dashboard', query: 'label' }, { 'dashboard.workspaces': [visible('a', { serverIdentity: 'i1' }), visible('b'), visible('c', { online: false }), visible('d', { type: 'group' }), visible('e', { workspaceLabel: 'z' })], 'workspaces.git': [{ state: 'dirty', branch: 'x' }, { state: 'unsupported' }] }, { workspaceId: 'ws' }],
    ['list_workspaces', { source: 'dashboard' }, { 'dashboard.workspaces': fail('closed') }, { workspaceId: 'ws' }],
];

/** [tool, args, host answers, context] */
const CASES = [
    ...CHAT_CASES,
    ...ASK_USER_CASES,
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
for (const [tool, args, answers = {}, context] of CASES) {
    const calls = [];
    host = (op, given) => {
        calls.push({ op, args: plain(given) });
        const answer = answers[op];
        if (answer?.$throw) {
            throw answer.name === 'PadValidationError' ? new globalThis.PadValidationError(answer.$throw) : new Error(answer.$throw);
        }
        return plain(answer);
    };
    host.answers = answers;
    const entry = { tool, args: plain(args), host: plain(answers), context, calls };
    try {
        entry.result = plain(await ADAPTERS[tool](plain(args), context ?? {}));
    } catch (error) {
        entry.error = error.message;
    }
    golden.push(entry);
}
const text = JSON.stringify({ now: NOW, processId, maxCommentLength: 40, cases: golden }, null, 1)
    .replace(/\b(dec_|cron_|wakeup_)[0-9a-f]{12,16}\b/g, '$1<id>')
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, '<id>')
    .replace(/x{1000,}/g, run => `<x*${run.length}>`);
fs.writeFileSync(path.join(here, 'golden.json'), `${text}\n`);
console.log(`${golden.length} cases`);
