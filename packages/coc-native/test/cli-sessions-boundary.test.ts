import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CopilotCliSessions, defaultCopilotSessionStateDir, isSafeCopilotSessionId, isSessionFolderWithin } from '../src/cli-sessions';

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

const all = async (index: CopilotCliSessions) => (await index.list({ root: repoRoot, hidden: [] })).sessions;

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

describe('CopilotCliSessions', () => {
    it('lists CLI sessions newest first with summary or first message as title', async () => {
        writeSession({ id: 'old', mtime: new Date('2026-12-01T00:00:00Z'), userMessage: 'first   prompt\nsecond line' });
        writeSession({ id: 'new', mtime: new Date('2026-12-02T00:00:00Z'), summary: 'Named session' });
        const sessions = await all(new CopilotCliSessions(stateDir));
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
        const ids = (await all(new CopilotCliSessions(stateDir))).map(s => s.id).sort();
        expect(ids).toEqual(['autopilot', 'cli']);
    });

    it('never re-reads a session classified as not the CLI', async () => {
        writeSession({ id: 'sdk', clientName: 'sdk' });
        const index = new CopilotCliSessions(stateDir);
        expect(await all(index)).toEqual([]);
        writeSession({ id: 'sdk', clientName: 'github/cli', mtime: new Date(Date.now() + 10_000) });
        expect(await all(index)).toEqual([]);
        expect((await all(new CopilotCliSessions(stateDir))).map(s => s.id)).toEqual(['sdk']);
    });

    it('picks up a session once its workspace.yaml and first message are written', async () => {
        const dir = path.join(stateDir, 'fresh');
        fs.mkdirSync(dir);
        const index = new CopilotCliSessions(stateDir);
        expect(await all(index)).toEqual([]);
        writeSession({ id: 'fresh', userMessage: null });
        expect(await all(index)).toEqual([]);
        writeSession({ id: 'fresh', userMessage: 'now it has one', mtime: new Date(Date.now() + 10_000) });
        expect((await all(index)).map(s => s.title)).toEqual(['now it has one']);
    });

    it('uses the CLI session name before the first message', async () => {
        writeSession({ id: 'named' });
        fs.appendFileSync(path.join(stateDir, 'named', 'workspace.yaml'), 'name: Named by the CLI\n');
        expect((await all(new CopilotCliSessions(stateDir)))[0].title).toBe('Named by the CLI');
    });

    it('re-reads a session only when its files change', async () => {
        writeSession({ id: 's1', summary: 'Before', mtime: new Date('2026-12-01T00:00:00Z') });
        const yamlPath = path.join(stateDir, 's1', 'workspace.yaml');
        const fixed = new Date('2026-12-01T00:00:00Z');
        fs.utimesSync(yamlPath, fixed, fixed);
        const index = new CopilotCliSessions(stateDir);
        expect((await all(index))[0].title).toBe('Before');
        fs.writeFileSync(yamlPath, fs.readFileSync(yamlPath, 'utf8').replace('Before', 'Afterx'));
        fs.utimesSync(yamlPath, fixed, fixed);
        expect((await all(index))[0].title).toBe('Before');
        fs.utimesSync(yamlPath, new Date(), new Date(Date.now() + 5000));
        expect((await all(index))[0].title).toBe('Afterx');
        fs.rmSync(path.join(stateDir, 's1'), { recursive: true });
        expect(await all(index)).toEqual([]);
    });

    it('treats a missing session-state folder as no sessions', async () => {
        expect(await all(new CopilotCliSessions(path.join(tmp, 'missing')))).toEqual([]);
    });
});

describe('folder helpers', () => {
    it('matches the repo folder and folders inside it only', () => {
        expect(isSessionFolderWithin(path.join(repoRoot, 'pkg'), repoRoot)).toBe(true);
        expect(isSessionFolderWithin(repoRoot + path.sep, repoRoot)).toBe(true);
        expect(isSessionFolderWithin(`${repoRoot}-other`, repoRoot)).toBe(false);
        expect(isSessionFolderWithin('', repoRoot)).toBe(false);
    });

    it('honours COPILOT_HOME', () => {
        expect(defaultCopilotSessionStateDir({}, '/home/u')).toBe(path.join('/home/u', '.copilot', 'session-state'));
        expect(defaultCopilotSessionStateDir({ COPILOT_HOME: 'cp' }, '/home/u')).toBe(path.resolve('/home/u', 'cp', 'session-state'));
    });

    it('takes one safe path segment as a session id', () => {
        expect(['abc-1', '../x', 'a/b', ''].map(isSafeCopilotSessionId)).toEqual([true, false, false, false]);
    });
});

describe('importChat', () => {
    const chat = () => ({ id: 'p1', workspaceId: 'ws1', workingDirectory: repoRoot, nowMs: Date.parse('2026-12-19T00:00:00Z') });

    it('builds an idle Copilot chat bound to the CLI session', async () => {
        writeSession({ id: 'abc', summary: 'Fix it', userMessage: 'Fix the build' });
        const events = [
            { type: 'assistant.message', data: { turnId: 'a1', content: 'Done.', reasoningText: 'look at tsc', model: 'gpt-5' }, timestamp: '2026-12-01T10:00:02.000Z' },
            { type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'bash', arguments: { command: 'npm run build' } }, timestamp: '2026-12-01T10:00:03.000Z' },
            { type: 'tool.execution_complete', data: { toolCallId: 't1', success: true, result: { content: 'ok' } }, timestamp: '2026-12-01T10:00:04.000Z' },
        ];
        fs.appendFileSync(path.join(stateDir, 'abc', 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const proc = (await new CopilotCliSessions(stateDir).importChat<any>('abc', chat()))!;
        expect(proc).toMatchObject({ id: 'p1', type: 'chat', status: 'completed', title: 'Fix it', sdkSessionId: 'abc' });
        expect(proc.activeProviderSession).toMatchObject({ provider: 'copilot', sessionId: 'abc' });
        expect(proc.metadata).toMatchObject({ workspaceId: 'ws1', provider: 'copilot', model: 'gpt-5', importedFrom: { nativeSessionId: 'abc' } });
        expect(proc.startTime).toEqual(new Date('2026-12-01T10:00:01.000Z'));
        const [user, assistant] = proc.conversationTurns;
        expect(user).toMatchObject({ role: 'user', content: 'Fix the build', turnIndex: 0 });
        expect(user.timestamp).toBeInstanceOf(Date);
        expect(assistant.content).toContain('**Reasoning**');
        expect(assistant.content.endsWith('Done.')).toBe(true);
        expect(assistant.toolCalls[0]).toMatchObject({ id: 't1', name: 'bash', args: { command: 'npm run build' }, result: 'ok' });
        expect(assistant.timeline[0].content).toContain('look at tsc');
    });

    it('is undefined for a session without history', async () => {
        expect(await new CopilotCliSessions(stateDir).importChat('missing', chat())).toBeUndefined();
    });
});
