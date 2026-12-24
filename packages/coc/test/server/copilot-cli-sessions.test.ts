import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { createCopilotCliSessionOps } from '../../src/server/copilot-cli-sessions';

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
        const ops = createCopilotCliSessionOps({ store, sessionStateDir: stateDir });
        const [first, concurrent] = await Promise.all([ops.import('ws1', 'cli1'), ops.import('ws1', 'cli1')]);
        expect(first.created).toBe(true);
        expect(concurrent).toEqual(first);
        const saved = store.processes.get(first.chatId)!;
        expect(saved.title).toBe('Build fix');
        expect(saved.workingDirectory).toBe(repoRoot);
        expect(await ops.import('ws1', 'cli1')).toEqual({ chatId: first.chatId, created: false });
        expect(markManySeen).toHaveBeenCalledTimes(1);
        expect(markManySeen).toHaveBeenCalledWith([{ processId: first.chatId, seenAt: new Date('2026-12-01T10:00:01.000Z').toISOString() }]);
        expect((await ops.list('ws1')).sessions).toEqual([]);
    });

    it('rejects unsafe ids and sessions without history', async () => {
        const ops = createCopilotCliSessionOps({ store: storeWithRepo(), sessionStateDir: stateDir });
        await expect(ops.import('ws1', '../x')).rejects.toMatchObject({ code: 3 });
        await expect(ops.import('ws1', 'missing')).rejects.toMatchObject({ code: 5 });
    });
});

describe('imported chat', () => {
    it('holds the turns of the session\'s events.jsonl', async () => {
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
