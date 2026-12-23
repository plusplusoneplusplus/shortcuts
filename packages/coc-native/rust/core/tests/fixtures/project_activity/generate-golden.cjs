/**
 * Records `golden.json`: what coc's pre-port TypeScript answered for the
 * project activity operations and for one page of the aggregated chat list.
 * `rust/core/tests/project_activity.rs` and `test/project-activity-boundary.test.ts`
 * replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/workspaces` files named in
 * `core::project_activity`, from before the port (its parent commit), with
 * `githubSummary`, `values`, `rankByQuery` and `fetchAdoRepos` exported too.
 */

const fs = require('node:fs');
const path = require('node:path');

const old = require(path.resolve(process.argv[2]));
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

let seed = 20261222;
const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = list => list[Math.floor(random() * list.length)];
const chance = p => random() < p;

const ops = [];
/** Records `run()` as the answer to `op`; `posix` for answers that hold POSIX paths. */
const record = (op, run, extra = {}) => ops.push(plain({ ...extra, op, result: run() ?? null }));

// ---------------------------------------------------------------- MCP servers

const local = { command: './bin/server', args: ['-x'], env: { TOKEN: 'secret-a' } };
const configs = [
    { type: 'http', url: 'https://mcp.example.test', headers: { A: '1' } },
    { command: 'npx', args: ['server'] },
    local,
    { ...local, type: 'local', cwd: 'tools' },
    { type: 'stdio', command: '/usr/bin/tool', cwd: '/abs', tools: ['a', 'b'] },
    { b: 1, command: 'node', a: { z: 1, y: [{ d: 1, c: null }] }, type: null },
    { url: 'https://no-type.example.test' },
];
for (const config of configs) {
    record({ op: 'anchorMcpServer', config, rootPath: '/repos/one' }, () => old.anchorStdioServer(config, '/repos/one'), { posix: true });
    record({ op: 'mcpFingerprint', config }, () => old.mcpConnectionFingerprint(config));
}
const members = [
    { workspaceId: 'a', name: 'A', rootPath: '/repos/a', servers: { shared: configs[0], own: local, off: configs[1], 'constructor-like': configs[1] }, enabledMcpServers: ['shared', 'own', 'constructor-like'] },
    { workspaceId: 'b', rootPath: '/repos/b', servers: { shared: { headers: { A: '1' }, url: configs[0].url, type: 'http' }, own: local }, enabledMcpServers: null },
    { workspaceId: 'c', name: 'C', rootPath: '/repos/c', servers: { shared: { ...configs[0], headers: { A: '2' } }, extra: configs[4] }, enabledMcpTools: { extra: ['b', 'z'], shared: [] } },
];
const merges = [
    { global: { g: configs[1], shared: configs[1] }, workspace: {}, workspaceRoot: '/root' },
    { global: { g: configs[1], shared: configs[1] }, workspace: { own: configs[0], w: { ...configs[1], enabled: false } }, workspaceRoot: '/root', members },
    { global: {}, workspace: {}, workspaceRoot: '/root', members: [] },
    { global: { x: configs[4] }, workspace: { x: configs[1] }, workspaceRoot: '/root', members: [...members].reverse() },
];
for (const input of merges) {
    record({ op: 'mergeMcpServers', ...input }, () => old.mergeWorkspaceMcpServers(input), { posix: true });
    const servers = old.mergeWorkspaceMcpServers(input);
    for (const [allowed, tools] of [[null, null], [['shared', 'extra', 'x'], { extra: ['a', 'b'], shared: ['q'], x: [] }], [[], undefined], [undefined, { g: ['t'], own: ['u'] }]]) {
        record({ op: 'runtimeMcpServers', servers, enabledMcpServers: allowed, enabledMcpTools: tools }, () => old.toRuntimeMcpServers(servers, allowed, tools));
    }
}

// ---------------------------------------------------------------- feed query

for (const text of ['', 'limit=0', 'limit=abc', 'limit=1.5', 'limit=', 'limit=900', 'limit=1e1', 'limit=0x10', 'statuses=done', 'statuses=queued,running,queued', 'statuses=',
    'archived=yes', 'archived=only&type=chat&q=+hello++', 'q=%20', 'owners=b,,a,b,%20c%20&cursor=abc', 'owners=,&type=&cursor=', 'limit=5&limit=6']) {
    const params = new URLSearchParams(text);
    record({ op: 'parseFeedQuery', params: [...params] }, () => {
        try {
            return { query: old.parseRepoGroupChatFeedQuery(params) };
        } catch (error) {
            return { invalid: error.message };
        }
    });
}

// ---------------------------------------------------------------- group search

for (const [counts, cap] of [[[], 5], [[10, 10], 5], [[3, 100, 100], 50], [[1, 1, 1], 500], [[9, 9, 9], 10], [[9, 9], 0], [[4, 0, 8], -3], [[500, 500, 7, 90], 500]]) {
    record({ op: 'apportion', counts, cap }, () => old.apportionMatchQuota(counts, cap));
}
const people = [
    { workspaceId: 'a', name: 'Alpha', rootPath: '/home/x/alpha' },
    { workspaceId: 'gone', stale: true, staleReason: 'workspace-removed' },
    { workspaceId: 'b', name: 'Beta', rootPath: 'C:\\code\\beta' },
    { workspaceId: 'moved', name: 'Moved', rootPath: '/home/x/moved', stale: true, staleReason: 'path-missing' },
    { workspaceId: 'c', name: 'Gamma', rootPath: '/home/x/gamma' },
];
const pending = [];
for (const [searches, limit, list] of [
    [[{ matches: 3, truncated: false }, { matches: 0, truncated: false }, { matches: 9, truncated: true }], 6, people],
    [[{ matches: 1, truncated: false }, { error: 'fatal: C:\\code\\beta and C:/code/beta are bad', unavailable: false }, { error: 'not a repo: /home/x/gamma', unavailable: true }], 500, people],
    [[{ error: 'x', unavailable: false }], 10, [people[0]]],
    [[], 10, [people[1], people[3]]],
    [[{ matches: 2, truncated: false }], 500, [people[0]]],
]) {
    const answers = list.filter(m => !m.stale).map((m, i) => [m.workspaceId, searches[i]]);
    const service = {
        async searchContent(id) {
            const search = new Map(answers).get(id);
            if (search.error === undefined) return { matches: Array.from({ length: search.matches }, (_, i) => i), truncated: search.truncated };
            throw search.unavailable ? new old.TrackedContentSearchUnavailableError(search.error) : new Error(search.error);
        },
    };
    pending.push(async () => {
        const answer = await old.searchRepoGroupContent({ members: list, service, query: 'q', options: {}, limit });
        const live = list.filter(m => !m.stale);
        answer.members = answer.members.map(({ matches, ...m }) => ({ ...m, index: live.findIndex(l => l.workspaceId === m.workspaceId), keep: matches.length }));
        record({ op: 'contentSearch', members: list, searches, limit }, () => answer);
    });
}
for (let round = 0; round < 6; round++) {
    const live = people.filter(m => !m.stale);
    const searches = live.map(() => (chance(0.2) ? null : Array.from({ length: Math.floor(random() * 6) }, (_, i) => [pick([0, 1, 2]), pick([1, 1.5, 2]), pick([3, 4]), pick([5, 6]), i])));
    const limit = pick([3, 50]);
    pending.push(async () => {
        const service = {
            async searchFilesRanked(id) {
                const at = live.findIndex(m => m.workspaceId === id);
                if (!searches[at]) throw new Error('failed');
                return searches[at].map(([tier, score, targetLen, pathLen, snapshotIndex], i) => ({ path: `${at}/${i}`, score, indices: [], ranking: { tier, targetLen, pathLen, snapshotIndex } }));
            },
        };
        const { results, ...summary } = await old.searchRepoGroup(people, service, 'q', limit, false);
        record({ op: 'rankNames', memberCount: people.length, searches, limit }, () => ({ ...summary, picks: results.map(r => r.path.split('/').map(Number)) }));
    });
}

// ---------------------------------------------------------------- archiving

const day = n => new Date(Date.UTC(2026, 10, n)).toISOString();
{
    const entries = [];
    for (let i = 0; i < 60; i++) {
        entries.push({
            id: `c${i}`, status: pick(['completed', 'completed', 'failed', 'cancelled', 'running']), startTime: day(1),
            ...(chance(0.8) ? { endTime: day(2 + Math.floor(random() * 25)) } : {}), ...(chance(0.3) ? { lastEventAt: day(3) } : {}), ...(chance(0.5) ? { activityAt: day(2 + Math.floor(random() * 25)) } : {}),
            ...(chance(0.1) ? { archived: true } : {}), ...(chance(0.1) ? { pinnedAt: day(4) } : {}), ...(chance(0.1) ? { botControl: true } : {}),
            ...(chance(0.1) ? { pendingAskUserCount: 1 } : { pendingAskUserCount: 0 }), ...(chance(0.1) ? { openDecisionCount: 2 } : {}),
            ...(chance(0.3) ? { resolution: { resolved: chance(0.7), at: day(10 + Math.floor(random() * 15)) } } : {}),
        });
    }
    const group = { adoptedAt: day(8), orchestratorProcessId: 'c3', threadMarks: { c5: { resolved: true, at: day(9) }, c6: { resolved: true, at: 'bad' }, c7: { resolved: false, at: day(9) } } };
    for (const g of [group, { ...group, adoptedAt: undefined }, {}]) {
        const cutoff = Date.UTC(2026, 10, 18);
        pending.push(async () => {
            const archived = [];
            await old.archiveResolvedThreads({
                dataDir: '', settings: () => ({ enabled: true, days: 1 }), now: () => cutoff + 86400000, readActiveIds: async () => new Set(['c10', 'c11']), readGroup: () => g,
                pullRequestTaskIds: () => new Set(), batchSize: 1000,
                store: { getWorkspaces: async () => [{ id: 'group-p' }], getProcessSummaries: async () => ({ entries }), archiveProcesses: ids => archived.push(...ids) },
            });
            record({ op: 'dueThreads', entries, group: g, active: ['c10', 'c11'], cutoff }, () => archived);
        });
    }
}

// ---------------------------------------------------------------- usage

const usage = (input, output, extra = {}) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 3, cacheWriteTokens: 1, totalTokens: input + output, turnCount: 2, ...extra });
const usageChats = [
    { id: 'p1', customTitle: '  Main  ', workspaceId: 'group-p', projectChat: true, startedAt: 1e12, model: 'gpt-5', usage: usage(1000, 200), boundPullRequests: 2, pullRequests: [{ merged: true, additions: 5, deletions: 1 }], artifacts: 1 },
    { id: 'p2', title: 'Thread', workspaceId: 's1', projectChat: false, startedAt: 2e12, linkId: 'l1', model: 'claude-sonnet-4.6', usage: usage(9000, 10, { actualUsdCost: 0.5 }), boundPullRequests: 0, pullRequests: [{ merged: false, additions: 0, deletions: 0 }, { merged: true, additions: 7, deletions: 9 }], artifacts: 0 },
    { id: 'p3', promptPreview: 'Hi', workspaceId: 's1', projectChat: false, linkId: 'l1', provider: 'codex', usage: usage(1, 1), boundPullRequests: 0, pullRequests: [], artifacts: 4 },
    { id: 'p4', workspaceId: '', projectChat: false, model: 'gpt-5', usage: usage(500, 700), boundPullRequests: 0, pullRequests: [], artifacts: 0 },
    { id: 'none', title: 'No usage', workspaceId: 's1', projectChat: false, boundPullRequests: 5, pullRequests: [], artifacts: 1 },
];
/** The old module, reading `chats` as stored processes. */
const usageOps = (chats, extra = {}) => {
    const byId = new Map(chats.map(c => [c.id, c]));
    const processes = chats.map(c => ({
        id: c.id, customTitle: c.customTitle, title: c.title, promptPreview: c.promptPreview, startTime: c.startedAt && new Date(c.startedAt), cumulativeTokenUsage: c.usage,
        metadata: { workspaceId: c.workspaceId, model: c.model, provider: c.provider },
    }));
    const ofWorkspace = ws => processes.filter(p => p.metadata.workspaceId === ws);
    const bindings = { all: (...ids) => ids.map(id => ({ task_id: id, n: byId.get(id)?.boundPullRequests ?? 0 })) };
    return old.createProjectUsageOps({
        dataDir: '/nonexistent',
        store: { getAllProcesses: async ({ workspaceId, ids }) => (ids ? processes : ofWorkspace(workspaceId)), getDatabase: () => ({ prepare: () => bindings }) },
        pullRequests: { forChat: id => byId.get(id).pullRequests.map(pr => ({ state: pr.merged ? old.PullRequestState.MERGED : 0, diffStats: pr })), refresh: async () => {} },
        artifactsIn: ws => chats.filter(c => c.workspaceId === ws).flatMap(c => Array.from({ length: c.artifacts }, () => ({ processId: c.id }))),
        projectChatId: () => 'p1',
        ...extra,
    });
};
const times = u => ({ ...u, threads: u.threads.map(t => ({ ...t, startedAt: t.startedAt?.getTime() })) });
pending.push(async () => {
    // Chats named by id carry no link and are never the project chat.
    const named = usageChats.map(({ linkId, ...c }) => ({ ...c, projectChat: false }));
    const answered = await usageOps(named).chatsUsage(named.map(c => c.id), 0);
    record({ op: 'usageSummary', chats: named }, () => times(answered));
    record({ op: 'usageSummary', chats: [] }, () => old.emptyUsage());
    const links = [
        { serverId: 'far', serverLabel: 'Far', baseUrl: 'x', processId: 'p2', linkId: 'r2', title: 'Far thread', pullRequests: 6, mergedPullRequests: 0, workspaceId: 'w' },
        { serverId: 'far', serverLabel: 'Far', baseUrl: 'x', processId: 'p4', workspaceId: 'w' },
        { serverId: 'zed', processId: 'q', workspaceId: 'w' },
        { serverId: 'down', serverLabel: 'Down', baseUrl: 'y', processId: 'q2', workspaceId: 'w' },
    ];
    const reply = { ...answered, threads: answered.threads.map(({ artifacts, ...t }) => (t.chatId === 'p4' ? { ...t, title: '' } : { ...t, artifacts })) };
    const home = usageChats.slice(0, 3);
    const ops2 = usageOps(home, { localThreads: async () => [{ workspaceId: 's1', linkId: 'l1' }], remoteThreads: async () => links, remoteUsage: async url => { if (url === 'y') throw new Error('down'); return reply; } });
    const localOnly = await usageOps(home, { localThreads: async () => [{ workspaceId: 's1', linkId: 'l1' }] }).projectUsage('group-p', 0);
    record({ op: 'usageSummary', chats: home }, () => times(localOnly));
    const merged = await ops2.projectUsage('group-p', 0);
    const servers = [
        { label: 'Far', usage: times(reply), threads: links.slice(0, 2) }, { label: 'zed', threads: [links[2]] }, { label: 'Down', threads: [links[3]] },
    ];
    record({ op: 'mergeUsage', local: times(localOnly), servers, fileCount: 0, fileBytes: 0 }, () => times(merged));
});

// ---------------------------------------------------------------- remote repo lists

const repo = (name, extra = {}) => ({ full_name: name, clone_url: `https://github.com/${name}.git`, html_url: `https://github.com/${name}`, default_branch: 'main', private: false, pushed_at: day(3), ...extra });
const list = [repo('acme/Widgets'), repo('acme/api', { private: 'yes', html_url: '', default_branch: null }), repo('zed/widgets-old'), { full_name: 'acme/no-url' }, repo('zed/other', { pushed_at: undefined })];
/** `listGitHubRepos` after its request, from the parts the old file had. */
const github = (listed, query, exact) => {
    const repos = (Array.isArray(listed) ? listed : []).map(old.githubSummary).filter(Boolean);
    const matches = query ? repos.filter(r => r.name.toLowerCase().includes(query)) : repos;
    const lookUp = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(query) && !matches.some(r => r.name.toLowerCase() === query);
    const found = exact && old.githubSummary(exact);
    return { repos: found ? [found, ...matches] : matches, lookUp };
};
for (const [listed, query, exact] of [[list, ''], [list, 'widgets'], [list, 'acme/widgets'], [list, 'acme/new'], [list, 'acme/a', repo('acme/a')], [list, 'acme/a', { message: 'x' }], [{ message: 'bad' }, 'a']]) {
    record({ op: 'githubRepos', list: listed, query, exact }, () => github(listed, query, exact));
}
const names = { value: [{ name: 'beta' }, { name: 'Alpha' }, { name: 3 }, { accountName: 'x' }, { name: 'älpha' }, { name: 'alpha' }] };
for (const json of [names, {}, null]) {
    record({ op: 'adoNames', json, key: 'name' }, () => old.values(json).map(p => p.name).filter(n => typeof n === 'string').sort((a, b) => a.localeCompare(b)));
}
const ado = { value: [
    { name: 'web', remoteUrl: 'https://org@dev.azure.com/org/p/_git/web', webUrl: 'https://dev.azure.com/org/p/_git/web', defaultBranch: 'refs/heads/main' },
    { name: 'API', remoteUrl: 'https://dev.azure.com/org/p/_git/a@b', defaultBranch: 'release/refs/heads/x' },
    { name: 'web-old', remoteUrl: 'ssh://x', isDisabled: true }, { name: 'web-new', remoteUrl: 'http://u@x/y', isDisabled: false }, { name: 'no-url' }, { name: 'myweb', remoteUrl: 'https://@x/y' },
] };
pending.push(async () => {
    const answer = async json => old.fetchAdoRepos(async () => ({ ok: true, json: async () => json }), 'org', 'p', '');
    record({ op: 'adoRepos', json: {} }, () => []);
    const repos = await answer(ado);
    record({ op: 'adoRepos', json: ado }, () => repos);
    for (const query of ['web', 'e', 'api', 'zzz']) record({ op: 'rankRepos', repos, query }, () => old.rankByQuery(repos, query));
});

// ---------------------------------------------------------------- notifications

const project = (notifications, orchestratorProcessId = 'main') => ({ id: 'group-p', name: 'P', orchestratorProcessId, notifications });
const notifier = [];
const asOp = event => { const { at, threadId, ...rest } = event; return rest; };
pending.push(async () => {
    for (const notifications of [undefined, { threads: true }, { needsInput: false, projectChat: false }]) {
        record({ op: 'notificationSwitches', set: notifications }, () => old.effectiveSwitches(notifications));
        const p = project(notifications);
        const events = [];
        const chats = old.createProjectNotifier({ resolveProject: ws => (ws ? { id: p.id, file: p } : undefined), now: () => new Date(0) });
        chats.subscribe(e => events.push(e));
        const steps = [];
        for (let i = 0; i < 80; i++) {
            const long = 'é'.repeat(200);
            const decisions = [0, 1, 2].filter(() => chance(0.3)).map(n => ({ id: `d${n}`, state: chance(0.8) ? 'open' : 'done', kind: pick(['not-authorized', 'choice']), question: pick(['Merge?', `\n ${long}`, '']) }));
            const chat = {
                id: pick(['main', 't1']), title: pick(['Title', undefined, '  ']), customTitle: pick([undefined, 'Custom\nline']), promptPreview: 'Prompt', status: pick(['running', 'running', 'completed', 'failed', 'queued']),
                metadata: { workspaceId: pick(['group-p', 'sandbox']) }, error: pick([undefined, 'Boom\nmore']), result: pick([undefined, '\n\n Done. \nx', long]), decisions,
                pendingAskUser: chance(0.3) ? [{ question: 'first' }, { question: pick(['Which?', ' ']) }].slice(0, pick([1, 2])) : undefined,
            };
            events.length = 0;
            chats.onProcessChanged(chat);
            await new Promise(setImmediate); // the event waits for its thread id
            steps.push({ chat, event: events[0] && asOp(events[0]) });
        }
        const remote = [];
        for (let i = 0; i < 60; i++) {
            const chat = {
                projectId: 'group-p', linkId: 'l1', chatId: pick(['r1', 'r2']), linkChat: chance(0.5), title: pick(['Remote', '']), status: pick(['running', 'completed', 'failed', 'cancelled']),
                endTime: pick([undefined, day(1), day(2)]), asks: pick([0, 0, 1]), openDecisions: pick([0, 0, 1]), lastReplyPreview: pick([undefined, 'All done']),
            };
            events.length = 0;
            chats.onRemoteThreadChat(chat);
            const { at, ...event } = events[0] ?? {};
            remote.push({ chat, event: events[0] && event });
        }
        notifier.push(plain({ project: p, steps, remote }));
    }
});

// ---------------------------------------------------------------- chat list

const feeds = [];
const WORKSPACES = ['group-p', 'repo-B', 'repo-a'];
const words = ['alpha', 'Beta', 'ÜNÏ', 'x_1'];
const hour = h => new Date(Date.UTC(2026, 0, 1, h)).toISOString();
/** One page from the old feed over a store that holds just `sources`. */
async function oldFeed(sources, params) {
    const of = ws => sources.find(s => s.workspace === ws);
    const heads = sources.flatMap(s => s.heads);
    const date = text => (text ? { d: new Date(text) }.d : undefined);
    const store = {
        listProcessHeads: async ({ workspaceId, status }) => of(workspaceId).heads.filter(h => status.includes(h[2])).map(([id, type, st, archived, pinnedAt, start, end, last, dream]) => ({
            id, type, status: st, archived: !!archived, ...(pinnedAt ? { pinnedAt } : {}), startTime: date(start), endTime: date(end), lastEventAt: date(last), hasDreamStep: !!dream,
        })),
        getProcessInfo: async id => { const [, type, status, archived, pinnedAt, start, end, last, , , title] = heads.find(h => h[0] === id); return { id, type, status, archived: !!archived, pinnedAt: pinnedAt ?? undefined, startTime: date(start), endTime: date(end), lastEventAt: date(last), title, metadata: {} }; },
        getSeenMap: ws => of(ws).seen,
        getDatabase: () => ({ prepare: sql => ({ all: (...args) => (sql.includes('MATCH') ? of(args[1]).hits.map(id => ({ processId: id, snippet: '' })) : []) }) }),
    };
    const readQueue = async ws => { const { queue } = of(ws); if (!queue) throw new Error('down'); return structuredClone(queue); };
    try {
        const feed = await old.buildRepoGroupChatFeed({ store, readQueue }, WORKSPACES[0], WORKSPACES.slice(1).map(workspaceId => ({ workspaceId, name: workspaceId })), old.parseRepoGroupChatFeedQuery(params));
        const refs = rows => rows.map(r => [r.ownerWorkspaceId, r.processId ?? r.id]);
        return { membershipKey: feed.membershipKey, running: refs(feed.running), queued: refs(feed.queued), history: refs(feed.history), hasMore: feed.hasMore, nextCursor: feed.nextCursor, counts: feed.counts };
    } catch (error) {
        return { error: error.name };
    }
}
pending.push(async () => {
    for (let round = 0; round < 8; round++) {
        const sources = WORKSPACES.map(workspace => {
            const heads = Array.from({ length: 9 }, (_, i) => {
                const status = pick(['completed', 'completed', 'completed', 'failed', 'cancelled', 'running', 'queued']);
                return [`${pick(['p', 'P', 'é'])}${i}-${workspace}`, pick(['chat', 'chat', 'run-script', 'pr-classification']), status, chance(0.2) ? 1 : 0, chance(0.2) ? hour(pick([5, 6])) : null, hour(1),
                    status === 'running' ? null : hour(1 + Math.floor(random() * 4)), chance(0.5) ? hour(1 + Math.floor(random() * 4)) : null, chance(0.1) ? 1 : 0, 0, pick(words)];
            });
            const task = () => ({ processId: chance(0.4) ? pick(heads)[0] : `q${Math.floor(random() * 4)}-${workspace}`, type: pick(['chat', 'chat', 'pr-classification']), lastActivityAt: Date.parse(hour(pick([2, 7]))), title: pick(words), ...(chance(0.1) ? { metadata: { dreamStep: 1 } } : {}) });
            const seen = Object.fromEntries(heads.filter(h => h[6] && chance(0.4)).map(h => [h[0], chance(0.8) ? h[6] : hour(0)]));
            return plain({ workspace, heads, seen, hits: heads.filter(() => chance(0.4)).map(h => h[0]), queue: chance(0.1) ? undefined : { running: [task(), task()], queued: [task(), task()] } });
        });
        const pages = [];
        for (const text of ['limit=4', 'limit=5&q=alpha', `limit=3&statuses=${pick(['completed', 'running,failed', 'queued'])}&archived=${pick(['include', 'only'])}`, 'limit=50&owners=repo-a,nobody&type=chat']) {
            const params = new URLSearchParams(text);
            for (let at = 0; at < 3; at++) {
                const result = await oldFeed(sources, params);
                pages.push({ query: String(params), result });
                if (!result.nextCursor) break;
                params.set('cursor', result.nextCursor);
            }
        }
        pages.push({ query: 'cursor=bm90IGpzb24', result: await oldFeed(sources, new URLSearchParams('cursor=bm90IGpzb24')) });
        const first = (pages[0].result.nextCursor ?? pages[1].result.nextCursor);
        if (first) pages.push({ query: `type=chat&cursor=${first}`, result: await oldFeed(sources, new URLSearchParams({ type: 'chat', cursor: first })) });
        feeds.push(plain({ sources, pages }));
    }
});

(async () => {
    for (const run of pending) await run();
    const lines = list => `[\n${list.map(item => JSON.stringify(item)).join(',\n')}\n]`;
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `{"ops": ${lines(ops)},\n"notifier": ${lines(notifier)},\n"feeds": ${lines(feeds)}}\n`);
})();
