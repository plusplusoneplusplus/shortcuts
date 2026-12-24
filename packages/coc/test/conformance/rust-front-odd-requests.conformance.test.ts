/**
 * Requests no CoC client sends: ids, page tokens, kinds and operations that a
 * service refuses, or reads in a way of its own. coc-server must answer them
 * itself, with Node's words.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import type { DescService } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AutomationService, ChatService, CommentService, ExtensionService, FileService, GitService, ProjectService, PullRequestService, WorkItemService } from '@plusplusoneplusplus/coc-api';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const id = (...parts: unknown[]) => Buffer.from(JSON.stringify(parts)).toString('base64url');
const REPO = 'odd';
const CRON = { triggers: [{ cron: { expression: '0 3 * * *' } }], action: { prompt: 'Look' } };
const replace = (query: string) => ({ root: { kind: 'ROOT_KIND_REPO', id: REPO }, query, replacement: 'x', regex: true, files: [{ path: 'a.txt', targets: [{ line: 1, text: 'one' }] }] });

/** Per service: its method and the requests it gets. */
const ODD: Record<string, { service: DescService; calls: [method: string, ...requests: object[]][] }> = {
    automations: {
        service: AutomationService,
        calls: [
            ['getAutomation', {}, ...['x', 'e30', id(), id(REPO), id('', 's'), id(REPO, ''), id(REPO, 1), id(REPO, 's'), id(REPO, 's', 'more'), id('../x', 's'), id(REPO, 'loop:x'), id(REPO, 'ralph:x'), id(REPO, 'repo:x')].map(id => ({ id }))],
            ['deleteAutomation', { id: 'x' }, { id: id('../x', 's') }],
            ['runAutomation', { id: 'x' }],
            ['listAutomationRuns', { id: 'x' }, { id: id(REPO, 's', 'more') }],
            ['updateAutomation', { automation: { id: 'x' }, updateMask: 'name' }],
            ['createAutomation',
                {}, { repoId: REPO }, { repoId: REPO, validateOnly: true },
                { repoId: REPO, automation: { name: 'Checked', ...CRON }, validateOnly: true },
                { repoId: REPO, automation: { name: 'Checked', ...CRON, id: 'kept', running: true }, validateOnly: true },
                { repoId: REPO, automation: { ...CRON }, validateOnly: true },
                { repoId: REPO, automation: { name: 'Bad', ...CRON, triggers: [{ cron: { expression: 'soon' } }] }, validateOnly: true },
                { repoId: 'none', automation: { name: 'Checked', ...CRON }, validateOnly: true },
                { repoId: REPO, automation: { name: 'x', ...CRON }, chatId: 'c', validateOnly: true },
                { repoId: REPO, automation: { name: 'x', ...CRON }, runOnce: true, validateOnly: true },
                { repoId: REPO, automation: { name: 'x', ...CRON }, refinePrompt: true }],
        ],
    },
    chats: {
        service: ChatService,
        calls: [
            ['listMessages', { chatId: 'none', pageToken: 'x' }],
            ['listChats', { pageToken: 'x' }, { pageToken: '-1' }, { repoId: REPO, pageToken: 'x' }, { projectId: 'none', pageToken: '1.5' }],
            ['updateChat', { chat: { id: 'none' }, updateMask: '' }, { chat: { title: 'x' }, updateMask: 'title' }, { updateMask: '' }],
        ],
    },
    comments: {
        service: CommentService,
        calls: [
            ['listComments',
                {}, { target: {} }, { target: { repoId: REPO } }, { target: { repoId: REPO, kind: 'odd' } }, { target: { repoId: '../x', kind: 'odd' } }, { target: { repoId: '../x', kind: 'file', key: 'a' } }],
            ['resolveComments', {}, { target: { repoId: REPO, kind: 'odd' } }],
            ['deleteComment', ...['', 'x', 'e30', id(), id(REPO, 'file', 'k', {}), id(REPO, 'file', 'k', {}, ''), id('', 'file', 'k', {}, 'c'), id(REPO, 'odd', 'k', {}, 'c'), id(REPO, 'file', 1, {}, 'c'), id(REPO, 'file', 'k', null, 'c'), id('../x', 'file', 'k', {}, 'c'), id(REPO, 'file', 'k', {}, 'c', ''), id(REPO, 'file', 'k', {}, 'c', 'r', 'more')].map(id => ({ id }))],
        ],
    },
    extensions: {
        service: ExtensionService,
        calls: [
            ['listExtensions',
                ...['PROVIDER', 'MCP_SERVER', 'PROMPT', 'LLM_TOOL', 'CANVAS_EXTENSION'].map(kind => ({ kinds: ['EXTENSION_KIND_PLUGIN', `EXTENSION_KIND_${kind}`] })),
                { kinds: ['EXTENSION_KIND_LLM_TOOL', 'EXTENSION_KIND_PROMPT', 'EXTENSION_KIND_MCP_SERVER'] }, { kinds: ['EXTENSION_KIND_UNSPECIFIED'] }, { kinds: [99] }],
            ['getExtension', ...['', 'x', 'odd:x', 'plugin:', 'tool:x', 'mcp:x', 'skill:', 'prompt:x', 'provider:x'].map(id => ({ id }))],
            ['installExtension',
                {}, { source: 'x' }, { source: ' ', kind: 'EXTENSION_KIND_SKILL' }, { kind: 'EXTENSION_KIND_LLM_TOOL' }, { kind: 'EXTENSION_KIND_MCP_SERVER', source: 'x' }, { kind: 'EXTENSION_KIND_PROMPT', source: 'x' }, { kind: 'EXTENSION_KIND_PROVIDER', source: 'x' }, { kind: 99, source: 'x' }],
            ['deleteExtension', ...['', 'x', 'odd:x', 'plugin:', 'tool:x', 'tool:', 'provider:x'].map(id => ({ id }))],
            ['updateExtension',
                {}, { extension: { id: 'x' }, updateMask: 'enabled' }, { extension: { id: 'odd:x' }, updateMask: 'enabled' }, { extension: {}, updateMask: 'enabled' },
                { extension: { kind: 'EXTENSION_KIND_LLM_TOOL' }, updateMask: 'enabled' }, { extension: { id: 'tool:none', kind: 'EXTENSION_KIND_LLM_TOOL' }, updateMask: 'enabled' }],
        ],
    },
    files: {
        service: FileService,
        calls: [
            ['replaceText', ...['', 'x'].map(replace)],
            ['listFiles', {}, { root: { kind: 'ROOT_KIND_REPO', id: 'none' } }, { root: { kind: 'ROOT_KIND_REPO', id: REPO }, path: '../..' }],
        ],
    },
    git: {
        service: GitService,
        calls: [
            ['getStatus', {}, { repoId: 'none' }, { repoId: REPO, skipBranch: true, skipChanges: true }],
            ['listCommits', { repoId: REPO, pageToken: 'x' }, { repoId: 'none' }],
            ['listBranches', { repoId: REPO, pageToken: 'x' }],
            ['compare', { repoId: 'none' }],
            ['diff', { repoId: 'none', stage: 'CHANGE_STAGE_STAGED' }],
            ['run',
                {}, { repoId: REPO }, { repoId: 'none' }, { repoId: 'none', fetch: {} },
                ...['init', 'deinit', 'sync', 'resetFromOrigin', 'restoreFile'].map(op => ({ repoId: REPO, [op]: {} })),
                { notes: true, repoId: REPO }, ...['fetch', 'discardAll', 'pullAll', 'applyPatch', 'stash', 'cherryPick'].map(op => ({ notes: true, repoId: REPO, [op]: {} }))],
        ],
    },
    'pull requests': { service: PullRequestService, calls: [['listPullRequests', { repoId: REPO, pageToken: 'x' }, { repoId: 'none' }]] },
    'work items': { service: WorkItemService, calls: [['listWorkItems', { repoId: REPO, pageToken: 'x' }, { repoId: 'none' }]] },
};

describe.skipIf(why !== undefined)(`Rust front odd requests${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let root: string;

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-odd-')));
        fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
        front = await startRustFront('127.0.0.1', Object.fromEntries([
            ...['AUTOMATION', 'CHAT', 'COMMENT', 'EXTENSION', 'FILE', 'GIT', 'PULL_REQUEST', 'WORK_ITEM'].map(name => `COC_SERVICE_OWNER_${name}_SERVICE`),
            ...['SQLITE', 'SETTINGS', 'SCHEDULES', 'SCHEDULE_RUNS', 'COMMENTS', 'QUEUE', 'AGENT_CATALOG', 'NOTES_SYNC'].map(name => `COC_STORE_OWNER_${name}`),
        ].map(name => [name, 'server'])));
        const projects = createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
        await projects.createRepo({ id: REPO, rootPath: root, name: 'Odd' });
    }, 90_000);
    afterAll(async () => {
        await front?.close();
        if (root) {fs.rmSync(root, { recursive: true, force: true });}
    });

    const each = Object.entries(ODD).flatMap(([name, { service, calls }]) => calls.map(([method, ...requests]) => ({ name, service, method, requests })));
    it.each(each)('answers the same: $name, $method', async ({ service, method, requests }) => {
        expect(service.method[method], method).toBeDefined();
        const wrong: string[] = [];
        for (const request of requests) {
            await sameServiceAnswer(front.url, service, method, request).catch(error => wrong.push(`${error.message} ${JSON.stringify([error.actual, error.expected])}`));
        }
        expect(wrong).toEqual([]);
    }, 60_000);

    // Each regex engine has its own words for what is wrong.
    it.each(['(', '[z-a]'])('refuses the regex %s', async query => {
        const answers = await Promise.all([false, true].map(node => oneServiceAnswer(front.url, FileService, 'replaceText', replace(query), node)));
        expect(answers.map(({ byFront }) => byFront)).toEqual([true, false]);
        for (const { status, body } of answers) {
            expect({ status, body }).toEqual({ status: 400, body: { code: 'invalid_argument', message: expect.stringMatching(/^Invalid regular expression: ./) } });
        }
    });
});
