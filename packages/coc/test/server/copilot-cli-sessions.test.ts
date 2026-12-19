import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { createCopilotCliSessionOps, defaultCopilotSessionStateDir, isFolderWithin } from '../../src/server/copilot-cli-sessions';
import { CopilotCliSessionIndex } from '../../src/server/copilot-cli-sessions/session-list';
import { buildImportedCopilotChatProcess, type CliConversationTurn } from '../../src/server/copilot-cli-sessions/session-import';

let tmp: string;
let stateDir: string;
let repoRoot: string;

interface SessionFixture {
    id: string;
    cwd?: string;
    clientName?: string | null;
    summary?: string;
    userMessage?: string | null;
    mtime?: Date;
}

function writeSession(fixture: SessionFixture): void {
    const dir = path.join(stateDir, fixture.id);
    fs.mkdirSync(dir, { recursive: true });
    const yamlLines = [`id: ${fixture.id}`, `cwd: ${fixture.cwd ?? repoRoot}`, 'branch: main'];
    if (fixture.clientName !== null) {yamlLines.push(`client_name: ${fixture.clientName ?? 'github/cli'}`);}
    if (fixture.summary) {yamlLines.push(`summary: ${fixture.summary}`);}
    yamlLines.push('created_at: 2026-12-01T10:00:00.000Z');
    fs.writeFileSync(path.join(dir, 'workspace.yaml'), yamlLines.join('\n') + '\n');
    const events = [
        { type: 'session.start', data: { sessionId: fixture.id, context: { cwd: fixture.cwd ?? repoRoot } }, timestamp: '2026-12-01T10:00:00.000Z' },
        ...(fixture.userMessage === null ? [] : [{ type: 'user.message', data: { content: fixture.userMessage ?? `hello from ${fixture.id}` }, timestamp: '2026-12-01T10:00:01.000Z' }]),
    ];
    const eventsPath = path.join(dir, 'events.jsonl');
    fs.writeFileSync(eventsPath, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    if (fixture.mtime) {fs.utimesSync(eventsPath, fixture.mtime, fixture.mtime);}
}

function storeWithRepo(processes: AIProcess[] = []): MockProcessStore {
    const store = createMockProcessStore({ initialProcesses: processes });
    (store.getWorkspaces as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'ws1', name: 'repo', rootPath: repoRoot }]);
    return store;
}

const conversation: CliConversationTurn[] = [
    { role: 'user', content: 'Fix the build', timestamp: '2026-12-01T10:00:01.000Z', timeline: [] },
    {
        role: 'assistant', content: 'Done.', timestamp: '2026-12-01T10:00:05.000Z', model: 'gpt-5', thinking: 'look at tsc',
        toolCalls: [{ id: 't1', toolName: 'bash', args: { command: 'npm run build' }, result: 'ok', status: 'completed', startTime: '2026-12-01T10:00:02.000Z' }],
        timeline: [{ type: 'content', timestamp: '2026-12-01T10:00:05.000Z', content: 'Done.' }],
    },
];

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-cli-sessions-'));
    stateDir = path.join(tmp, 'session-state');
    repoRoot = path.join(tmp, 'repo');
    fs.mkdirSync(stateDir);
    fs.mkdirSync(repoRoot);
});

afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('CopilotCliSessionIndex', () => {
    it('lists CLI sessions newest first with summary or first message as title', async () => {
        writeSession({ id: 'old', mtime: new Date('2026-12-01T00:00:00Z'), userMessage: 'first   prompt\nsecond line' });
        writeSession({ id: 'new', mtime: new Date('2026-12-02T00:00:00Z'), summary: 'Named session' });
        const sessions = await new CopilotCliSessionIndex(stateDir).list();
        expect(sessions.map(s => s.id)).toEqual(['new', 'old']);
        expect(sessions[0].title).toBe('Named session');
        expect(sessions[1].title).toBe('first prompt second line');
        expect(sessions[1].folder).toBe(repoRoot);
        expect(sessions[1].branch).toBe('main');
        expect(sessions[1].createdAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    });

    it('lists only CLI-started sessions with a user message', async () => {
        writeSession({ id: 'cli' });
        writeSession({ id: 'autopilot', clientName: 'github/autopilot' });
        writeSession({ id: 'sdk', clientName: 'sdk' });
        writeSession({ id: 'vscode', clientName: null });
        writeSession({ id: 'empty', userMessage: null });
        fs.mkdirSync(path.join(stateDir, 'no-files'));
        fs.mkdirSync(path.join(stateDir, 'no-events'));
        fs.writeFileSync(path.join(stateDir, 'no-events', 'workspace.yaml'), 'client_name: github/cli\n');
        const ids = (await new CopilotCliSessionIndex(stateDir).list()).map(s => s.id).sort();
        expect(ids).toEqual(['autopilot', 'cli']);
    });

    it('never re-reads a session classified as not the CLI', async () => {
        writeSession({ id: 'sdk', clientName: 'sdk' });
        const index = new CopilotCliSessionIndex(stateDir);
        expect(await index.list()).toEqual([]);
        writeSession({ id: 'sdk', clientName: 'github/cli', mtime: new Date(Date.now() + 10_000) });
        expect(await index.list()).toEqual([]);
        expect((await new CopilotCliSessionIndex(stateDir).list()).map(s => s.id)).toEqual(['sdk']);
    });

    it('picks up a session once its workspace.yaml and first message are written', async () => {
        const dir = path.join(stateDir, 'fresh');
        fs.mkdirSync(dir);
        const index = new CopilotCliSessionIndex(stateDir);
        expect(await index.list()).toEqual([]);
        writeSession({ id: 'fresh', userMessage: null });
        expect(await index.list()).toEqual([]);
        writeSession({ id: 'fresh', userMessage: 'now it has one', mtime: new Date(Date.now() + 10_000) });
        expect((await index.list()).map(s => s.title)).toEqual(['now it has one']);
    });

    it('uses the CLI session name before the first message', async () => {
        writeSession({ id: 'named' });
        fs.appendFileSync(path.join(stateDir, 'named', 'workspace.yaml'), 'name: Named by the CLI\n');
        expect((await new CopilotCliSessionIndex(stateDir).list())[0].title).toBe('Named by the CLI');
    });

    it('re-reads a session only when its files change', async () => {
        writeSession({ id: 's1', summary: 'Before', mtime: new Date('2026-12-01T00:00:00Z') });
        const yamlPath = path.join(stateDir, 's1', 'workspace.yaml');
        const fixed = new Date('2026-12-01T00:00:00Z');
        fs.utimesSync(yamlPath, fixed, fixed);
        const index = new CopilotCliSessionIndex(stateDir);
        expect((await index.list())[0].title).toBe('Before');
        fs.writeFileSync(yamlPath, fs.readFileSync(yamlPath, 'utf8').replace('Before', 'Afterx'));
        fs.utimesSync(yamlPath, fixed, fixed);
        expect((await index.list())[0].title).toBe('Before');
        fs.utimesSync(yamlPath, new Date(), new Date(Date.now() + 5000));
        expect((await index.list())[0].title).toBe('Afterx');
        fs.rmSync(path.join(stateDir, 's1'), { recursive: true });
        expect(await index.list()).toEqual([]);
    });

    it('treats a missing session-state folder as no sessions', async () => {
        expect(await new CopilotCliSessionIndex(path.join(tmp, 'missing')).list()).toEqual([]);
    });
});

describe('folder helpers', () => {
    it('matches the repo folder and folders inside it only', () => {
        expect(isFolderWithin(path.join(repoRoot, 'pkg'), repoRoot)).toBe(true);
        expect(isFolderWithin(repoRoot + path.sep, repoRoot)).toBe(true);
        expect(isFolderWithin(`${repoRoot}-other`, repoRoot)).toBe(false);
        expect(isFolderWithin('', repoRoot)).toBe(false);
    });

    it('honours COPILOT_HOME', () => {
        expect(defaultCopilotSessionStateDir({}, '/home/u')).toBe(path.join('/home/u', '.copilot', 'session-state'));
        expect(defaultCopilotSessionStateDir({ COPILOT_HOME: 'cp' }, '/home/u')).toBe(path.resolve('/home/u', 'cp', 'session-state'));
    });
});

describe('buildImportedCopilotChatProcess', () => {
    it('builds an idle Copilot chat bound to the CLI session', () => {
        const now = new Date('2026-12-19T00:00:00Z');
        const proc = buildImportedCopilotChatProcess({ workspaceId: 'ws1', workingDirectory: repoRoot, sessionId: 'abc', title: 'Fix it', conversation, now });
        expect(proc.type).toBe('chat');
        expect(proc.status).toBe('completed');
        expect(proc.title).toBe('Fix it');
        expect(proc.sdkSessionId).toBe('abc');
        expect(proc.activeProviderSession).toMatchObject({ provider: 'copilot', sessionId: 'abc' });
        expect(proc.metadata).toMatchObject({ workspaceId: 'ws1', provider: 'copilot', model: 'gpt-5', importedFrom: { nativeSessionId: 'abc' } });
        const [user, assistant] = proc.conversationTurns!;
        expect(user).toMatchObject({ role: 'user', content: 'Fix the build', turnIndex: 0 });
        expect(assistant.content).toContain('**Reasoning**');
        expect(assistant.content.endsWith('Done.')).toBe(true);
        expect(assistant.toolCalls?.[0]).toMatchObject({ id: 't1', name: 'bash', args: { command: 'npm run build' }, result: 'ok' });
        expect(assistant.timeline[0].content).toContain('look at tsc');
        expect(proc.startTime).toEqual(new Date('2026-12-01T10:00:01.000Z'));
    });
});

describe('createCopilotCliSessionOps', () => {
    it('lists sessions in the repo folder, hiding ones already imported or run by CoC', async () => {
        writeSession({ id: 'here', cwd: path.join(repoRoot, 'src') });
        writeSession({ id: 'elsewhere', cwd: path.join(tmp, 'other') });
        writeSession({ id: 'imported' });
        writeSession({ id: 'coc-run' });
        const store = storeWithRepo([
            { id: 'p1', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '', metadata: { workspaceId: 'ws1', importedFrom: { nativeSessionId: 'imported' } } } as AIProcess,
            { id: 'p2', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '', sdkSessionId: 'coc-run', metadata: { workspaceId: 'ws1' } } as AIProcess,
            { id: 'p3', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '', sdkSessionId: 'here', metadata: { workspaceId: 'other-ws' } } as AIProcess,
        ]);
        const ops = createCopilotCliSessionOps({ store, sessionStateDir: stateDir });
        expect((await ops.list('ws1', { repoFolderOnly: true })).sessions.map(s => s.id)).toEqual(['here']);
        const all = await ops.list('ws1');
        expect(all.sessions.map(s => s.id).sort()).toEqual(['elsewhere', 'here']);
        expect(all.total).toBe(2);
        expect((await ops.list('ws1', { query: 'OTHER' })).sessions.map(s => s.id)).toEqual(['elsewhere']);
        expect((await ops.list('ws1', { limit: 1, offset: 1 })).sessions).toHaveLength(1);
        await expect(ops.list('nope')).rejects.toMatchObject({ code: 5 });
    });

    // macOS: a repo under /tmp is /private/tmp in the CLI's workspace.yaml.
    it.skipIf(process.platform === 'win32')('matches a repo reached through a symlink against the real folder', async () => {
        writeSession({ id: 'here', cwd: path.join(fs.realpathSync(repoRoot), 'src') });
        const link = path.join(tmp, 'repo-link');
        fs.symlinkSync(repoRoot, link, 'dir');
        const store = storeWithRepo();
        (store.getWorkspaces as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'ws1', name: 'repo', rootPath: link }]);
        const ops = createCopilotCliSessionOps({ store, sessionStateDir: stateDir });
        expect((await ops.list('ws1', { repoFolderOnly: true })).sessions.map(s => s.id)).toEqual(['here']);
    });

    it('imports a session once per repo and returns the same chat afterwards', async () => {
        writeSession({ id: 'cli1', summary: 'Build fix' });
        const store = storeWithRepo();
        const markManySeen = vi.fn();
        Object.assign(store, { markManySeen });
        const readHistory = vi.fn(async () => conversation);
        const ops = createCopilotCliSessionOps({ store, sessionStateDir: stateDir, readHistory });
        const [first, concurrent] = await Promise.all([ops.import('ws1', 'cli1'), ops.import('ws1', 'cli1')]);
        expect(first.created).toBe(true);
        expect(concurrent).toEqual(first);
        expect(readHistory).toHaveBeenCalledWith(stateDir, 'cli1');
        const saved = store.processes.get(first.chatId)!;
        expect(saved.title).toBe('Build fix');
        expect(saved.workingDirectory).toBe(repoRoot);
        expect(await ops.import('ws1', 'cli1')).toEqual({ chatId: first.chatId, created: false });
        expect(markManySeen).toHaveBeenCalledTimes(1);
        expect(markManySeen).toHaveBeenCalledWith([{ processId: first.chatId, seenAt: new Date('2026-12-01T10:00:05.000Z').toISOString() }]);
        expect((await ops.list('ws1')).sessions).toEqual([]);
    });

    it('rejects unsafe ids and sessions without history', async () => {
        const ops = createCopilotCliSessionOps({ store: storeWithRepo(), sessionStateDir: stateDir, readHistory: async () => null });
        await expect(ops.import('ws1', '../x')).rejects.toMatchObject({ code: 3 });
        await expect(ops.import('ws1', 'missing')).rejects.toMatchObject({ code: 5 });
    });
});

describe('import with the native transcript reader', () => {
    it('reads a real events.jsonl shape into chat turns', async () => {
        writeSession({ id: 'real', userMessage: 'List the files' });
        const events = [
            { type: 'assistant.message', data: { turnId: 'a1', content: 'Listing now.', model: 'gpt-5' }, timestamp: '2026-12-01T10:00:02.000Z' },
            { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'bash', arguments: { command: 'ls' } }, timestamp: '2026-12-01T10:00:03.000Z' },
            { type: 'tool.execution_complete', data: { toolCallId: 'c1', success: true, result: { content: 'README.md' } }, timestamp: '2026-12-01T10:00:04.000Z' },
            { type: 'assistant.message', data: { turnId: 'a1', content: 'There is one file.' }, timestamp: '2026-12-01T10:00:05.000Z' },
        ];
        fs.appendFileSync(path.join(stateDir, 'real', 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
        const store = storeWithRepo();
        const { chatId } = await createCopilotCliSessionOps({ store, sessionStateDir: stateDir }).import('ws1', 'real');
        const turns = store.processes.get(chatId)!.conversationTurns!;
        expect(turns.map(t => t.role)).toEqual(['user', 'assistant']);
        expect(turns[0].content).toBe('List the files');
        expect(turns[1].content).toContain('There is one file.');
        expect(turns[1].toolCalls?.[0]).toMatchObject({ name: 'bash', args: { command: 'ls' }, result: 'README.md', status: 'completed' });
        expect(store.processes.get(chatId)!.metadata?.model).toBe('gpt-5');
    });
});
