/**
 * Records `golden.json`: what coc's pre-port TypeScript answered about its
 * remote servers. `rust/core/tests/remote_servers.rs` and
 * `test/remote-servers-boundary.test.ts` replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of the coc `server/servers` files named in
 * `core::remote_servers`, from before the port (its parent commit), with
 * `isFollowUpRejection` exported too.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

let nextId = 0;
crypto.randomUUID = () => `id-${++nextId}`;
let now = 1_797_900_000_000;
Date.now = () => now;

const old = require(path.resolve(process.argv[2]));
const { NativeDatabase } = require('@plusplusoneplusplus/coc-native');
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? Number(v) : v))));
const attempt = async run => {
    try {
        return { ok: (await run()) ?? null };
    } catch (error) {
        return { error: error.message, state: error.dispatchState };
    }
};
const answer = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body,
});

const ops = [];
/** Records what `run()` answers or throws as the outcome of `op`. */
const record = async (op, run) => ops.push(plain({ op, outcome: await attempt(run) }));

async function addressing() {
    for (const [serverId, workspaceId] of [['s1', 'ws-1'], ['a:b', 'c/d e'], ["ünï!'()*~", 'a%b'], ['', 'x']]) {
        await record({ op: 'buildCloneKey', serverId, workspaceId }, () => old.buildRemoteCloneKey(serverId, workspaceId));
        await record({ op: 'chatLink', workspaceId, id: serverId }, () => old.buildChatOpenLink(workspaceId, serverId));
        await record({ op: 'chatLink', workspaceId, id: serverId, ralph: true }, () => old.buildRalphSessionOpenLink(workspaceId, serverId));
    }
    for (const value of ['remote:s1:ws-1', 'remote:a%3Ab:c%2Fd', 'remote::x', 'remote:x:', 'remote:x', 'remote:%:x', 'remote:%ff:x', 'ws-1', '', 'remote:a:b:c', 'Remote:a:b', 'remote:a+b:c']) {
        await record({ op: 'parseCloneKey', value }, () => old.parseRemoteCloneKey(value));
    }
    const servers = [{ id: '3f1c2a9e-77aa-4b1e', label: 'Build box' }, { id: 'laptop', label: 'laptop' }, { id: 'vm' }];
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `server-${i}`, label: `S${i}` }));
    for (const list of [[], servers, many]) {
        for (const serverId of ['LAPTOP', 'lapto', 'laptop-2', '3f1c2a9e', '3f1c2a9e-77aa-4b1f', 'v', '', '  ', 'nothing like it', 'server-11']) {
            await record({ op: 'unknownServer', servers: list, serverId }, () => old.unknownRemoteServerMessage(list, serverId));
        }
    }
}

async function health() {
    const target = { serverId: 's', kind: 'devtunnel', baseUrl: 'http://x', tunnelId: 't', localPort: 4000, publicUrl: 'https://p' };
    const servers = [
        { name: 'N', version: '1.2', identity: 'i', startedAt: '2026-12-22T01:00:00.500Z', chatCount: '12', commit: 'abc' },
        { name: ' ', version: 3, identity: '', startedAt: 'never', chatCount: 'many' },
        { startedAt: '2030-01-01T00:00:00Z', chatCount: 4 }, undefined, {},
    ];
    const report = (target, extra, respond) => {
        globalThis.fetch = respond;
        return record({ op: 'healthReport', target, now, ...extra }, () => old.checkRemoteServerHealth(target));
    };
    for (const server of servers) await report(target, { server }, async () => answer({ server }));
    await report(target, { error: 'HTTP 503' }, async () => answer({}, 503));
    await report(target, { error: 'boom' }, async () => { throw new Error('boom'); });
    for (const lastError of [undefined, 'why', '']) await report({ serverId: 's', kind: 'ssh', localPort: 1, lastError }, {}, undefined);
}

const remote = { id: 's1', label: 'Box', kind: 'ssh', effectiveUrl: 'http://box', serverIdentity: 'ident' };
/** The directory over one remote whose calls `respond(url, body)` answers. */
function directory(respond, server = remote, more = {}) {
    return old.createWorkspaceDirectory({
        store: { getWorkspaces: async () => [] }, remoteServers: { list: () => [server] },
        lastKnownCache: new Map(), fetchImpl: async (url, init) => respond(String(url), init?.body ? JSON.parse(init.body) : undefined),
        ...more,
    });
}

async function listings() {
    const workspaces = [{ id: 'ws-1', name: 'One', rootPath: '/p' }, { id: 'ws-2' }, { id: 'v', name: 'V', virtual: true }, { id: 'group-a', name: 'A', virtual: true }, { id: 'group-b' }, { id: 'ws-1', name: 'Again' }];
    await record({ op: 'localEntries', workspaces }, async () =>
        (await old.createWorkspaceDirectory({ store: { getWorkspaces: async () => workspaces } }).list()).entries);
    const repos = [...workspaces, { id: 5 }, { name: 'no id' }];
    const projects = [
        ['group-a', { project: { repos: [{ id: 'ws-1' }, { id: 'gone' }, { id: 7 }, {}], projectChatId: 'chat-1' } }],
        ['group-b', undefined],
    ];
    for (const server of [remote, { id: 's:2', kind: 'url', effectiveUrl: 'http://two' }]) {
        const respond = async (url, body) => {
            if (url.endsWith('/ListRepos')) return answer({ repos });
            const project = projects.find(([id]) => id === body.id)[1];
            return project ? answer(project) : answer({}, 500);
        };
        await record({ op: 'remoteEntries', server, repos, projects }, async () => (await directory(respond, server).list()).entries);
    }
    const entries = [{ id: 'a', server: 'Old', online: true, serverIdentity: 'ident' }, { id: 'b', server: 'Old', online: true, serverIdentity: 'other' }, { id: 'c', server: 'Old', online: true }];
    const cache = { get: () => entries, set() {} };
    const { serverIdentity: _, ...unidentified } = remote;
    for (const current of [remote, unidentified, undefined]) {
        // Listed once before the read, and as `current` once it failed.
        let calls = 0;
        const remoteServers = { list: () => (calls++ === 0 ? [remote] : current ? [current] : []) };
        await record({ op: 'lastKnownEntries', entries, server: remote, current }, async () =>
            (await directory(async () => answer({}, 500), remote, { remoteServers, lastKnownCache: cache }).list()).entries);
    }
}

async function git() {
    const rows = [
        { id: 'w', isGitRepo: true }, { id: 'w' }, { id: 'w', isGitRepo: false, virtual: true }, { id: 'other', isGitRepo: true },
    ];
    const statuses = [
        { isGitRepo: true, branch: 'main', upstream: 'origin/main', ahead: 2, behind: '3' },
        { isGitRepo: true, dirty: true, branch: '', upstream: 'origin/main', ahead: -1 },
        { isGitRepo: true, detached: true, branch: 'x', upstream: 'u' }, { isGitRepo: true, branch: 'b', upstream: 'u' },
        { isGitRepo: true, branch: 'b', upstream: 'u', ahead: 1.5 }, { isGitRepo: true, branch: 'b' },
        { isGitRepo: false }, { isGitRepo: true, error: true }, 'nope', undefined,
    ];
    const summary = (row, status) => directory(async (_url, body) =>
        answer({ repos: body.all ? [row] : [{ id: 'w', git: status }] }))
        .getGitSummary({ id: 'remote:s1:w', online: true }, new AbortController().signal);
    for (const row of rows.slice(1)) {
        await record({ op: 'remoteGitRepo', repos: [row], workspaceId: 'w' }, () => summary(row));
    }
    for (const status of statuses) {
        await record({ op: 'remoteGitSummary', repos: [{ id: 'w', git: status }], workspaceId: 'w' }, () => summary(rows[0], status));
    }
}

async function admission() {
    /** Starts a chat whose request is answered by `created`; keeps what was posted. */
    const start = async (body, kind, created) => {
        let posted;
        const chat = await directory(async (url, sent) => {
            if (url.endsWith('/api/health')) return answer({ serverIdentity: 'ident' });
            if (sent?.ralph?.capabilities) return answer({ ralph: { capabilities: { version: 1, grilling: true } } });
            posted = sent;
            return created();
        }).startRemoteChat({ serverId: 's1', kind, body }).then(result => ({ result }), error => ({ error }));
        return { ...chat, posted };
    };
    const bodies = [
        { goalSpec: 'g', workspaceId: 'w', config: { model: 'm', effortTier: 'low' }, reasoningEffort: 'high', provider: 'claude', title: 't' },
        { goalSpec: 'g', entryPoint: 'grill', autoProviderRouting: true, worktree: { branch: 'b' }, requestId: 'r', spawnedFromProcessId: 'p', folderPath: '/f', workingDirectory: '/w', effortTier: 'x', config: 'no', title: '' },
        { goalSpec: undefined, worktree: 'no', autoProviderRouting: 'yes', config: { reasoningEffort: 'low', effortTier: '' }, effortTier: 'high' },
    ];
    for (const body of bodies) {
        const { posted } = await start(body, 'ralph', () => answer({ ralph: { chatId: 'c', sessionId: 's', phase: 'grilling' } }));
        await record({ op: 'ralphLaunch', body }, () => posted.ralph.launch);
    }
    const long = 'x'.repeat(513);
    const settle = ({ result, error }) => {
        if (error) throw error;
        const { serverIdentity: _, ...ids } = result;
        return ids;
    };
    for (const grilling of [false, true]) {
        for (const reply of [{ chatId: 'c', sessionId: 's', phase: 'grilling' }, { chatId: 'c', phase: 'grilling' }, { chatId: 'c', sessionId: 's', phase: 'running' }, { chatId: 'c' }, { sessionId: 's' }, { chatId: ' ' }, { chatId: long }, { chatId: 'c', sessionId: 4 }, undefined]) {
            await record({ op: 'admittedChat', ralph: true, grilling, label: 'Box', answer: reply }, async () =>
                settle(await start({ goalSpec: 'g', ...(grilling ? { entryPoint: 'grill' } : {}) }, 'ralph', () => answer({ ralph: reply }))));
        }
    }
    for (const reply of [{ id: 'queue_1' }, { id: 'plain' }, { queue: { id: '2' }, id: 'queue_9' }, { queue: { id: 'queue_3' } }, { queue: { id: '' } }, { queue: { id: 5 } }, { queue: { id: long } }, { queue: { id: 'x'.repeat(508) } }, {}, undefined]) {
        await record({ op: 'admittedChat', ralph: false, grilling: false, label: 'Box', answer: reply }, async () =>
            settle(await start({ payload: {} }, 'queue', () => answer({ chat: reply }))));
    }
    for (const status of [400, 404, 408, 409, 429, 499, 500, 501, 503]) {
        const { error } = await start({ payload: {} }, 'queue', () => answer({}, status));
        await record({ op: 'refusal', label: 'Box', status }, () => ({ message: error.message, dispatchState: error.dispatchState }));
    }
    const { error } = await start({ payload: {} }, 'queue', () => { throw new Error('http://private'); });
    await record({ op: 'refusal', label: 'Box' }, () => ({ message: error.message, dispatchState: error.dispatchState }));
}

async function capacity() {
    for (const status of ['online', 'connecting', 'idle', undefined, 'failed', 'offline', 'checking']) {
        await record({ op: 'connection', status }, () => old.toConnection(status));
    }
    const GB = 1024 ** 3;
    const load = { cpus: 4, loadAvg1m: 0.5, totalMemBytes: 15.66 * GB, availableMemBytes: 8.25 * GB, busySandboxes: 0, maxBusy: 2, minAvailableMemBytes: 2 * GB };
    const loads = [load, { ...load, busySandboxes: 2 }, { ...load, busySandboxes: 1, maxBusy: 1, cpus: 1 }, { ...load, availableMemBytes: 1.04 * GB }, { ...load, availableMemBytes: undefined }, { ...load, availableMemBytes: 0, minAvailableMemBytes: 0 }];
    for (const load of loads) await record({ op: 'hostBusy', load }, () => old.hostBusyReason(load));
    const status = {
        state: 'ok', capacity: { max: 8, active: 1 }, perRepo: { max: 5, used: {} }, disk: { freeBytes: 99.95 * GB, minFreeBytes: 10 * GB, cacheBytes: 123456789, path: '/secret' },
        cachedRepos: ['github.com/a/b'], auth: [{ host: 'github.com', signedIn: true }],
    };
    for (const each of [status, { ...status, host: load }, { ...status, host: loads[4], disk: { minFreeBytes: 0, cacheBytes: 0 } }]) {
        await record({ op: 'sandboxCapacity', status: each }, () => old.summarizeSandboxStatus(each));
    }
}

async function actions() {
    const servers = [{ id: 'a', label: 'Box', kind: 'ssh' }, { id: 'b', kind: 'devtunnel' }, { id: 'c', label: 'Url', kind: 'url' }];
    const answers = [
        [{ status: 'online' }, { status: 'online', error: 'old' }], [{ status: 'failed', lastError: 'no route' }, undefined],
        [{ status: 'online' }, { status: 'checking' }], [undefined, undefined], [{ lastError: 'x' }, { status: 'offline', error: '' }],
        [{ status: 'idle' }, { status: 'offline', error: 'down' }],
    ];
    for (const [runtime, health] of answers) {
        const update = old.createServerActions({ remoteServers: { list: () => servers, reconnect: async () => runtime, healthById: async () => health } });
        await record({ op: 'serverActionResult', server: servers[0], name: 'Box', action: 'reconnect', runtime, health }, () => update('a', 'reconnect'));
    }
    for (const [serverId, action, gap] of [['a', 'reconnect'], ['b', 'reconnect'], ['c', 'reconnect'], ['local', 'reconnect'], ['x', 'reconnect'], ['a', 'reboot'], ['a', 'reconnect', 1], ['b', 'reconnect', 28_500], ['a', 'reconnect', 30_000]]) {
        let t = 1000;
        const update = old.createServerActions({ now: () => t, remoteServers: { list: () => servers, reconnect: async () => undefined, healthById: async () => undefined } });
        if (gap !== undefined) {
            await update(serverId, action);
            t += gap;
        }
        await record({ op: 'serverAction', action, actions: ['reconnect'], serverId, server: servers.find(s => s.id === serverId), last: gap === undefined ? undefined : 1000, now: t, minIntervalMs: 30_000 },
            async () => (await update(serverId, action)).name);
    }
}

async function sandboxes() {
    const at = (seconds, nanos = 0) => ({ seconds: BigInt(seconds), nanos });
    const sandbox = {
        id: 'sb1', title: 'T', state: 2, local: true, branch: 'b', repos: ['r'], repoDetails: [], pullRequests: [], sizeBytes: 0n, error: '',
        chats: [{ status: 'running' }, { status: 'queued', waitingOnYou: true }, { status: 'completed', pendingQuestions: 2 }, { status: 'failed', pendingQuestions: 0 }],
    };
    const rows = [
        sandbox,
        { ...sandbox, state: 4, local: false, serverLabel: 'L', serverId: 'S', projectName: 'P', projectId: 'pid', sizeBytes: 1_650_000_000n, activityAt: at(1_797_900_000, 123_456_789), error: 'bad' },
        { ...sandbox, state: 3, local: false, serverId: 'S', projectId: 'pid', updatedAt: at(5), createdAt: at(1), pullRequests: [{ repo: 'r', url: 'u', state: 1 }, { repo: 'r', url: 'u2', state: 0 }] },
        { ...sandbox, state: 1, local: false, origin: { server: 'O', project: 'op' }, createdAt: at(1), repoDetails: [{ pullRequest: { repo: 'r', url: 'u', state: 3 } }, {}, { pullRequest: { repo: 'q', url: 'v', state: 4 } }] },
        { ...sandbox, state: 5, local: false, chats: [], pullRequests: [{ repo: 'r', url: 'u', state: 2 }] }, { ...sandbox, state: 0 },
    ];
    for (const row of rows) await record({ op: 'sandboxRow', sandbox: row }, () => old.sandboxRow(row));

    const servers = [{ id: 'a', label: 'Box', status: 'online', effectiveUrl: 'http://a' }, { id: 'b', status: 'idle' }, { id: 'c', label: 'C', status: 'online' }, { id: 'd', status: 'failed', effectiveUrl: 'http://d' }];
    const requests = [
        ['list'], ['list', 'a'], ['list', ' a '], ['list', 'b'], ['list', 'c'], ['list', 'd'], ['list', 'x'], ['close', 'local', 'sb1'],
        ['delete', 'a', ' sb1 '], ['delete', 'a', 'a/b'], ['close', '', ''], ['close', 'x'], ['burn', 'a', 'sb1'],
    ];
    for (const [action, server, id] of requests) {
        const seen = { sandbox: (id ?? '').trim(), effectiveUrl: undefined };
        const client = { listSandboxes: async () => ({ sandboxes: [] }), getSandbox: async () => ({}), updateSandbox: async () => ({ sandbox }), deleteSandbox: async () => ({ sandbox }) };
        const manage = old.createSandboxActions({ remoteServers: { list: () => servers }, localClient: () => client, remoteClient: url => { seen.effectiveUrl = url; return client; } });
        await record({ op: 'sandboxRequest', action, actions: ['list', 'close', 'delete'], server, sandbox: id, servers }, async () => {
            const result = await manage({ action, server, sandbox: id });
            return { server: result.server, ...seen };
        });
    }
    const chat = { chatId: 'c1', title: 'T', pendingQuestions: 2, more: 1 };
    const repo = { name: 'r', uncommitted: true, unpushedCommits: 3, path: '/secret' };
    for (const closeCheck of [undefined, { running: [], waiting: [], repos: [] }, { running: [chat, { chatId: 'c2', title: '' }], waiting: [chat], repos: [] }, { repos: [repo] }]) {
        const client = { getSandbox: async () => ({ closeCheck }), deleteSandbox: async () => ({ sandbox }) };
        await record({ op: 'sandboxBlockers', closeCheck }, async () =>
            (await old.createSandboxActions({ localClient: () => client })({ action: 'delete', server: 'local', sandbox: 'sb1' })).blockers);
    }
}

/** Changes to one saved list, with the answer or error of each and the list after. */
async function savedServers() {
    const store = new old.RemoteServerStore(new NativeDatabase(':memory:'));
    const steps = [];
    const step = async (op, run) => {
        now += 1000;
        steps.push(plain({ ...op, now, outcome: await attempt(run), list: store.list() }));
    };
    const create = input => step({ do: 'create', input, id: `id-${nextId + 1}` }, () => store.create(input));
    const update = (id, input) => step({ do: 'update', id, input }, () => store.update(id, input));
    const remember = (server, identity) => step({ do: 'remember', server, identity }, () => { store.rememberSshIdentity(server, identity); });
    const label = 'L';
    const first = nextId + 1;
    const created = [{ kind: 'url', label: ' A ', url: ' HTTP://Example.test/base// ' }, { kind: 'devtunnel', label, tunnelId: ' my.tunnel-1 ' }, { kind: 'ssh', label, host: ' user@box ', localPort: '4001x' }, { kind: 'url', label, url: 'https://x.test:443?q=1' }];
    for (const input of created) await create(input);
    const bad = [
        null, [], 'x', {}, { kind: 'ftp', label }, { kind: 'url' }, { kind: 'url', label: ' ' }, { kind: 'url', label }, { kind: 'url', label, url: ' / ' },
        { kind: 'url', label, url: 'nope' }, { kind: 'url', label, url: 'ftp://x' }, { kind: 'devtunnel', label, tunnelId: 3 }, { kind: 'devtunnel', label, tunnelId: '' },
        { kind: 'devtunnel', label, tunnelId: '-a' }, { kind: 'devtunnel', label, tunnelId: 'a'.repeat(129) }, { kind: 'ssh', label }, { kind: 'ssh', label, host: ' ' },
        ...[undefined, 0, 65536, 1.5, 'x', '-1', null].map(localPort => ({ kind: 'ssh', label, host: 'h', localPort })),
    ];
    for (const input of bad) await create(input);
    const [url, tunnel, ssh] = [0, 1, 2].map(i => `id-${first + i}`);
    const saved = store.get(ssh);
    await remember(saved, 'identity-1');
    await remember(saved, 'identity-1');
    await remember({ ...saved, localPort: 9 }, 'identity-2');
    for (const [id, input] of [
        [ssh, { label: 'renamed' }], [ssh, { localPort: 4001 }], [ssh, { localPort: 4002 }], [url, { label: 'B', url: 'http://b.test/' }], [url, { kind: 'ssh' }],
        [url, { kind: 'ssh', host: 'h' }], [url, { kind: 'devtunnel' }], [url, { kind: 'devtunnel', tunnelId: 'tt' }], [url, { kind: 'url' }], [tunnel, { tunnelId: 'other' }],
        [tunnel, { kind: 'ssh', host: 'h', localPort: 5 }], [tunnel, {}], [tunnel, { kind: 'x' }], [tunnel, { label: 1 }], [tunnel, { nothing: 1 }], ['missing', { label }], [tunnel, null],
    ]) await update(id, input);
    for (const id of [ssh, 'missing', ssh]) await step({ do: 'remove', id }, () => store.remove(id));
    return steps;
}

/** A server's runtime from its connector's state, before and after a health answer. */
async function runtimes() {
    const servers = [{ id: 'u', kind: 'url', label: 'U', url: 'http://x' }, { id: 't', kind: 'devtunnel', label: 'T', tunnelId: 'tt' }, { id: 's', kind: 'ssh', label: 'S', host: 'h', localPort: 7 }];
    const states = [
        { status: 'online', effectiveUrl: 'http://x', port: 5, publicUrl: 'https://p', lastChecked: 1 }, { status: 'failed', lastError: 'e', lastChecked: 2 },
        { status: 'online', effectiveUrl: 'http://moved' },
    ];
    const cases = [];
    for (const server of servers) {
        for (const state of server.kind === 'url' ? [undefined] : server.kind === 'ssh' ? [...states, undefined] : states) {
            for (const respond of [async () => answer({ server: { identity: 'i' } }), async () => answer({}, 500)]) {
                let live = { ...states[0] };
                const connector = { getState: () => live, connect: async () => {}, reconnect: async () => {} };
                const service = new old.RemoteServerRuntimeService({ store: { list: () => [server], get: () => server }, connector, sshConnector: connector });
                globalThis.fetch = respond;
                const read = () => {
                    live = state;
                    const runtime = service.toRuntime(server);
                    live = { ...states[0] };
                    return runtime;
                };
                const before = read();
                const health = await service.healthForServer(server);
                cases.push({ server, state, before, health, after: read() });
            }
        }
    }
    return plain(cases);
}

void (async () => {
    for (const group of [addressing, health, listings, git, admission, capacity, actions, sandboxes]) await group();
    const followUpRejected = [undefined, 200, 400, 404, 408, 409, 499, 500, 501, 503].map(status => ({ status, rejected: status !== undefined && old.isFollowUpRejection(status) }));
    const golden = { ops, saved: await savedServers(), runtimes: await runtimes(), followUpRejected };
    const lines = Object.entries(golden).map(([key, rows]) => `${JSON.stringify(key)}: [\n${rows.map(row => JSON.stringify(row)).join(',\n')}\n]`);
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `{\n${lines.join(',\n')}\n}\n`);
    console.log(ops.length, golden.saved.length, golden.runtimes.length);
})();
