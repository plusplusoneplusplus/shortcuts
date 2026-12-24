/**
 * Chats that coc-server runs from its own queue, in a sandbox inside a real WSL
 * distribution: the agents' real Linux CLIs against a stand-in model API.
 * Runs where COC_WSL_DISTRO names a distribution (CI's wsl-sandbox-test job)
 * and needs python3 there, coc-server and packages/coc/dist.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatMode, ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { probeWslDistro, runInWslOrThrow, wslHostPath } from '../../../src/agents/wsl/wsl-distro';
import { startRustFront, type RustFront } from '../../conformance/targets';
import { runningInDistro, startMockModel, type MockModel, type ModelCall } from './mock-model';

const DISTRO = process.env.COC_WSL_DISTRO ?? '';
const TURN_MS = 240_000;
const REPO = 'ws-wsl';

describe.skipIf(!DISTRO)('chats coc-server runs in a WSL distribution', () => {
    let sandbox: string;
    let hostDir: string;
    let front: RustFront | undefined;
    let model: MockModel | undefined;

    const inDistro = (script: string, ...args: string[]) => runInWslOrThrow(DISTRO, ['/bin/sh', '-c', script, 'test', ...args]);
    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front!.url}/rpc`, httpVersion: '1.1' }));

    function database<T>(use: (db: NativeDatabase) => T): T {
        const db = new NativeDatabase(path.join(hostDir, 'data', 'processes.db'));
        try {
            return use(db);
        } finally {
            db.close();
        }
    }
    const chat = (id: string) => database(db => db.prepare('SELECT status, error FROM processes WHERE id = ?').get(id)) as { status: string; error: string | null };

    /** A chat in the sandbox, once the server has started it. */
    async function start(provider: string, text: string): Promise<string> {
        const created = await client(ChatService).createChat({ repoId: REPO, text, mode: ChatMode.AUTOPILOT, title: 'In WSL', model: { provider } });
        return created.chat!.id;
    }

    /** What the agent answered. */
    async function answer(id: string): Promise<string> {
        await vi.waitFor(() => expect(['completed', 'failed']).toContain(chat(id)?.status), { timeout: TURN_MS - 10_000, interval: 500 });
        expect(chat(id)).toEqual({ status: 'completed', error: null });
        const turns = database(db => db.prepare('SELECT content FROM conversation_turns WHERE process_id = ? AND role = ? ORDER BY turn_index').all(id, 'assistant')) as { content: string }[];
        return turns.map(({ content }) => content).join('\n');
    }

    /** A server whose agents talk to a model that makes these calls. */
    async function serve(calls: ModelCall[] = []): Promise<MockModel> {
        await front?.kill();
        model?.server.kill();
        model = await startMockModel(DISTRO, sandbox, calls);
        fs.writeFileSync(path.join(hostDir, 'codex', 'config.toml'), [
            'model = "mock-model"', 'model_provider = "mock"',
            '[model_providers.mock]', 'name = "mock"', `base_url = "${model.url}/v1"`, 'wire_api = "responses"', '',
        ].join('\n'));
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server',
            COC_STORE_OWNER_QUEUE: 'server',
            COC_STORE_OWNER_AGENT_TOOLS: 'server',
            COC_TURN_OWNER_CLAUDE: 'server',
            COC_TURN_OWNER_CODEX: 'server',
            ANTHROPIC_BASE_URL: model.url,
            ANTHROPIC_API_KEY: 'sk-test',
            CLAUDE_CONFIG_DIR: path.join(hostDir, 'claude'),
            CODEX_HOME: path.join(hostDir, 'codex'),
        }, false, path.join(hostDir, 'data'));
        return model;
    }

    beforeAll(async () => {
        const distro = await probeWslDistro(DISTRO);
        sandbox = `${distro.home}/wsl-turns-test-${process.pid}`;
        await inDistro('mkdir -p "$1/app"', sandbox);
        hostDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-turns-')));
        for (const folder of ['data', 'codex']) {fs.mkdirSync(path.join(hostDir, folder));}
        fs.writeFileSync(path.join(hostDir, 'data', 'config.yaml'),
            'defaultProvider: claude\nclaude:\n  enabled: true\ncodex:\n  enabled: true\nterminal:\n  enabled: false\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        await serve();
        // A sandbox as the server keeps it, without cloning anything.
        const now = new Date().toISOString();
        const record = {
            id: 'wsl', title: 'In WSL', status: 'ready', workspaceId: 'sandbox-wsl', rootPath: wslHostPath(DISTRO, sandbox),
            branch: 'test', repos: [], local: true, createdAt: now, updatedAt: now,
        };
        database(db => db.prepare('INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)')
            .run('sandboxes', '_server', record.id, JSON.stringify(record), Date.now()));
        await client(ProjectService).createRepo({ id: REPO, rootPath: wslHostPath(DISTRO, `${sandbox}/app`), name: 'app' });
    }, TURN_MS);

    afterAll(async () => {
        await front?.close();
        model?.server.kill();
        // Agents end once their server is gone; until then they hold their config folders here.
        await vi.waitFor(async () => expect(await runningInDistro(DISTRO, '^[^ ]*/[.]coc/agents/')).toBe(''), { timeout: 30_000, interval: 500 });
        await inDistro('rm -rf "$1"', sandbox);
        fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, TURN_MS);

    it('Claude runs commands on Linux files and calls CoC\'s tools on this computer', async () => {
        await serve([
            { name: 'Bash', input: { command: 'uname -s; pwd; echo made > by-agent', description: 'Look around' } },
            { name: 'mcp__coc_llm_tools__list_workspaces', input: {} },
        ]);
        const reply = await answer(await start('claude', 'look around'));
        expect(reply).toContain('Linux');
        expect(reply).toContain(`${sandbox}/app`);
        expect(reply).toContain(REPO);
        expect(await inDistro('cat "$1/app/by-agent"', sandbox)).toBe('made\n');
        // The transcript is in this computer's config folder.
        expect(fs.readdirSync(path.join(hostDir, 'claude', 'projects')).length).toBeGreaterThan(0);
    }, TURN_MS);

    it('Stop ends the agent and what it started in the distribution', async () => {
        await serve([{ name: 'Bash', input: { command: 'setsid sleep 98763 & sleep 98762', description: 'Wait' } }]);
        const id = await start('claude', 'wait');
        await vi.waitFor(async () => expect(await runningInDistro(DISTRO, '^sleep 98763')).not.toBe(''), { timeout: 90_000, interval: 500 });
        await client(ChatService).stopChat({ id });
        await vi.waitFor(async () => expect(await runningInDistro(DISTRO, '^sleep 9876[23]')).toBe(''), { timeout: 30_000, interval: 500 });
        await vi.waitFor(() => expect(chat(id).status).toBe('cancelled'), { timeout: 30_000, interval: 500 });
    }, TURN_MS);

    it('Codex works in the sandbox with this computer\'s config', async () => {
        const { requests } = await serve();
        expect(await answer(await start('codex', 'hello'))).toContain('codex answered');
        expect(await requests()).toContain(`${sandbox}/app`);
        expect(fs.existsSync(path.join(hostDir, 'codex', 'sessions'))).toBe(true);
    }, TURN_MS);
});
