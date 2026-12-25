/**
 * Running a Kusto canvas and opening the default agent in a terminal on a coc-server without a Node
 * server (`COC_SERVER_WITHOUT_NODE`). That both answer as Node does is compared in `rust-front-files`
 * and `rust-front-chat-programs`; here is what Node was asked for. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-kusto';

describe.skipIf(why !== undefined)(`Kusto canvases and terminals without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    async function call(method: string, request: object = {}): Promise<any> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        return answer.json();
    }
    const set = async (values: object) => {
        const answer = await call('SettingService/UpdateSettings', { scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values });
        expect(answer.code, JSON.stringify(answer)).toBeUndefined();
    };

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-kusto-')));
        // No display: no window opens on the computer that runs this.
        front = await startWithoutNode(dir, REPO, {}, 'kusto:\n  enabled: true\n', { DISPLAY: '', WAYLAND_DISPLAY: '' });
        await call('ProjectService/CreateRepo', { id: REPO, rootPath: path.join(dir, 'repo'), name: 'Kusto' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('runs a canvas of a live chat, when its query tool may run', async () => {
        const { chat } = await call('ChatService/CreateChat', { repoId: REPO, text: 'hello', model: { provider: 'copilot' } });
        await vi.waitFor(async () => expect((await call('ChatService/GetChat', { id: chat.id })).chat.state).toBe('CHAT_STATE_IDLE'), { timeout: 30_000, interval: 100 });
        const canvases = new CanvasStore(path.join(dir, 'data'));
        const content = JSON.stringify({ query: 'mock: {"columns":[{"name":"a","type":"real"}],"rows":[[2.5]]}', clusterUrl: 'https://c.kusto.windows.net', database: 'D' });
        const add = (id: string, processId?: string) => canvases.createCanvas({ id, workspaceId: REPO, type: 'kusto', title: id, content, processId, editor: 'ai' });
        add('of-chat', chat.id);
        add('of-none');
        add('of-gone', 'no-chat');
        const run = (id: string) => call('FileService/RunCanvas', { root: { kind: 'ROOT_KIND_ARTIFACTS' }, path: recordDocumentId(REPO, id), kusto: {} });
        const prefer = (preferences: object) => fs.writeFileSync(path.join(dir, `data/repos/${REPO}/preferences.json`), JSON.stringify(preferences));
        const lastRun = async () => JSON.parse((await run('of-chat')).content);

        expect(await lastRun()).toMatchObject({ rows: [[2.5]], lastRun: { status: 'success', rowCount: 1 } });
        for (const id of ['of-none', 'of-gone']) {expect((await run(id)).message).toContain('owner chat is unavailable');}

        prefer({ approvalRequiredLlmTools: ['execute_kusto_query'] });
        expect((await lastRun()).lastRun).toMatchObject({ status: 'error', error: 'Approval-required tools cannot run in a background script.' });
        prefer({ disabledLlmTools: ['execute_kusto_query'] });
        expect((await lastRun()).lastRun).toMatchObject({ status: 'error', error: 'The execute_kusto_query tool is turned off for this repo.' });

        await call('ChatService/UpdateChat', { chat: { id: chat.id, archived: true }, updateMask: 'archived' });
        expect((await run('of-chat')).message).toContain('owner chat is unavailable');
        await set({ 'kusto.enabled': false });
        expect((await run('of-chat')).message).toBe('Kusto is turned off');
    }, 60_000);

    // Elsewhere this opens a real window.
    it.runIf(process.platform === 'linux')('opens a terminal with the default agent', async () => {
        const reason = 'No GUI display detected for terminal auto-launch.';
        const cwd = process.cwd();
        expect(await call('ChatService/LaunchTerminal')).toEqual({ workingDirectory: cwd, provider: 'copilot', reason, command: `cd '${cwd}' && copilot --yolo` });
        await set({ defaultProvider: 'claude' });
        expect(await call('ChatService/LaunchTerminal', { workingDirectory: dir })).toEqual({ workingDirectory: dir, provider: 'claude', reason, command: `cd '${dir}' && claude --dangerously-skip-permissions` });
        await set({ 'features.autoAgentProviderRouting': true });
        expect((await call('ChatService/LaunchTerminal')).message).toContain('without Node');
    });
});
