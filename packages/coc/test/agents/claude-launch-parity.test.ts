/**
 * How Node starts the Claude CLI for a chat turn, held against the fixture
 * that coc-server's own preparation is tested with
 * (`rust/server/src/claude_run/prepare.rs`): both must start the CLI with the
 * same flags, `initialize` request and message. `COC_UPDATE_FIXTURES=1`
 * writes the fixture again from Node.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeServerLaunch, type ClaudeQueryOptions } from '../../src/agents/claude-cli/query';
import { ClaudeSDKService } from '../../src/agents/claude-sdk-service';
import type { SendMessageOptions } from '../../src/agents/types';

const FIXTURE = path.resolve(__dirname, '../../../coc-native/rust/server/tests/fixtures/claude-launch/launches.json');

interface LaunchCase {
    name: string;
    options: Partial<SendMessageOptions> & { cocTools?: string[]; guardCommands?: boolean };
    launch?: unknown;
}

// Paths, the home folder and the temp folder are those of a Linux computer.
describe.skipIf(process.platform !== 'linux')('the Claude CLI a turn starts', () => {
    let root: string;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-launch-'));
        const write = (file: string, value: unknown) => {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), JSON.stringify(value).replaceAll('<root>', root));
        };
        write('config/settings.json', { enabledPlugins: { 'mine@market': true } });
        write('repo/.claude/settings.json', { enabledPlugins: { 'repo@market': true } });
        write('skills/.coc-effective-skills.json', { claudePlugin: '<root>/skills-plugin' });
        vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'config'));
        vi.stubEnv('HOME', path.join(root, 'home'));
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const cases = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as LaunchCase[];
    const made: LaunchCase[] = [];

    /** The start of the CLI for `options`, with what differs per run named. */
    async function launch({ cocTools, guardCommands, ...options }: LaunchCase['options']): Promise<unknown> {
        const placed = JSON.parse(JSON.stringify(options).replaceAll('<root>', root)) as Partial<SendMessageOptions>;
        const svc = new ClaudeSDKService();
        let query: ClaudeQueryOptions | undefined;
        const messages: Array<{ message: { content: unknown } }> = [];
        const internals = svc as unknown as { queryFn: unknown; availabilityCache: unknown; resolveClaudeExecutablePath: () => string };
        internals.availabilityCache = { available: true };
        internals.resolveClaudeExecutablePath = () => '/cli/claude';
        internals.queryFn = (params: ClaudeQueryOptions) => {
            query = params;
            return {
                async *[Symbol.asyncIterator]() {
                    for await (const message of params.prompt as AsyncIterable<typeof messages[number]>) {
                        messages.push(message);
                        throw new Error('enough');
                    }
                },
                async return() { return { done: true, value: undefined }; },
            };
        };
        await svc.sendMessage({
            ...placed,
            ...(cocTools ? { tools: cocTools.map(name => ({ name, description: name, parameters: { type: 'object', properties: {} }, handler: async () => '' })) } : {}),
            dangerousCommandGuard: { enabled: guardCommands === true },
        } as SendMessageOptions);
        svc.dispose();
        const { launch: { command, args, cwd }, initialize, bidirectional } = claudeServerLaunch(query!.options!);
        const named = JSON.stringify({ command, args, cwd, initialize, bidirectional, content: messages[0].message.content })
            .replaceAll(root, '<root>')
            .replaceAll(os.tmpdir(), '<tmp>')
            .replace(/http:\/\/127\.0\.0\.1:\d+[^"\\]*/g, '<url>')
            .replace(/Bearer [^"\\]+/g, 'Bearer <token>')
            .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, id => id === placed.sessionId ? id : '<uuid>');
        return JSON.parse(named);
    }

    for (const { name, options, launch: expected } of cases) {
        it(name, async () => {
            const actual = await launch(options);
            made.push({ name, options, launch: actual });
            if (process.env.COC_UPDATE_FIXTURES) {
                if (made.length === cases.length) fs.writeFileSync(FIXTURE, `${JSON.stringify(made, null, 2)}\n`);
                return;
            }
            expect(actual).toEqual(expected);
        });
    }
});
