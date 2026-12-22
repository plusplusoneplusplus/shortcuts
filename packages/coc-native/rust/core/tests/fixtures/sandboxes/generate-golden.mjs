#!/usr/bin/env node
// Records what the pre-port TypeScript of coc's `server/sandboxes` answered,
// as golden.json:
//
//   node generate-golden.mjs <the pre-port sandboxes folder, inside packages/coc/src/server>
//
// Each case names an operation of `core::sandboxes`, its args and context, and
// a host whose operations answer from `host` (a value, or `{ $throw }`), and
// records the operations called and the result or error. ADAPTERS runs the old
// functions on the same input. `fails` marks a refusal whose wording changed.
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: generate-golden.mjs <pre-port sandboxes folder>');
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(root, 'x.js'));
const { build } = require('esbuild');

const NOW = '2026-03-04T05:06:07.089Z';
const STUBS = {
    './sandbox-service': `
        export const isSandboxWorkspaceId = id => id.startsWith('sandbox-');
        export const readSandboxRecordByWorkspace = store => store.record;
        export const updateSandboxRecordByWorkspace = (store, id, update) => { const next = update(store.record); store.next = next; return !!next; };`,
    '../processes/record-pull-request-binding': `
        export const bareTaskIdForProcess = id => id;
        export const recordPullRequestBindingForOrigin = (store, originId, taskId, number) => { store.bound.push({ originId, number }); return undefined; };`,
    '../processes/process-message-delivery-service': `
        export class ReviewDeliveryRejectedError extends Error {}
        export class ReviewParentStoppedError extends ReviewDeliveryRejectedError {}
        export const emitDeliveryEvents = () => {};`,
    '../core/one-shot-ai': 'export const invokeOneShotAI = () => { throw new Error("no AI"); };',
    '../plugins': 'export const accountsTokenResolver = 0, getPluginService = 0, GLOBAL_SKILLS_PLUGIN_ID = "";',
    '../plugins/github-source': 'export const GitHubSource = 0;',
};
const MODULES = ['sandbox-pr-record', 'sandbox-pr-repo', 'sandbox-pr-text', 'sandbox-simulators', 'sandbox-plugins', 'forward-attachments', 'thread-run-reports'];
const { outputFiles } = await build({
    stdin: { contents: MODULES.map(name => `export * from './${name}';`).join('\n'), resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [{ name: 'stubs', setup(b) {
        b.onResolve({ filter: /^\./ }, args => args.path in STUBS ? { path: args.path, namespace: 'stub' } : undefined);
        b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: STUBS[args.path] }));
    } }],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', outputFiles[0].text)(require, module, module.exports);
const old = module.exports;

const ADAPTERS = {
    'attachments.find': a => old.findLocalAttachmentPaths(a.content, a.roots),
    'attachments.warning': a => old.attachmentOmissionWarning(a),
    'pullRequests.prompt': a => old.buildSandboxPrTextPrompt(a),
    'pullRequests.parseText': a => old.parseSandboxPrText(a.raw),
    'pullRequests.fallbackTitle': a => old.fallbackSandboxPrTitle(a, a.sandboxTitle),
    'pullRequests.context': (a, host) => old.readSandboxPrContext((args, cwd) => host('git', args, cwd), a.repo, a.request),
    'pullRequests.writeText': (a, host) => old.writeSandboxPrText((args, cwd) => host('git', args, cwd), a.repo,
        { sandboxTitle: a.sandboxTitle, request: a.request, invoke: prompt => host('ai', prompt) }),
    'simulators.belongs': a => old.simulatorBelongsToSandbox(a.name, a.sandboxId),
    'simulators.cleanup': (a, host) => old.cleanupSandboxSimulators(a.sandboxId, {
        platform: a.platform, run: (command, args) => host('command', command, args), log: (...args) => { void host('log', ...args); },
    }),
    'pullRequests.record': a => {
        const store = { record: a.record };
        const changed = old.recordSandboxPullRequests(store, a.record.workspaceId, a.prs, () => NOW);
        return { ...(store.next ? { record: store.next } : {}), changed };
    },
    'pullRequests.recordOpened': a => {
        const store = { record: a.record };
        old.recordSandboxRepoPullRequest(store, a.record.workspaceId, a.repo, a.pr, () => NOW);
        return store.next;
    },
    'pullRequests.repoInfo': a => old.sandboxRepoInfoForOrigin(a.record, a.originId),
    'pullRequests.selectRepo': a => old.selectSandboxPullRequestRepo(a.record, a.name),
    'plugins.validate': a => { old.parseSandboxPluginSnapshot(a.snapshot); },
    'reports.receipt': a => old.threadRunReceipt(a),
    'reports.batchReceipt': a => old.threadBatchReceipt(a),
    'reports.result': a => old.buildThreadResult(a),
    'reports.content': a => old.threadResultContent(a),
    'reports.batchContent': a => old.threadResultsContent(a),
    'reports.notice': a => old.threadResultNotice(a),
};

const cases = [];
const add = (op, args, host = {}) => cases.push({ op, args, host });

// Uploads named in a prompt.
const up = '/tmp/coc-attach-Ab_1-2';
for (const content of [
    '', 'nothing', `See ${up}/image.jpg, then ${up}/notes.md. Again: ${up}/image.jpg!`, `${up}/nested/a.png`, `${up}/nested\\a.png`,
    `"${up}/quoted.png" \`${up}/tick.png\` (${up}/paren.png) [x](${up}/link.png) <${up}/angle.png>`, `${up}/a.tar.gz?;:`, `${up}/...`,
    `${up}/é漢😀.png\u00a0${up}/b.png\ufeffx`, '/tmp/other/a.png /tmp/coc-attach-/a.png /tmp/coc-attach-x/', `/private${up}/x.png ${up}/y.png`,
    `C:\\T.mp+\\coc-attach-q\\w.png and /tmp\\coc-attach-q/w.png`, `${up}/a.png${up}/b.png`, `/xtmp/coc-attach-1/z ${up}/line\nbreak`,
]) for (const roots of [['/tmp'], ['/tmp', '/private/tmp'], ['C:\\T.mp+', ''], []]) add('attachments.find', { content, roots });
for (const omissions of [{}, { missing: 1 }, { 'too-large': 2, limit: 3, missing: 1 }]) add('attachments.warning', omissions);

// Pull request text.
const texts = ['', '   ', 'Only a title', 'Title: "Speed up login."\n\nCaches.\n\n- One', '```\n# Speed up\n\nBody\n```', '```md\nTitle\n```', '```\nTitle\nno end', '```\n\n```',
    'PR Title :  **Bold.**\r\n\r\nBody\r\n\r\n\r\n\r\nMore\r\n', '## # Double', 'x'.repeat(100), 'x'.repeat(101), `${'y'.repeat(98)}  zz`, `y${'😀'.repeat(60)}`, 'Ends..', '\'quoted\'.', '`code` title', 'title:\nBody',
    '"', '...', 'Trail \n  \n  indented body  \n', '\ufeffBOM\n\u2028Body', 'One\n\n\n\n\nTwo'];
for (const raw of texts) {
    add('pullRequests.parseText', { raw });
    add('pullRequests.fallbackTitle', { commits: [{ subject: raw, body: '' }], sandboxTitle: 'Thread' });
}
add('pullRequests.fallbackTitle', { commits: [], sandboxTitle: 'Thread' });
const context = { repoName: 'app', commits: [{ subject: 'Fix it', body: '' }, { subject: 'Older', body: 'Line 1\n\nLine 2' }], files: ['M\ta.txt', 'R100\told.ts\tnew.ts'], diff: 'diff --git a b\n+two\n\n', request: 'Make login faster' };
for (const patch of [{}, { request: undefined }, { request: '' }, { commits: [] }, { files: [] }, { files: Array.from({ length: 203 }, (_, i) => `A\tf${i}`) },
    { diff: 'd'.repeat(60_010) }, { diff: `${'d'.repeat(59_990)}${' '.repeat(30)}` }, { diff: 'd'.repeat(60_000) }, { request: 'r'.repeat(2_001) }, { request: `${'é'.repeat(1_998)}😀x` }, { repoName: 'a"b' }]) add('pullRequests.prompt', { ...context, ...patch });
const repo = { name: 'app', url: 'u', path: '/w/app', readOnly: false, baseSha: 'abc' };
for (const git of ['', 'Fix\x1f\x1e\nOlder \x1f body \n\x1e\n', '\n\n\x1e  \x1eNo body\x1e', 'M\ta\n\nA\tb\n', { $throw: 'no git' }]) {
    for (const request of [undefined, '  Make it fast  ', '   ']) add('pullRequests.context', { repo, request }, { git });
    for (const ai of [{ success: true, response: 'Speed up\n\nBody.' }, { success: true, response: '  ' }, { success: false, error: 'down' }, { $throw: 'boom' }])
        add('pullRequests.writeText', { repo, sandboxTitle: 'Thread', request: 'r' }, { git, ai });
}

// Simulators.
const ID = 'sb5ab8ba61c2d';
for (const name of ['CoC Image Paging sb5ab8ba6', `x-${ID}-y`, ID.toUpperCase(), 'sb5ab8b', 'sb5ab8ba', 'sb5ab8ba7', 'iPhone 17', `pre${ID}`, 'sb5ab8ba61c2dff', 'é sb5ab8ba6é', ''])
    for (const sandboxId of [ID, 'SB5AB8BA61C2D', 'sb5ab8ba', '']) add('simulators.belongs', { name, sandboxId });
const device = (name, state = 'Booted') => ({ name, udid: `U-${name}`, state });
const listed = devices => ({ command: JSON.stringify({ devices }) });
for (const [platform, host] of [
    ['linux', {}], ['darwin', { command: { $throw: 'no xcrun' } }], ['darwin', { command: '{}' }],
    ['darwin', listed({ ios17: [device(`a ${ID}`), device('mine sb5ab8ba6', 'Shutdown'), device('iPhone')], ios18: [device('b sb5ab8ba61'), { name: `no udid ${ID}` }] })],
]) add('simulators.cleanup', { sandboxId: ID, platform }, host);

// Pull requests on a sandbox's record.
const gh = (repo, number, owner = 'acme') => ({ url: `https://github.com/${owner}/${repo}/pull/${number}`, number, provider: 'github', owner, repo });
const ado = (repo, number) => ({ url: `https://dev.azure.com/org/Proj/_git/${repo}/pullrequest/${number}`, number, provider: 'azure-devops', organization: 'org', project: 'Proj', repo });
const r = (name, url, patch = {}) => ({ name, url, path: `/none/${name}`, readOnly: false, baseSha: 'b0', ...patch });
const record = (repos, patch = {}) => ({ id: 'sb1', workspaceId: 'sandbox-sb1', title: 'T', status: 'ready', rootPath: '/none', repos, createdAt: 'c', updatedAt: 'u', ...patch });
const app = 'https://github.com/acme/app.git', web = 'git@github.com:acme/web.git';
const known = (id, url = `https://github.com/acme/app/pull/${id}`) => ({ pullRequest: { url, id, state: 'merged', stateAt: 'old' } });
const records = [
    record([r('app', app)]), record([r('app', app), r('web', web)]), record([r('app', app, { readOnly: true })]), record([r('app', app), r('app-2', app)]),
    record([r('one', 'https://dev.azure.com/org/Proj/_git/One'), r('two', 'https://dev.azure.com/org/Proj/_git/Two.git/')]),
    record([r('app', app, known(7))]), record([r('app', app, known(0))]), record([r('app', app, known(0, 'https://github.com/acme/app/pull/9/'))]), record([r('app', app, known(0, 'nothing'))]),
    record([r('ro', app, { readOnly: true }), r('app', app)], { status: 'removed' }), record([]), record([r('app', app, { baseSha: undefined })], { status: 'preparing' }),
];
const prSets = [[], [gh('app', 5)], [gh('app', 5), gh('app', 12), gh('app', 8)], [gh('app', 7), gh('web', 1)], [gh('APP', 9), gh('other', 3)], [ado('One', 4), ado('two', 6), ado('Three', 1)], [{ ...gh('app', 5), owner: undefined }, { ...gh('app', 6), provider: 'unknown' }]];
for (const rec of records) {
    for (const prs of prSets) add('pullRequests.record', { record: rec, prs });
    for (const name of ['app', 'nope', 'ro']) for (const pr of [{ url: 'https://github.com/acme/app/pull/7', id: 7 }, { url: 'new', id: 20, draft: true }]) add('pullRequests.recordOpened', { record: rec, repo: name, pr });
    for (const originId of ['gh_acme_app', 'gh_acme_web', 'nope', '']) add('pullRequests.repoInfo', { record: rec, originId });
    for (const name of [undefined, 'app', 'ro', 'no"pe', '']) add('pullRequests.selectRepo', { record: rec, name });
}
add('pullRequests.selectRepo', {});
add('pullRequests.repoInfo', { originId: 'gh_acme_app' });

// Plugin snapshots.
const snapshot = { globalEnabled: true, globalDisabledSkills: [], globalSkills: [], plugins: [] };
const skill = (patch, name = 'x') => ({ ...snapshot, globalSkills: [{ name, files: [{ path: 'SKILL.md', content: '', ...patch }] }] });
const plugin = (source, id = 'example@market') => ({ ...snapshot, plugins: [{ id, source }] });
const github = { kind: 'github', host: 'github.com', owner: 'team', repo: 'market', sha: '1'.repeat(40) };
for (const value of [snapshot, null, 1, 'x', [], {}, { ...snapshot, extra: 1 }, { ...snapshot, globalEnabled: 'yes' }, { ...snapshot, globalDisabledSkills: [1] }, { ...snapshot, globalSkills: {} },
    ...['a/b.md', 'a//b', '/a', 'a/', '../a', 'a/../b', './a', 'a\\b', 'C:a', 'con', 'CON.txt', 'a/com1.x', 'com0', 'console', 'a.', 'a ', ' a', 'a\0', '', '.git/x', 'é/漢'].map(p => skill({ path: p })),
    ...['', 'QQ==', 'QUI=', 'QUJD', 'Q', 'QQ=', 'QUJD\n', '!!!!'].map(content => skill({ content })),
    ...[true, false, 'x', null].map(executable => skill({ executable })), skill({ mode: 1 }),
    ...['..', 'a/b', 'nul', 'ok', ''].map(name => skill({}, name)), { ...snapshot, globalSkills: [{ name: 'x', files: [] }, { name: 'x', files: [] }] },
    plugin(github), plugin({ ...github, path: 'sub/dir' }), plugin({ ...github, path: '../up' }), plugin({ ...github, host: 'a b' }), plugin({ ...github, owner: '..' }), plugin({ ...github, repo: '.' }), plugin({ ...github, sha: 'A'.repeat(40) }), plugin({ ...github, sha: 'abc' }), plugin({ ...github, ref: 'x' }),
    plugin({ kind: 'files', files: [] }), plugin({ kind: 'files' }), plugin({ kind: 'files', files: [], sha: 'x' }), plugin({ kind: 'other' }), plugin(undefined),
    ...['example', 'a@b@c', '..@team', 'a b@team', '@team', 'ok-1@team.x'].map(id => plugin(github, id)), { ...snapshot, plugins: [{ id: 'a@b', source: github }, { id: 'a@b', source: github }] },
]) add('plugins.validate', { snapshot: value });

// Run reports.
const link = { id: 'rc1', projectId: 'group-shop', serverId: 'devbox', serverLabel: 'Devbox', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', title: 'Fix "login"', state: 'started', processId: 'queue_t', branch: 'coc/fix', pullRequests: [{ name: 'app', url: 'https://github.com/acme/app/pull/12', state: 'open' }] };
const run = { projectId: 'group-shop', parentProcessId: 'queue_o', key: 'run:completed:x', outcome: 'completed', summary: 'Done.', serverIdentity: 'remote-id', link };
const pr = link.pullRequests[0];
const reports = [run, { ...run, summary: '' }, { ...run, initial: false }, { ...run, serverIdentity: undefined }, { ...run, link: { ...link, processId: undefined } },
    { ...run, link: { ...link, pullRequests: undefined, branch: undefined, serverLabel: '' } }, { ...run, reason: 'r'.repeat(2_100), outcome: 'failed' }, { ...run, reason: '', outcome: 'cancelled' }, { ...run, outcome: 'waiting', askBatchId: 'b1' },
    { ...run, knownPullRequests: [{ url: pr.url }] }, { ...run, knownPullRequests: [{ url: pr.url, state: 'draft' }] }, { ...run, link: { ...link, pullRequests: [{ name: 'a', url: 'u1' }, { ...pr, state: 'merged' }] }, knownPullRequests: [{ url: 'u1', state: 'open' }, { url: pr.url, state: 'merged' }] },
    { ...run, link: { ...link, pullRequests: Array.from({ length: 25 }, (_, i) => ({ name: `r${i}`, url: `u${i}`, state: 'open' })) } },
    ...['x'.repeat(4_000), 'x'.repeat(4_001), `${'x'.repeat(3_990)}${' '.repeat(20)}y`, 'See [r](artifact://recovery). canvas://query\nartifact://recovery', 'artifact://a?server=other canvas://b/c Canvas://up-case; xcanvas://no _canvas://no -canvas://yes',
        `artifact://${'a'.repeat(128)} artifact://${'a'.repeat(129)}`, 'artifact://-no artifact://artifact://two `canvas://tick` "canvas://q" canvas://é canvas://a\u00a0canvas://b\u0085'].map(summary => ({ ...run, summary }))];
const outcomes = ['completed', 'failed', 'cancelled', 'waiting', 'running'];
for (const report of reports) {
    add('reports.receipt', report);
    add('reports.result', report);
    const result = old.buildThreadResult(report);
    if (report.summary.length < 20) add('reports.content', result);
    for (const outcome of outcomes) add('reports.notice', { ...result, outcome });
}
for (const receipts of [[], ['b', 'a'], ['a', 'b'], ['é', 'z', 'Z']]) add('reports.batchReceipt', receipts);
for (const count of [1, 2, 3, 4]) add('reports.batchContent', outcomes.slice(0, count).map((outcome, i) => ({ receipt: `t${i}`, result: { ...old.buildThreadResult({ ...run, outcome }), title: `T${i}` } })));

for (const entry of cases) {
    entry.calls = [];
    const host = async (op, ...args) => {
        entry.calls.push({ op, args });
        const answer = entry.host[op];
        if (answer?.$throw) throw new Error(answer.$throw);
        return answer;
    };
    try {
        entry.result = await ADAPTERS[entry.op](entry.args, host);
    } catch (error) {
        if (entry.op === 'plugins.validate') entry.fails = true;
        else entry.error = error.message;
    }
}
const text = `{"now":${JSON.stringify(NOW)},"cases":[\n${cases.map(entry => JSON.stringify(entry)).join(',\n')}\n]}`
    .replace(/([a-z])\1{59,}/g, (run, c) => `<${c}*${run.length}>`);
fs.writeFileSync(path.join(here, 'golden.json'), `${text}\n`);
console.log(`${cases.length} cases`);
