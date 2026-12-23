// Generates golden.json from the server TypeScript that the Rust `messaging`
// command replies and notices replaced (packages/coc/src/server/messaging/*.ts
// at BASE):
//   git worktree add /tmp/base 9231ba25, build it, then
//   node generate-golden.cjs golden.json /tmp/base/packages/coc/dist/server [count]
// `count` is the number of generated topic pages; raise it for a longer
// comparison. Rust's tests/messaging_commands.rs replays it with the styling
// below: strong **x**, code `x`, escape puts \ before *.
const fs = require('fs');
const os = require('os');
const path = require('path');

const server = path.resolve(process.argv[3]);
const COUNT = Number(process.argv[4] ?? 60);
const load = name => require(path.join(server, 'messaging', name));
const local = load('local-topics.js');
const remote = load('remote-browse.js');
const target = load('chat-target.js');
const git = load('git-status.js');
const commands = load('messaging-commands.js');
const notices = load('job-notices.js');
const control = load('bot-control-metadata.js');

let seed = 0xc0c;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
}
const pick = list => list[Math.floor(random() * list.length)];

const NOW = Date.parse('2026-10-06T12:00:00Z');
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const format = { strong: t => `**${t}**`, code: t => `\`${t}\``, escape: t => t.replace(/\*/g, '\\*') };
const TITLES = [undefined, null, '', '  ', 'Fix *it*', ' a\n b\u00a0 c\ufeff', 'x'.repeat(40), 'x'.repeat(41), '👍'.repeat(45), `${'y'.repeat(38)} tail more`, 'e\u0301 '.repeat(30), 'a\u0085b'];
const STATUSES = ['running', 'queued', 'completed', 'failed', 'cancelled', 'paused', undefined, 'constructor'];
const AGES = [0, -MIN, 59_999, MIN, 59 * MIN, HOUR, 23.9 * HOUR, DAY, DAY + 1, 30 * DAY];
const at = ago => new Date(NOW - ago);
const workspaces = [{ id: 'a', name: 'Al*pha' }, { id: 'b' }, { id: 'B', name: '' }];
function topic(index) {
    return {
        id: `p${index}`, status: pick(STATUSES), title: pick(TITLES), customTitle: pick(TITLES), promptPreview: pick(TITLES),
        startTime: at(pick(AGES)), lastEventAt: pick([undefined, at(pick(AGES)), at(pick(AGES))]),
        pinnedAt: pick([undefined, undefined, undefined, '2026-10-01T00:00:00Z']), metadata: { workspaceId: pick(['a', 'b', 'B', 'gone']) },
    };
}
const ms = value => value === undefined ? null : new Date(value).getTime();
const project = t => ({
    id: t.id, status: t.status ?? null, title: t.title ?? null, custom: t.customTitle ?? null, preview: t.promptPreview ?? null,
    activity: ms(t.lastEventAt ?? t.startTime), created: ms(t.startTime), pinned: !!t.pinnedAt, workspace: t.metadata.workspaceId,
});

async function main() {
    const golden = { now: NOW, workspaces: workspaces.map(ws => ({ id: ws.id, name: ws.name ?? null })) };
    golden.local = [];
    for (let i = 0; i < COUNT; i++) {
        const topics = Array.from({ length: Math.floor(random() * 14) }, (_, n) => topic(n));
        const store = { getAllProcesses: async ({ offset, limit }) => topics.slice(offset, offset + limit) };
        const verbose = random() < 0.5, prefix = pick(['', '/']), current = `p${Math.floor(random() * 4)}`;
        const picked = await local.listLocalTopics(store, workspaces, NOW);
        golden.local.push({
            topics: topics.map(project), verbose, prefix, current, picked: picked.map(t => t.id),
            reply: await local.localTopicsReply(store, workspaces, undefined, format, () => current, NOW, verbose, prefix),
        });
    }
    golden.remote = [];
    for (let i = 0; i < COUNT; i++) {
        const topics = Array.from({ length: Math.floor(random() * 14) }, (_, n) => topic(n));
        const verbose = random() < 0.5;
        const slot = { get: () => [{ ref: '1.2', serverId: 's', server: 'dev*box', workspaceId: 'w', name: 're*po' }], set() {} };
        const directory = { listRemoteChats: async (_server, _workspace, limit) => topics.slice(0, limit) };
        golden.remote.push({ topics: topics.map(project), verbose,
            reply: await remote.listRemoteTopicsReply(directory, slot, '1.2', format, { verbose, now: NOW }) });
    }

    const servers = [{ serverId: 's:1', server: 'Dev*box', serverKind: 'ssh', online: true }, { serverId: 's2', server: 'Laptop', serverKind: 'devtunnel', online: false }, { serverId: 's3', server: 'İstanbul', serverKind: 'url', online: true }];
    const key = (id, ws) => `remote:${encodeURIComponent(id)}:${encodeURIComponent(ws)}`;
    const entries = [['s:1', 'w/1', 'Short*cuts', true], ['s2', 'w', 'Off', true], ['s:1', 'w2', 'stale', false], ['s:1', 'w3', 'ÉCLAIR', true]]
        .map(([id, ws, name, online]) => ({ type: 'repo', id: key(id, ws), name, online, serverId: id, workspaceId: ws }));
    golden.servers = servers.map(s => ({ id: s.serverId, name: s.server, kind: s.serverKind, online: s.online }));
    golden.repos = entries.map(({ serverId, workspaceId, name, online }) => ({ serverId, workspaceId, name, online }));
    golden.remotes = [];
    for (const count of [0, 1, 2, 3]) {
        let refs = [];
        const directory = { list: async () => ({ servers: servers.slice(0, count), entries }) };
        const reply = await remote.listRemotesReply(directory, { get() {}, set: value => { refs = value; } }, format);
        golden.remotes.push({ count, reply, refs });
    }
    golden.references = [];
    for (const listed of [false, true]) {
        for (const arg of ['1.1', '1.2', '1.9', '01.1', '2.1', 'short*cuts@DEV*BOX', 'éclair@dev*box', 'STALE@dev*box', 'off@laptop', 'x@nowhere', 'nope@dev*box', 'x@İSTANBUL', 'a@b@dev*box']) {
            let chosen = null;
            const directory = {
                list: async () => ({ servers, entries }),
                listRemoteChats: async (serverId, workspaceId) => { chosen = { serverId, workspaceId }; return []; },
            };
            const slot = { get: () => listed ? golden.remotes[3].refs : undefined, set() {} };
            golden.references.push({ arg, listed, reply: await remote.listRemoteTopicsReply(directory, slot, arg, format, { now: NOW }), chosen });
        }
    }

    const names = [{ id: 'ws-a', name: 'Alpha' }, { id: 'WS-B', name: 'beta' }, { id: '3' }, { id: '42', name: 'ΣΑΣ' }];
    golden.names = names.map(ws => ({ id: ws.id, name: ws.name ?? null }));
    golden.select = ['1', '2', '4', '5', '0', '01', '3', '42', 'ALPHA', 'ws-b', 'σας', 'ΣΑΣ', '', '2nd', '99999999999999999999999', 'missing'].map(arg => {
        const index = names.indexOf(target.resolveWorkspace(names, arg));
        return { arg, index: index < 0 ? null : index };
    });
    golden.topicArgs = [];
    for (const arg of ['a/x', 'b/x/y', 'x', 'gone/x', 'B/', 'a']) {
        const refs = [];
        await local.resolveLocalTopic({ getProcess: async (id, ws) => { if (!refs.some(r => r[0] === ws && r[1] === id)) refs.push([ws, id]); } }, workspaces, undefined, arg, NOW);
        golden.topicArgs.push({ arg, refs });
    }
    const context = (list) => ({ ...format, store: { getWorkspaces: async () => list }, selection: {} });
    golden.repoLists = [];
    for (const list of [[], [{ id: 'a', name: 'N*', rootPath: '/r/a' }, { id: 'b' }, { id: 'c', name: '', rootPath: '' }]]) {
        golden.repoLists.push({ repos: list.map(ws => [ws.name ?? ws.id, ws.rootPath ?? ws.id]), reply: await commands.handleMessagingCommand({ type: 'list-repos', args: '' }, context(list)) });
    }

    const windows = ['five_hour', 'seven_day', 'codex_five_hour', 'xfive_hour', 'five_hour_x', '_seven_day', 'monthly'];
    const remaining = [0, 1, 0.456, 0.005, 0.125, -0.2, 1.2, undefined, null];
    const resets = [undefined, '', 'invalid', '2026-10-06T18:00:00Z', '2026-10-06T23:30:00-05:00', '2026-10-06', '2026-10-06T18:00:00.123Z'];
    const quotas = [[], [{ id: 'codex', quotaTypes: [] }], [{ id: 'claude', quotaTypes: [{ type: 'chat', isUnlimitedEntitlement: true }] }],
        [{ id: 'a', error: 'private', quotaTypes: [{ type: 'five_hour', remainingPercentage: 1 }] }, { id: 'b', error: '', quotaTypes: [{ type: 'five_hour', remainingPercentage: 0.5 }] }]];
    for (let i = 0; i < 40; i++) quotas.push([{ id: 'p', quotaTypes: Array.from({ length: 1 + i % 3 }, () => ({
        type: pick(windows), remainingPercentage: pick(remaining), resetDate: pick(resets), isUnlimitedEntitlement: random() < 0.2 })) }]);
    golden.quotas = quotas.map(providers => ({
        providers: providers.map(p => ({ id: p.id, failed: !!p.error, windows: p.quotaTypes.map(q => ({ type: q.type, unlimited: !!q.isUnlimitedEntitlement, remaining: q.remainingPercentage ?? null, reset: q.resetDate ?? null })) })),
        reply: commands.formatQuotaReply({ providers }),
    }));

    golden.git = [];
    for (const [staged, unstaged, untracked, conflicts, ahead] of [[0, 0, 0, 0, 0], [1, 0, 2, 1, 3], [0, 2, 0, 2, 0], [0, 0, 0, 0, 1], [0, 0, 0, 0, -1], [0, 0, 0, 0, 1.5], [1, 1, 1, 1, null]]) {
        const entries = ['staged', 'unstaged', 'untracked'].flatMap((stage, i) => Array.from({ length: [staged, unstaged, untracked][i] }, () => ({ stage })));
        const read = async () => ({ entries, conflicts, trackingAvailable: ahead !== null, branch: { ahead: ahead ?? 9, trackingBranch: 'o/m' } });
        golden.git.push({ counts: [staged, unstaged, untracked, conflicts], ahead, reply: await git.localGitStatusReply([{ id: 'r', name: 'r', rootPath: '/r' }], undefined, read) });
    }
    const error = console.error;
    console.error = () => {};
    golden.gitFailures = [];
    for (const message of ['fatal: Not a git repository (or any parent)', 'ENOENT: x', 'path does not exist', 'cannot chdir to x', 'cannot change to x', 'cannot', 'No such file or directory', 'boom', '']) {
        golden.gitFailures.push({ message, reply: await git.localGitStatusReply([{ id: 'r', name: 'r', rootPath: '/r' }], undefined, async () => { throw new Error(message); }) });
    }
    golden.gitEmpty = await git.localGitStatusReply([]);
    console.error = error;

    golden.compact = [];
    const chat = { id: 'p', title: 'T *x*' };
    for (const outcome of [{ taskId: 't', result: { state: 'running' } }, { taskId: 't', result: { state: 'queued' } }, { result: {} }, { tokensBefore: 5, result: {} },
        ...[[999, 1000], [1499, 1500], [123456, 0], [999.5, 12.5]].map(([tokensBefore, tokensAfter]) => ({ tokensBefore, tokensAfter, result: {} }))]) {
        golden.compact.push({ queued: outcome.taskId ? outcome.result.state : null, before: outcome.tokensBefore ?? null, after: outcome.tokensAfter ?? null,
            reply: await commands.compactChatReply({ getProcess: async () => chat }, async () => outcome, { processId: 'p' }, '', format.escape) });
    }

    golden.notices = [];
    for (const status of ['completed', 'failed', 'cancelled', 'running']) for (const [operation, auto] of [[undefined], ['result'], ['compact'], ['compact', true]]) for (const title of ['T', 'z'.repeat(81), `${'👍'.repeat(41)}`]) {
        golden.notices.push({ status, title, operation: operation === 'compact' ? auto ? 'auto' : 'compact' : null, line: notices.formatJobNotice({ repo: 'R', title, status, operation, auto }).line });
    }
    golden.auto = await autoCompactions();

    const base = { state: 'active', source: 'teams', controllerKey: 'teams-bridge', controllerLabel: 'Teams bridge' };
    const url = externalThreadUrl => ({ ...base, externalThreadUrl });
    golden.control = [null, [], 'teams', {}, base, { ...base, state: 'released' }, { ...base, source: 'cron' }, { ...base, source: 'whatsapp' }, { ...base, controllerKey: 7 }, { ...base, controllerLabel: 'Teams bridge\n' },
        { ...base, extra: 1 }, { state: 'active', source: 'teams', controllerKey: 'teams-bridge' }, { state: 'active', source: 'whatsapp', controllerKey: 'whatsapp-bridge', controllerLabel: 'WhatsApp bridge', externalThreadUrl: 'https://web.whatsapp.com/' },
        ...['', 7, null, 'x', 'https://teams.microsoft.com/l/x?y=1', 'HTTPS://TEAMS.microsoft.com', 'http://teams.microsoft.com/', 'https://teams.microsoft.com:443/', 'https://teams.microsoft.com:8443/', 'https://a@teams.microsoft.com/', 'https://:@teams.microsoft.com/',
            'https://:p@teams.microsoft.com/', 'https://teams.microsoft.com/#', 'https://teams.microsoft.com/#x', 'https://teams.microsoft.com./', 'https://teams.microsoft.com\\x', 'https://teams.microsoft.com/a b', 'https://teams.microsoft.com/\u00a0',
            'https:teams.microsoft.com', 'https:///teams.microsoft.com/x', 'https://teams.microsoft.com.evil.example/', 'https://web.whatsapp.com/', `https://teams.microsoft.com/${'x'.repeat(2020)}`, `https://teams.microsoft.com/${'x'.repeat(2021)}`].map(url),
    ].map(value => {
        try { return { value, result: control.validateBotControlMetadata(value, () => true) }; } catch (error) { return { value, error: error.message }; }
    });
    fs.writeFileSync(process.argv[2], `${JSON.stringify(golden)}\n`);
}

/** The details of automatic compactions, read from the notices a job's end posts. */
async function autoCompactions() {
    const out = [];
    const cases = [];
    for (const status of ['running', 'cancelled', 'failed', 'completed']) for (const started of [false, true]) {
        for (const [messagesRemoved, tokensRemoved] of [[undefined, undefined], [1, 0], [2, 1234567], [-1, 1.5]]) {
            for (const outcome of [undefined, 'unsupported', 'failed', 'insufficient']) for (const paused of [false, true]) {
                if (status === 'running' && (started || outcome || paused)) continue;
                if (status !== 'completed' && messagesRemoved !== undefined) continue;
                cases.push({ status, started, messagesRemoved, tokensRemoved, outcome, paused });
            }
        }
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'messaging-golden-'));
    let n = 0;
    for (const c of cases) {
        const workspaceId = `w${n++}`, posted = [];
        const folder = path.dirname(require(path.join(server, 'paths.js')).getRepoDataPath(dir, workspaceId, 'x'));
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'messaging-job-notices-native.json'), JSON.stringify([{
            processId: 'p', workspaceId, taskId: 't', origin: { connector: 'whatsapp', chatKey: 'g' }, createdAt: new Date().toISOString(), done: [], noticeIds: [],
            pending: [{ taskId: c.status === 'running' ? 't:start' : 't', status: c.status }], autoCompact: { turnIndex: 1, ...(c.started ? { started: true } : {}) },
        }]));
        const metadata = {
            workspaceId, compaction: { taskId: 't', state: c.status, messagesRemoved: c.messagesRemoved, tokensRemoved: c.tokensRemoved },
            autoCompact: { enabled: true, thresholdTokens: 100_000, lastEvaluatedTurnIndex: 1, ...(c.outcome ? { lastResult: { turnIndex: 1, outcome: c.outcome, at: 'x' } } : {}), ...(c.paused ? { paused: { reason: 'failures', at: 'x' } } : {}) },
        };
        const jobs = new notices.MessagingJobNotices({
            dataDir: dir, store: { getProcess: async () => ({ id: 'p', metadata }), getWorkspaces: async () => [{ id: workspaceId }] }, queue: { on() {}, off() {} },
            locateAutoCompactionOrigin: async () => undefined, authorizeAutoCompactionOrigin: async () => 'ready',
        });
        jobs.register({ platform: 'whatsapp', connected: () => true, post: async (_key, notice) => { posted.push(notice.detail); return 'm'; } });
        await jobs.restore();
        jobs.dispose();
        const { readAutoCompact } = require(path.join(server, 'processes/auto-compact.js'));
        const state = readAutoCompact(metadata);
        out.push({ ...c, messagesRemoved: c.messagesRemoved ?? null, tokensRemoved: c.tokensRemoved ?? null,
            outcome: state?.lastResult?.outcome ?? null, paused: state?.paused?.reason === 'failures', detail: posted[0] ?? null });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
}
main();
