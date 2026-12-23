/**
 * The Teams channel methods must be the same whichever process serves them.
 * `rust/server/tests/fixtures/teams-channels.json` in coc-native has a made-up
 * Microsoft Graph, requests and the answers to them; this runs it on Node's
 * runtime, and coc-server's `tests/teams_channels.rs` on coc-server's.
 * `COC_RECORD_TEAMS_CHANNELS=1` writes the answers from here.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { afterEach, expect, it, vi } from 'vitest';
import { fromJson, toJson, type DescMessage, type DescMethod, type JsonValue } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { codeToString } from '@connectrpc/connect/protocol-connect';
import { MessagingService } from '@plusplusoneplusplus/coc-api';
import { AuthError } from '@plusplusoneplusplus/coc-native';
import { TeamsChannelsRuntime, type TeamsChannelsCredential } from '../../src/server/messaging/teams-channels-runtime';
import { registerMessagingService, type MessagingServiceDeps } from '../../src/server/rpc/messaging-service';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'teams-channels.json');
const RECORD = process.env.COC_RECORD_TEAMS_CHANNELS === '1';
const GRAPH = 'https://graph.microsoft.com/v1.0';

let runtime: TeamsChannelsRuntime | undefined;
afterEach(() => {
    runtime?.dispose();
    vi.unstubAllGlobals();
});

it('answers about Teams channels as coc-server does', async () => {
    const script = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const graph: Record<string, { status: number; body?: unknown }> = { ...script.graph };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const answer = graph[`${init.method} ${url.replace(GRAPH, '')}`];
        if (!answer) {throw new Error(`unexpected request: ${init.method} ${url}`);}
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
    });
    const now = { enabled: true, tenant: false, signedIn: false };
    const signedIn: TeamsChannelsCredential = { getStatus: () => 'authenticated', getToken: async () => 'token' };
    const signedOut: TeamsChannelsCredential = {
        getStatus: () => 'unauthenticated', getToken: async () => { throw new AuthError('LoginRequired'); },
    };
    runtime = new TeamsChannelsRuntime({
        enabled: () => now.enabled,
        credential: () => {
            if (!now.tenant) {throw new RangeError('no tenant');}
            return now.signedIn ? signedIn : signedOut;
        },
    });
    const channels = runtime;
    const transport = createRouterTransport(router => { registerMessagingService(router, {} as MessagingServiceDeps, undefined, { channels }); });

    for (const [index, step] of script.steps.entries()) {
        for (const name of ['enabled', 'tenant', 'signedIn'] as const) {now[name] = step[name] ?? now[name];}
        Object.assign(graph, step.graph);
        const method = Object.values(MessagingService.method).find(m => m.name === step.call) as DescMethod & { input: DescMessage; output: DescMessage };
        const answer = await transport.unary(method as never, undefined, undefined, undefined, fromJson(method.input, step.request as JsonValue) as never)
            .then(({ message }) => toJson(method.output, message as never), error => {
                const { code, rawMessage } = ConnectError.from(error, Code.Internal);
                return { code: codeToString(code), message: rawMessage };
            });
        if (RECORD) {step.response = answer;} else {expect(answer, `step ${index} ${step.call}`).toEqual(step.response);}
    }
    if (RECORD) {fs.writeFileSync(FILE, `${JSON.stringify(script, null, 1)}\n`);}
});
