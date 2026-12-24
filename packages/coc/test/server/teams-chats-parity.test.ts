/**
 * The Teams chat methods and live events must be the same whichever process
 * serves them. `rust/server/tests/fixtures/teams-chats.json` in coc-native is
 * one conversation with the SDK's mock Teams server and the answers to it;
 * this runs it on Node's runtime, and coc-server's `tests/teams_chats.rs` runs
 * it on coc-server's. `COC_RECORD_TEAMS_CHATS=1` writes the answers from here.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { create, fromJson, toJson, type DescMessage, type DescMethod, type JsonValue } from '@bufbuild/protobuf';
import { createRouterTransport, ConnectError, Code, type HandlerContext } from '@connectrpc/connect';
import { codeToString } from '@connectrpc/connect/protocol-connect';
import { MessagingService, WatchMessagesRequestSchema, WatchMessagesResponseSchema } from '@plusplusoneplusplus/coc-api';
import { Ic3ChatClient, MockTeamsServer, overrideTeamsNatives, TeamsIc3Session } from '@plusplusoneplusplus/coc-native';
import { TeamsChatsRuntime } from '../../src/server/messaging/teams-chats-runtime';
import { createMessagingWatchHandler, registerMessagingService } from '../../src/server/rpc/messaging-service';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'teams-chats.json');
const RECORD = process.env.COC_RECORD_TEAMS_CHATS === '1';
const script: { me: string; ann: string; steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));

const token = () => `header.${Buffer.from(JSON.stringify({
    aud: 'https://ic3.teams.office.com', exp: Math.floor(Date.now() / 1000) + 3600, oid: script.me, tid: '00000000-0000-0000-0000-000000000010', name: 'Fixture',
})).toString('base64url')}.signature`;

let dataDir: string;
let runtime: TeamsChatsRuntime;
let restore: () => void;
const stop = new AbortController();
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-teams-parity-')); });
afterAll(() => {
    stop.abort();
    runtime?.dispose();
    restore?.();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

it('answers one Teams conversation as coc-server does', async () => {
    const teams = new MockTeamsServer(script.me, 'Fixture');
    teams.addUser(script.ann, 'Ann Lee');
    restore = overrideTeamsNatives({
        Ic3Session: class extends TeamsIc3Session {
            constructor(options: ConstructorParameters<typeof TeamsIc3Session>[0]) { super({ ...options, mockServer: teams }); }
        },
    });
    runtime = new TeamsChatsRuntime({
        dataDir, syncDebounceMs: 10,
        teams: { getIc3Region: () => 'amer', onIc3RegionChange: () => () => {} } as never,
        createClient: options => new Ic3ChatClient({ ...options, acquireToken: async () => token() }),
    });
    const transport = createRouterTransport(router => { registerMessagingService(router, runtime); });

    // Message ids are times: the script names them.
    const ids = new Map<string, string>();
    const real = <T>(value: T): T => JSON.parse([...ids].reduce((text, [name, id]) => text.replaceAll(`<${name}>`, id), JSON.stringify(value)));
    const named = (value: unknown): any => JSON.parse([...ids].reduce((text, [name, id]) => text.replaceAll(id, `<${name}>`), JSON.stringify(value))
        .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"<time>"'));
    const events: any[] = [];
    const call = async (name: string, request: JsonValue): Promise<unknown> => {
        const method = Object.values(MessagingService.method).find(m => m.name === name) as DescMethod & { input: DescMessage; output: DescMessage };
        try {
            const answer = await transport.unary(method as never, undefined, undefined, undefined, fromJson(method.input, request) as never);
            return toJson(method.output, answer.message as never);
        } catch (error) {
            const { code, rawMessage } = ConnectError.from(error, Code.Internal);
            return { code: codeToString(code), message: rawMessage };
        }
    };
    const until = async (ready: () => unknown | Promise<unknown>): Promise<any> => {
        for (let i = 0; i < 400; i++) {
            const found = await ready();
            if (found) {return found;}
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('waited too long');
    };
    const has = (value: unknown, text: string | undefined) => text === undefined || JSON.stringify(value).includes(text);

    for (const [index, step] of script.steps.entries()) {
        const at = `step ${index} ${JSON.stringify(step).slice(0, 120)}`;
        const message = real(`<${step.message}>`);
        if (step.chat) {teams.createChat(step.chat, step.topic, [script.ann]);}
        if (step.post) {ids.set(step.as, teams.postAs(script.ann, step.post, step.html));}
        if (step.typing) {teams.typingAs(script.ann, step.typing);}
        if (step.edit) {teams.editAs(script.ann, step.edit, message, step.html);}
        if (step.delete) {teams.deleteAs(script.ann, step.delete, message);}
        if (step.fail) {teams.failNext(step.fail);}
        if (step.signOut) {teams.signOut();}
        if (step.watch) {
            const context = { signal: stop.signal } as HandlerContext;
            void (async () => {
                for await (const event of createMessagingWatchHandler(runtime)(create(WatchMessagesRequestSchema), context)) {
                    events.push(toJson(WatchMessagesResponseSchema, event));
                }
            })();
            await until(() => teams.connections() > 0);
            // Only messages newer than the watch notify, and the mock's times are whole milliseconds.
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        if (step.event) {
            const event = await until(() => {
                const next = events.findIndex(e => has(named(e), step.event));
                return next >= 0 && named(events.splice(0, next + 1).at(-1));
            }).catch(() => { throw new Error(`no event at ${at}: ${JSON.stringify(events)}`); });
            if (RECORD) {step.response = event;} else {expect(event, at).toEqual(step.response);}
        }
        if (step.call) {
            const answer = await until(async () => {
                const got: any = await call(step.call, real(step.request));
                if (step.as && got.messageId) {ids.set(step.as, got.messageId);}
                return has(got, step.until && real(step.until)) && got;
            }).catch(() => { throw new Error(`no answer at ${at}`); });
            if (RECORD) {step.response = named(answer);} else {expect(named(answer), at).toEqual(step.response);}
        }
    }
    if (RECORD) {fs.writeFileSync(FILE, `${JSON.stringify(script, null, 1)}\n`);}
}, 60_000);
