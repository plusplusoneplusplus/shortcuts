/**
 * RunCommand and LaunchTerminal must be the same whoever answers: coc-server
 * runs an extension's command and opens a terminal as Node does. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rpcAddRepo, rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const OWNED = { COC_SERVICE_OWNER_CHAT_SERVICE: 'server', COC_STORE_OWNER_SQLITE: 'server' };

/** Notes each command in `ran.txt` beside it; `fails` throws. */
const EXTENSION = `
import { appendFileSync } from 'node:fs';
import { joinSession } from '@github/copilot-sdk/extension';
await joinSession({ commands: [
    { name: 'note', description: 'Notes it', handler: async ctx => appendFileSync(new URL('./ran.txt', import.meta.url), JSON.stringify(ctx.args) + '\\n') },
    { name: 'fails', description: 'Fails', handler: async () => { throw new Error('no such luck'); } },
] });
`;

describe.skipIf(why !== undefined)(`Rust front chat programs${why ? ` [skipped: ${why}]` : ''}`, () => {
    let tmp: string;
    beforeAll(() => { tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-programs-'))); });
    afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

    describe.each([true, false])('extension commands (turned on: %s)', enabled => {
        let front: RustFront;
        let folder: string;
        const run = (request: object) => sameServiceAnswer(front.url, ChatService, 'runCommand', request);

        beforeAll(async () => {
            front = await startRustFront('127.0.0.1', OWNED, false, undefined, ['canvasExtensions:', `  enabled: ${enabled}`]);
            const root = path.join(tmp, `repo-${enabled}`);
            folder = path.join(root, '.github', 'extensions', 'notes');
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(path.join(folder, 'extension.mjs'), EXTENSION);
            const { id: workspaceId } = await rpcAddRepo(front.url)(root, 'Notes');
            const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
            try {
                const chat = { type: 'chat', status: 'completed', promptPreview: 'Hi', fullPrompt: 'Hi', startTime: new Date() } as const;
                await store.addProcess({ ...chat, id: 'in-repo', metadata: { type: 'chat', workspaceId } });
                await store.addProcess({ ...chat, id: 'nowhere', metadata: { type: 'chat' } });
            } finally {
                store.close();
            }
        }, 90_000);
        afterAll(() => front?.close());

        it('run what the chat has', async () => {
            const args = 'two "words"\n☃';
            const answer = await run({ chatId: 'in-repo', name: 'note', args });
            expect(answer).toEqual(enabled ? { handled: true } : {});
            const ran = path.join(folder, 'ran.txt');
            if (enabled) {
                // Asked twice of each server.
                expect(fs.readFileSync(ran, 'utf8')).toBe(`${JSON.stringify(args)}\n`.repeat(4));
                expect(await run({ chatId: 'in-repo', name: 'fails' })).toMatchObject({ code: 'failed_precondition', message: expect.stringContaining('no such luck') as string });
            } else {
                expect(fs.existsSync(ran)).toBe(false);
            }
            expect(await run({ chatId: 'in-repo', name: 'unknown' })).toEqual({});
            expect(await run({ chatId: 'nowhere', name: 'note' })).toEqual({});
        }, 60_000);

        it('refuse the same calls', async () => {
            expect(await run({ chatId: 'in-repo' })).toMatchObject({ code: 'invalid_argument' });
            expect(await run({ chatId: 'gone' })).toMatchObject({ code: 'not_found' });
            expect(await run({})).toMatchObject({ code: 'not_found' });
        });
    });

    // Elsewhere this opens a real window; the command lines for every system are in chat_programs.rs.
    describe.runIf(process.platform === 'linux')('terminals', () => {
        const start = (env: Record<string, string>, config: string[] = []) =>
            startRustFront('127.0.0.1', { ...OWNED, DISPLAY: '', WAYLAND_DISPLAY: '', ...env }, false, undefined, config);

        it('are not opened without a display', async () => {
            const front = await start({});
            try {
                const launch = (request: object) => sameServiceAnswer(front.url, ChatService, 'launchTerminal', request);
                const reason = 'No GUI display detected for terminal auto-launch.';
                expect(await launch({ workingDirectory: ' /it\'s here ' })).toEqual({
                    workingDirectory: '/it\'s here', provider: 'copilot', reason, command: 'cd \'/it\'\\\'\'s here\' && copilot --yolo',
                });
                expect(await launch({})).toEqual({
                    workingDirectory: process.cwd(), provider: 'copilot', reason, command: `cd '${process.cwd()}' && copilot --yolo`,
                });
            } finally {
                await front.close();
            }
        }, 60_000);

        it('open with the default agent', async () => {
            const bin = path.join(tmp, 'bin');
            const opened = path.join(tmp, 'opened');
            fs.mkdirSync(bin);
            // The second one that is looked for, and no other is there. Each start leaves a file of its own.
            fs.writeFileSync(path.join(bin, 'gnome-terminal'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${opened}.$$.new"\n/bin/mv "${opened}.$$.new" "${opened}.$$"\n`, { mode: 0o755 });
            const front = await start({ DISPLAY: ':99', PATH: bin }, ['defaultProvider: claude', 'claude:', '  enabled: true']);
            try {
                const seen = [];
                for (const node of [true, false]) {
                    const answer = await oneServiceAnswer(front.url, ChatService, 'launchTerminal', { workingDirectory: tmp }, node);
                    expect(answer.byFront).toBe(!node);
                    const file = await vi.waitFor(() => {
                        const [name] = fs.readdirSync(tmp).filter(name => /^opened\.\d+$/.test(name));
                        expect(name).toBeTruthy();
                        return path.join(tmp, name);
                    }, 10_000);
                    seen.push({ answer: answer.body, args: fs.readFileSync(file, 'utf8') });
                    fs.rmSync(file);
                }
                expect(seen[1]).toEqual(seen[0]);
                const command = `cd '${tmp}' && claude --dangerously-skip-permissions`;
                expect(seen[1]).toEqual({
                    answer: { workingDirectory: tmp, provider: 'claude', launched: true, terminal: 'gnome-terminal', command },
                    args: `--\n/bin/sh\n-lc\n${command}\n`,
                });
            } finally {
                await front.close();
            }
        }, 60_000);
    });
});
