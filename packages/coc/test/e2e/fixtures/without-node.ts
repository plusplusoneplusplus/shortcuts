/**
 * The browser tests run against a coc-server without a Node server, as
 * `coc serve` starts one, with fake Copilot and Claude CLIs as its agents.
 * COC_E2E_WITHOUT_NODE=0 gives it a Node server (`rust-front.ts`).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { writeFakeProgram } from '../../helpers/fake-program';
import { everythingInRust } from '../../helpers/rust-switches';
import { safeRmSync } from '../../helpers/safe-rm';
import { findCocServerBinary } from '../../helpers/stand-in-front';
import type { E2EMockAIControls } from './mock-ai';

export const WITHOUT_NODE = process.env.COC_E2E_WITHOUT_NODE !== '0';

const PACKAGES = path.resolve(__dirname, '../../../..');
const FAKE_COPILOT = path.join(PACKAGES, 'coc-native/rust/core/tests/fixtures/copilot/fake-cli.cjs');
const FAKE_CLAUDE = path.resolve(__dirname, '../../fixtures/claude-remote/fake-claude.cjs');

export interface ServerWithoutNode {
    readonly url: string;
    log(): string;
    close(): Promise<void>;
}

/** An installed coc without its Node code: the dashboard and resources are the built ones, the agents' CLIs fake. */
function install(dir: string): string {
    const platform = `${process.platform}-${process.arch}`;
    const modules = path.join(dir, 'node_modules');
    writeFakeProgram(path.join(modules, '@github', `copilot-sdk-${platform}`, 'prebuilds', platform, 'copilot-runtime'), FAKE_COPILOT);
    writeFakeProgram(path.join(modules, '@anthropic-ai', `claude-agent-sdk-${platform}`, 'claude'), FAKE_CLAUDE);
    const link = (from: string, to: string) => {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.symlinkSync(from, to, 'junction');
    };
    link(path.join(PACKAGES, 'forge'), path.join(modules, '@plusplusoneplusplus/forge'));
    link(path.join(PACKAGES, 'coc/dist/server'), path.join(dir, 'coc/dist/server'));
    const entry = path.join(dir, 'coc/dist/index.js');
    fs.writeFileSync(entry, 'throw new Error("this server runs without Node");\n');
    return entry;
}

/** The tools CoC gives the agent, as a scripted agent calls them. */
async function toolsOf(servers: Record<string, { type?: string; url: string; headers?: object }> = {}) {
    const coc = Object.values(servers).find(({ type }) => type === 'http');
    if (!coc) {return [];}
    const call = async (method: string, params: object) => {
        const response = await fetch(coc.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...coc.headers },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        // An event stream names the event before the message.
        const { result, error } = JSON.parse((await response.text()).replace(/^[^{]*/, ''));
        if (error) {throw new Error(error.message);}
        return result;
    };
    const { tools } = await call('tools/list', {}) as { tools: { name: string; description?: string }[] };
    return tools.map(({ name, description }) => ({
        name,
        description,
        handler: async (args: object) => {
            const { content } = await call('tools/call', { name, arguments: args }) as { content: { text: string }[] };
            const text = content.map(part => part.text).join('');
            try {return JSON.parse(text);} catch {return text;}
        },
    }));
}

/**
 * Lets the fake Copilot CLI ask `mockAI` what happens in a turn, so that a
 * test scripts its agent as it does with a Node server.
 */
async function serveTurns(mockAI: E2EMockAIControls): Promise<{ url: string; close(): void }> {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', part => { body += part; });
        req.on('end', async () => {
            const { mcpServers, ...asked } = JSON.parse(body);
            const tell = (line: object) => { if (!res.writableEnded) {res.write(`${JSON.stringify(line)}\n`);} };
            Promise.resolve(mockAI.mockSendMessage({
                ...asked,
                tools: await toolsOf(mcpServers),
                onStreamingChunk: (chunk: string) => tell({ chunk }),
                onToolEvent: (tool: object) => tell({ tool }),
            })).catch((error: Error) => ({ success: false, error: error.message }))
                .then(result => { tell({ result }); res.end(); });
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: () => { server.closeAllConnections(); server.close(); },
    };
}

/** Start one on `dataDir`, whose Copilot turns are `mockAI`'s. `env` is added to its environment. */
export async function startServerWithoutNode(dataDir: string, mockAI: E2EMockAIControls, env: Record<string, string> = {}): Promise<ServerWithoutNode> {
    const binary = findCocServerBinary();
    if (!binary) {throw new Error('The browser tests need coc-server: npm run build:native:core -w packages/coc-native');}
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-e2e-without-node-'));
    const home = path.join(dir, 'home');
    const turns = await serveTurns(mockAI);
    fs.mkdirSync(home);
    const child = spawn(binary, [
        '--port', '0', '--host', '127.0.0.1', '--node', process.execPath, '--entry', install(dir),
        '--', '-d', dataDir, '--no-drain', '--no-color',
    ], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
            ...process.env,
            ...everythingInRust(),
            COC_SERVER_WITHOUT_NODE: '1',
            GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? path.join(os.homedir(), '.gitconfig'),
            RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(os.homedir(), '.rustup'),
            HOME: home,
            USERPROFILE: home,
            COPILOT_GITHUB_TOKEN: 'fake',
            ANTHROPIC_API_KEY: 'fake',
            FAKE_COPILOT_ASKS: turns.url,
            FAKE_CLAUDE_LAST_LINE: '1',
            ...env,
        },
    });
    let log = '';
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const close = async () => {
        if (child.exitCode === null && child.signalCode === null) {child.kill();}
        await exited;
        turns.close();
        if (process.env.COC_E2E_SERVER_LOG) {fs.appendFileSync(process.env.COC_E2E_SERVER_LOG, log);}
        safeRmSync(dir);
    };
    const url = await new Promise<string | undefined>(resolve => {
        const timer = setTimeout(() => resolve(undefined), 20_000);
        child.stderr.on('data', (chunk: Buffer) => {
            log += chunk;
            if (!/\[coc-server\] ready\b/.test(log)) {return;}
            clearTimeout(timer);
            resolve(/\[coc-server\] listening on (http:\/\/\S+)\r?\n/.exec(log)?.[1]);
        });
        void exited.then(() => { clearTimeout(timer); resolve(undefined); });
    });
    if (!url) {
        await close();
        throw new Error(`coc-server without Node did not start:\n${log}`);
    }
    return { url, log: () => log, close };
}
