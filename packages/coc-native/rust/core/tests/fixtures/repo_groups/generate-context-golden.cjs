#!/usr/bin/env node
// Records what coc's pre-port project context TypeScript did
// (server/workspaces/project-context.ts, project-access.ts,
// project-extensions.ts, repo-group-chat-context.ts, remote-repo-refs.ts) as
// context-golden.json, in the format generate-golden.cjs describes. Check out
// the commit before the port, bundle an entry that re-exports the five files,
// with these modules replaced:
//   sandboxes/sandbox-service: isSandboxWorkspaceId is `id.startsWith('sandbox-')`
//     and readSandboxRecordByWorkspace(store) answers `store.sandbox`
//   workspaces/workspace-mcp-resolver: resolveWorkspaceMcp({ store }) answers
//     { servers: store.servers, workspace: { mcpServers: store.ownServers } }
// then run:
//   NODE_PATH=<repo>/node_modules node generate-context-golden.cjs <dir>/old.js
'use strict';
const fs = require('fs');
const path = require('path');
const { record } = require('./record.cjs');

const old = require(path.resolve(process.argv[2]));

// The old functions under the names and arguments of the coc-native wrappers.
const chatContext = (dataDir, store, id) => old.resolveRepoGroupChatContext(store, dataDir, id);
const api = {
    ...old,
    projectChatContext: chatContext,
    memberRepoChatContext: chatContext,
    sandboxChatContext: (dataDir, sandbox) => chatContext(dataDir, { sandbox }, 'sandbox-x'),
    listProjectContext: (dataDir, store, id, clones) =>
        old.listProjectContext(dataDir, store, id, clones && { state: (_, key) => clones.states()[key] }),
    setProjectContextPins: (dataDir, store, id, item, pins) => old.setProjectContextPins(dataDir, store, id, item, () => pins),
    readSavedProjectExtensions: (dataDir, id) => old.sandboxProjectExtensions({ sandbox: {} }, dataDir, id),
    async packProjectExtensions({ skillsDir, mcpServers, mcpOff, skillsOff }) {
        const root = path.dirname(path.dirname(skillsDir));
        const dataDir = path.dirname(root);
        fs.mkdirSync(path.join(dataDir, 'repos', 'group-pack'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'repos', 'group-pack', 'group.json'), '{"name":"p","members":[]}');
        const servers = { ...mcpServers, ...Object.fromEntries(mcpOff.map(name => [name, {}])) };
        const workspace = {
            id: 'group-pack', name: 'p', rootPath: root, disabledSkills: skillsOff,
            enabledMcpServers: Object.keys(servers).filter(name => !mcpOff.includes(name)),
        };
        try {
            return await old.projectExtensionsForSandbox({ getWorkspaces: async () => [workspace], servers, ownServers: mcpServers }, dataDir, 'group-pack');
        } finally {
            fs.rmSync(path.join(dataDir, 'repos', 'group-pack'), { recursive: true });
        }
    },
};

const G = 'group-app';
const GH = 'https://github.com/acme/app.git';
const ADO = 'https://dev.azure.com/contoso/Platform/_git/billing-api';
const at = id => `data/repos/${id}/group.json`;
const group = (extra = {}, members = ['app', 'docs'], name = 'App') => JSON.stringify({ name, members, ...extra }, null, 2) + '\n';
const WORKSPACES = [
    { id: 'app', name: 'app', rootPath: '<DATA>/src/app', remoteUrl: 'git@github.com:Acme/App.git' },
    { id: 'docs', name: 'docs', rootPath: '<DATA>/src/docs' },
    { id: 'gone', name: 'gone', rootPath: '<DATA>/src/gone', remoteUrl: 'https://github.com/acme/gone' },
    { id: 'managed', name: 'tool', rootPath: '<DATA>/data/clones/git.example.test/team/tool', remoteUrl: 'https://git.example.test/team/tool.git' },
    { id: 'odd', name: 'odd', rootPath: '<DATA>/src/odd', remoteUrl: '/local/path' },
    { id: 'my-work', name: 'My Work', rootPath: '<DATA>/src/my', virtual: true, remoteUrl: 'https://github.com/acme/virtual' },
    { id: G, name: 'App', rootPath: `<DATA>/data/repos/${G}`, virtual: true },
];
const DIRS = {
    'home/': '', 'src/app/README.md': 'hi', 'src/app/docs/plan.md': 'plan', 'src/docs/guide.md': 'guide', 'src/odd/': '', 'src/my/': '', 'src/new repo/': '',
    'data/clones/git.example.test/team/tool/': '',
};
const op = (name, extra = {}) => ({ op: name, groupId: G, ...extra });
const add = (...inputs) => op('addContextRepos', { inputs });
const update = (itemId, input) => op('updateContextItem', { itemId, input });
const remove = itemId => op('removeContextItem', { itemId });
const pin = (itemId, path, pinned = true) => op('setContextPins', { itemId, path, pinned });
const pins = (itemId, list) => op('setContextPins', { itemId, pins: list });
const access = request => op('resolveAccess', { request });
const items = clones => op('contextItems', clones ? { clones } : {});
const files = extra => ({ ...DIRS, [at(G)]: group(extra) });
const base = { dataDir: 'data', workspaces: WORKSPACES };

const REMOTE = [
    { url: ADO, branch: 'develop', readOnly: true, note: 'billing' },
    { url: 'https://github.com/acme/linked', branch: 'main', workspaceId: 'docs' },
    { url: 'https://git.example.test/team/other' },
    { url: 'not a url' },
];

const scenarios = [
    {
        ...base, name: 'repo urls', files: {},
        ops: [
            GH, 'git@github.com:Acme/App.git', 'https://github.com/Acme/App', 'ssh://git@github.com/acme/app', ' https://github.com/acme/app ',
            'https://github.com/acme', 'https://github.com/acme/app/tree/main', 'https://github.example.test/a/b', 'https://github.example.test/a/b/c',
            ADO, 'https://contoso@dev.azure.com/contoso/Platform/_git/billing-api', 'https://contoso.visualstudio.com/Platform/_git/billing-api',
            'git@ssh.dev.azure.com:v3/contoso/Platform/billing-api', 'https://dev.azure.com/contoso/billing-api',
            'https://dev.azure.com/con%20toso/My%20Project/_git/R(1)', 'https://a.b.visualstudio.com/p/_git/r',
            'https://git.example.test/team/tool.git', 'https://git.example.test/tool', '/home/me/repo', '', 'https://user:pw@github.com/a/b',
            'https://tok@github.com/a/b', 'ext::sh -c x', '-x', 'ftp://h/x', 'https://github.com',
        ].map(url => ({ op: 'parseContextUrl', url })),
    },
    {
        ...base, name: 'items list members then unlinked repos',
        files: files({
            runOn: { serverId: 'local' }, members: ['app', 'docs', 'gone', 'managed', 'odd', 'removed'], readOnlyMembers: ['docs'], descriptions: { app: 'the app' }, remoteRepos: REMOTE,
            repoPins: { 'github.com/acme/app': ['README.md'], 'ws:odd': ['x'], 'dev.azure.com/contoso/platform/billing-api': ['a/b.cs'], stray: ['z'] },
        }),
        ops: [
            items(),
            items({ 'dev.azure.com/contoso/platform/billing-api': { status: 'cloning' }, 'git.example.test/team/other': { status: 'failed', error: 'no' } }),
            { op: 'contextItems', groupId: 'group-none' },
            op('chatContext'),
        ],
    },
    {
        ...base, name: 'adding repos by url', files: files(),
        ops: [
            add({ url: GH }, { url: ADO, branch: ' develop ', readOnly: true, note: ' billing ' }, { url: ` ${ADO} ` }),
            add({ url: 'https://git.example.test/team/tool', readOnly: true, note: 'tools', branch: 'main' }),
            add({ url: 'https://github.com/acme/gone' }), add({ url: 'https://github.com/acme/virtual' }),
            add({ url: 'https://github.com/x/y', branch: '-bad' }), add({ url: 'https://github.com/x/y', note: 'é'.repeat(281) }), add({ url: '/x' }),
            add({ url: 'https://github.com/x/y', branch: '', note: '  ' }), add(),
            { op: 'addContextRepos', groupId: 'group-none', inputs: [{ url: GH }] }, { op: 'addContextRepos', groupId: 'group-none', inputs: [{ url: 'x' }] },
            items(),
        ],
    },
    {
        ...base, name: 'changing and removing items',
        files: files({
            readOnlyMembers: ['docs'], descriptions: { docs: 'notes' }, remoteRepos: REMOTE,
            repoPins: { 'dev.azure.com/contoso/platform/billing-api': ['a.cs'], 'github.com/acme/app': ['README.md'], 'ws:docs': ['guide.md'] },
        }),
        ops: [
            update('app', { branch: 'next', readOnly: true, note: ' core ' }), update('app', { branch: null, readOnly: false, note: '' }), update('app', {}),
            update('docs', { branch: 'release' }), update('docs', { branch: '' }), update('docs', { readOnly: true }), update('docs', { readOnly: false }),
            update('repo:dev.azure.com/contoso/platform/billing-api', { branch: null, readOnly: false, note: null }),
            update('repo:dev.azure.com/contoso/platform/billing-api', { branch: 'b', readOnly: true, note: 'n' }),
            update('repo:github.com/acme/linked', { note: 'x' }), update('nope', { note: 'x' }), update('app', { branch: 'a..b' }), update('app', { note: 'x'.repeat(281) }),
            { op: 'updateContextItem', groupId: 'group-none', itemId: 'app', input: {} },
            remove('repo:dev.azure.com/contoso/platform/billing-api'), remove('repo:dev.azure.com/contoso/platform/billing-api'),
            remove('docs'), remove('app'), remove('app'), { op: 'removeContextItem', groupId: 'group-none', itemId: 'app' }, items(),
        ],
    },
    {
        ...base, name: 'a folder has no branch', files: files(),
        ops: [update('docs', { branch: 'main' }), update('docs', { branch: null }), remove('docs'), items()],
    },
    {
        ...base, name: 'pins', files: files({ runOn: { serverId: 'local' }, remoteRepos: [{ url: ADO }], repoPins: { 'github.com/acme/app': ['old.md'] } }),
        links: { 'src/app/out': 'src/docs', 'src/app/alias': 'src/app/docs' },
        ops: [
            pin('app', 'README.md'), pin('app', './docs//plan.md'), pin('app', 'alias/plan.md'), pin('app', 'out/guide.md'), pin('app', 'missing.md'), pin('app', 'docs'),
            pin('app', '/etc/passwd'), pin('app', 'C:x'), pin('app', '..'), pin('app', '  '), pin('app', '../docs/guide.md'),
            pin('app', 'old.md', false), pin('app', 'never.md', false), pin('nope', 'x'), pin('docs', 'guide.md'),
            pin('repo:dev.azure.com/contoso/platform/billing-api', 'any/where.cs'), { op: 'setContextPins', groupId: 'group-none', itemId: 'app', path: 'x', pinned: true },
            op('chatContext'),
            pins('app', ['README.md', 'README.md', ' docs/plan.md ']), pins('app', []), pins('repo:dev.azure.com/contoso/platform/billing-api', Array.from({ length: 51 }, (_, i) => `f${i}`)),
            pins('repo:dev.azure.com/contoso/platform/billing-api', Array.from({ length: 49 }, (_, i) => `f${i}`)), pin('app', 'README.md'), items(),
        ],
    },
    {
        ...base, name: 'project chats',
        files: {
            ...DIRS,
            [at(G)]: group({
                readOnlyMembers: ['docs'], descriptions: { app: 'the app' }, instructions: ' Be kind \n', pinnedFiles: ['a.md', 'b/c.md'],
                runOn: { serverId: 'srv' }, remoteRepos: REMOTE,
            }),
            [at('group-empty')]: group({}, [], 'Empty'), [at('group-overlap')]: group({ readOnlyMembers: ['inner'] }, ['app', 'inner']),
        },
        workspaces: [...WORKSPACES, { id: 'inner', name: 'inner', rootPath: '<DATA>/src/app/docs' }, { id: 'group-empty', name: 'Empty', rootPath: '<DATA>/x', virtual: true }, { id: 'group-overlap', name: 'O', rootPath: '<DATA>/x', virtual: true }],
        ops: [
            op('chatContext'), { op: 'chatContext', groupId: 'group-empty' }, { op: 'chatContext', groupId: 'group-overlap' }, { op: 'chatContext', groupId: 'group-none' },
            ...['app', 'docs', 'inner', 'gone', 'unknown'].map(workspaceId => ({ op: 'memberChatContext', workspaceId })),
        ],
    },
    {
        ...base, name: 'sandbox chats', files: files({ instructions: 'Live rules', pinnedFiles: ['spec.md'] }),
        ops: [
            { status: 'ready', branch: 'b', repos: [{ name: 'r', path: '/s/r' }], available: [{ name: 'k', url: 'u', readOnly: true }, { name: 'j', url: 'v' }], origin: { instructions: ' Sent ' } },
            { status: 'preparing', branch: 'b', repos: [], available: [{ name: 'k', url: 'u' }], origin: {} },
            { status: 'ready', branch: 'b', repos: [{ name: 'ro', path: '/s/ro', readOnly: true }], available: [] },
            { status: 'ready', branch: 'b', local: true, repos: [], origin: { project: G, instructions: 'stale' } },
            { status: 'ready', branch: 'b', local: true, repos: [], origin: { project: 'group-none', instructions: 'kept copy' } },
            { status: 'ready', branch: 'b', repos: [], origin: { project: G, instructions: 'theirs' } },
            {
                status: 'ready', branch: 'coc/x', repos: [
                    { name: 'a', path: '/s/a', pullRequest: { url: 'https://h/1', state: 'merged' } }, { name: 'b', path: '/s/b', baseRef: 'rel', pullRequest: { url: 'https://h/2', state: 'merged' } },
                    { name: 'c', path: '/s/c', pullRequest: { url: 'https://h/3', state: 'open' } }, { name: 'd', path: '/s/d', readOnly: true, pullRequest: { url: 'https://h/4', state: 'merged' } },
                ],
            },
        ].map(sandbox => ({ op: 'sandboxChatContext', sandbox })),
    },
    {
        ...base, name: 'access requests', files: { ...files({ remoteRepos: [{ url: ADO }] }), 'src/new repo/sub/': '', 'home/work/': '' }, links: { 'home/link': 'src/new repo' },
        ops: [
            access({ url: ' https://github.com/x/y ', branch: ' dev ', readOnly: true, note: ' why ' }), access({ url: GH }), access({ url: ADO }), access({ url: 'x' }),
            access({ url: 'https://github.com/x/y', branch: '-x' }), access({ workspaceId: 'gone', branch: 'x' }), access({ url: GH, note: 'n'.repeat(281) }),
            access({ workspaceId: 'gone' }), access({ workspaceId: 'odd', readOnly: true }), access({ workspaceId: 'app' }), access({ workspaceId: 'my-work' }), access({ workspaceId: 'nope' }),
            access({ path: '<DATA>/src/new repo' }), access({ path: ' <DATA>/src/odd/ ' }), access({ path: '<DATA>/src/docs' }), access({ path: '<DATA>/home/link' }), access({ path: '~/link' }), access({ path: '~/work' }),
            access({ path: '~' }), access({ path: '~x' }), access({ path: 'rel' }), access({ path: '<DATA>/none' }), access({ path: '<DATA>/src/app/README.md' }),
            access({ path: '<DATA>' }), access({ path: '<DATA>/data' }), access({ path: '<DATA>/data/repos' }),
            { op: 'resolveAccess', groupId: 'group-none', request: { url: GH } },
            ...[
                { item: 'folder', name: 'x', location: '/x', workspaceId: 'w' }, { item: 'folder', name: 'x', location: '/x' }, { item: 'github', location: 'https://github.com/ACME/app' },
                { item: 'github', location: 'https://github.com/acme/virtual' }, { item: 'git', location: 'junk' },
            ].map(approval => ({ op: 'isRegisteredAccess', approval })),
            ...[
                { item: 'folder', name: 'x', location: '/x', machine: 'm', projectName: 'P', readOnly: true }, { item: 'github', name: 'a/b', location: GH, branch: 'dev', projectName: 'P', readOnly: false },
                { item: 'git', name: 'a/b', location: GH, projectName: 'P' },
            ].map(approval => ({ op: 'accessQuestion', approval })),
        ],
    },
    {
        ...base, name: 'remote repo mentions', files: {},
        ops: [
            ...[
                '#api@work-mac fix it, and check #web@lab.', '#api look at a@b.com and issue#x@y', '#Api@Lab then #api@lab', '', '#a@... #b@c', '(#a@b) #c@d) \n#e@f]\t#g@h',
                '#a@b#c@d', 'é #a.b_c-1@d.e\u00a0#x@y;', '#a@b, #a@b!', '#a@b\u2003#c@d',
            ].map(prompt => ({ op: 'remoteRepoHandles', prompt })),
            ...['compare #API@work-mac with #web@lab', '#web@lab', '#api@local #grp@lab #none@lab', 'nothing', '#api@work-mac. #api@WORK-MAC'].map(prompt => ({
                op: 'remoteRepoRefs', prompt, entries: [
                    { id: 'l', name: 'api', type: 'repo', server: 'local', serverKind: 'local', online: true }, { id: 'remote:1:a', name: 'api', type: 'repo', server: ' Work Mac! ', serverKind: 'ssh', online: true },
                    { id: 'remote:2:w', name: 'Web', type: 'repo', server: 'Lab', serverKind: 'devtunnel', online: false }, { id: 'remote:3:w', name: 'web', type: 'repo', server: 'lab', serverKind: 'ssh', online: true },
                    { id: 'g', name: 'grp', type: 'group', server: 'lab', serverKind: 'ssh', online: true },
                ],
            })),
        ],
    },
    {
        ...base, name: 'extensions', files: {
            'data/proj/.github/skills/one/SKILL.md': '# One\n', 'data/proj/.github/skills/one/ref/a.txt': 'é', 'data/proj/.github/skills/one/ref/b/c.txt': '',
            'data/proj/.github/skills/no-skill/x.md': 'x', 'data/proj/.github/skills/loose.md': 'x', 'data/proj/.github/skills/two/SKILL.md': 'two',
            'data/repos/sandbox-odd/project-extensions/extensions.json': '{"mcpServers":[1],"mcpOff":"x","skillsOff":["a",1]}',
            'data/repos/sandbox-bad/project-extensions/extensions.json': '{', 'data/repos/sandbox-two/project-extensions/skills/old/SKILL.md': 'old',
        },
        ops: [
            { op: 'pack', project: { skillsDir: '<DATA>/data/proj/.github/skills', mcpServers: { s: { command: 'x', args: ['a'] } }, mcpOff: ['off'], skillsOff: ['one'] } },
            { op: 'pack', project: { skillsDir: '<DATA>/data/proj/.github/skills', mcpServers: {}, mcpOff: [], skillsOff: [] } },
            { op: 'pack', project: { skillsDir: '<DATA>/data/none/.github/skills', mcpServers: {}, mcpOff: [], skillsOff: [] } },
            { op: 'pack', project: { skillsDir: '<DATA>/data/none/.github/skills', mcpServers: {}, mcpOff: ['z'], skillsOff: [] } },
            { op: 'readExtensions', workspaceId: 'sandbox-one' }, { op: 'readExtensions', workspaceId: 'sandbox-odd' }, { op: 'readExtensions', workspaceId: 'sandbox-bad' },
            { op: 'save', workspaceId: 'sandbox-one', extensions: {} }, { op: 'readExtensions', workspaceId: 'sandbox-one' },
            {
                op: 'save', workspaceId: 'sandbox-two', extensions: {
                    mcpServers: { s: { url: 'https://h', headers: { A: 'b' } } }, mcpOff: ['a', 5], skillsOff: 'x', skills: [
                        { name: 'good', files: [{ path: 'SKILL.md', content: 'aGk=' }, { path: 'sub/dir/x.txt', content: 'aGk' }, { path: '../up', content: 'aGk=' }, { path: '/abs', content: 'aGk=' }, { path: 'a\\b', content: 'aGk=' }, { path: 'a//b', content: '' }, { path: '', content: '' }, { path: 5, content: 'aGk=' }, { path: 'n', content: 5 }, null] },
                        { name: '../bad', files: [{ path: 'SKILL.md', content: 'aGk=' }] }, { name: 'a/b', files: [{ path: 'x', content: '' }] }, { name: '..', files: [{ path: 'x', content: '' }] }, { name: 'nofiles' }, null, { files: [] },
                    ],
                },
            },
            { op: 'readExtensions', workspaceId: 'sandbox-two' },
            { op: 'save', workspaceId: 'sandbox-one', extensions: { mcpServers: [], skills: {} } },
            ...[
                [undefined, {}, []], [undefined, { a: { command: 'x' } }, []], [{ a: { command: 'mine', tools: ['t'] }, b: { command: 'b' } }, { a: { command: 'x' } }, ['b']], [{ a: {}, c: {} }, { a: { enabled: false } }, []],
                [{}, {}, []], [{ a: { command: 'm' } }, { a: { command: 'x', tools: ['q'] }, z: { command: 'z', tools: null } }, ['a']],
            ].map(([servers, mcpServers, mcpOff]) => ({ op: 'mergeProjectServers', servers, project: { mcpServers, mcpOff, skillsOff: [] } })),
        ],
    },
];

(async () => {
    const recorded = [];
    for (const scenario of scenarios) recorded.push(await record(api, scenario));
    fs.writeFileSync(path.join(__dirname, 'context-golden.json'), JSON.stringify({ scenarios: recorded }, null, 1) + '\n');
})();
