/**
 * A coc-server on a computer that has no Node.js (`COC_SERVER_WITHOUT_NODE`, and `--node` names a program
 * that is not there): what needs one says so. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatMode, ChatService, ExtensionService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-missing-node';
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 50 });

describe.skipIf(why !== undefined)(`A computer without Node.js${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    let gone: string;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-missing-node-')));
        gone = path.join(dir, 'no-such-node');
        for (const shipped of ['typescript-language-server/lib/cli.mjs', 'pyright/langserver.index.js']) {
            const file = path.join(dir, 'node_modules', shipped);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, '');
        }
        fs.cpSync(path.resolve(__dirname, '../fixtures/canvas-extensions/native-tools'), path.join(dir, 'repo/.github/extensions/native-tools'), { recursive: true });
        front = await startWithoutNode(dir, REPO, {}, 'canvasExtensions:\n  enabled: true\n', { COC_SERVER_NODE: gone });
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'missing' });
    }, 90_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it.each([['typescript', 'a.ts'], ['python', 'a.py']])('says so for %s navigation', async (definitionId, file) => {
        fs.writeFileSync(path.join(dir, 'repo', file), '\n');
        const socket = new WebSocket(`${front.url.replace('http', 'ws')}/ws/language-server?workspaceId=${REPO}&editingSessionId=${file}`);
        try {
            await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
            socket.send(JSON.stringify({ type: 'lsp-attach', requestId: file, path: file }));
            await until(async () => {
                const { languageServers } = await client(ExtensionService).getLanguageServers({ repoId: REPO });
                const session = languageServers!.sessions.find(found => found.definitionId === definitionId);
                expect(session?.status).toBe('unavailable');
                expect(session!.detail).toContain(`Executable not found: ${gone}.`);
                expect(session!.detail).toMatch(/language server needs Node\.js, which was not found on this machine\. Install it from https:\/\/nodejs\.org/);
                expect(Boolean(session!.recoveryCommand)).toBe(process.platform !== 'linux');
            });
        } finally {
            socket.close();
        }
    }, 60_000);

    it('says so for a canvas extension', async () => {
        const made = await client(ChatService).createChat({ repoId: REPO, text: 'Hi', mode: ChatMode.ASK, title: 'Canvas', model: { provider: 'copilot' } });
        const chatId = made.chat!.id;
        const answers = async () => JSON.stringify(await client(ChatService).listMessages({ chatId, workspaceId: REPO }), (_, value) => typeof value === 'bigint' ? String(value) : value);
        const args = { action: 'open', canvasId: `${REPO}:native-tools/native-tools`, instanceId: 'tools' };
        await client(ChatService).sendMessage({ chatId, workspaceId: REPO, text: `call tool manage_canvas ${JSON.stringify(args)}` });
        await until(async () => expect(await answers()).toContain('A canvas extension needs Node.js, which was not found on this machine. Install it from https://nodejs.org'));
    }, 60_000);
});
