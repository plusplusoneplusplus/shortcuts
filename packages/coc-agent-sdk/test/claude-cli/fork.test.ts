import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClaudeForkStore } from '../../src/claude-cli/fork';

const SRC = '11111111-1111-4111-8111-111111111111';
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let root: string;
let store: ClaudeForkStore;
let projectDir: string;

function writeTranscript(sessionId: string, entries: object[]): string {
    const file = path.join(projectDir, `${sessionId}.jsonl`);
    fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    return file;
}

/** u1 → (attachment) → a1 → u2 → a2, with plumbing lines without uuids. */
const linear = () => [
    { type: 'queue-operation' },
    { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'first' } },
    { type: 'attachment', uuid: 'att1', parentUuid: 'u1' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'att1' },
    { type: 'last-prompt' },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { content: 'second' } },
    { type: 'attachment', uuid: 'att2', parentUuid: 'u2' },
    { type: 'assistant', uuid: 'a2', parentUuid: 'att2' },
    { type: 'cost-state' },
];

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-fork-'));
    projectDir = path.join(root, 'claude', 'projects', '-work-repo');
    fs.mkdirSync(projectDir, { recursive: true });
    store = new ClaudeForkStore({ cocHome: path.join(root, 'coc'), claudeConfigDir: path.join(root, 'claude') });
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('ClaudeForkStore', () => {
    it('finds a transcript in any project folder and rejects ids that are not UUIDs', async () => {
        const file = writeTranscript(SRC, linear());
        expect(await store.transcriptPath(SRC)).toBe(file);
        expect(await store.transcriptPath(u(9))).toBeUndefined();
        expect(await store.transcriptPath('../../etc/passwd')).toBeUndefined();
    });

    it('resumes a session without a pending fork plainly', async () => {
        writeTranscript(SRC, linear());
        expect(await store.resumeOptions(SRC)).toEqual({ resume: SRC });
    });

    it('plans a rewind at the message before the anchor, skipping attachments', async () => {
        writeTranscript(SRC, linear());
        const plan = await store.planRewind(SRC, 'u2');
        expect(plan.fork).toMatchObject({ sourceSessionId: SRC, resumeSessionAt: 'a1' });
        expect(plan.eventsRemoved).toBe(2);
    });

    it('records the rewind as a pending fork that the next run writes with the CLI fork flags', async () => {
        writeTranscript(SRC, linear());
        const id = await store.record((await store.planRewind(SRC, 'u2')).fork);
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect(await store.resumeOptions(id)).toEqual({ resume: SRC, forkSession: true, resumeSessionAt: 'a1', sessionId: id });
        const record = path.join(root, 'coc', 'claude', 'forks', `${id}.json`);
        expect(fs.existsSync(record)).toBe(true);
        if (process.platform !== 'win32') expect(fs.statSync(record).mode & 0o777).toBe(0o600);
    });

    it('drops the record once the CLI has written the forked transcript', async () => {
        writeTranscript(SRC, linear());
        const id = await store.record((await store.planRewind(SRC, 'u2')).fork);
        writeTranscript(id, linear().slice(0, 4));
        expect(await store.resumeOptions(id)).toEqual({ resume: id });
        expect(fs.existsSync(path.join(root, 'coc', 'claude', 'forks', `${id}.json`))).toBe(false);
    });

    it('rewinds a fork that was never run against its source, cut at the earlier fork point', async () => {
        writeTranscript(SRC, [
            ...linear(),
            { type: 'user', uuid: 'u3', parentUuid: 'a2' },
            { type: 'assistant', uuid: 'a3', parentUuid: 'u3' },
        ]);
        const first = await store.record((await store.planRewind(SRC, 'u3')).fork);
        // u3 is gone from the fork's history, so it can't be an anchor any more
        await expect(store.planRewind(first, 'u3')).rejects.toThrow(/no transcript entry 'u3'/);
        const plan = await store.planRewind(first, 'u2');
        expect(plan.fork).toMatchObject({ sourceSessionId: SRC, resumeSessionAt: 'a1' });
        expect(plan.eventsRemoved).toBe(2);
    });

    it('rejects the first message, an unknown anchor, and a session with no transcript', async () => {
        writeTranscript(SRC, linear());
        await expect(store.planRewind(SRC, 'u1')).rejects.toThrow(/first transcript entry/);
        await expect(store.planRewind(SRC, 'nope')).rejects.toThrow(/no transcript entry 'nope'/);
        await expect(store.planRewind(u(5), 'u2')).rejects.toThrow(/has no transcript on this machine/);
        await expect(store.planRewind('not-a-uuid', 'u2')).rejects.toThrow(/Invalid Claude session id/);
        expect(fs.existsSync(path.join(root, 'coc', 'claude', 'forks'))).toBe(false);
    });

    it('follows the current branch: an anchor only on an abandoned branch is refused', async () => {
        writeTranscript(SRC, [
            { type: 'user', uuid: 'u1', parentUuid: null },
            { type: 'assistant', uuid: 'a1', parentUuid: 'u1' },
            { type: 'user', uuid: 'old', parentUuid: 'a1' },
            { type: 'assistant', uuid: 'oldA', parentUuid: 'old' },
            // the conversation was rewound in place and went on from a1
            { type: 'user', uuid: 'u2', parentUuid: 'a1' },
            { type: 'assistant', uuid: 'a2', parentUuid: 'u2' },
            // a subagent's sidechain written after the main thread
            { type: 'assistant', uuid: 'side', parentUuid: 'a2', isSidechain: true },
        ]);
        await expect(store.planRewind(SRC, 'old')).rejects.toThrow(/no transcript entry 'old'/);
        expect((await store.planRewind(SRC, 'u2')).fork.resumeSessionAt).toBe('a1');
    });

    it('skips torn lines and survives a parent cycle', async () => {
        const file = writeTranscript(SRC, [
            { type: 'user', uuid: 'u1', parentUuid: 'a2' },
            { type: 'assistant', uuid: 'a1', parentUuid: 'u1' },
            { type: 'user', uuid: 'u2', parentUuid: 'a1' },
            { type: 'assistant', uuid: 'a2', parentUuid: 'u2' },
        ]);
        fs.appendFileSync(file, '{"type":"user","uuid":"torn"');
        const plan = await store.planRewind(SRC, 'u2');
        expect(plan.fork.resumeSessionAt).toBe('a1');
    });

    it('forks a whole session, or a pending fork from its own source and cut', async () => {
        writeTranscript(SRC, linear());
        const whole = await store.fork(SRC);
        expect(await store.resumeOptions(whole)).toEqual({ resume: SRC, forkSession: true, sessionId: whole });
        const cut = await store.record((await store.planRewind(SRC, 'u2')).fork);
        const again = await store.fork(cut);
        expect(await store.resumeOptions(again)).toEqual({ resume: SRC, forkSession: true, resumeSessionAt: 'a1', sessionId: again });
    });

    it('ignores a damaged record', async () => {
        const id = u(7);
        fs.mkdirSync(path.join(root, 'coc', 'claude', 'forks'), { recursive: true });
        fs.writeFileSync(path.join(root, 'coc', 'claude', 'forks', `${id}.json`), '{"sourceSessionId":"../x"}');
        expect(await store.resumeOptions(id)).toEqual({ resume: id });
    });
});
