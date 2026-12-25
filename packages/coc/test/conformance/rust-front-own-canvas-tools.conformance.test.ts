/**
 * Canvas extensions and the tools of their chats on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`): the agent gets the canvas tools and those the extensions bring, and an
 * extension lists, calls and scripts the tools of its chat, as the agent does with `run_tool_script`. What an
 * extension gets is what
 * `canvas-extensions/tools.test.ts` and `tool-script-bridge.test.ts` have Node answer. The CLI is the
 * fake one of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-canvas-tools';
const COC = path.resolve(__dirname, '../..');
const until = <T>(check: () => T | Promise<T>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 50 });

describe.skipIf(why !== undefined)(`Canvas extensions, tool scripts and chat tools without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    let chat: string;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const query = (sql: string, ...values: string[]) => {
        const database = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {
            return database.prepare(sql).all(...values) as Record<string, unknown>[];
        } finally {
            database.close();
        }
    };
    const replies = () => query("SELECT content FROM conversation_turns WHERE process_id = ? AND role = 'assistant' AND streaming = 0 ORDER BY turn_index", chat).map(turn => String(turn.content));

    /** What the chat's agent gets from a call of `tool`. */
    async function call(tool: string, args: object = {}): Promise<string> {
        const before = replies().length;
        await client(ChatService).sendMessage({ chatId: chat, workspaceId: REPO, text: `call tool ${tool} ${JSON.stringify(args)}` });
        return until(() => {
            expect(query('SELECT status, error FROM processes WHERE id = ?', chat)[0]).toMatchObject({ status: 'completed' });
            expect(replies()).toHaveLength(before + 1);
            return replies().at(-1)!;
        });
    }
    /** The result of an action of the open canvas `instanceId`. */
    async function act(instanceId: string, actionName: string, input?: object) {
        const answer = await call('invoke_canvas_action', { instanceId, actionName, ...(input ? { input } : {}) });
        const { success, result, error } = JSON.parse(answer.slice(answer.indexOf('{'))) as { success: boolean; result?: any; error?: object };
        expect(success, JSON.stringify(error)).toBe(true);
        return result;
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-canvas-tools-')));
        for (const name of ['native-tools', 'tool-scripts', 'session-tools']) {
            fs.cpSync(path.join(COC, 'test/fixtures/canvas-extensions', name), path.join(dir, 'repo/.github/extensions', name), { recursive: true });
        }
        fs.mkdirSync(path.join(dir, 'repo/.vscode'));
        const server = (file: string) => ({ command: process.execPath, args: [file] });
        fs.writeFileSync(path.join(dir, 'repo/.vscode/mcp.json'), JSON.stringify({ servers: {
            alpha: server(path.join(COC, 'test/server/llm-tools/fixtures/fake-mcp-server.cjs')), gone: server(path.join(dir, 'none.cjs')),
        } }));
        // The extensions load the SDK of the coc package.
        fs.mkdirSync(path.join(dir, 'node_modules/@plusplusoneplusplus'), { recursive: true });
        fs.symlinkSync(COC, path.join(dir, 'node_modules/@plusplusoneplusplus/coc'), 'junction');
        front = await startWithoutNode(dir, REPO, { disabledLlmTools: [], enabledMcpTools: { alpha: ['echo', 'fail', 'pid'] } }, 'canvasExtensions:\n  enabled: true\n');
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'canvases' });
        const made = await client(ChatService).createChat({ repoId: REPO, text: 'Hi', mode: ChatMode.ASK, title: 'Canvases', model: { provider: 'copilot' } });
        chat = made.chat!.id;
        await until(() => expect(replies()).toHaveLength(1));
        await call('manage_canvas', { action: 'open', canvasId: `${REPO}:native-tools/native-tools`, instanceId: 'tools' });
        await call('manage_canvas', { action: 'open', canvasId: `${REPO}:tool-scripts/scripts`, instanceId: 'scripts' });
    }, 180_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('gives the agent the canvas tools and those the extensions bring', async () => {
        const listed = await call('list_canvas_capabilities');
        expect(listed).toContain(`${REPO}:native-tools/native-tools`);
        expect(await call('echo_tool', { text: 'hi' })).toContain('echo:hi');
        expect(await call('fail_tool')).toContain('tool broke');
        const log = fs.readFileSync(path.join(dir, 'cli.log'), 'utf8');
        expect(log).toContain(`${REPO}:session-tools`);
    }, 120_000);

    it('lets an extension list and call the tools of its chat', async () => {
        expect((await act('tools', 'servers')).servers).toMatchObject([{ name: 'alpha', status: 'pending' }, { name: 'gone', status: 'pending' }]);
        const { tools } = await act('tools', 'metadata') as { tools: { name: string }[] };
        expect(tools).toEqual(expect.arrayContaining([
            { name: 'alpha-echo', description: 'Echo the text back', mcpServerName: 'alpha', mcpToolName: 'echo', input_schema: { type: 'object', properties: { text: { type: 'string' } } } },
            { name: 'alpha-pid', description: 'Return the server process id', mcpServerName: 'alpha', mcpToolName: 'pid', input_schema: { type: 'object' } },
        ]));
        const names = tools.map(tool => tool.name);
        expect(names).toContain('get_conversation');
        for (const name of ['alpha-secret', 'ask_user', 'run_tool_script', 'write_artifact']) {expect(names).not.toContain(name);}
        expect((await act('tools', 'servers')).servers).toMatchObject([
            { name: 'alpha', status: 'connected' }, { name: 'gone', status: 'failed', error: 'Tool discovery failed; check MCP connection and authentication' },
        ]);

        const execute = (name: string, args: object = {}) => act('tools', 'execute', { name, arguments: args });
        expect(await execute('alpha-echo', { text: 'native' })).toEqual({
            resultType: 'success', textResultForLlm: 'echo:native', content: [{ type: 'text', text: 'echo:native' }],
            structuredContent: { content: [{ type: 'text', text: 'echo:native' }] },
        });
        expect(await execute('alpha-fail')).toMatchObject({ resultType: 'failure', error: 'boom from fail', textResultForLlm: 'boom from fail' });
        const { textResultForLlm: pid } = await execute('alpha-pid');
        await until(() => expect(() => process.kill(Number(pid), 0)).toThrow());
        expect(await execute('get_conversation', { processId: chat, includeToolCalls: false }))
            .toMatchObject({ resultType: 'success', textResultForLlm: expect.stringContaining(chat) });
        const refused = await call('invoke_canvas_action', { instanceId: 'tools', actionName: 'execute', input: { name: 'write_artifact', arguments: {} } });
        expect(refused).toContain('Extension tool is unavailable: write_artifact');
    }, 120_000);

    it('runs the scripts of an extension', async () => {
        const run = (code: string, more: object = {}) => act('scripts', 'run', { code, ...more });
        expect(await run('console.log("seen"); return { twice: state.n * 2 };', { state: { n: 21 } }))
            .toMatchObject({ ok: true, result: { twice: 42 }, logs: ['seen'], callCount: 0 });
        expect(await run('throw new Error("no");')).toMatchObject({ ok: false, code: 'script-error', error: expect.stringContaining('no') });
        // Kusto is off, so its tool is not there.
        expect(await run('return await tools.execute_kusto_query({});')).toMatchObject({ ok: false, code: 'script-error' });
    }, 120_000);

    it('runs the scripts of the agent', async () => {
        const run = async (code: string) => {
            const answer = await call('run_tool_script', { code });
            return JSON.parse(answer.slice(answer.indexOf('{'))) as { result?: any; error?: { message: string } };
        };
        const { result, error } = await run(`
            const chat = await tools.get_conversation({ processId: ${JSON.stringify(chat)}, includeToolCalls: false });
            const { tools: listed } = await tools.mcp_list_tools({ server: 'alpha' });
            return {
                found: JSON.stringify(chat).includes('call tool'), listed: listed.map(tool => tool.name),
                said: await tools.mcp_call({ server: 'alpha', tool: 'echo', args: { text: 'script' } }),
                pid: await tools.mcp_call({ server: 'alpha', tool: 'pid' }),
                refused: await tools.mcp_call({ server: 'alpha', tool: 'secret' }).catch(error => error.message),
                nested: await tools.run_tool_script({ code: 'return 1 + 1;' }),
            };`);
        expect(error).toBeUndefined();
        expect(result).toMatchObject({ found: true, said: 'echo:script', refused: 'tool-not-allowed: alpha/secret' });
        expect(result.listed.sort()).toEqual(['echo', 'fail', 'pid']);
        expect(JSON.stringify(result.nested)).toContain('2');
        // Its MCP servers end with the turn.
        await until(() => expect(() => process.kill(Number(result.pid), 0)).toThrow());
        // The page shows the calls under the script.
        const [turn] = query("SELECT * FROM conversation_turns WHERE process_id = ? AND role = 'assistant' ORDER BY turn_index DESC LIMIT 1", chat);
        for (const name of ['get_conversation', 'mcp_list_tools', 'mcp_call']) {expect(JSON.stringify(turn)).toContain(name);}
        expect(await run('throw new Error("no");')).toMatchObject({ error: { message: 'no' } });
    }, 120_000);
});
