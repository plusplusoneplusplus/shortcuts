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
//
// Changed by hand since: results of remote sends (`remoteResults`,
// `resultOrigin`) are gone, and a message to a remote project goes through
// `projects.sendRemote`; a notice that fails after the work is done
// (`canvas.updated`) no longer fails the call.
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
/** Lookups that may repeat: answered by their first argument (or the last, for a tier) and not compared. */
const READS = ['chats.get', 'chats.find', 'chats.firstTask', 'workspaces.registered', 'providers.fits', 'providers.tier', 'providers.autoRouting', 'chats.autoCompactTokens'];
const read = (op, key) => {
    host.used.add(op);
    const answer = host.answers[op];
    const value = answer?.$by ? answer.$by[key] : answer;
    if (value?.$throw) throw new Error(value.$throw);
    return value;
};
globalThis.h = h;
globalThis.read = read;
Object.defineProperty(globalThis, 'host', { get: () => host });

const STUBS = {
    '../logging/server-logger': 'export const getServerLogger = () => ({ info() {}, warn() {} });',
    '../decisions/decision-backend': 'export const DecisionBackendError = globalThis.DecisionBackendError ??= class extends Error {};',
    '../../agents': `
        export const defineTool = (name, config) => ({ name, ...config });
        export const mergeEffortTiersWithDefaults = provider => new Proxy({}, { get: (_, tier) => read('providers.tier', tier) });
        export const resolveModelForProvider = (provider, model) => {
            const tiers = Object.values(host.answers['providers.tier']?.$by ?? {}).filter(tier => tier.model === model);
            return tiers.length ? { model: tiers[0].resolved, coerced: !!tiers[0].coerced } : { model, coerced: !read('providers.fits', provider) };
        };`,
    '@plusplusoneplusplus/forge': `
        export const getProcessInfo = async (store, id) => store.getProcess(id);
        export const toQueueProcessId = id => 'queue_' + id;
        export const isQueueProcessId = () => false, toTaskId = id => id;`,
    '../git/create-pull-request-service': `
        export const createPullRequest = undefined;
        export class CreatePullRequestError extends Error {}
        globalThis.pullRequestFailure = ({ message, provider, step, ...more }) =>
            Object.assign(new CreatePullRequestError(message), more, provider && { refusal: { provider, step } });`,
    '../processes/record-pull-request-binding': `
        export const bareTaskIdForProcess = id => id.startsWith('queue_') ? id.slice(6) : id;
        export const recordPullRequestBinding = async (store, ws, chat, id, keep) => h('pullRequests.bind', ws, undefined, id, keep);
        export const recordPullRequestBindingForOrigin = (store, origin, chat, id, keep) => h('pullRequests.bind', 'sandbox-1', origin, id, keep);`,
    '../sandboxes/sandbox-service': `
        export const isSandboxWorkspaceId = id => id.startsWith('sandbox-');
        export const readSandboxRecordByWorkspace = () => ({ workspaceId: 'sandbox-1', get repos() { return h('sandboxes.record').repos; } });`,
    '../sandboxes/sandbox-pr-repo': `
        import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-native';
        export const selectSandboxPullRequestRepo = (record, name) => h('sandboxes.selectRepo', name);
        export const sandboxRepoOriginId = (record, repo) => resolveCanonicalOriginId({ remoteUrl: repo.url, workspaceId: record.workspaceId });`,
    '../sandboxes/sandbox-pr-record': `export const recordSandboxRepoPullRequest = (store, ws, repo, pr) => h('sandboxes.recordPullRequest', repo, pr);`,
    '../triggers/pr-auto-repair': `
        export const isProjectThreadWorkspace = id => /^(group|sandbox)-/.test(id);
        export const autoArmPrRepair = async (deps, ws, chat, { originId, prId }) => {
            const trigger = h('triggers.autoArm', originId, prId);
            return { armed: !!trigger, trigger };
        };`,
    access: `
        export const resolveProjectAccess = async (dir, store, project, request) => h('projects.resolveAccess', request);
        export const isRegisteredAccess = async (store, approval) => h('projects.isRegistered', approval);
        export const applyProjectAccess = async (membership, approval) => h('projects.applyAccess', approval);
        export const projectAccessOf = ({ approval }) => approval?.kind === 'project-access' ? approval : undefined;`,
    '../comments/page-comments': `
        export const MAX_PAGE_COMMENT_LENGTH = 40;
        export const notifyPageCommentsChanged = () => {};
        export class PageCommentStore {
            update(ws, id, change) { const next = change(h('pageComments.list')); if (next) h('pageComments.save', next); }
        }`,
    '../pad/pad-store': `
        export const MAX_PAD_KEY_LENGTH = 80, MAX_PAD_VALUE_LENGTH = 2000;
        export class ChatPadStore {}
        export const PadValidationError = globalThis.PadValidationError ??= class extends Error { name = 'PadValidationError'; };`,
    '../streaming/sse-handler': `
        export const emitPadUpdated = (store, id, { editor, changedRowIds, ...pad }) => h("pad.updated", pad, changedRowIds);
        export const emitCanvasUpdated = (store, id, { editor, ...update }) => h("canvas.updated", update);`,
    '../canvas/canvas-store': `
        export { IMAGE_ARTIFACT_MIME_TYPES, MAX_ARTIFACT_FILE_BYTES } from '@plusplusoneplusplus/coc-native';
        export { isArtifactCanvasType } from '../canvas/canvas-types';
        export class CanvasStore {}`,
    '../canvas/kusto-state': `export { createEmptyKustoState, serializeKustoState } from '@plusplusoneplusplus/coc-native';`,
    '../canvas-extensions/generated-packages': `
        export const listGeneratedPackages = () => h('extensions.packages');
        export const readSource = file => {
            const text = h('files.read', file, /\\.(html?|svg)$/i.test(file) ? 'utf8' : 'base64');
            return { toString: () => text };
        };`,
    '../canvas-extensions/instance-records': `export const readCanvasExtensionInstance = canvas => h('extensions.instance', canvas);`,
    '../tasks/tasks-handler-utils': 'export const resolveRepoGroupReadRoots = async () => [];',
    '../kusto/kusto-service': `export const runKustoCanvas = async (store, ws, id, { overrides }) => h('kusto.runCanvas', id, overrides);`,
    '../kusto/kusto-exec': `
        export const executeKustoQuery = async params => h('kusto.query', params);
        export const executeKustoCommand = async params => h('kusto.command', params);`,
    '../providers/providers-config': `export const readProvidersConfig = async () => ({ providers: { tavily: { apiKey: h('tavily.apiKey') } } });`,
    '../routes/api-shared': 'export const GIT_MAX_BUFFER = 1;',
    git: `
        export const NativeAddonLoadError = globalThis.NativeAddonLoadError ??= class extends Error {};
        export const execGitAsync = async args => h('git.exec', args);`,
    '../workspaces/repo-group-workspace': `
        export const REPO_GROUP_DESCRIPTION_MAX_LENGTH = 280;
        export const resolveRepoGroupMembers = async () => {
            const { ids, live } = h('projects.members');
            return Object.assign(ids.map(workspaceId => ({ workspaceId })), { live });
        };
        export const buildRepoGroupAccessPolicy = members => ({ liveMembers: members.live });
        export const isRepoGroupWorkspaceId = id => /^group-[a-z0-9][a-z0-9-]*$/.test(id);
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
        };
        export const createWorkspaceDirectory = () => undefined;
        // Failures the caller tells apart by class or field; every bundle shares one set of classes.
        export const RemoteChatAdmissionError = globalThis.RemoteChatAdmissionError ??= class extends Error {};
        export const RemoteServerOfflineError = globalThis.RemoteServerOfflineError ??= class extends Error {};
        export const RemoteStopUnknownError = globalThis.RemoteStopUnknownError ??= class extends Error {};
        globalThis.remoteFailure = ({ message, kind, ...more }) => Object.assign(new (
            kind === 'offline' ? RemoteServerOfflineError : kind === 'unknown' ? RemoteStopUnknownError
                : more.dispatchState ? RemoteChatAdmissionError : Error)(message), more);`,
    '../../config': 'export const DEFAULT_CONFIG = { chat: { orchestratorThreadAutoCompactTokens: 1000 } };',
    '../errors': `
        export const APIError = globalThis.APIError ??= class extends Error {};
        globalThis.apiFailure = ({ message, ...more }) => Object.assign(new APIError(message), more);`,
    '../executors/orchestrator-profile': 'export const isOrchestratorProcess = async () => h("chats.isOrchestrator");',
    '../processes/relay-sender': `
        export const isOrchestratorMetadata = process => process?.metadata?.orchestrator === true;
        export const relayChatTitle = process => process?.title;
        export const resolveRelaySender = async () => h('chats.sender');`,
    '../processes/chat-image-ids': `
        export const resolveChatImages = async (store, id, ids) => {
            const found = ids.length ? h('chats.images', ids) : { count: 0 };
            return found.error ? found : { attachments: Array(found.count).fill('image') };
        };`,
    '../processes/active-provider-session': 'export const resolveActiveSessionId = process => process.sdkSessionId;',
    '../tasks/task-types': `
        export const VALID_CHAT_PROVIDERS = new Set(['copilot', 'codex', 'claude', 'freehand']);
        export const resolveChatProvider = value => VALID_CHAT_PROVIDERS.has(value) ? value : undefined;
        export const resolveChatProviderOrDefault = value => resolveChatProvider(value) ?? 'copilot';`,
    // The binding validates and names the task; the tool only builds it.
    '../routes/queue-shared': 'export const validateAndParseTask = input => ({ valid: true, input: { ...input, spec: input } });',
    '../cron/cron-types': 'export const MIN_CRON_INTERVAL_MS = 10000, MIN_WAKEUP_DELAY_MS = 1000, DEFAULT_CRON_TTL_MS = 259200000;',
};

async function load(file) {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tools-')), 'tool.cjs');
    await build({
        entryPoints: [path.join(root, file)], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'error',
        plugins: [{
            name: 'stubs',
            setup(b) {
                b.onResolve({ filter: /^@plusplusoneplusplus\/coc-native$/ }, ({ path: id, importer }) =>
                    importer.endsWith('diff-line-mapper.ts') ? { path: 'git', namespace: 'stub' }
                        : importer.endsWith('add-project-repo-tool.ts') ? { path: 'access', namespace: 'stub' } : { path: require.resolve(id), external: true });
                b.onResolve({ filter: /.*/ }, ({ path: id }) => id in STUBS ? { path: id, namespace: 'stub' } : undefined);
                b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path: id }) => ({ contents: STUBS[id], resolveDir: root }));
            },
        }],
    });
    return createRequire(import.meta.url)(out);
}

const [react, followUps, checklist, resolveComment, pageComment, pad, decisions, cron, serverList, serverUpdate, sandbox, addRepo, instructions, threads, ask, askValidation, askClose, askResume, askAnswers, searchChats, getChat, workspaceList, sending, messaging, projects, threadList, canvas, kusto, tavily, diffComment, diffLines, browser, systemOne, pullRequest, projectRepo] =
    await Promise.all([
        'react-tool', 'suggest-follow-ups-tool', 'checklist-tool', 'resolve-comment-tool', 'page-comment-tools', 'pad-tools', 'decision-tools',
        'cron-tools', 'list-remote-servers-tool', 'update-remote-server-tool', 'manage-sandbox-tool', 'add-sandbox-repo-tool',
        'update-project-instructions-tool', 'thread-reminder-tool',
        'ask-user-tool', 'ask-user-answer-validation', 'ask-user-close', 'ask-user-resume', 'ask-user-answers',
        'search-conversations-tool', 'get-conversation-tool', 'list-workspaces-tool',
        'send-to-conversation-tool', 'send-message-tool', 'project-messages', 'project-threads-tool',
        'canvas-tools', 'kusto-tools', 'tavily-web-search-tool', 'add-diff-comment-tool', 'diff-line-mapper',
        'browser-tools', 'system-one-tool', 'create-pull-request-tool', 'add-project-repo-tool',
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

const browserStates = new browser.BrowserToolStateStore('');
browserStates.saveScreenshot = (ws, id, image) => h('browser.saveScreenshot', image);
ADAPTERS.browser = (args, { browserKey }) => run(browser.createBrowserTool({
    workspaceId: 'ws', processId: browserKey, stateStore: browserStates,
    runtime: {
        getEnabled: () => h('browser.start') ?? true,
        getHumanTakeoverRevision: () => 1,
        execute: async (ws, id, command, tab, signal, turn, revision) => h('browser.execute', command, tab, revision === 1),
    },
}))(args);
ADAPTERS['browser.forget'] = (args, { browserKey }) => { browserStates.states.delete(JSON.stringify(['ws', browserKey])); };
ADAPTERS.system_one = (args, { workingDirectory, toolCallId }) => systemOne.createSystemOneTool({
    workspaceId: 'ws', workingDirectory, getLedger: () => ({ list: async query => h('ledger.list', query) }),
    service: {
        evaluate: async ({ state, questions }) => {
            const response = h('decisions.evaluate', state, questions);
            if (response?.refused) throw Object.assign(new DecisionBackendError(response.refused.message), response.refused);
            return response;
        },
    },
}).tool.handler(args, { toolCallId });

const canvasStore = {
    getCanvas: (ws, id) => h('canvas.get', id),
    createCanvas: ({ workspaceId, processId, editor, ...input }) => h('canvas.create', input),
    updateCanvas: (ws, id, { editor, ...change }) => h('canvas.update', id, change),
    readComments: (ws, id) => h('canvas.comments', id),
    updateComments: (ws, id, change) => { const next = change(h('canvas.comments', id)); if (next) h('canvas.saveComments', id, next); },
};
const canvasDeps = { dataDir: '', workspaceId: 'ws', processId, processStore: { getWorkspaces: async () => [], getProcess: async () => undefined }, canvasStore };
const canvasTools = canvas.createCanvasTools(canvasDeps);
const kustoTools = kusto.createKustoTools(canvasDeps);
const commit = { workspaceId: 'ws', commitHash: 'c1', parentHash: 'c0' };
ADAPTERS.write_artifact = run(canvasTools.write);
ADAPTERS.read_artifact = run(canvasTools.read);
ADAPTERS.save_artifact_file = run(canvasTools.saveFile);
ADAPTERS.reply_artifact_comment = run(canvasTools.replyComment);
ADAPTERS.read_canvas = (args, context) => run(canvas.createCanvasTools({ ...canvasDeps, ...context }).readCanvas)(args);
ADAPTERS.kusto_query = run(kustoTools.kustoQuery);
ADAPTERS.execute_kusto_query = run(kustoTools.executeKustoQuery);
ADAPTERS.execute_kusto_command = run(kustoTools.executeKustoCommand);
ADAPTERS.tavily_web_search = (args, { timeoutMs }) => run(tavily.createTavilyWebSearchTool({
    dataDir: '', timeoutMs,
    fetchImpl: async (url, { body }) => {
        const { ok, status, payload } = h('tavily.search', JSON.parse(body));
        return { ok, status, json: async () => { if (payload === undefined) throw new Error('not JSON'); return payload; } };
    },
}).tool)(args);
ADAPTERS.add_diff_comment = async args => {
    const { tool, getAddedComments } = diffComment.createAddDiffCommentTool({
        ...commit, workingDirectory: '',
        manager: { addComment: async (ws, context, comment) => h('diffComments.add', context, comment), hashContext: () => '' },
    });
    const result = await tool.handler(args, {});
    for (const comment of getAddedComments()) h('diffComments.added', comment);
    return result;
};
ADAPTERS['diffs.file'] = ({ filePath }) => diffLines.getFileDiff('', commit.parentHash, commit.commitHash, filePath);
ADAPTERS['diffs.parse'] = ({ diff }) => diffLines.parseUnifiedDiff(diff);
ADAPTERS['diffs.locate'] = ({ diff, side, lineStart, lineEnd }) => diffLines.mapLinesToDiffIndices(diffLines.parseUnifiedDiff(diff), side, lineStart, lineEnd);
ADAPTERS['diffs.text'] = ({ diff, diffLineStart, diffLineEnd }) => diffLines.extractTextFromDiffLines(diffLines.parseUnifiedDiff(diff), diffLineStart, diffLineEnd);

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

/** A host answer, or the failure it describes. */
const settle = answer => {
    if (answer?.failed) throw 'code' in answer.failed ? globalThis.apiFailure(answer.failed) : globalThis.remoteFailure(answer.failed);
    return answer;
};
const withoutImages = ({ attachments, ...input }) => input;
/** The chat a `chats.*` read describes, as the store keeps it. */
const storedChat = id => {
    const chat = read('chats.get', id);
    if (!chat) return undefined;
    const { workspaceId, provider, reasoningEffort, orchestrator, title, sessionId, resumeUnavailable, status, parentProcessId } = chat;
    const first = host.answers['chats.firstTask'] ? read('chats.firstTask', id) : undefined;
    return {
        id, status, parentProcessId, title, sdkSessionId: sessionId,
        metadata: { workspaceId, provider, reasoningEffort, orchestrator, ...(resumeUnavailable ? { stoppedChatResume: { resumable: false, reason: 'strict-resume-failed', message: resumeUnavailable } } : {}) },
        ...(first === undefined ? {} : { conversationTurns: [{ role: 'user', content: first }] }),
    };
};
const sendOptions = ({ can = {}, workspaceId, parentProcessId, serverIdentity, remoteResults, projectThread }) => {
    const orUndefined = (able, run) => able ? run : undefined;
    return {
        workspaceId, parentProcessId,
        store: {
            getProcess: async id => storedChat(id),
            getWorkspaces: async () => { host.used.add('workspaces.registered'); return Object.keys(host.answers['workspaces.registered']?.$by ?? {}).map(id => ({ id })); },
        },
        enqueueChat: async ({ spec, id, payload }) => {
            const { attachments, ...rest } = spec.payload;
            return h('chats.start', { ...spec, payload: rest }, id).taskId;
        },
        sendMessage: orUndefined(can.post, async input => h('chats.post', withoutImages(input))),
        launchRalph: orUndefined(can.ralph, async request => h('ralph.launch', request)),
        projectThread: projectThread && {
            projectId: projectThread.projectId,
            projectChat: () => h('threads.projectChat'),
            toOrigin: orUndefined(projectThread.toOrigin, async (target, content) => h('origin.send', target, content)),
        },
        runtime: {
            serverIdentity,
            isAutoProviderRoutingAvailable: () => read('providers.autoRouting'),
            getOrchestratorThreadAutoCompactTokens: () => read('chats.autoCompactTokens'),
            getRemoteResultsEnabled: orUndefined(remoteResults !== undefined, () => remoteResults),
            cancelConversation: orUndefined(can.cancel, async (id, workspace) => settle(h('chats.cancel', id, workspace))),
            validateProvider: orUndefined(can.validateProvider, async provider => h('providers.validate', provider)),
            messagingOrigin: orUndefined(can.origin, () => h('messaging.origin')),
            trackMessagingJob: orUndefined(can.trackJobs, job => h('jobs.track', job)),
            projectThreadModel: orUndefined(can.threadModel, id => h('projects.threadModel', id)),
            projectRunOn: orUndefined(can.runOn, id => h('projects.runOn', id)),
            listServers: orUndefined(can.servers, async () => h('servers.list')),
            projectMessages: orUndefined(can.projects, {
                orchestrator: async id => h('projects.orchestrator', id),
                register: job => h('projects.register', job),
                abandon: (workspace, job, reason) => h('projects.abandon', workspace, job, reason),
            }),
            projectThreads: orUndefined(can.threads, {
                start: async request => h('threads.start', request),
                list: async project => h('threads.list', project),
                remoteThread: orUndefined(can.remoteThread, (project, target) => h('threads.remote', project, target)),
                reportingThread: orUndefined(can.reporting, (project, target) => h('threads.reporting', project, target)),
            }),
            workspaceDirectory: {
                list: async () => h('directory.list'),
                postRemoteChat: orUndefined(can.remotePost, async input => settle(h('directory.postChat', withoutImages(input)))),
                cancelRemoteChat: orUndefined(can.remoteCancel, async target => settle(h('directory.cancelChat', target))),
                startRemoteChat: async input => {
                    const { payload, ...body } = input.body;
                    return settle(h('directory.startChat', { ...input, body: { ...body, ...(payload ? { payload: withoutImages(payload) } : {}) } }));
                },
                isRemoteAutoProviderRoutingAvailable: orUndefined(can.remoteAuto, async id => h('servers.autoRouting', id)),
                validateRemoteProvider: orUndefined(can.remoteValidate, async (id, provider) => h('servers.validateProvider', id, provider)),
            },
        },
    };
};
const sent = tool => (args, context) => tool(sendOptions(context)).handler(args, { sessionId: context.sessionId, toolCallId: context.toolCallId });
const listDeps = ({ projectId, orchestratorProcessId, can = {} }) => {
    const readMarks = () => h('threads.marks');
    return {
        projectId, orchestratorProcessId, readMarks,
        store: {
            getProcessSummaries: when(can.summaries, async filter => h('chats.summaries', filter)),
            getAllProcesses: async ({ parentProcessId }) => h('chats.children', parentProcessId).map(chat => ({ ...chat, startTime: new Date(chat.startTime) })),
        },
        threads: { list: async id => h('threads.list', id) },
        otherProject: async id => { const other = h('projects.other', id); return other && { ...other, readMarks }; },
    };
};
/** What `create_pull_request` leaves to its last step. */
let afterwards;
Object.assign(ADAPTERS, {
    send_to_conversation: sent(options => sending.createSendToConversationTool(options).tool),
    send_message: sent(options => messaging.createSendMessageTools(options).sendMessage),
    cancel_thread: sent(options => messaging.createSendMessageTools(options).cancelThread),
    'threads.isOwnTask': ({ processId, content }) => messaging.isOwnTaskCopy(sendOptions({}).store, processId, content),
    'chats.taskSpec': args => sending.buildChatTaskSpec(args),
    create_pull_request: (args, { workspaceId, workingDirectory, processId }) => run(pullRequest.createCreatePullRequestTool({
        workspaceId, workingDirectory, processId,
        // With `updateProcess` the tool marks refusals, through the `decisions.*` operations of its own.
        store: { getWorkspaces: async () => h('workspaces.list') ?? [] },
        createPullRequest: async input => {
            const created = h('pullRequests.create', input);
            if (created?.refused) {
                const { code, provider = 'github', step = 'push' } = created.refused;
                if (code === 'not-authorized') afterwards = () => h('authRefusal.post', provider, step);
                throw globalThis.pullRequestFailure(created.refused);
            }
            h('authRefusal.clear');
            return created;
        },
        git: { remoteUrl: async root => h('git.remoteUrl', root) },
        getCreateTrigger: () => when(args.autoFix && h('triggers.available'), async (ws, { event }) => h('triggers.create', event)),
    }).tool)(args).then(result => { afterwards?.(); afterwards = undefined; return result; }),
    'pullRequests.watchNote': ({ scope, autoMerge }) => pullRequest.autoFixWatchNote(scope, autoMerge),
    add_project_repo: (args, context) => {
        const { store, runtime } = sendOptions(context);
        return run(projectRepo.createAddProjectRepoTool({
            projectId: context.projectId, processId, dataDir: '', membership: {}, directory: runtime.workspaceDirectory,
            store: { ...store, getProcess: async () => ({ pendingAskUser: h('questions.open') }) },
            askUser: when(context.can?.ask, { computeTurnIndex: () => 0, emitQuestions: async ([{ approval }]) => h('projects.askAccess', approval) }),
        }))(args);
    },
    list_projects: (args, context) => {
        const { workspaceDirectory: directory, projectMessages } = sendOptions(context).runtime;
        return run(projects.createListProjectsTool({ directory, projects: projectMessages, workspaceId: context.workspaceId }))(args);
    },
    project_threads: (args, context) => run(threadList.createProjectThreadsTool(listDeps(context)))(args),
    'threads.list': (args, context) => threadList.listProjectThreads(listDeps(context)),
    'threads.isResolved': ({ adoptedAt, ...state }) => threadList.isResolvedThread(state, adoptedAt),
    'threads.digest': ({ rows, now }) => threadList.formatProjectThreadsDigest(rows, now),
    'threads.digestDelta': ({ rows, previous, now }) => threadList.formatProjectThreadsDigestDelta(rows, previous, now),
    'threads.digestEntries': ({ rows, now }) => threadList.projectThreadsDigestEntries(rows, now),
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

// --- sending ---
const able = Object.fromEntries(['post', 'cancel', 'ralph', 'origin', 'trackJobs', 'validateProvider', 'projects', 'threads', 'remoteThread', 'reporting', 'threadModel', 'runOn',
    'servers', 'remotePost', 'remoteCancel', 'remoteAuto', 'remoteValidate'].map(name => [name, true]));
const caller = (more = {}, off = []) => ({
    workspaceId: 'ws', parentProcessId: 'me', sessionId: 's', toolCallId: 'call', serverIdentity: 'here', remoteResults: true,
    can: { ...able, ...Object.fromEntries(off.map(name => [name, false])) }, ...more,
});
const PROJECT = 'group-p';
const inProject = (more = {}, off = []) => caller({ workspaceId: PROJECT, ...more }, off);
const inThread = (more = {}, off = []) => caller({ workspaceId: 'sandbox-1', projectThread: { toOrigin: false, projectId: PROJECT }, ...more }, off);
const stored = {
    me: { status: 'running', workspaceId: 'ws', provider: 'claude', reasoningEffort: 'high', title: 'Me' },
    t1: { status: 'running', workspaceId: 'ws', provider: 'codex', title: 'Target', orchestrator: true },
    bare: { status: 'completed', workspaceId: 'ws' }, nowhere: { status: 'completed' }, odd: { status: 'completed', workspaceId: 'ws', provider: 'zed' },
    foreign: { status: 'running', workspaceId: 'group-q' }, child: { status: 'running', workspaceId: 'group-q', parentProcessId: 'me' },
};
const known = (more = {}) => {
    const chats = Object.fromEntries(Object.entries({ ...stored, ...more }).filter(([, chat]) => chat).map(([id, chat]) => [id, chat.$throw ? chat : { id, ...chat }]));
    return { 'chats.get': { $by: chats }, 'chats.find': { $by: chats } };
};
const tierOf = (model, more = {}) => ({ model, reasoningEffort: 'low', resolved: model, coerced: false, ...more });
const server = (id, more = {}, machine = {}) => ({ id, name: `Host ${id}`, connection: 'online', sandboxes: { state: 'ok', machine: { cpus: 8, memGb: { available: 5.5 }, busySandboxes: 1, maxBusy: 4, ...machine } }, ...more });
const directoryOf = (...entries) => ({ entries: entries.map(([id, name, more]) => ({ id, name, type: 'repo', server: 'local', online: true, ...more })), servers: [] });
const link = (id, more = {}) => ({ id, projectId: PROJECT, serverId: 'local', workspaceId: 'ws', title: `Thread "${id}"`, state: 'started', processId: 't1', ...more });
const replies = {
    ...known(),
    'chats.sender': { source: 'chat', chatId: 'me', role: 'thread' },
    'chats.post': { turnIndex: 4, delivery: 'steered' },
    'chats.start': { taskId: 'n1' },
    'chats.images': { count: 1 },
    'messaging.origin': { channel: 'teams' },
    'workspaces.registered': { $by: { ws: true, ws2: true } },
    'providers.fits': true,
    'providers.tier': { $by: { medium: tierOf('mid'), high: tierOf('big', { reasoningEffort: null }), low: tierOf('auto', { resolved: undefined }), 'very-low': tierOf('tiny', { coerced: true }) } },
    'directory.list': directoryOf(['ws3', 'Docs'], ['a', 'Twin'], ['remote:srv:b', 'twin', { server: 'Mac' }], ['remote:srv:off', 'Off', { server: 'Mac', online: false }]),
    'directory.postChat': { processId: 'r1', serverIdentity: 'there', turnIndex: 2, delivery: 'queued' },
    'directory.startChat': { processId: 'r2', serverIdentity: 'there' },
    'servers.autoRouting': true,
    'servers.list': [server('local'), server('devbox')],
    'ralph.launch': { ok: true, processId: 'q1', sessionId: 'ralph-1' },
    'threads.start': { id: 'rc9', state: 'preparing' },
    'threads.list': [link('rc1'), link('rc2', { serverId: 'srv 1', serverLabel: 'Mac', workspaceId: 'w/1' }), link('rc3', { processId: undefined, state: 'preparing', serverId: 'srv2' }), link('rc4', { projectId: 'group-q' })],
};
const send = (args, answers = {}, { autoRouting = true, ...context } = caller()) =>
    ['send_message', args, { ...replies, 'providers.autoRouting': autoRouting, 'chats.autoCompactTokens': 1000, ...answers }, context];
const engine = (args, answers = {}, context = caller()) => ['send_to_conversation', args, { ...replies, ...answers }, context];
const stop = (args, answers = {}, context = caller()) => ['cancel_thread', args, { ...replies, 'chats.cancel': { processId: 't1', workspaceId: 'ws', cancelled: true, status: 'cancelled' }, ...answers }, context];
const orchestrate = (args, answers = {}, context = inProject()) => send(args, { 'chats.isOrchestrator': true, ...answers }, context);
const go = more => ({ content: ' Do it\n', ...more });
const busyHere = (...others) => ({ 'servers.list': [server('local', {}, { busy: '4 of 4 sandboxes are running' }), ...others] });
const TASK = 'Please **port** the settings page to the new layout, then open a pull request.';
const groups = [
    { id: PROJECT, name: 'Mine', type: 'group', server: 'local', online: true, members: [{ name: 'web' }] }, { id: 'group-q', name: 'Beta', type: 'group', server: 'local', online: true },
    { id: 'remote:srv:group-r', name: 'Remote@home', type: 'group', server: 'Mac', online: true, orchestratorProcessId: 'orch-r' }, { id: 'remote:srv:group-b', name: 'beta', type: 'group', server: 'Mac', online: true },
    { id: 'group-off', name: 'Off', type: 'group', server: 'Mac', online: false }, { id: 'ws', name: 'Repo', type: 'repo', server: 'local', online: true },
];
const orchestrators = { 'directory.list': { entries: groups, servers: [] }, 'projects.orchestrator': 'orch-q' };
const toProject = (project, answers = {}, context = inProject()) => send({ project, content: 'Hi' }, { ...orchestrators, ...known({ 'orch-q': { status: 'completed', workspaceId: 'group-q' } }), ...answers }, context);
const bound = chat => known({ 'orch-q': { workspaceId: 'group-q', ...chat } });
const AT = i => new Date(NOW - i * 3_600_000).toISOString();
const threadRow = (id, more = {}) => ({ title: `Thread  ${id}\n`, processId: id, where: 'sandbox', status: 'running', resolved: false, activityAt: AT(1), ...more });
const digestRows = [...Array.from({ length: 18 }, (_, i) => threadRow(`o${i}`, { activityAt: AT(i * 1.7) })), ...Array.from({ length: 8 }, (_, i) => threadRow(`r${i}`, { resolved: true, activityAt: AT(i * 9) })),
    threadRow('long', { title: 'word '.repeat(40), activityAt: undefined }), { title: 'No id', status: 'preparing', resolved: false, threadId: undefined, activityAt: 'soon' }, threadRow('now', { activityAt: AT(0.001) })];
const chatsOfProject = [
    chat('orch'), chat('a', { status: 'running', parentProcessId: 'orch', activityAt: AT(1) }), chat('b', { parentProcessId: 'a', customTitle: 'Custom', lastEventAt: AT(2) }), chat('c', { status: 'cancelled', parentProcessId: 'gone' }),
    chat('d', { status: 'cancelled' }), chat('e', { pendingAskUserCount: 1 }), chat('f', { openDecisionCount: 2, title: '', promptPreview: '' }), chat('g', { status: 'failed', endTime: AT(50) }), chat('h', { resolution: { resolved: true, at: AT(0) } }),
    chat('i', { resolution: { resolved: false, at: AT(0) } }), chat('j', { startTime: undefined }),
];
const sandboxLinks = [
    link('s1', { parentProcessId: 'orch', sandboxId: 'sb1', chatStatus: 'running', activityAt: AT(1), pullRequests: [{ number: 1 }], report: { to: 'orch' }, sandboxChats: [
        { processId: 'x', status: 'running', title: 'X', pendingAskUserCount: 1 }, { processId: 'y', status: 'completed', promptPreview: 'why', activityAt: AT(3), resolvedAt: AT(2) }, { processId: 'z', status: 'completed', activityAt: AT(3), resolvedAt: AT(2) }] }),
    link('s2', { sandboxStatus: 'parked', updatedAt: AT(9) }), link('s3', { chatStatus: 'cancelled', processId: 'd' }), link('s4', { chatLost: true, error: 'lost it', chatStatus: 'failed', resolvedAt: AT(5), updatedAt: AT(6) }),
    link('s5', { state: 'failed', error: 'no disk', processId: undefined, pullRequests: [], updatedAt: AT(60) }), link('s6', { chatStatus: 'completed', error: 'old', updatedAt: AT(4), resolvedAt: AT(3) }), link('s7', { chatStatus: 'running', pendingAskUserCount: 2 }),
];
const marks = { adoptedAt: AT(40), pausedChats: ['d'], threadMarks: { a: { resolved: true, at: AT(0) }, b: { resolved: true, at: AT(1) }, 'sandbox:s6': { resolved: false, at: AT(2) }, 'sandbox:s1:z': { resolved: false, at: AT(1) }, 'sandbox:s4': { resolved: false, at: AT(7) } } };
const threadsOf = (args, answers = {}, can = { summaries: true }) => ['project_threads', args, { 'chats.summaries': { entries: chatsOfProject, total: 11 }, 'threads.list': sandboxLinks, 'threads.marks': marks, ...answers }, { projectId: PROJECT, orchestratorProcessId: 'orch', can }];

const SEND_CASES = [
    // Checked arguments.
    ...[{}, { content: ' ' }, { content: 5 }, go({ attachments: 'x' }), go({ attachments: ['img_1'], mode: 'ralph' }), go({ mode: 'plan' }), go({ mode: null }), go({ model: ' ' }), go({ model: 5 }), go({ provider: 'zed' }), go({ provider: null }), go({ effortTier: 'max' }),
        go({ entryPoint: 'grill' }), go({ mode: 'ralph', entryPoint: 'x' }), go({ project: 'x', thread: 't1' }), go({ thread: 't1', repos: [] }), go({ thread: 't1', server: 'local' }), go({ thread: 't1', mode: 'ralph' }), go({ thread: 't1', mode: 'ralph', entryPoint: 'grill' })].map(args => send(args)),
    send(go({ attachments: ['img_1'] }), { 'chats.images': { error: 'Unknown attachment id: img_1.' } }),
    engine({ action: 'stop' }), engine({ action: 'send', content: 'x', processId: 't1', deliveryMode: 'later' }), engine({ content: 'x', processId: 't1', deliveryMode: 'enqueue' }), engine({ content: 'x', processId: 't1' }),
    // Follow-ups here.
    ...[{}, { mode: 'ask' }, { model: ' m ' }, { model: 'm', effortTier: 'low' }, ...['low', 'medium', 'high', 'very-low'].map(effortTier => ({ effortTier })), { attachments: ['img_1', 'img_1'] }, { workspaceId: 'ws' }, { workspaceId: 'name@server' }, { workspaceId: ' ' }, { workspaceId: 5 }, { delivery: 'queue' }, { provider: 'codex', title: 'x' }]
        .map(more => send(go({ thread: ' t1 ', ...more }))),
    send(go({ thread: null })), send(go({ thread: 't1' }), { 'chats.post': { turnIndex: -1, delivery: 'queued', resultDelivery: { status: 'tracked', jobId: 'j' } } }), send(go({ thread: 't1' }), { 'chats.post': fail('chat is closed') }),
    send(go({ thread: 't1' }), {}, caller({}, ['post'])), send(go({ thread: 't1' }), {}, caller({ serverIdentity: undefined })), send(go({ thread: 't1' }), {}, caller({ parentProcessId: undefined }, ['origin'])),
    send(go({ thread: 't1' }), { 'messaging.origin': undefined, 'chats.sender': undefined }), send(go({ thread: 'gone' })), send(go({ thread: 'gone', effortTier: 'low' })), send(go({ thread: 'bare', effortTier: 'medium' })), send(go({ thread: 'odd', effortTier: 'medium' })),
    send(go({ thread: 'nowhere' })), send(go({ thread: 't1', effortTier: 'high' }), { 'providers.tier': undefined }), send(go({ thread: 't1' }), known({ t1: fail('locked') })), send(go({ thread: 'remote:srv:x' })),
    send(go({ thread: 'foreign' }), {}, inProject()), send(go({ thread: 'child' }), {}, inProject()), send(go({ thread: 'foreign' }), known({ me: { workspaceId: PROJECT, parentProcessId: 'foreign' } }), inProject()), send(go({ thread: 'foreign' })),
    // Project threads by link id, and chats on other servers.
    ...['rc1', 'rc2', 'rc3', 'rc4', 'rc5'].map(thread => send(go({ thread }), { 'threads.reporting': 'rc1' }, inProject())), send(go({ thread: 'rc1' })), send(go({ thread: 'rc1' }), {}, inProject({}, ['threads', 'remoteThread', 'reporting'])), send(go({ thread: 'rc1' }), { 'threads.list': fail('db') }, inProject()),
    send(go({ thread: 'rc1' }), { 'threads.list': [link('rc1', { workspaceId: 'elsewhere' })] }, inProject()), send(go({ thread: 'rc1', workspaceId: 'ws' }), {}, inProject()), send(go({ thread: 'rc1', workspaceId: 'ws2' }), {}, inProject()), send(go({ thread: 'rc2', workspaceId: 'remote:srv%201:w%2F1' }), {}, inProject()),
    ...[{}, { mode: 'autopilot', effortTier: 'low' }, { model: 'm', effortTier: 'low' }, { attachments: ['img_1'] }].map(more => send(go({ thread: 'r1', workspaceId: 'remote:srv%201:w%2F1', ...more }))),
    ...[caller({ remoteResults: false }), caller({ remoteResults: undefined }), caller({ parentProcessId: undefined }), caller({}, ['remotePost'])].map(context => send(go({ thread: 'r1', workspaceId: 'remote:srv:w' }), {}, context)),
    send(go({ thread: 'r1', workspaceId: 'remote:oops' })), engine({ content: 'x', processId: 'r1', workspaceId: 'remote:srv:w', deliveryMode: 'later' }),
    ...[{ 'threads.reporting': 'rc1' }, { 'directory.postChat': { failed: { message: 'Refused.', dispatchState: 'rejected' } } }, { 'directory.postChat': { failed: { message: 'ECONNREFUSED 10.0.0.1' } } }, { 'directory.postChat': { processId: 'r1', turnIndex: 1 } }, { 'messaging.origin': fail('x') },
        { 'directory.postChat': { processId: 'r1', serverIdentity: 'there', turnIndex: 2, resultDelivery: { status: 'tracked', jobId: 'j' } } }].map(answers => send(go({ thread: 'r1', workspaceId: 'remote:srv:w' }), answers)),
    send(go({ thread: 'r1' }), { 'threads.remote': { serverId: 'srv', workspaceId: 'w', processId: 'r1' } }, inProject()), send(go({ thread: 'r1', workspaceId: 'remote:srv:other' }), { 'threads.remote': { serverId: 'srv', workspaceId: 'w', processId: 'r1' } }, inProject()),
    send(go({ thread: 'r1' }), {}, inProject()), send(go({ thread: 't1' }), {}, inProject({}, ['remoteThread'])),
    // From a project thread.
    send(go(), {}, inThread()), ...['t1', 'gone', 'rc1'].map(thread => send(go({ thread, mode: 'ask', model: 'm', attachments: ['img_1'] }), {}, inThread())),
    send(go({ thread: 'gone' }), {}, inThread({ projectThread: { toOrigin: false } })), send(go({ thread: 'gone' }), {}, inThread({}, ['threads', 'remoteThread', 'reporting'])), send(go({ thread: 'gone' }), { 'threads.list': fail('x') }, inThread()),
    send(go({ thread: 'gone' }), { 'threads.list': Array.from({ length: 15 }, (_, i) => link(`l${i}`)) }, inThread()),
    send(go({ thread: 'project' }), { 'threads.projectChat': 't1', 'chats.firstTask': { $by: { me: TASK } } }, inThread()), send(go({ thread: 'project' }), {}, inThread()), send({ thread: 'project', content: TASK }, { 'threads.projectChat': 't1', 'chats.firstTask': { $by: { me: TASK } } }, inThread()),
    ...[go({ thread: 'project' }), go({ thread: 'far', attachments: ['a'] }), go({ thread: 't1' }), { thread: 'far', content: ' ' }].map(args => send(args, {}, inThread({ projectThread: { toOrigin: true } }))), send(go({ thread: 'far' }), { 'origin.send': fail('no peer') }, inThread({ projectThread: { toOrigin: true } })),
    ...[TASK, TASK.toUpperCase().replace(/ /g, '\n'), `Here: ${TASK} Thanks.`, TASK.slice(0, 60), TASK.slice(0, 40), 'Other work', '', 5].map(content => ['threads.isOwnTask', { processId: 'me', content }, { ...known(), 'chats.firstTask': { $by: { me: TASK } } }]),
    ['threads.isOwnTask', { processId: 'me', content: 'Fix it' }, { ...known(), 'chats.firstTask': { $by: { me: 'Fix it' } } }], ['threads.isOwnTask', { content: TASK }], ['threads.isOwnTask', { processId: 'me', content: TASK }, { 'chats.get': fail('x'), 'chats.firstTask': fail('x') }],
    // New chats in place.
    ...[{}, { title: ' T ' }, { title: ' ' }, { title: 5 }, { title: long(81) }, { mode: 'autopilot', priority: 'high' }, { priority: 'urgent' }, { priority: null }, { workspaceId: 'ws2' }, { workspaceId: 'docs' }, { workspaceId: 'TWIN' }, { workspaceId: 'twin@mac' }, { workspaceId: 'off' }, { workspaceId: 'nope' }, { workspaceId: 'nope@' },
        { provider: 'codex' }, { provider: 'codex', model: 'm' }, { provider: 'auto' }, { provider: 'auto', model: 'm' }, { model: 'm' }, { effortTier: 'high' }, { effortTier: 'very-low' }, { attachments: ['img_1'] }].map(more => send(go(more))),
    ...[caller({ autoRouting: false }), caller({ parentProcessId: undefined }), caller({ serverIdentity: undefined }), caller({ workspaceId: undefined }), caller({}, ['origin']), caller({}, ['trackJobs']), caller({}, ['validateProvider'])].flatMap(context => [send(go(), {}, context), send(go({ provider: 'auto', effortTier: 'low' }), {}, context), send(go({ provider: 'codex' }), {}, context)]),
    send(go({ provider: 'codex' }), { 'providers.validate': fail('not signed in') }), send(go({ provider: 'codex', model: 'm' }), { 'providers.fits': false }), send(go({ provider: 'codex' }), { 'providers.tier': undefined }), send(go({ model: 'm' }), { 'providers.fits': false }), send(go(), { 'chats.start': fail('queue is full') }),
    send(go({ workspaceId: 'group-q' }), { 'workspaces.registered': { $by: { 'group-q': true } } }, inProject()), send(go(), { 'workspaces.registered': { $by: { [PROJECT]: true } } }, inProject()), send(go(), { 'chats.isOrchestrator': fail('x') }), send(go(), known({ me: undefined })),
    // Ralph.
    ...[{}, { entryPoint: 'grill', title: 'G' }, { entryPoint: 'execute', model: 'm' }, { provider: 'auto' }, { provider: 'codex', effortTier: 'high' }, { workspaceId: 'remote:srv:w' }, { workspaceId: 'remote:srv:w', entryPoint: 'grill', provider: 'auto', title: 'G' }].map(more => send(go({ mode: 'ralph', ...more }))),
    send(go({ mode: 'ralph' }), { 'ralph.launch': { ok: false, error: 'busy' } }), send(go({ mode: 'ralph' }), { 'ralph.launch': fail('boom') }), send(go({ mode: 'ralph' }), {}, caller({}, ['ralph'])), send(go({ mode: 'ralph' }), {}, caller({ toolCallId: 'other', parentProcessId: undefined, autoRouting: false })),
    // New chats on another server.
    ...[{}, { title: 'T', model: 'm', provider: 'claude', priority: 'low' }, { provider: 'auto', effortTier: 'low' }, { attachments: ['img_1'], mode: 'autopilot' }].flatMap(more => [caller(), caller({ remoteResults: undefined })].map(context => send(go({ workspaceId: 'remote:srv:w', ...more }), {}, context))),
    ...[{}, { 'servers.validateProvider': fail('no claude there') }, { 'providers.fits': false }, known({ me: { provider: 'zed' } })].map(answers => send(go({ workspaceId: 'remote:srv:w', provider: 'auto', model: 'm' }), { 'servers.autoRouting': false, ...answers })),
    send(go({ workspaceId: 'remote:srv:w', provider: 'auto' }), { 'servers.autoRouting': fail('offline') }), send(go({ workspaceId: 'remote:srv:w', provider: 'auto' }), {}, caller({}, ['remoteAuto', 'remoteValidate'])), send(go({ workspaceId: 'remote:srv:w', provider: 'auto' }), {}, caller({ parentProcessId: undefined }, ['remoteAuto'])),
    ...[{ failed: { message: 'Refused.', dispatchState: 'uncertain' } }, { failed: { message: 'Server is offline' } }, { processId: 'r2' }, { processId: 'r2', serverIdentity: 'there', sessionId: 's1', resultDelivery: { status: 'tracked', jobId: 'j' } }].map(answer => send(go({ workspaceId: 'remote:srv:w' }), { 'directory.startChat': answer })),
    // Sandbox threads.
    ...[{}, { mode: 'ask', title: ' T ', model: 'm', effortTier: 'low' }, { mode: 'ralph' }, { workspaceId: 'ws' }, { workspaceId: PROJECT }, { provider: 'codex' }, { provider: 'auto', attachments: ['img_1', 'img_1'] }, { server: 'local' }, { server: ' ' }, { server: 5 }, { repos: [] }, { repos: [{ url: ' ' }] }, { repos: [null] },
        { repos: [{ url: ' https://github.com/a/b ', baseRef: ' main ', readOnly: true }, { url: 'u', baseRef: ' ', readOnly: 'yes' }], server: ' devbox ' }].flatMap(more => [orchestrate(go(more)), ...(more.repos || more.server ? [send(go(more), {}, inProject()), send(go({ ...more, workspaceId: 'ws' }), {}, inProject())] : [])]),
    ...[{ model: 'pm', provider: 'codex', reasoningEffort: 'high' }, { autoProviderRouting: true, effortTier: 'low', model: 'ignored' }, undefined].map(model => orchestrate(go(), { 'projects.threadModel': model })), orchestrate(go({ model: 'm' }), { 'projects.threadModel': { provider: 'codex' } }),
    ...[{ id: 'rc9', state: 'preparing', attachmentWarning: 'No files.', skillSnapshotWarning: 'No skills.', report: { to: 'me' } }, undefined, fail('no host')].flatMap(thread => [orchestrate(go(), { 'threads.start': thread }), send(go({ server: 'local' }), { 'threads.start': thread }, inProject())]),
    orchestrate(go(), {}, inProject({}, ['threads', 'remoteThread', 'reporting'])), orchestrate(go({ server: 'x' }), {}, inProject({}, ['threads', 'remoteThread', 'reporting'])), orchestrate(go(), {}, inProject({}, ['runOn', 'servers', 'threadModel'])), send(go({ server: 'local' }), {}, inProject({ parentProcessId: undefined })),
    orchestrate(go(), busyHere(server('devbox'), server('tiny', {}, { memGb: {} }), server('full', {}, { busy: 'yes' }), server('gone', { connection: 'offline' }), server('old', { sandboxes: undefined }))), orchestrate(go(), busyHere()), orchestrate(go({ server: 'local' }), busyHere()),
    orchestrate(go(), { ...busyHere(), 'projects.runOn': 'devbox' }), orchestrate(go(), { 'servers.list': [server('devbox', {}, { busy: 'load 9' }), server('local')], 'projects.runOn': 'devbox' }), orchestrate(go(), { 'servers.list': fail('x') }), send(go({ repos: [{ url: 'u' }] }), busyHere(), inProject()),
    send(go({ repos: [{ url: 'u' }] }), { ...busyHere(), 'projects.runOn': 'local' }, inProject()),
    // Stopping.
    ...[{}, { thread: ' ' }, { thread: 't1' }, { thread: 't1', workspaceId: 'ws' }, { thread: 't1', workspaceId: 'a@b' }, { thread: 't1', workspaceId: 5 }, { thread: 'remote:srv:x' }, { thread: 't1', workspaceId: 'remote:oops' }, { thread: 'r1', workspaceId: 'remote:srv:w' }, { thread: 'gone' }].map(args => stop(args)),
    ...['content', 'attachments', 'mode'].map(field => engine({ action: 'cancel', processId: 't1', [field]: 'ask' })), engine({ action: 'cancel' }),
    ...[{ failed: { message: 'Not found', code: 'NOT_FOUND' } }, fail('boom'), { processId: 't1', cancelled: false, status: 'completed' }].map(answer => stop({ thread: 't1' }, { 'chats.cancel': answer })), stop({ thread: 't1' }, {}, caller({}, ['cancel'])), stop({ thread: 't1' }, {}, caller({ serverIdentity: undefined })), stop({ thread: 'foreign' }, {}, inProject()),
    ...[{ processId: 'r1', outcome: 'stopped', status: 'cancelled', serverIdentity: 'there' }, { processId: 'r1', outcome: 'already-finished', status: 'completed', serverIdentity: 'there' }, { processId: 'r1', outcome: 'stopped' }, { failed: { message: 'x', kind: 'offline', server: 'Mac' } }, { failed: { message: 'x', kind: 'unknown', server: 'Mac' } }, { failed: { message: 'Forbidden' } }]
        .flatMap(answer => [{ thread: 'r1' }, { thread: 'r1', workspaceId: 'remote:srv:w' }].map(args => stop(args, { 'threads.remote': { serverId: 'srv', workspaceId: 'w', processId: 'r1' }, 'directory.cancelChat': answer }, inProject()))),
    stop({ thread: 'r1' }, { 'threads.remote': { serverId: 'srv', workspaceId: 'w', processId: 'r1' } }, inProject({}, ['remoteCancel'])), stop({ thread: 'r1', workspaceId: 'remote:srv:w' }, {}, inProject()), stop({ thread: 't1' }, {}, inProject()),
    // Other projects.
    ...['group-q', 'BETA', 'beta@mac', 'beta@local', 'nope', 'nope@mac', '@mac', PROJECT, 'group-off', 'remote@home', 'remote:srv:group-b', ' '].map(project => toProject(project)), toProject(5),
    ...[{ title: 'x' }, { mode: 'ralph' }, { attachments: ['img_1'] }, { workspaceId: 'ws' }].map(more => send(go({ project: 'group-q', ...more }), orchestrators, inProject())),
    toProject('group-q', { 'directory.list': fail('x') }), toProject('group-q', { 'projects.orchestrator': undefined }), toProject('group-q', { 'chats.post': fail('closed') }), toProject('group-q', { 'chats.sender': undefined, 'chats.post': { turnIndex: 1 } }),
    ...[inProject({}, ['projects']), inProject({}, ['post']), inProject({ parentProcessId: undefined }), inProject({ serverIdentity: undefined }), caller()].flatMap(context => [toProject('group-q', {}, context), toProject('remote@home', {}, context)]), toProject('remote@home', {}, inProject({}, ['remotePost'])),
    ...[{ workspaceId: 'ws' }, { status: 'cancelled' }, { status: 'cancelled', sessionId: 's' }, { status: 'cancelling' }, { status: 'failed', resumeUnavailable: 'Cannot resume.' }].map(chat => toProject('group-q', bound(chat))), toProject('group-q', known()),
    ...[{ failed: { message: 'Refused.', dispatchState: 'rejected' } }, { failed: { message: 'x' } }, { processId: 'r1' }, { processId: 'r1', serverIdentity: 'there', turnIndex: 1, resultDelivery: { status: 'tracked', jobId: 'j' } }, { processId: 'r1', serverIdentity: 'there', resultDelivery: { status: 'unavailable', reason: 'Old server.' } }].map(answer => toProject('remote@home', { 'directory.postChat': answer })),
    ['list_projects', {}, orchestrators, inProject()], ['list_projects', {}, orchestrators, caller({}, ['projects'])], ['list_projects', {}, { 'directory.list': fail('offline') }, caller()], ['list_projects', {}, { 'directory.list': { entries: groups.slice(0, 1), servers: [] }, 'projects.orchestrator': fail('db') }, caller()],
    // Shared with other server code.
    ['chats.taskSpec', { workspaceId: 'ws', mode: 'ask', content: 'c', priority: 'normal' }], ['chats.taskSpec', { workspaceId: 'ws', mode: 'ask', content: 'c', priority: 'normal', title: 'T', provider: 'codex', autoProviderRouting: true, model: 'm', reasoningEffort: 'low', effortTier: 'high', spawnedFromProcessId: 'p', autoCompact: { enabled: true }, messagingOrigin: { a: 1 } }],
    // The project's threads.
    ...[{}, { include_resolved: true }, { include_resolved: true, offset: 1, limit: 2 }, { include_resolved: true, limit: 0.5 }, { include_resolved: true, offset: 99, limit: 999 }, { project: PROJECT }, { project: 'group-q' }, { project: 5 }, { project: '' }].map(args => threadsOf(args)),
    threadsOf({ project: 'group-q' }, { 'projects.other': { orchestratorProcessId: 'a' } }), threadsOf({ project: 'group-q' }, { 'projects.other': {} }), threadsOf({}, { 'threads.marks': undefined }), threadsOf({}, { 'threads.list': fail('db') }), threadsOf({}, { 'chats.children': [chat('k', { archived: true }), chat('l', { status: 'running' })] }, {}),
    ['threads.list', {}, { 'chats.summaries': { entries: chatsOfProject, total: 11 }, 'threads.list': sandboxLinks, 'threads.marks': { ...marks, adoptedAt: undefined } }, { projectId: PROJECT, orchestratorProcessId: 'orch', can: { summaries: true } }],
    ...['running', 'cancelled', 'completed', 'failed'].flatMap(status => [{}, { adoptedAt: AT(1) }, { activityAt: AT(2), adoptedAt: AT(1) }, { activityAt: AT(0), adoptedAt: AT(1) }, { activityAt: AT(2), adoptedAt: 'x' }, { activityAt: AT(2), adoptedAt: AT(1), mark: { resolved: false, at: AT(0) } }, { activityAt: AT(2), mark: { resolved: true, at: AT(1) } }].map(state => ['threads.isResolved', { status, ...state }])),
    ...[digestRows, digestRows.slice(0, 2), []].flatMap(rows => [['threads.digest', { rows, now: NOW }], ['threads.digestEntries', { rows, now: NOW }], ['threads.digestDelta', { rows, now: NOW, previous: [] }],
        ['threads.digestDelta', { rows, now: NOW, previous: [{ id: 'o0', title: 'Thread o0 ', state: 'running' }, { id: 'o1', title: 'Renamed', state: 'running' }, { id: 'old', title: 'Old', state: 'resolved' }] }]]),
    ['threads.digestDelta', { rows: digestRows.slice(0, 1), now: NOW, previous: [{ id: 'o0', title: 'Thread o0 ', state: 'running' }] }],
];

/** [tool, args, host answers, context] */
const canvasDoc = (type, more = {}) => ({ id: 'a1', title: 'T', type, content: 'body', revision: 3, ...more });
const saved = record => ({ 'canvas.get': record, 'canvas.create': record, 'canvas.update': { ok: true, canvas: record } });
const refused = (reason, more) => ({ 'canvas.get': canvasDoc('markdown'), 'canvas.update': { ok: false, reason, ...more } });
const writes = (args, answers = saved(canvasDoc('markdown'))) => ['write_artifact', args, answers];
const CREATE = { title: ' T ', content: 'body' };
const SCENE = JSON.stringify({ elements: [{ type: 'rectangle', id: 'r', x: 1, y: 2 }], appState: {} });
const EDITS = [{ oldText: 'a', newText: 'b' }];
const UPDATE = { artifactId: 'a1', edits: EDITS, expectedRevision: 2 };
const note = (id, more = {}) => ({ id, comment: 'why?', selectedText: 'x = 1', status: 'open', ...more });
const COMMENTS = [note('c1'), note('c2', { status: 'resolved' }), note('c3', { selectedText: '', replies: [{ id: 'r', text: 'hi' }] })];
const reads = (record, comments) => ['read_artifact', { artifactId: 'a1' }, { 'canvas.get': record, 'canvas.comments': comments }];
const reply = (more, answers = { 'canvas.get': canvasDoc('markdown'), 'canvas.comments': COMMENTS }) =>
    ['reply_artifact_comment', { artifactId: 'a1', commentId: 'c1', text: ' Done. ', ...more }, answers];
const saves = (sourcePath, more = {}, record = canvasDoc('image', { mimeType: 'image/png' }), answers = {}) =>
    ['save_artifact_file', { sourcePath, ...more }, { 'files.read': 'QUJD', ...saved(record), ...answers }];
const ARTIFACT_CASES = [
    ...[{}, { title: 'T' }, { title: '', content: 'x' }, { title: 5, content: 'x' }, { title: 'T', content: 5 }, { title: '  ', content: 'x' }, CREATE, { ...CREATE, purpose: 'plan' }, { ...CREATE, kind: 'image' },
        { ...CREATE, kind: 'slides' }, { ...CREATE, kind: 'markdown', language: 'ts' }, { ...CREATE, kind: 'excalidraw' }, { ...CREATE, kind: 'excalidraw', content: '[]' }].map(args => writes(args)),
    writes({ ...CREATE, kind: 'code', language: 'ts' }, saved(canvasDoc('code', { language: 'ts' }))), writes({ ...CREATE, kind: 'code' }, saved(canvasDoc('code'))),
    writes({ ...CREATE, kind: 'svg' }, saved(canvasDoc('code', { language: 'svg' }))), writes({ ...CREATE, kind: 'html' }, saved(canvasDoc('html'))),
    writes({ ...CREATE, kind: 'excalidraw', content: SCENE }, saved(canvasDoc('excalidraw'))),
    writes(CREATE, { 'canvas.create': fail('disk full') }), writes(CREATE, { ...saved(canvasDoc('markdown')), 'canvas.updated': fail('socket closed') }),
    ...[UPDATE, { artifactId: 'a1' }, { artifactId: 'a1', edits: [] }, { artifactId: 'a1', title: 'N' }, { artifactId: 'a1', content: '' }, { artifactId: 'a1', content: 'x', edits: EDITS }].map(args => writes(args)),
    ...['image', 'excalidraw', 'html', 'code', 'kusto', 'copilot-extension'].flatMap(type => [UPDATE, { artifactId: 'a1', title: 'N' }, { artifactId: 'a1', content: SCENE }, { artifactId: 'a1', content: 'x' }].map(args => writes(args, saved(canvasDoc(type))))),
    writes({ artifactId: 'a1', content: { elements: [] } }, saved(canvasDoc('excalidraw'))), writes({ artifactId: 'a1', content: { elements: 5 } }, saved(canvasDoc('excalidraw'))),
    writes(UPDATE, {}), writes(UPDATE, refused('not-found')), writes(UPDATE, refused('revision-conflict', { currentRevision: 5 })), writes(UPDATE, refused('edit-mismatch', { error: 'edit 1 matched twice' })),
    writes(UPDATE, { 'canvas.get': canvasDoc('markdown'), 'canvas.update': fail('locked') }), writes(UPDATE, { 'canvas.get': fail('corrupt') }),
    ['read_artifact', {}], reads(undefined), reads(canvasDoc('markdown')), reads(canvasDoc('markdown'), COMMENTS), reads(canvasDoc('markdown'), [COMMENTS[1]]), reads(canvasDoc('code', { language: 'ts' })), reads(canvasDoc('code')),
    reads(canvasDoc('code', { language: 'svg' })), reads(canvasDoc('html')), reads(canvasDoc('excalidraw')), reads(canvasDoc('kusto')),
    ...['', 'QUJD', 'QUI=', 'QQ==', 'QUJDRA'].map(content => reads(canvasDoc('image', { content, mimeType: 'image/png' }))),
    ...[{}, { commentId: 'c3' }, { commentId: 'c9' }, { resolve: true }, { commentId: 'c2', resolve: false }, { text: ' ' }, { text: undefined }, { commentId: '' }, { artifactId: undefined }, { text: long(4100) }].map(more => reply(more)),
    reply({}, {}), reply({}, { 'canvas.get': canvasDoc('kusto') }), reply({}, { 'canvas.get': canvasDoc('markdown'), 'canvas.comments': [] }), reply({}, { 'canvas.get': canvasDoc('markdown'), 'canvas.comments': COMMENTS, 'canvas.saveComments': fail('locked') }),
    ...['/r/a.png', '/r/a.b.PNG', '/r/a.jpeg', '/r/a.gif', '/r/a.webp', '/r/a.txt', '/r/png', '/r/.png', '/r/a.', 'a.png', '', undefined, 5].map(file => saves(file)),
    saves('/r/a.jpg', {}, canvasDoc('image', { mimeType: 'image/jpeg' })), saves('/r/p.html', {}, canvasDoc('html')), saves('/r/p.htm', { title: ' Page ' }, canvasDoc('html')), saves('/r/p.svg', { title: ' ' }, canvasDoc('code', { language: 'svg' })),
    saves('/r/a.png', {}, undefined, { 'files.read': fail('outside the workspace') }), saves('/r/a.png', {}, undefined, { 'canvas.create': fail('disk full') }),
    saves('/r/a.png', { artifactId: 'a1', expectedRevision: 2 }), saves('/r/a.png', { artifactId: 'a1', title: 'N' }), saves('/r/a.jpg', { artifactId: 'a1' }), saves('/r/a.html', { artifactId: 'a1' }),
    saves('/r/a.png', { artifactId: 'a1' }, canvasDoc('markdown')), saves('/r/a.png', { artifactId: 'a1' }, canvasDoc('kusto')), saves('/r/a.png', { artifactId: 'a1' }, undefined, { 'canvas.get': undefined }),
    saves('/r/a.svg', { artifactId: 'a1' }, canvasDoc('code', { language: 'svg' })), saves('/r/a.svg', { artifactId: 'a1' }, canvasDoc('code', { language: 'ts' })),
    ...[{ reason: 'not-found' }, { reason: 'revision-conflict', currentRevision: 5 }, { reason: 'edit-mismatch', error: 'no' }].map(why => saves('/r/a.png', { artifactId: 'a1' }, undefined, { 'canvas.update': { ok: false, ...why } })),
    saves('/r/a.png', { artifactId: 'a1' }, undefined, { 'canvas.update': fail('locked') }),
    ['read_canvas', {}], ['read_canvas', { canvasId: 'a1' }], ...['kusto', 'markdown', 'code'].map(type => ['read_canvas', { canvasId: 'a1' }, { 'canvas.get': canvasDoc(type) }]),
    ...[[processId, [{ sourcePath: '/s', assetPaths: ['a'], status: 'ready', extension: { extensionKey: 'k' } }]], [processId, [{ extension: { extensionKey: 'other' } }]], ['other', []]].map(([owner, packages]) => ['read_canvas', { canvasId: 'a1' },
        { 'canvas.get': canvasDoc('copilot-extension', { processId: owner }), 'extensions.instance': { instanceId: 'i', extensionKey: 'k', canvasId: 'main' }, 'extensions.packages': packages }]),
    ['read_canvas', { canvasId: 'a1' }, { 'canvas.get': canvasDoc('copilot-extension') }, { processId: undefined }],
    ['read_canvas', { canvasId: 'a1' }, { 'canvas.get': canvasDoc('copilot-extension', { processId }), 'extensions.instance': fail('not an instance') }],
];

const KQL = { query: ' T | take 3 ', clusterUrl: 'https://c.example', database: 'DB' };
const kustoCanvas = { id: 'k1', title: 'T', type: 'kusto', revision: 2 };
const ran = (state, more = {}) => ({ 'canvas.create': kustoCanvas, 'canvas.get': kustoCanvas, 'kusto.runCanvas': { ok: true, canvas: kustoCanvas, state: { ...KQL, columns: [{ name: 'n', type: 'long' }], rows: [[1], [2]], truncated: false, ...state } }, ...more });
const rowsOf = count => Array.from({ length: count }, (_, i) => [i]);
const good = ran({ lastRun: { status: 'success', rowCount: 2 } });
const missing = [{}, { query: ' ' }, { query: 5 }, { clusterUrl: '' }, { database: undefined }];
const KUSTO_CASES = [
    ...missing.flatMap(gone => { const args = 'query' in gone || Object.keys(gone).length ? { ...KQL, ...gone } : {};
        return [['execute_kusto_query', args], ['kusto_query', args], ['execute_kusto_command', { ...args, command: args.query }]]; }),
    ...[{ columns: [], rows: [[1]], rowCount: 1, truncated: false }, fail('bad query')].flatMap(answer => [
        ['execute_kusto_query', KQL, { 'kusto.query': answer }], ['execute_kusto_command', { ...KQL, query: undefined, command: '.show tables' }, { 'kusto.command': answer }]]),
    ['kusto_query', KQL, good], ['kusto_query', { ...KQL, title: ' My query ' }, good], ['kusto_query', { ...KQL, title: ' ' }, good], ['kusto_query', { ...KQL, canvasId: 'k1' }, good],
    ...[{ type: 'bar', x: 'a', y: ['b', 5], series: 's', extra: 1 }, { type: 'pie', x: 5, y: 'b', series: null }, { type: 'donut' }, 'bar', null, {}].map(chartConfig => ['kusto_query', { ...KQL, chartConfig }, good]),
    ['kusto_query', KQL, ran({ rows: rowsOf(60), truncated: true, lastRun: { status: 'success', rowCount: 12000 } })], ['kusto_query', KQL, ran({ rows: rowsOf(3) })],
    ['kusto_query', KQL, ran({ lastRun: { status: 'error', error: 'no login' } })], ['kusto_query', KQL, ran({ lastRun: { status: 'error' } })],
    ['kusto_query', { ...KQL, canvasId: 'k1' }], ['kusto_query', { ...KQL, canvasId: 'k1' }, { 'canvas.get': canvasDoc('markdown') }], ['kusto_query', KQL, { 'canvas.create': fail('disk full') }],
    ...[{ reason: 'not-found' }, { reason: 'wrong-type' }, { reason: 'revision-conflict', error: 'Canvas changed.' }, { reason: 'persist-failed', error: 'aborted' }].map(why => ['kusto_query', { ...KQL, canvasId: 'k1' }, { ...good, 'kusto.runCanvas': { ok: false, ...why } }]),
];

const webHit = { title: 'A', url: 'https://a', content: 'snip', score: 0.5, published_date: '2026-01-01', raw_content: 'raw' };
const tavilySearch = (args, response, answers = { 'tavily.apiKey': 'key' }) => ['tavily_web_search', args, { ...answers, 'tavily.search': response }, { timeoutMs: 1500 }];
const hits = { ok: true, status: 200, payload: { answer: 'yes', results: [webHit, { title: 5, url: null, score: '1' }, null] } };
const TAVILY_CASES = [
    ...[{}, { query: ' ' }, { query: 5 }].map(args => tavilySearch(args, hits)), tavilySearch({ query: 'q' }, hits, {}), tavilySearch({ query: 'q' }, hits, { 'tavily.apiKey': '' }),
    ...[{}, { searchDepth: 'advanced', topic: 'news', days: 3, includeAnswer: false, includeRawContent: true, includeDomains: ['a.com'], excludeDomains: ['b.com'] }, { days: 3 }, { topic: 'news', days: '3' }, { includeDomains: [], excludeDomains: [] },
        ...[0, -4, 7.9, 99, '3', null].map(maxResults => ({ maxResults }))].map(more => tavilySearch({ query: ' q ', ...more }, hits)),
    ...[null, {}, { answer: 5, results: 'x' }].map(payload => tavilySearch({ query: 'q' }, { ok: true, status: 200, payload })),
    ...[{ error: 'bad key' }, { error: { code: 1 }, message: 'm' }, { detail: 'd', message: 'm' }, { message: 'm' }, {}, 'text', null, undefined].map(payload => tavilySearch({ query: 'q' }, { ok: false, status: 401, payload })),
    ...[fail('ECONNRESET'), fail(''), { $throw: 'aborted', name: 'AbortError' }].map(answer => tavilySearch({ query: 'q' }, answer)),
];

const DIFF = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,4 +1,5 @@ fn', ' one', '-two', '+TWO', '+2.5', ' three', '', '@@ -20,3 +21,3 @@', ' twenty', '-old', '\\ No newline at end of file', '+new', ' end',
    'diff --git a/b.ts b/b.ts', 'index 1..2', '--- a/b.ts', '+++ b/b.ts', '@@ -0,0 +1 @@', '+--- dashes', ''].join('\n');
const review = (more, diff = DIFF, answers = {}) => ['add_diff_comment', { filePath: 'a.ts', lineStart: 2, side: 'added', comment: 'Why?', ...more }, { 'git.exec': diff, 'diffComments.add': { id: 'n1' }, ...answers }, commit];
const byCommand = (diff, show) => ({ $by: { 'diff,c0..c1,--,a.ts': diff, 'show,--format=,c1,--,a.ts': show } });
const DIFF_CASES = [
    ...[DIFF, '', 'Binary files a/x and b/x differ', '@@ -5 +6 @@\r\n a\r\n', '@@@ -1 +1 @@@\n a', '@@ -1 +1 @@\n-a\n+b\nindex 1\n c'].map(diff => ['diffs.parse', { diff }]),
    ...['added', 'removed', 'context', 'other'].flatMap(side => [[1], [2], [2, 3], [1, 30], [21, 22], [3, 2], [99], ['2'], []].map(([lineStart, lineEnd]) => ['diffs.locate', { diff: DIFF, side, lineStart, lineEnd }])),
    ...[[0, 0], [0, 3], [2, 8], [50, 60]].map(([diffLineStart, diffLineEnd]) => ['diffs.text', { diff: DIFF, diffLineStart, diffLineEnd }]),
    ...[DIFF, byCommand(fail('bad range'), DIFF), fail('not a repo'), { $throw: 'rebuild it', name: 'NativeAddonLoadError' }].flatMap(answer => [['diffs.file', { filePath: 'a.ts' }, { 'git.exec': answer }, commit], review({}, answer)]),
    ...[{ lineEnd: 3 }, { side: 'removed', category: 'bug' }, { side: 'context', lineStart: 1 }, { selectedText: 'mine' }, { selectedText: '' }, { lineStart: 99 }].map(more => review(more)),
    review({}, ''), review({}, DIFF, { 'diffComments.add': fail('disk full') }), review({}, DIFF, { 'diffComments.add': fail('') }),
];

const button = (ref, name = 'Save', more = {}) => ({ ref, role: 'button', name, depth: 0, ...more });
const buttons = (count, name, more) => Array.from({ length: count }, (_, i) => button(`e${i + 1}`, name, more));
const page = { tab: 't1', title: ' A\n title ', url: 'https://fixture.test/', elements: [button('e1'), button('e2', 'a "b"\tc', { checked: true, depth: 2 }), button('e3', '', { checked: false, depth: 12 })] };
const mainFrame = { id: 'f1', origin: 'https://fixture.test', name: '', document: 'd1', status: 'ready', depth: 0 };
const childFrame = { id: 'f2', parent: 'f1', origin: 'opaque', name: 'editor\nlabel', document: 'd2', status: 'ready', depth: 1 };
const framed = { ...page, frame: 'f1', document: 'd1', frames: [mainFrame, childFrame], elements: [button('e1', 'Host', { frame: 'f1' }), button('e2', 'Child', { frame: 'f2', depth: 3 })] };
/** The commands of one chat in order, each `[command, what the browser answers]`. */
const browserChat = (browserKey, commands) => commands.map(([command, answer]) => ['browser', command, { 'browser.execute': answer, 'browser.saveScreenshot': '/data/a.png' }, { browserKey }]);
const browserCases = [
    ...browserChat('b1', [
        ...[null, 5, [], {}, { action: 'fly' }, { action: 'click' }, { action: 'snapshot', ref: 5 }, { action: 'snapshot', extra: 1 }].map(command => [command, page]),
        [{ action: 'request_human', text: 'Sign in' }, page],
        [{ action: 'snapshot' }, page], [{ action: 'snapshot', all: true }, page], [{ action: 'click', ref: 'e1' }, page],
        [{ action: 'click', ref: 'e1' }, { ...page, elements: [page.elements[1], button('e1', 'Saved'), button('e9')] }],
        [{ action: 'press', key: 'Enter' }, { ...page, elements: [button('e1')], interactiveElements: page.elements }],
        [{ action: 'click', ref: 'e1' }, { ...page, truncated: 'node-limit;\n inspected 5' }], [{ action: 'click', ref: 'e1' }, page],
        [{ action: 'request_human', text: 'Sign in' }, { ...page, tab: 't2', handoffNote: 'Done.' }],
        [{ action: 'request_human', text: 'Sign in' }, { tab: 't3' }], [{ action: 'request_human', text: 'Sign in' }, fail('nobody there')],
        [{ action: 'scroll', direction: 'down' }, { ...page, tab: undefined }],
        [{ action: 'tabs' }, { tabs: [{ id: 't1', title: 'One\n1', url: 'https://one.test/', engine: 'electron' }, { id: 't2', title: '', url: '', engine: 'cdp' }] }],
        [{ action: 'tabs' }, { tabs: [] }], [{ action: 'tabs' }, {}],
        [{ action: 'tabs' }, { tabs: Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, title: 'x'.repeat(90), url: 'u', engine: 'cdp' })) }],
        [{ action: 'click', ref: 'e1' }, fail('stale ref, re-snapshot')], [{ action: 'click', ref: 'e1' }, fail('x'.repeat(5000))], [{ action: 'click', ref: 'e1' }, {}],
        [{ action: 'click', ref: 'e1' }, { ...page, handoffNote: 'Paid.', lateBlock: `Blocked:\n${'x'.repeat(2000)}` }],
        [{ action: 'wait', ms: 5 }, { tab: 't2', title: 'T' }], [{ action: 'wait', ms: 5 }, { ...framed, truncated: 'x' }], [{ action: 'wait', text: 'hi' }, {}],
        ...['image/jpeg', 'image/png', 'image/gif', undefined].map(mimeType => [{ action: 'screenshot', view: true }, { ...page, image: { data: 'anBlZw==', mimeType } }]),
        [{ action: 'screenshot' }, { ...page, lateBlock: 'Blocked', image: { data: 'anBlZw==', mimeType: 'image/png' } }], [{ action: 'screenshot' }, {}],
    ]),
    ['browser', { action: 'screenshot', view: true }, { 'browser.execute': { image: { data: 'AA==', mimeType: 'image/png' } }, 'browser.saveScreenshot': 'C:\\data\\a.png' }, { browserKey: 'b1' }],
    ['browser', { action: 'screenshot' }, { 'browser.execute': { image: { data: 'AA==', mimeType: 'image/png' } }, 'browser.saveScreenshot': fail('disk full') }, { browserKey: 'b1' }],
    ['browser', { action: 'tabs' }, { 'browser.start': fail('Browser control is disabled') }, { browserKey: 'b1' }],
    ['browser.forget', {}, {}, { browserKey: 'b1' }],
    ...browserChat('b1', [[{ action: 'click', ref: 'e1' }, page]]),
    // Long pages.
    ...browserChat('b2', [
        ...[buttons(70, 'Name '.repeat(20)), [button('e1', 'x'.repeat(10000))], buttons(70, 'é😀 '.repeat(9), { depth: 3 }), []].flatMap(elements =>
            [false, true].map(all => [{ action: 'snapshot', all }, { tab: 't1', elements }])),
        [{ action: 'open', url: 'https://fixture.test/' }, { tab: 't2', title: 'x'.repeat(999), url: 'x'.repeat(999), elements: buttons(100) }],
        [{ action: 'open', url: 'https://fixture.test/' }, { tab: 't3', title: 'x'.repeat(999), url: 'x'.repeat(999), elements: buttons(30, 'x'.repeat(400)) }],
        [{ action: 'click', ref: 'e1' }, { tab: 't3', elements: [] }],
        ...[{ text: '' , textTotal: 0 }, { text: 'page', textTotal: 4 }, { text: 'page', textTotal: 9000 }, { text: 'x'.repeat(8000), textTotal: 20000 }, { text: 'x'.repeat(8001), textTotal: 20000 }, { text: 'page' }, { text: 'page', textTotal: 1.5 }, { textTotal: 5 }]
            .flatMap(answer => [{ action: 'read' }, { action: 'read', ref: 'e1', offset: 100 }].map(command => [command, answer])),
        ...[['{"a":1}', false], ['x'.repeat(4000), true], ['x'.repeat(4000), false], ['x'.repeat(4001), false], ['1'], [undefined, false]].flatMap(([valueJson, valueTruncated]) =>
            [{}, { frame: 'f2', document: 'd2' }, { frame: 'f2', document: 'd2', truncated: 'late' }].map(more => [{ action: 'eval', js: '1' }, { valueJson, valueTruncated, ...more }])),
    ]),
    // Frames.
    ...browserChat('b3', [
        ...[framed, { ...framed, elements: [] }, { ...framed, elements: undefined }, { ...framed, frames: [] }, { ...framed, truncated: 'frame-limit' },
            { ...framed, frames: [childFrame, { ...mainFrame, status: 'blocked' }], elements: [] },
            { ...framed, frames: [{ ...mainFrame, parent: 'f2' }, childFrame] },
            { ...framed, elements: buttons(100, 'x'.repeat(300), { frame: 'f2' }), truncated: 'frame-limit; inspected 32 frames' },
            { ...framed, elements: [...buttons(100, 'x'.repeat(300), { frame: 'f1' }), ...framed.elements] },
        ].flatMap(answer => [false, true].map(all => [{ action: 'snapshot', all }, answer])),
        [{ action: 'press', key: 'Enter' }, framed], [{ action: 'press', key: 'Enter' }, { ...framed, elements: [framed.elements[0]] }],
        [{ action: 'press', key: 'Enter' }, { ...framed, document: 'd9' }], [{ action: 'press', key: 'Enter' }, { ...framed, document: 'd9', frames: [mainFrame, { ...childFrame, document: 'd8' }], truncated: 'late' }],
        [{ action: 'press', key: 'Enter' }, { ...framed, elements: buttons(39, 'x'.repeat(200), { frame: 'f1' }), truncated: 'late' }],
        ...[[mainFrame, childFrame], [], undefined, Array.from({ length: 32 }, (_, i) => ({ ...childFrame, id: `f-${i}`, name: 'x'.repeat(160), origin: 'x'.repeat(300), document: 'x'.repeat(240) }))]
            .flatMap(frames => [undefined, 'frame-limit'].map(truncated => [{ action: 'frames', offset: 32 }, { ...framed, frames, truncated }])),
        ...['short', `[frame f2 | origin opaque]\n${'x'.repeat(7900)}\n[/frame f2]`, `[frame f2]\nin\n[/frame f2]\n${'line\n'.repeat(1590)}`, 'long '.repeat(1600), `${'x'.repeat(7600)}\n[frame f2]\n${'x'.repeat(300)}`]
            .flatMap(text => [[{ action: 'read', frame: 'f1' }, {}], [{ action: 'read', ref: 'e1', offset: 5 }, {}], [{ action: 'read' }, { truncated: 'node-limit' }]]
                .map(([command, more]) => [command, { ...framed, text, textTotal: 20000, ...more }])),
    ]),
    // Leave nothing for the next run in the same process.
    ...['b1', 'b2', 'b3'].map(browserKey => ['browser.forget', {}, {}, { browserKey }]),
];

const toolCall = (id, name, more) => ({ id, name, status: 'completed', result: `result of ${id}`, current: false, ...more });
const ledger = [toolCall('c1', 'bash'), toolCall('c2', 'mcp__coc_llm_tools__Bash'), toolCall('c3', 'view', { status: 'failed', error: 'no file' }), toolCall('c4', 'grep', { status: 'failed' }),
    toolCall('c5', 'bash', { result: undefined }), toolCall('c6', 'edit', { status: 'running' }), toolCall('c7', 'show', { result: 'data:image/png;base64,AA' }), toolCall('c8', 'raw', { result: 'a\0b' }),];
// Cut inside a character at both ends.
const big = toolCall('c9', 'big', { result: `HEAD${'x'.repeat(32763)}é${'x'.repeat(20000)}é${'x'.repeat(32763)}TAIL` });
const judgment = { model: 'm', backend: 'copilot', answers: { q: { type: 'noul', value: 0.1 } }, usage: { inputTokens: 1 }, metadata: { durationMs: 5 } };
const judge = (sources, answers) => ['system_one', { sources, questions: { q: { type: 'noul', instructions: 'Is it?' } } }, { 'ledger.list': ledger, 'decisions.evaluate': judgment, ...answers }, { workingDirectory: '/no/such/repo', toolCallId: 'self' }];
const systemOneCases = [
    ...[undefined, 'x', {}, [], Array(9).fill({ text: 'x' }), [5], [null], [{}], [{ url: 'x' }], [{ text: 'fact é' }], [{ text: 'x'.repeat(4097) }], [{ text: 'a' }, { tool: 'nope' }]].map(sources => judge(sources)),
    ...['bash', 'BASH', 'mcp__a__b__bash', 'view', 'grep', 'edit', 'show', 'raw', ''].map(tool => judge([{ tool }])),
    ...[1, 2, 3, 4, -2, -3, -4, 0, 1.5, '1', null].map(nth => judge([{ tool: 'bash', nth }])),
    ...['current', 'any', 'last', null].map(turn => judge([{ tool: 'bash', turn, nth: 9 }])),
    ...[1, 2, 5, 0, 6, 1.5, '1', null].map(last => judge([{ last }], { 'ledger.list': ledger.slice(0, 6) })), judge([{ last: 2 }]), judge([{ last: 1 }], { 'ledger.list': [] }),
    ...[{ file: 'a.ts' }, { file: '../a.ts' }, { file: '/etc/a.ts' }, { file: 'a.ts', lines: 5 }, ...['5-2', '0', 'x', '', '1-', ' 2 - 3 '].map(lines => ({ file: 'a.ts', lines }))].map(source => judge([source])),
    ...[1, 4].map(count => judge(Array(count).fill({ tool: 'big' }), { 'ledger.list': [big] })), judge([{ tool: 'bash' }, { last: 1 }, { text: 'x' }], { 'ledger.list': ledger.slice(0, 1) }), judge([{ tool: 'bash' }], { 'ledger.list': fail('store closed') }),
    judge([{ text: 'x' }], { 'decisions.evaluate': fail('socket closed') }),
    ...[undefined, { limit: 3 }].map(details => judge([{ text: 'x' }], { 'decisions.evaluate': { refused: { code: 'DECISION_BACKEND_UNAVAILABLE', message: 'Copilot is not configured.', details } } })),
];

const CASES = [
    ...browserCases,
    ...systemOneCases,
    ...ARTIFACT_CASES, ...KUSTO_CASES, ...TAVILY_CASES, ...DIFF_CASES,
    ...CHAT_CASES,
    ...SEND_CASES,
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

const pr = { url: 'https://github.com/o/r/pull/7', id: 7, provider: 'github', branch: 'b', base: 'main', existing: false, autoMerge: { requested: false, enabled: false } };
const repoWorkspace = { id: 'ws', rootPath: '/repos/r' };
const mine = { originId: 'gh_o_r', prId: '7', taskId: 'chat-1' };
const watching = (repairScope, more) => ({ id: 'trg_1', status: 'active', event: { monitor: 'ci-failure', repairScope }, ...more });
const opened = { 'triggers.available': true, 'workspaces.list': [repoWorkspace], 'pullRequests.create': pr, 'pullRequests.bind': mine };
const inRepo = { workspaceId: 'ws', processId: 'queue_chat-1' };
const inGroup = { ...inRepo, workspaceId: 'group-a', workingDirectory: '/data/group-a' };
const inSandbox = { ...inRepo, workspaceId: 'sandbox-1', workingDirectory: '/sandboxes/1' };
const member = (workspaceId, more) => ({ workspaceId, rootPath: `/repos/${workspaceId}`, readOnly: false, ...more });
const project = (ids, live = ids.map(id => member(id)), registered = ids.map(id => ({ id, rootPath: `/repos/${id}` }))) =>
    ({ ...opened, 'workspaces.list': [{ id: 'group-a', virtual: true }, ...registered], 'projects.members': { ids, live } });
const sandboxRepo = { name: 'r', url: 'https://github.com/o/r.git', path: '/sandboxes/1/r' };
const sandboxed = more => ({ ...opened, 'sandboxes.selectRepo': { ok: true, repo: sandboxRepo, root: '/sandboxes/1/r' }, 'git.remoteUrl': ' git@github.com:o/r.git\n', ...more });
CASES.push(
    ...[
        {}, { title: ' ' }, { title: 5 }, null,
        { title: 'T', autoFix: 'yes' }, { title: 'T', autoFix: null }, { title: 'T', mergeMethod: 'fast' }, { title: 'T', mergeMethod: '' },
        { title: 'T', repositoryWorkspaceId: ' ' }, { title: 'T', repositoryWorkspaceId: 5 }, { title: 'T', repository: '' }, { title: 'T', repository: 'r' },
        { title: 'T', repositoryWorkspaceId: 'other' }, { title: 'T', repositoryWorkspaceId: 'ws' },
        { title: ' T ', body: '', base: ' dev ', draft: true, autoMerge: false, mergeMethod: 'squash', commits: ['a', 'b'] },
        { title: 'T', body: 5, base: ' ', draft: 'yes', autoMerge: 1, commits: [] }, { title: 'T', commits: ' ' }, { title: 'T', commits: 'A..B' },
        { title: 'T', autoFix: false },
    ].map(args => ['create_pull_request', args, opened, inRepo]),
    ['create_pull_request', { title: 'T' }, { ...opened, 'workspaces.list': [] }, inRepo],
    ['create_pull_request', { title: 'T' }, { ...opened, 'workspaces.list': [] }, { ...inRepo, workingDirectory: '/work' }],
    ['create_pull_request', { title: 'T' }, { ...opened, 'workspaces.list': fail('store closed') }, inRepo],
    ...[
        { code: 'not-authorized', message: 'No.', provider: 'ado', step: 'pull-request' }, { code: 'not-authorized', message: 'No.' },
        { code: 'conflict', message: 'Conflict.', commit: 'abc' }, { code: 'no-commits', message: 'Nothing to submit.' },
    ].map(refused => ['create_pull_request', { title: 'T' }, { ...opened, 'pullRequests.create': { refused } }, inRepo]),
    ['create_pull_request', { title: 'T' }, { ...opened, 'pullRequests.create': fail('spawn failed') }, inRepo],
    // Auto-fix.
    ...[watching('ci-and-conflicts'), watching('ci'), watching(undefined), watching('ci', { status: 'stopped' }), { id: 't', status: 'active', event: { monitor: 'pr-review' } }, fail('limit reached')]
        .flatMap(trigger => [
            ['create_pull_request', { title: 'T', autoFix: true }, { ...opened, 'triggers.create': trigger }, inRepo],
            ...(trigger.$throw ? [] : [['create_pull_request', { title: 'T' }, { ...project(['ws']), 'triggers.autoArm': trigger }, inGroup]]),
        ]),
    ['create_pull_request', { title: 'T', autoFix: true }, { ...opened, 'pullRequests.create': { ...pr, existing: true, autoMerge: { requested: true, enabled: true } }, 'triggers.create': watching('ci-and-conflicts') }, inRepo],
    ['create_pull_request', { title: 'T' }, { ...opened, 'pullRequests.create': { ...pr, existing: true } }, inRepo],
    ['create_pull_request', { title: 'T', autoFix: true }, { ...opened, 'triggers.available': false }, inRepo],
    ['create_pull_request', { title: 'T', autoFix: true }, { ...opened, 'triggers.available': false, 'pullRequests.bind': undefined }, inRepo],
    ['create_pull_request', { title: 'T', autoFix: true }, { ...opened, 'pullRequests.bind': undefined }, inRepo],
    ['create_pull_request', { title: 'T', autoFix: true }, { ...opened, 'pullRequests.bind': fail('disk full') }, inRepo],
    ...[true, undefined].map(autoFix => ['create_pull_request', { title: 'T', autoFix }, { ...project(['ws']), 'pullRequests.bind': { ...mine, taskId: 'chat-2' } }, inGroup]),
    ['create_pull_request', { title: 'T', autoFix: false }, project(['ws']), inGroup],
    ['create_pull_request', { title: 'T' }, project(['ws']), inGroup],
    // The projects' members.
    ['create_pull_request', { title: 'T' }, project(['ws', 'web']), inGroup],
    ['create_pull_request', { title: 'T' }, project([]), inGroup],
    ...['web', 'nope', 'group-a'].map(repositoryWorkspaceId => ['create_pull_request', { title: 'T', repositoryWorkspaceId }, project(['ws', 'web']), inGroup]),
    ['create_pull_request', { title: 'T' }, project(['ws'], [member('ws', { readOnly: true })]), inGroup],
    ['create_pull_request', { title: 'T' }, project(['ws'], []), inGroup],
    ['create_pull_request', { title: 'T' }, project(['ws'], undefined, []), inGroup],
    ['create_pull_request', { title: 'T' }, project(['ws'], undefined, [{ id: 'ws', virtual: true }]), inGroup],
    ['create_pull_request', { title: 'T' }, project(['group-b']), inGroup],
    ['create_pull_request', { title: 'T' }, project(['ws'], [member('ws', { rootPath: '' })]), inGroup],
    ['create_pull_request', { title: 'T' }, { ...project(['ws']), 'projects.members': fail('group.json is unreadable') }, inGroup],
    ['create_pull_request', { title: 'T' }, opened, inGroup],
    // A sandbox's repos.
    ...[{}, { draft: true, repository: ' r ' }, { repositoryWorkspaceId: 'sandbox-1' }, { autoFix: true }]
        .map(args => ['create_pull_request', { title: 'T', ...args }, sandboxed({ 'triggers.autoArm': watching('ci-and-conflicts'), 'triggers.create': watching('ci-and-conflicts') }), inSandbox]),
    ['create_pull_request', { title: 'T', repositoryWorkspaceId: 'ws' }, sandboxed({ 'sandboxes.record': { repos: [{ name: 'r' }, { name: 'docs', readOnly: true }, { name: 'web', readOnly: false }] } }), inSandbox],
    ['create_pull_request', { title: 'T' }, sandboxed({ 'sandboxes.selectRepo': { ok: false, code: 'repository-selection-required', error: 'Name one.', repositories: ['r', 'web'] } }), inSandbox],
    ...['', ' \n', fail('not a repo'), 'https://github.com/o/fork.git', 'https://github.com/O/R'].map(url => ['create_pull_request', { title: 'T' }, sandboxed({ 'git.remoteUrl': url }), inSandbox]),
    ...['ci', 'ci-and-conflicts', undefined].flatMap(scope => [true, false].map(autoMerge => ['pullRequests.watchNote', { scope, autoMerge }])),
);
const approval = { kind: 'project-access', projectId: 'group-a', projectName: 'A', item: 'repo', name: 'o/r', location: 'https://github.com/o/r', readOnly: false };
const knownRepos = { 'workspaces.registered': { $by: { ws: true } }, 'directory.list': { entries: [
    { name: 'Docs', workspaceId: 'ws-docs', location: 'local' }, { name: 'web', workspaceId: 'w', serverId: 'srv', server: 'srv', location: 'remote' },
] } };
const access = { ...knownRepos, 'projects.resolveAccess': approval, 'questions.open': [], 'projects.askAccess': { batchId: '<id>', questionIds: ['<id>'] } };
const inOrchestrator = { projectId: 'group-a', can: { ask: true } };
CASES.push(
    ...[
        {}, null, { workspaceId: 5 }, { url: null }, { path: [] }, { branch: 1 }, { description: 1 }, { url: 'u', readOnly: 'yes' }, { url: 'u', path: 'p' },
        { url: ' ', path: '' }, { url: ' https://github.com/o/r ', path: ' ', branch: ' dev ', readOnly: true, description: ' note ' }, { path: ' ~/x ' },
        { workspaceId: ' ws ' }, { workspaceId: 'docs' }, { workspaceId: 'web@srv' }, { workspaceId: 'nope' }, { workspaceId: 'remote:srv:w' },
    ].map(args => ['add_project_repo', args, access, inOrchestrator]),
    ['add_project_repo', { url: 'u' }, access, { ...inOrchestrator, projectId: 'ws' }],
    ['add_project_repo', { url: 'u' }, access, { ...inOrchestrator, can: {} }],
    ['add_project_repo', { url: 'u' }, { ...access, 'projects.isRegistered': true }, { ...inOrchestrator, can: {} }],
    ['add_project_repo', { url: 'u' }, { ...access, 'projects.isRegistered': true, 'projects.applyAccess': fail('already a member') }, inOrchestrator],
    ['add_project_repo', { url: 'u' }, { ...access, 'projects.resolveAccess': fail('not a git URL') }, inOrchestrator],
    ['add_project_repo', { workspaceId: 'docs' }, { ...access, 'directory.list': fail('offline') }, inOrchestrator],
    ['add_project_repo', { url: 'u' }, { ...access, 'projects.askAccess': fail('socket closed') }, inOrchestrator],
    ['add_project_repo', { url: 'u' }, { ...access, 'questions.open': undefined }, inOrchestrator],
    ...[{ approval }, { approval: { ...approval, location: 'elsewhere' } }, { approval: { ...approval, kind: 'other' } }, {}]
        .map(question => ['add_project_repo', { url: 'u' }, { ...access, 'questions.open': [question] }, inOrchestrator]),
);

const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
/** Errors the old tools told apart by class. */
const ERRORS = ['PadValidationError', 'NativeAddonLoadError'];
const golden = [];
for (const [tool, args, answers = {}, context] of CASES) {
    const calls = [];
    host = (op, given) => {
        calls.push({ op, args: plain(given) });
        host.used.add(op);
        const { [op]: known } = answers;
        const answer = known?.$by ? known.$by[given.map(String).find(key => key in known.$by)] : known;
        if (typeof answer?.$throw === 'string') {
            throw ERRORS.includes(answer.name) ? new globalThis[answer.name](answer.$throw) : Object.assign(new Error(answer.$throw), answer.name && { name: answer.name });
        }
        return plain(answer);
    };
    host.answers = answers;
    host.used = new Set();
    const entry = { tool, args: plain(args), host: {}, context, calls };
    try {
        entry.result = plain(await ADAPTERS[tool](plain(args), context ?? {}));
    } catch (error) {
        entry.error = error.message;
    }
    // Only the answers the call asked for.
    entry.host = plain(Object.fromEntries(Object.entries(answers).filter(([op]) => host.used.has(op) || op === 'chats.find' && host.used.has('chats.get'))));
    golden.push(entry);
}
const lines = cases => cases.map(entry => ` ${JSON.stringify(entry)}`).join(',\n');
const text = `${JSON.stringify({ now: NOW, processId, maxCommentLength: 40, reads: READS }).slice(0, -1)},"cases":[\n${lines(golden)}\n]}`
    .replace(/\b(dec_|cron_|wakeup_)[0-9a-f]{12,16}\b/g, '$1<id>')
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, '<id>')
    .replace(/x{60,}/g, run => `<x*${run.length}>`);
fs.writeFileSync(path.join(here, 'golden.json'), `${text}\n`);
console.log(`${golden.length} cases`);
