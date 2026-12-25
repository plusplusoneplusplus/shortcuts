/**
 * Every method, stream and page of a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`),
 * with every switch on: only what `STILL_NODES` names may need Node. A new method
 * needs a line in `CALLS`. Everything here is made up: the agents are fakes, and nothing gets past
 * this computer. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as api from '@plusplusoneplusplus/coc-api';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub } from '../helpers/fake-github';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-every-method';
const NOWHERE = 'http://127.0.0.1:1';
/** Where the repo is on the made-up GitHub, and where that of the sandboxes is. */
const ORIGIN = 'https://github.com/acme/app.git', ELSEWHERE = 'ssh://git@127.0.0.1:1/other.git';

/**
 * What still needs Node, as coc-server's log names it. Whoever moves one takes its line out. Never add
 * one for something new: give it an answer in coc-server.
 */
const STILL_NODES: string[] = [];

type Loose = any;
/** What the calls so far made, by a name of the test's own. */
type Made = Record<string, string>;
/** A method, what it is asked, what to keep of its answer, and what to wait for in it. */
type Call = [method: string, request?: Loose | ((made: Made) => Loose), keep?: (answer: Loose, made: Made) => void, until?: (answer: Loose) => boolean];

const repo = { repoId: REPO };
const files = { root: { kind: 'ROOT_KIND_REPO', id: REPO } };
const notes = { root: { kind: 'ROOT_KIND_NOTES', id: REPO } };
const work = { repoId: 'my_work' };
const pr = { repoId: REPO, number: 1 };
const at = (id: string) => ({ repoId: REPO, projectId: '', ...{ id } });
const providers = ['TEAMS', 'WHATSAPP', 'SLACK', 'TELEGRAM'].map(name => ({ provider: `MESSAGING_PROVIDER_${name}` }));
const each = (method: string, requests: (Loose | ((made: Made) => Loose))[]): Call[] => requests.map(request => [method, request]);
const comments = ['file', 'diff', 'note', 'artifact', 'page'].flatMap((kind): Call[] => {
    const target = (made: Made) => ({ repoId: REPO, kind, ...(kind === 'diff' ? {} : { key: kind === 'artifact' ? JSON.parse(Buffer.from(made.artifact, 'base64url').toString())[2] : kind === 'page' ? made.chat : 'plans/a.md' }) });
    const selection = kind === 'page'
        ? { kind: 'area', rect: { x: 1, y: 2, width: 3, height: 4 }, page: { url: 'http://localhost/', title: 'A', viewport: { width: 8, height: 6, devicePixelRatio: 1 } } }
        : { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, diffLineStart: 1, diffLineEnd: 1, side: 'added' };
    const data = { selection, selectedText: 'x', comment: 'Why?', filePath: 'plans/a.md', context: { repositoryId: 'r', filePath: 'a.txt', oldRef: 'HEAD~1', newRef: 'HEAD' }, anchor: { quotedText: 'x', prefix: '', suffix: '' } };
    const id = (made: Made) => made[`comment ${kind}`];
    return [
        ['CommentService/CreateComment', made => ({ target: target(made), data }), (answer, made) => {made[`comment ${kind}`] = answer.comment.id;}],
        ['CommentService/CreateComment', made => ({ parentId: id(made), askAi: true, data: { question: 'What is it?' } })],
        ['CommentService/ListComments', made => ({ target: target(made) })],
        ['CommentService/GetComment', made => ({ id: id(made) })],
        ['CommentService/UpdateComment', made => ({ comment: { id: id(made), data: { comment: 'How?' } }, updateMask: 'data' })],
        ['CommentService/ResolveComments', made => ({ target: target(made), data: { documentContent: 'x', oldRef: 'HEAD~1', newRef: 'HEAD' } })],
        ['CommentService/DeleteComment', made => ({ id: id(made) })],
    ];
});

const SCOPES = [{ kind: 'SERVER' }, { kind: 'USER' }, { kind: 'WORKSPACE', id: REPO }].map(({ kind, id }) => ({ scope: { kind: `SETTING_SCOPE_KIND_${kind}`, id } }));

/** Every method at least once, in an order in which each has something to work on. */
const CALLS: Call[] = [
    ['ProjectService/CreateProject', { name: 'Every', repoIds: [REPO] }, (answer, made) => {made.project = answer.project.id;}],
    ['ProjectService/GetProject', made => ({ id: made.project })],
    ['ProjectService/UpdateProject', made => ({ project: { id: made.project, name: 'Every one' }, updateMask: 'name' })],
    ...each('ProjectService/ListRepos', [{}, { git: true, refresh: true, access: true, badges: true, tasks: true, all: true }, { discoverPath: '/nowhere' }]),
    ['ProjectService/UpdateRepo', { repo: { id: REPO, name: 'Every method' }, updateMask: 'name' }],
    ['ProjectService/ReportActiveRepo', { clientId: 'page', ...repo }],

    // Chats and the queue.
    ['ChatService/CreateChat', { ...repo, text: 'hello', title: 'One', model: { provider: 'copilot' } }, (answer, made) => {made.chat = answer.chat.id;}],
    ['ChatService/CreateChat', { ...repo, text: 'hello', model: { provider: 'claude' }, mode: 'CHAT_MODE_ASK' }, (answer, made) => {made.claude = answer.chat.id;}],
    ['ChatService/CreateChat', made => ({ projectId: made.project, text: 'hello', model: { provider: 'copilot' } }), (answer, made) => {made.projectChat = answer.chat.id;}],
    ...each('ChatService/GetChat', [made => ({ id: made.chat }), ...['includeChildren', 'jobPreview', 'includeQueueTask', 'includeQueueProviders', 'includeResolvedPrompt', 'includeQueueImages'].map(more => (made: Made) => ({ id: made.chat, [more]: true })), { id: 'none' }]),
    ...each('ChatService/ListMessages', [made => ({ chatId: made.chat }), made => ({ chatId: made.chat, workspaceId: REPO, sideNotesOnly: true }), made => ({ chatId: made.chat, pinnedOnly: true })]),
    ['ChatService/ListMessages', made => ({ chatId: made.chat }), (answer, made) => {made.message = answer.messages[0].id;}],
    ...each('ChatService/ListChats', [repo, { allProjects: true, includeDetail: true, includeDone: true, includeArchived: true }, { allWorkspaces: true }, made => ({ projectId: made.project }), made => ({ projectId: made.project, projectFeed: { type: 'chat' } })]),
    ['ChatService/SearchChats', { query: 'hello' }],
    ['ChatService/UpdateChat', made => ({ chat: { id: made.chat, title: 'Two' }, updateMask: 'title' })],
    ['ChatService/UpdateChat', made => ({ chat: { id: made.chat, pinned: true }, updateMask: 'pinned' })],
    ['ChatService/SendMessage', made => ({ chatId: made.chat, text: 'more' })],
    ['ChatService/SendMessage', made => ({ chatId: made.claude, text: 'more', delivery: 'DELIVERY_MODE_STEER' })],
    ['ChatService/SendMessage', made => ({ chatId: made.chat, workspaceId: REPO, text: 'aside', sideNote: { sideNoteId: 'note', turnIndex: 0, anchor: { quotedText: 'hello', prefix: '', suffix: '' } } })],
    ['ChatService/GetAttachment', made => ({ chatId: made.chat, messageId: made.message, attachmentId: '0' })],
    ['ChatService/AnswerQuestion', made => ({ chatId: made.chat, questionId: 'none', answer: 'yes' })],
    ['ChatService/UpdateMessage', made => ({ message: { id: made.message, chatId: made.chat, pinned: true }, updateMask: 'pinned' })],
    ['ChatService/UpdateMessage', made => ({ message: { id: made.message, chatId: made.chat, parts: [{ text: 'hello again' }] }, updateMask: 'text' })],
    ['ChatService/ForkChat', made => ({ chatId: made.chat })],
    ['ChatService/CompactChat', made => ({ chatId: made.chat })],
    ['ChatService/RetryNow', made => ({ chatId: made.chat })],
    ...each('ChatService/ListCommands', [repo, made => ({ chatId: made.chat }), made => ({ projectId: made.project })]),
    ['ChatService/RunCommand', made => ({ chatId: made.chat, name: 'none' })],
    ['ChatService/ListRecentPrompts', made => ({ projectId: made.project })],
    ...each('ChatService/ListChatGroups', [{}, made => ({ projectId: made.project, includeHidden: true })]),
    ...each('ChatService/GetQueue', [{}, { ...repo, includeHistory: true, includeRepos: true }, { statsOnly: true }]),
    ['ChatService/UpdateQueue', { ...repo, controls: { paused: true }, updateMask: 'paused' }],
    ['ChatService/UpdateQueue', { ...repo, controls: { paused: false }, updateMask: 'paused' }],
    ...each('ChatService/UpdateQueue', [{ ...repo, clearQueued: true }, { ...repo, failRunning: true }, { ...repo, releaseRepoGate: true }]),
    ['ChatService/CompletePrompt', made => ({ prefix: 'Please add a test for the', chatId: made.chat })],
    ['ChatService/LaunchTerminal', { workingDirectory: '/nowhere' }],
    ['ChatService/ListCopilotCliSessions', repo],
    ['ChatService/ImportCopilotCliSession', { ...repo, sessionId: 'none' }],
    ['ChatService/DeleteMessage', made => ({ chatId: made.chat, messageId: made.message })],
    ['ChatService/StopChat', made => ({ id: made.claude })],

    // Files, canvases and comments.
    ['FileService/ListRoots', { kind: 'ROOT_KIND_NOTES', id: REPO }],
    ['FileService/CreateRoot', { kind: 'ROOT_KIND_NOTES', id: REPO, path: 'more' }],
    ['FileService/CreateFile', { ...files, path: 'made.html', content: 'x' }],
    ['FileService/CreateFile', { ...notes, path: 'plans/a.md', content: '# A\nx' }],
    ['FileService/CreateFile', { root: { kind: 'ROOT_KIND_ARTIFACTS', id: REPO }, path: 'Art', name: 'Art', content: 'x' }, (answer, made) => {made.artifact = answer.file?.path ?? '';}],
    ...each('FileService/ListFiles', [{ ...files, recursive: true }, { ...notes, noteChats: true }, { root: { kind: 'ROOT_KIND_ARTIFACTS', id: REPO }, canvases: true }, { root: { kind: 'ROOT_KIND_TASKS', id: REPO } }, { root: { kind: 'ROOT_KIND_SERVER' }, path: os.tmpdir() }]),
    ...each('FileService/GetFile', ['UNSPECIFIED', 'PREVIEW', 'STAT', 'HTML', 'IDENTITY'].flatMap(view => [{ ...files, path: 'made.html', view: `FILE_VIEW_${view}` }, { root: { kind: 'ROOT_KIND_SERVER' }, path: path.join(os.tmpdir(), 'none.html'), view: `FILE_VIEW_${view}` }])),
    ['FileService/UpdateFile', { ...files, path: 'made.html', content: 'y', updateMask: 'content' }],
    ...each('FileService/SearchFiles', [{ ...files, query: 'made' }, { ...files, query: 'y', content: true }]),
    ['FileService/ReplaceText', { ...files, query: 'y', replacement: 'z', files: [{ path: 'made.html', targets: [{ line: 1, text: 'y', startColumn: 0, endColumn: 1 }] }] }],
    ['FileService/RevealFile', { root: { kind: 'ROOT_KIND_REPO', id: 'none' }, path: 'x' }],
    ...each('FileService/RunCanvas', [made => ({ root: { kind: 'ROOT_KIND_ARTIFACTS', id: REPO }, path: made.artifact, kusto: { query: 'print 1', clusterUrl: NOWHERE, database: 'd' } }), { root: { kind: 'ROOT_KIND_ARTIFACTS', id: REPO }, path: 'none', openExtension: { extensionKey: 'none' } }]),
    ...comments,
    ['FileService/DeleteFile', { ...files, path: 'made.html' }],
    ['FileService/DeleteRoot', { root: { kind: 'ROOT_KIND_NOTES', id: 'none' } }],

    // Git and pull requests.
    ...each('GitService/GetStatus', [repo, { ...repo, refresh: true, notesMirror: true }, { ...repo, notes: true }]),
    ...each('GitService/Diff', [{ ...repo, path: 'a.txt', stage: 'CHANGE_STAGE_UNSTAGED' }, { ...repo, commitSha: 'HEAD' }, { ...repo, formatPatch: { shas: ['HEAD'] } }]),
    ['GitService/ListCommits', repo, (answer, made) => {made.commit = answer.commits[0].sha;}],
    ['GitService/GetCommit', made => ({ ...repo, sha: made.commit })],
    ['GitService/Compare', { ...repo, base: 'COMPARE_BASE_DEFAULT_BRANCH', refresh: true }],
    ['GitService/Blame', { ...repo, path: 'a.txt' }],
    ...each('GitService/ListBranches', [repo, { ...repo, remote: true }]),
    ['GitService/ListWorktrees', repo],
    ...each('GitService/Run', [
        { generateMessage: {} }, { stage: { paths: ['a.txt'] } }, { commit: { message: 'b' } }, { unstage: { paths: ['a.txt'] } }, { stash: {} }, { branchCreate: { name: 'b' } }, { branchSwitch: 'b' }, { fetch: {} }, { pull: {} }, { push: {} },
        { init: {}, notes: true }, { sync: {}, notes: true }, { syncNotesMirror: {} }, { clone: { url: NOWHERE, parentDir: '/nowhere' } }, { removeWorktree: '/nowhere' },
        { rebaseReorder: { shas: ['HEAD'] } }, { applyPatch: { patch: 'x' } },
    ].map(what => ({ ...repo, ...what }))),
    ['GitService/Run', made => ({ repoId: made.project, pullAll: {} })],
    ['GitService/Run', made => ({ ...repo, bindChat: { sha: made.commit, chatId: made.chat } })],
    ['GitService/Run', made => ({ ...repo, freshChat: made.commit })],
    ['GitService/Run', made => ({ ...repo, unbindChat: made.commit })],
    ['GitService/GetOperation', { ...repo, id: 'none' }],
    ...each('PullRequestService/ListPullRequests', [repo, { ...repo, mine: true, refresh: true }]),
    ...each('PullRequestService/ListCommitPullRequests', [made => ({ ...repo, sha: made.commit })]),
    ...['GetPullRequest', 'ListPullRequestCommits', 'ListPullRequestChecks', 'ListReviewers', 'ListReviewThreads', 'GetPullRequestDiff', 'ListPullRequestChats'].map((method): Call => [`PullRequestService/${method}`, pr]),
    ['PullRequestService/SetAutoMerge', { ...pr, enabled: true }],
    ['PullRequestService/UpdatePullRequestChat', made => ({ ...pr, chatId: made.chat })],
    ['PullRequestService/ListPullRequestChats', made => ({ ...repo, chatId: made.chat })],
    ['PullRequestService/UpdateReviewProgress', { progress: { ...pr, headSha: 'a', reviewedFiles: ['a.txt'] } }],
    ['PullRequestService/GetReviewProgress', { ...pr, headSha: 'a' }],
    ['PullRequestService/UpdateRecentPullRequests', { ...repo, add: { ...pr, title: 'Seven' } }],
    ['PullRequestService/ListRecentPullRequests', repo],
    ['PullRequestService/SubmitReview', { ...pr, event: 'REVIEW_EVENT_COMMENT', body: 'x' }],
    ['PullRequestService/CreateReviewComment', { ...pr, body: 'x' }],
    ['PullRequestService/UpdateReviewThread', { ...pr, thread: { id: 'x', resolved: true }, updateMask: 'resolved' }],
    ['PullRequestService/UpdateReviewer', { ...pr, reviewerId: 'x', required: true }],
    ['PullRequestService/GetCheckLog', { ...pr, checkId: '1' }],
    ['PullRequestService/MergePullRequest', pr],

    // Automations and dreams.
    ['AutomationService/CreateAutomation', { ...repo, automation: { name: 'Daily', triggers: [{ cron: { expression: '0 0 1 1 *' } }], action: { kind: 'AUTOMATION_ACTION_KIND_PROMPT', prompt: 'hello' } } }, (answer, made) => {made.automation = answer.automation.id;}],
    ['AutomationService/CreateAutomation', made => ({ ...repo, chatId: made.chat, automation: { triggers: [{ interval: { intervalMs: 3_600_000 } }], action: { kind: 'AUTOMATION_ACTION_KIND_PROMPT', prompt: 'hello' } } })],
    ['AutomationService/CreateAutomation', { ...repo, refinePrompt: true, validateOnly: true, automation: { action: { prompt: 'hello' } } }],
    ...each('AutomationService/CreateAutomation', [{ ...repo, ralph: { capabilities: {} } }, { ...repo, ralph: { launch: { goalSpec: '# Goal\nx', entryPoint: 'execute', requestId: '7f0c3f0e-3c6f-4b57-9c35-2d1a4f1f7a10', ...repo } } }]),
    ...each('AutomationService/ListAutomations', [repo, { ...repo, includeChats: true }, { ...repo, ralph: true }, { awaitingInputOnly: true }, made => ({ projectId: made.project }), made => ({ chatId: made.chat })]),
    ['AutomationService/GetAutomation', made => ({ id: made.automation, includeEvents: true })],
    ['AutomationService/UpdateAutomation', made => ({ automation: { id: made.automation, name: 'Yearly' }, updateMask: 'name' })],
    ['AutomationService/RunAutomation', made => ({ id: made.automation })],
    ['AutomationService/ListAutomationRuns', made => ({ id: made.automation })],
    ['AutomationService/DeleteAutomation', made => ({ id: made.automation })],
    ['AutomationService/ListDreamCards', repo],
    ['AutomationService/UpdateDreamCard', { card: { id: 'none', ...repo, status: 'dismissed' }, updateMask: 'status' }],
    ['AutomationService/CheckCronExpression', { expression: '0 0 * * *' }],

    // Projects.
    ['ProjectService/CreateSavedEnvironment', { environment: { name: 'env', variables: { A: 'b' } } }, (answer, made) => {made.environment = answer.environment.id;}],
    ['ProjectService/ListSavedEnvironments'],
    ['ProjectService/UpdateSavedEnvironment', made => ({ environment: { id: made.environment, name: 'other' }, updateMask: 'name' })],
    ['ProjectService/DeleteSavedEnvironment', made => ({ id: made.environment })],
    ['ProjectService/CreateContextItems', made => ({ projectId: made.project, repos: [{ url: 'https://github.com/example/other' }] })],
    ['ProjectService/ListContextItems', made => ({ projectId: made.project }), (answer, made) => {made.item = answer.items[0].id;}],
    ['ProjectService/UpdateContextItem', made => ({ projectId: made.project, item: { id: made.item, note: 'x' }, updateMask: 'note' })],
    ['ProjectService/DeleteContextItem', made => ({ projectId: made.project, itemId: made.item })],
    ...each('ProjectService/ListRemoteRepos', [{ login: 'me', github: {} }, { adoOrgs: {} }]),
    ['ProjectService/CreateChatFolder', { scopeId: REPO, folder: { name: 'F' } }, (answer, made) => {made.folder = answer.folder.id;}],
    ['ProjectService/UpdateChatFolder', made => ({ scopeId: REPO, folder: { id: made.folder, name: 'G' }, updateMask: 'name' })],
    ['ProjectService/UpdateChatGroupPlacement', made => ({ scopeId: REPO, group: { type: 'ralph-session', id: 'g', folderId: made.folder }, updateMask: 'folderId' })],
    ['ProjectService/GetChatList', { scopeId: REPO }],
    ['ProjectService/UpdateChatList', made => ({ scopeId: REPO, readAt: { [made.chat]: '2026-01-01T00:00:00Z' }, updateMask: 'readAt' })],
    ['ProjectService/DeleteChatFolder', made => ({ scopeId: REPO, id: made.folder })],
    ...['GetProjectUsage', 'GetArtifactsFolder', 'CancelArtifactsMove', 'ListLinkedPlans', 'RestartProjectChat', 'ResetProjectChat', 'ExportProject'].map((method): Call => [`ProjectService/${method}`, made => ({ projectId: made.project })]),
    ['ProjectService/MoveArtifactsFolder', made => ({ projectId: made.project, path: '/nowhere/at/all' })],
    ['ProjectService/RetryLinkedPlanPart', made => ({ projectId: made.project, planId: 'none', partId: 'none' })],
    ['ProjectService/DeleteLinkedPlan', made => ({ projectId: made.project, planId: 'none' })],
    ['ProjectService/ImportProject', made => ({ projectId: made.project, json: '{}', validateOnly: true })],

    // Sandboxes and project threads.
    ['ProjectService/CreateRepo', made => ({ id: 'other', rootPath: made.other, name: 'Other' })],
    ['ProjectService/CreateProject', { name: 'Sandboxed', runServerId: 'local' }, (answer, made) => {
        made.sandboxed = answer.project.id;
        const file = path.join(made.data, 'repos', made.sandboxed, 'group.json');
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), remoteRepos: [{ url: ELSEWHERE }] }));
    }],
    ['SandboxService/CreateSandboxThread', made => ({ projectId: made.sandboxed, content: 'hello', title: 'T', provider: 'copilot' }), (answer, made) => {made.thread = answer.thread.id;}],
    ['SandboxService/ListSandboxThreads', made => ({ projectId: made.sandboxed }), undefined, answer => answer.threads.every((of: Loose) => of.chatId || of.error)],
    ['SandboxService/RestartSandboxThread', made => ({ projectId: made.sandboxed, id: made.thread }), (answer, made) => {made.thread = answer.thread.id;}],
    ['SandboxService/ListSandboxThreads', made => ({ projectId: made.sandboxed }), undefined, answer => answer.threads.every((of: Loose) => of.chatId || of.error)],
    ['SandboxService/ApplySandboxThread', made => ({ projectId: made.sandboxed, id: made.thread })],
    ['SandboxService/ListThreadLocalFiles', made => ({ projectId: made.sandboxed, threadId: made.thread })],
    ['SandboxService/CreateThreadMove', made => ({ projectId: made.sandboxed, threadId: made.thread, serverId: 'none' })],
    ['SandboxService/ListThreadMoves', made => ({ projectId: made.sandboxed })],
    ['SandboxService/DeleteSandboxThread', made => ({ projectId: made.sandboxed, id: made.thread })],
    ['SandboxService/DeleteThreadMove', made => ({ projectId: made.sandboxed, id: 'none' })],
    ['SandboxService/CreateSandbox', { title: 'S', repos: [{ url: ELSEWHERE }], firstChat: { content: 'hello', provider: 'copilot' } }, (answer, made) => {made.sandbox = answer.sandbox.id;}],
    ...each('SandboxService/ListSandboxes', [{}, { origin: 'x' }]),
    ['SandboxService/GetSandbox', made => ({ id: made.sandbox, closeCheck: true }), undefined, answer => ['SANDBOX_STATE_READY', 'SANDBOX_STATE_FAILED'].includes(answer.sandbox.state)],
    ['SandboxService/CreateSandboxPullRequests', made => ({ id: made.sandbox, title: 'x' })],
    ['SandboxService/UpdateSandbox', made => ({ sandbox: { id: made.sandbox, state: 'SANDBOX_STATE_PARKED' }, updateMask: 'state', stopChats: true })],
    ['SandboxService/GetSandboxCapacity'],
    ['SandboxService/DeleteSandbox', made => ({ id: made.sandbox, force: true })],
    ['SandboxService/DeleteSandbox', made => ({ id: made.sandbox, purge: true })],

    // Extensions, language servers and settings.
    ...each('ExtensionService/ListExtensions', ['PLUGIN', 'MARKETPLACE', 'SKILL', 'SKILL_FOLDER', 'MCP_SERVER', 'PROMPT', 'LLM_TOOL', 'CANVAS_EXTENSION', 'PROVIDER'].flatMap(kind => [
        { kinds: [`EXTENSION_KIND_${kind}`] },
        { kinds: [`EXTENSION_KIND_${kind}`], ...repo, available: true, refresh: true, checkUpdates: true, discoverTools: true, providerModels: true, providerQuota: true, checkSdk: true, skillConflicts: true, globalSkillSources: true },
    ])),
    ...each('ExtensionService/ListExtensions', ['SKILL', 'MCP_SERVER', 'LLM_TOOL', 'CANVAS_EXTENSION'].map(kind => (made: Made) => ({ kinds: [`EXTENSION_KIND_${kind}`], ...repo, chatId: made.chat }))),
    ['ExtensionService/ListExtensions', { kinds: ['EXTENSION_KIND_PLUGIN'], projectId: 'sandbox-none' }],
    ['ExtensionService/GetExtension', at('provider:copilot')],
    ['ExtensionService/InstallExtension', { ...repo, kind: 'EXTENSION_KIND_SKILL', source: '/nowhere', dryRun: true }],
    ['ExtensionService/UpdateExtension', { ...repo, extension: { id: 'mcp:mine', kind: 'EXTENSION_KIND_MCP_SERVER', enabled: false }, updateMask: 'enabled' }],
    ['ExtensionService/DeleteExtension', at('skill:none')],
    ['ExtensionService/CreateMcpAuthRequest', { ...repo, serverName: 'mine' }],
    ['ExtensionService/ListMcpAuthRequests', repo],
    ...['GetMcpAuthRequest', 'DeleteMcpAuthRequest'].map((method): Call => [`ExtensionService/${method}`, at('none')]),
    ['ExtensionService/UpdateMcpAuthRequest', { ...at('none'), status: 'MCP_AUTH_STATUS_COMPLETED' }],
    ['ExtensionService/GetLanguageServers', repo],
    ['ExtensionService/UpdateLanguageServers', { ...repo, languageServers: { disabled: ['typescript'] }, updateMask: 'disabled' }],
    ['ExtensionService/InstallLanguageServer', { ...repo, definitionId: 'none' }],
    ['ExtensionService/RetryLanguageServer', { ...repo, sessionId: 'none' }],
    ['ExtensionService/QueryModel', { provider: 'copilot', prompt: 'hello', timeoutMs: 20_000 }],
    ...each('SettingService/GetSettings', SCOPES),
    ['SettingService/UpdateSettings', { scope: SCOPES[0].scope, values: { 'chat.followUpSuggestions.enabled': false } }],
    ['SettingService/CheckClaudeProxy', { baseUrl: NOWHERE }],
    ...each('SettingService/ListAccounts', [{}, { verify: true, azureCli: true }]),
    ['SettingService/CreateAccount', { githubToken: { token: 'made-up' } }],
    ['SettingService/UpdateAccount', { account: { id: 'none', isDefault: true }, updateMask: 'isDefault' }],
    ...['CheckAccountAccess', 'DeleteAccount', 'GetAccountSignIn', 'DeleteAccountSignIn'].map((method): Call => [`SettingService/${method}`, { id: 'none' }]),

    // The server.
    ...each('ServerService/GetServer', [{}, { readMask: 'dataStats' }]),
    ['ServerService/WatchLogs'],
    ['ServerService/CreateRemoteServer', { kind: 'REMOTE_SERVER_KIND_URL', label: 'other', address: NOWHERE }, (answer, made) => {made.server = answer.server.id;}],
    ['ServerService/ListRemoteServers'],
    ['ServerService/GetRemoteServer', made => ({ id: made.server })],
    ['ServerService/UpdateRemoteServer', made => ({ server: { id: made.server, label: 'another' }, updateMask: 'label' })],
    ['ServerService/RunRemoteServer', made => ({ id: made.server, action: 'REMOTE_SERVER_ACTION_RECONNECT' })],
    ['ServerService/TransferCommits', made => ({ sourceRepoId: REPO, shas: [made.commit], targetServerId: made.server, targetRepoId: 'x' })],
    ['ServerService/DeleteRemoteServer', made => ({ id: made.server })],
    ['ServerService/CreatePairing', { mode: 'PAIRING_MODE_SSH', sshHost: 'host', sshPort: 22, sshUser: 'nobody' }, (answer, made) => {made.pairing = answer.pairing?.id ?? 'none';}],
    ['ServerService/DeletePairing', made => ({ pairingId: made.pairing })],
    ['ServerService/CreateDevice', { pairingSecret: 'none', name: 'phone' }],
    ['ServerService/RenewTunnelAccess', { deviceId: 'none', deviceSecret: 'none' }],
    ['ServerService/ListDevices'],
    ['ServerService/DeleteDevice', { id: 'none' }],
    ['ServerService/ListTokenUsage', { days: 7 }],
    ['ServerService/ListTurnPerformance', { days: 7, groupBy: ['provider'] }],
    ['ServerService/InstallVoice', { model: 'none' }],
    ['ServerService/DeleteVoiceModel', { model: 'none' }],
    ['ServerService/TranscribeVoice', { audio: 'AAAA' }],
    ['ServerService/FixDictation', { text: 'helo' }],
    ['ServerService/RecordDictationFix', { dictated: 'helo', sent: 'hello' }],
    ['ServerService/ListTerminals', repo],
    ...['DeleteTerminal', 'RestartTerminal'].map((method): Call => [`ServerService/${method}`, { ...repo, id: 'none' }]),
    ['ServerService/BatchReads', { reads: [{ method: 'coc.v1.ServerService/GetServer', requestJson: '{}' }] }],

    // Chat apps, with none connected.
    ...['GetMessagingStatus', 'ListConversations', 'GetMessagingConnection', 'ListMessagingConnectionAttempts', 'ListMessagingGroups', 'ListTeams'].flatMap(method => each(`MessagingService/${method}`, providers)),
    ...each('MessagingService/SearchMessages', providers.map(of => ({ ...of, query: 'x' }))),
    ...each('MessagingService/GetMessagingConnectionAttempt', providers.map(of => ({ ...of, id: 'none' }))),
    ['MessagingService/StartMessagingSignIn', { provider: 'MESSAGING_PROVIDER_SLACK' }],
    ['MessagingService/UpdateMessagingConnection', { provider: 'MESSAGING_PROVIDER_SLACK', config: { enabled: false } }],
    ['MessagingService/CreateMessagingGroup', { provider: 'MESSAGING_PROVIDER_SLACK', name: 'x' }],
    ...['ListChatMessages', 'SendChatMessage', 'GetChatImage', 'EditChatMessage', 'DeleteChatMessage', 'SetReaction', 'SendTyping'].map((method): Call => [`MessagingService/${method}`, { conversationId: 'none', messageId: 'none', attachmentId: 'none', text: 'x', reaction: '👍' }]),
    ...each('MessagingService/UpdateConversation', [{ conversationId: 'none', muted: true, updateMask: 'muted' }, { conversationId: 'none', notifyPolicy: {}, updateMask: 'notifyPolicy' }]),
    ['MessagingService/GetChannelBinding'],
    ['MessagingService/ListChannelBindingChats', repo],
    ['MessagingService/UpdateChannelBinding', made => ({ binding: { ...repo, chatId: made.chat }, expectUnbound: true })],
    ...['ListChannelPosts', 'ListPostReplies', 'SendChannelMessage'].map((method): Call => [`MessagingService/${method}`, { teamId: 'none', channelId: 'none', postId: 'none', text: 'x' }]),

    // Work items, sharing, review tests and other CoC servers.
    ['WorkItemService/CreateWorkItem', { ...work, title: 'W' }, (answer, made) => {made.work = answer.workItem.id;}],
    ['WorkItemService/ListWorkItems', work],
    ['WorkItemService/GetWorkItem', made => ({ ...work, id: made.work })],
    ['WorkItemService/UpdateWorkItem', made => ({ ...work, workItem: { id: made.work, title: 'V' }, updateMask: 'title' })],
    ['ShareService/ListStorageAccounts'],
    ['ShareService/CreateStorageSignIn', { providerId: 'none' }],
    ...['GetStorageSignIn', 'AnswerStorageSignIn', 'DeleteStorageSignIn', 'DeleteStorageAccount'].map((method): Call => [`ShareService/${method}`, { id: 'none' }]),
    ['ShareService/CreateStorageAccount', { providerId: 'none' }],
    ...['ListShares', 'CreateShare', 'UpdateShare', 'RenewShare', 'DeleteShare'].map((method): Call => [`ShareService/${method}`, made => ({ documentId: made.artifact })]),
    ...['ListPastBugs', 'GetReviewTestCases', 'SetReviewTestCases', 'StartReviewTest', 'StartReviewRuleTest', 'GetReviewTest', 'StopReviewTest', 'CreateReviewRulesPullRequest'].map((method): Call => [`ReviewTestingService/${method}`, { ...repo, fixCommitShas: ['HEAD'], reviewers: [{ provider: 'copilot' }] }]),
    ...['Deliver', 'Stream', 'Ack', 'Answer', 'Fetch', 'Put'].map((method): Call => [`PeerService/${method}`]),
    ['EventService/Watch', made => ({ subscriptions: [
        { id: 'chats', chats: { allProjects: true } }, { id: 'project', chats: { projectId: made.project } }, { id: 'chat', chat: { chatId: made.chat, activity: true } }, { id: 'projects', projects: {} },
        { id: 'messages', messages: {} }, { id: 'changes', changes: {} }, { id: 'notifications', notifications: {} }, { id: 'files', files: repo },
    ] })],
];

/** What deletes, after the pages. */
const DELETES: Call[] = [
    ['ChatService/UpdateQueue', { ...repo, clearHistory: true }],
    ['ChatService/DeleteChat', made => ({ id: made.projectChat })],
    ['ProjectService/DeleteProject', made => ({ id: made.project })],
    ['ProjectService/DeleteRepo', { id: REPO }],
    ['ServerService/WipeData'],
    ['ServerService/RestartServer'],
];

/** The methods of the API, `ChatService/ListChats`. */
const METHODS = Object.values(api as Loose).flatMap((of: Loose) => of?.kind === 'service' ? of.methods.map((method: Loose) => ({ name: `${of.name}/${method.name}`, stream: method.methodKind !== 'unary' })) : []);

describe.skipIf(why !== undefined)(`Every method without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    let github: FakeGitHub;
    const asked = () => [...new Set([...front.log().matchAll(/missing without Node: (.*)/g)].map(line => line[1].trim()))].sort();

    async function call(method: string, request: object): Promise<{ status: number; text: string }> {
        if (METHODS.some(of => of.name === method && of.stream)) {
            const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, {
                method: 'POST', headers: { 'content-type': 'application/connect+json', 'connect-protocol-version': '1', 'connect-timeout-ms': '2000' },
                body: (() => { const body = Buffer.from(JSON.stringify(request)); const head = Buffer.alloc(5); head.writeUInt32BE(body.length, 1); return Buffer.concat([head, body]); })(),
            });
            return { status: answer.status, text: await answer.text() };
        }
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify(request), signal: AbortSignal.timeout(60_000) })
            .catch(error => { throw new Error(`${method} got no answer`, { cause: error }); });
        return { status: answer.status, text: await answer.text() };
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-every-')));
        const checkout = path.join(dir, 'repo');
        fs.mkdirSync(path.join(checkout, '.vscode'), { recursive: true });
        fs.writeFileSync(path.join(checkout, '.vscode/mcp.json'), JSON.stringify({ servers: { mine: { type: 'http', url: `${NOWHERE}/mcp` } } }));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout });
        git('init', '-q', '-b', 'main');
        git('config', 'user.name', 'Nobody');
        git('config', 'user.email', 'nobody@example.com');
        git('remote', 'add', 'origin', ORIGIN);
        for (const text of ['a', 'b', 'c']) {
            fs.writeFileSync(path.join(checkout, 'a.txt'), `${text}\n`);
            if (text !== 'c') {git('add', '.'); git('commit', '-qm', text);}
        }
        git('clone', '-q', '--bare', '.', path.join(dir, 'origin.git'));
        git('clone', '-q', path.join(dir, 'origin.git'), path.join(dir, 'other'));
        const [head, base] = execFileSync('git', ['rev-parse', 'HEAD', 'HEAD~1'], { cwd: checkout, encoding: 'utf8' }).trim().split('\n');
        github = await startFakeGitHub([{ number: 1, title: 'First change', head, base, diff: '', createdAt: '2026-03-01T00:00:00Z' }]);
        // The repo of the sandboxes is a folder here.
        fs.mkdirSync(path.join(dir, 'home'));
        fs.writeFileSync(path.join(dir, 'home/.gitconfig'), `[url "${path.join(dir, 'origin.git').replaceAll('\\', '/')}"]\n\tinsteadOf = ${ELSEWHERE}\n[user]\n\tname = Nobody\n\temail = nobody@example.com\n`);
        fs.mkdirSync(path.join(dir, 'data'));
        fs.writeFileSync(path.join(dir, 'data/providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));
        // What Admin says about the build of the dashboard.
        for (const file of ['bundle.css', 'bundle.js']) {
            fs.mkdirSync(path.join(dir, 'server/spa/client/dist'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'server/spa/client/dist', file), '');
        }
        front = await startWithoutNode(dir, REPO, {}, 'mcpOauth:\n  enabled: true\nralph:\n  enabled: true\ndreams:\n  enabled: true\nsandboxes:\n  hostEnabled: true\n  prewarm: false\n  minFreeGb: 0\n  diskWarningMinFreeGb: 1\nfeatures:\n  gitWorktreeExecution: true\n  moveThreads: true\n  reviewTesting: true\n  linkedPullRequests: true\n', {
            // Nothing gets out.
            HTTP_PROXY: NOWHERE, HTTPS_PROXY: NOWHERE, ALL_PROXY: NOWHERE, http_proxy: NOWHERE, https_proxy: NOWHERE, all_proxy: NOWHERE, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
            COC_TEST_GITHUB_API: github.url, COC_TEST_ADO_API: NOWHERE, COC_TEST_SLACK_API: NOWHERE, COC_TEST_TELEGRAM: NOWHERE,
        });
        await call('ProjectService/CreateRepo', { id: REPO, rootPath: checkout, name: 'Every' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        await github?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('has a call for every method', () => {
        const called = new Set([...CALLS, ...DELETES].map(([method]) => method));
        expect(METHODS.map(of => of.name).filter(name => !called.has(name))).toEqual([]);
        expect([...called].filter(name => !METHODS.some(of => of.name === name))).toEqual([]);
    });

    it('shows the Git state of a repo at once after a commit', async () => {
        const dirty = async () => JSON.parse((await call('ProjectService/ListRepos', { ids: [REPO], git: true })).text).repos[0].git.dirty ?? false;
        expect(await dirty()).toBe(true);
        await call('GitService/Run', { ...repo, stage: { paths: ['a.txt'] } });
        await call('GitService/Run', { ...repo, commit: { message: 'c' } });
        await vi.waitFor(async () => expect(await dirty()).toBe(false), { timeout: 15_000, interval: 100 });
        fs.writeFileSync(path.join(dir, 'repo/a.txt'), 'd\n');
    }, 30_000);

    it('answers for a new server, and freezes a waiting chat without an end', async () => {
        const answer = async (method: string, request: object) => {
            const { status, text } = await call(method, request);
            expect(status, `${method}: ${text}`).toBe(200);
            return JSON.parse(text);
        };
        // No turn has run yet.
        await answer('ServerService/ListTurnPerformance', { days: 7, groupBy: ['provider'] });
        await answer('ChatService/UpdateQueue', { ...repo, controls: { paused: true }, updateMask: 'paused' });
        const { chat } = await answer('ChatService/CreateChat', { ...repo, text: 'wait', model: { provider: 'copilot' } });
        const frozen = async (frozen: boolean) => {
            await answer('ChatService/UpdateChat', { chat: { id: chat.id, queue: { frozen } }, updateMask: 'queue.frozen' });
            return (await answer('ChatService/GetChat', { id: chat.id })).chat.queue?.frozen ?? false;
        };
        expect(await frozen(true)).toBe(true);
        expect(await frozen(false)).toBe(false);
        await answer('ChatService/UpdateQueue', { ...repo, clearQueued: true });
        await answer('ChatService/UpdateQueue', { ...repo, controls: { paused: false }, updateMask: 'paused' });
    }, 30_000);

    it('needs Node only for what is on the list', async () => {
        const made: Made = { data: path.join(dir, 'data'), other: path.join(dir, 'other') };
        /** What was asked for first, by what: for whoever reads a failure. */
        const askedBy = new Map<string, string>();
        const note = (by: string) => asked().filter(what => !askedBy.has(what)).forEach(what => askedBy.set(what, by));
        const run = async (calls: Call[]) => {
            for (const [method, request = {}, keep, until] of calls) {
                const body = typeof request === 'function' ? request(made) : request;
                let answer = await call(method, body);
                for (const end = Date.now() + 60_000; until && !until(JSON.parse(answer.text)) && Date.now() < end;) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    answer = await call(method, body);
                }
                note(`${method} ${JSON.stringify(body)}`);
                if (!keep) {continue;}
                expect(answer, method).toMatchObject({ status: 200 });
                keep(JSON.parse(answer.text), made);
            }
        };
        await run(CALLS);
        for (const page of ['/', '/api/health', `/api/raw?path=${encodeURIComponent(path.join(dir, 'other/a.txt'))}`, '/api/admin/export']) {
            await (await fetch(front.url + page)).arrayBuffer();
        }
        for (const [method, params] of [['initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }], ['tools/list', {}]]) {
            const answer = await fetch(`${front.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
            expect(await answer.text()).toContain('"result"');
        }
        const sockets = ['', '/rpc', '/terminal?workspaceId=other', '/language-server?workspaceId=other&editingSessionId=a.txt', '/browser?workspaceId=other&processId=none'].map(name => new WebSocket(`${front.url.replace('http', 'ws')}/ws${name}`, { origin: front.url }));
        await Promise.all(sockets.map(socket => once(socket, 'open')));
        // What an opened page asks for comes after it opened.
        await new Promise(resolve => setTimeout(resolve, 500));
        sockets.forEach(socket => socket.terminate());
        note('a page');
        await run(DELETES);
        note('the end');
        expect(asked(), JSON.stringify([...askedBy].filter(([what]) => !STILL_NODES.includes(what)), null, 1)).toEqual(STILL_NODES);
    }, 600_000);
});
