// Generates golden.json from the TypeScript Codex service parts that
// `core::codex::{file_diffs, options, compaction_watch}` and
// `core::agent_rules` (codex) replaced (packages/coc/src/agents at commit
// 0489d247):
//   build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/agents
// `rules` are {op, args, answer} as in ../agent_rules; `configs` are
// {toml, answer}; `diffs` are turns in a repository and `watches` rollouts
// followed scan by scan. tests/codex_service.rs replays it.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const out = path.resolve(process.argv[2]);
const agents = path.resolve(process.argv[3]);

/** Loads a compiled module with some of its private names exported. */
function load(name, privates = []) {
    const file = path.join(agents, `${name}.js`);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(agents);
    m._compile(`${fs.readFileSync(file, 'utf8')}\nObject.assign(exports, { ${privates.join(', ')} });`, file);
    return m.exports;
}

const { CodexSDKService, CodexFileChangeDiffTracker, codexTextOnlyConfig } =
    load('codex-sdk-service', ['CodexFileChangeDiffTracker', 'codexTextOnlyConfig']);
const { createCodexCompactionWatcher } = load('codex-rollout-usage');
const temp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `codex-golden-${name}-`)));
const combine = lists => lists.reduce((all, list) => all.flatMap(a => list.map(b => [...a, b])), [[]]);

async function recordRules() {
    const rules = [];
    const service = Object.create(CodexSDKService.prototype);
    service.rolloutPathByThread = new Map();
    for (const [currentTokens, own, limit] of combine([[0, 1200], [undefined, 0, 400_000], [undefined, 0, 258_400]])) {
        for (const extra of [{}, { currentTokens: 7 }]) {
            const usage = { inputTokens: 5, ...extra, ...(own === undefined ? {} : { tokenLimit: own }), turnCount: 1 };
            const context = { currentTokens, ...(limit === undefined ? {} : { tokenLimit: limit }), rolloutPath: '/r.jsonl' };
            service.readRolloutContextUsage = async () => context;
            rules.push({ op: 'codex.turnUsage', args: { usage, context }, answer: await service.enrichCodexContextUsage(usage, 't') });
        }
    }
    const counts = [undefined, 0, 900, 90_000];
    for (const [before, after, firstTotal, latestTotal] of combine([counts, counts, counts, counts])) {
        const compact = Object.create(CodexSDKService.prototype);
        const rollout = before === undefined && after === undefined ? undefined : { before, after };
        const done = { unsupported: false, firstTotal, latestTotal };
        Object.assign(compact, {
            isAvailable: async () => ({ available: true }), releaseWarmThread: async () => undefined,
            rolloutMark: async () => ({}), rolloutCompactionTokens: async () => rollout, compactOnAppServer: async () => done,
        });
        rules.push({ op: 'codex.compactResult', args: { rollout, done }, answer: await compact.compactSession('t') });
    }
    return rules;
}

async function recordConfigs() {
    const home = temp('home');
    const configs = [];
    for (const toml of [
        null, '', 'model = "gpt-5.5"\n', '[mcp_servers.github]\ncommand = "x"\n[mcp_servers.github.env]\nA = "b"\n',
        '  [ mcp_servers . "my server" ]\n[mcp_servers.\'q.t\']\r\n[mcp_servers.a-b_1]\n', '[[mcp_servers.x]]\n# [mcp_servers.no]\nx = "[mcp_servers.no]"\n[mcp_server.no]\n',
        '\n\n\t[mcp_servers.tab]\n[mcp_servers]\n[mcp_servers.é]\n[mcp_servers.z\u00e9]\n',
    ]) {
        fs.rmSync(path.join(home, 'config.toml'), { force: true });
        if (toml !== null) fs.writeFileSync(path.join(home, 'config.toml'), toml);
        configs.push({ toml: toml ?? '', answer: await codexTextOnlyConfig({ CODEX_HOME: home }) });
    }
    fs.rmSync(home, { recursive: true });
    return configs;
}

// `committed`, `dirty` and each step's `write` map a path to its content
// (null deletes it); `staged` runs `git add -A` before the turn; `{root}` and
// `{outside}` in a path stand for the repository and a folder beside it.
const TURNS = [
    { name: 'update, then again', committed: { 'a.txt': 'one\ntwo\n' }, steps: [
        { write: { 'a.txt': 'one\nTWO\n' }, paths: ['a.txt'] }, { write: {}, paths: ['a.txt'] },
        { write: { 'a.txt': 'one\nthree\n' }, paths: ['./a.txt'] }, { write: { 'a.txt': null }, paths: ['{root}/a.txt'] },
    ] },
    { name: 'dirty before the turn', committed: { 'a.txt': 'base\n', 'café.txt': 'base\n' }, dirty: { 'a.txt': 'mine\n', 'café.txt': 'mine\n', 'new/n.txt': 'n\n' }, steps: [
        { write: { 'a.txt': 'codex\n', 'café.txt': 'codex\n', 'new/n.txt': 'm\n' }, paths: ['a.txt', 'café.txt', 'new\\n.txt'] },
    ] },
    { name: 'renamed before the turn', committed: { 'old.txt': 'same\nlines\nhere\n', 'z.txt': 'z\n' }, dirty: { 'old.txt': null, 'moved.txt': 'same\nlines\nhere\n', 'z.txt': 'zz\n' }, staged: true, steps: [
        { write: { 'moved.txt': 'same\nlines\nchanged\n', 'z.txt': 'zzz\n' }, paths: ['moved.txt', 'z.txt', 'old.txt'] },
    ] },
    { name: 'deleted before the turn', committed: { 'a.txt': 'a\n' }, dirty: { 'a.txt': null }, steps: [{ write: { 'a.txt': 'back\n' }, paths: ['a.txt'] }] },
    { name: 'added, no newline, empty', committed: { 'nonl.txt': 'one\ntwo' }, steps: [
        { write: { 'sub/fresh.txt': 'new\n', 'nonl.txt': 'one\nTWO', 'empty.txt': '' }, paths: ['sub/fresh.txt', 'nonl.txt', 'empty.txt'] },
    ] },
    { name: 'trailing blanks', committed: { 'a.txt': 'x\n' }, steps: [{ write: { 'a.txt': 'x\n  \n\n' }, paths: ['a.txt'] }] },
    { name: 'paths that are not files of the repository', committed: { 'a.txt': 'x\n' }, steps: [
        { write: { 'a.txt': 'y\n' }, paths: ['', '  ', '.', './', '..', '../a.txt', '{outside}/a.txt', '{root}', '{root}x/a.txt', 'sub', 'a.txt/..', 'sub/../../a.txt'] },
        { write: {}, paths: [' {root}/sub/../a.txt '] },
    ] },
    { name: 'the same file twice', committed: { 'a.txt': 'x\n', 'b.txt': 'b\n' }, steps: [
        { write: { 'a.txt': 'y\n', 'b.txt': 'c\n' }, paths: ['a.txt', 'b.txt', 'a.txt'] },
    ] },
    { name: 'from a subfolder', cwd: 'sub', committed: { 'sub/a.txt': 'x\n', 'a.txt': 'x\n' }, steps: [
        { write: { 'sub/a.txt': 'y\n' }, paths: ['a.txt', 'sub/a.txt'] },
    ] },
    { name: 'no commit yet', committed: {}, dirty: { 'a.txt': 'x\n' }, steps: [{ write: { 'a.txt': 'y\n', 'b.txt': 'b\n' }, paths: ['a.txt', 'b.txt'] }] },
    { name: 'not a repository', plain: true, committed: { 'a.txt': 'x\n' }, steps: [{ write: { 'a.txt': 'y\n' }, paths: ['a.txt'] }] },
];

async function recordDiffs() {
    const diffs = [];
    for (const turn of TURNS) {
        const base = temp('repo');
        const root = path.join(base, 'repo');
        fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
        const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
        const write = files => {
            for (const [name, content] of Object.entries(files)) {
                const file = path.join(root, name);
                if (content === null) { fs.rmSync(file); continue; }
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, content);
            }
        };
        if (!turn.plain) git('init', '-q');
        write(turn.committed);
        if (!turn.plain && Object.keys(turn.committed).length > 0) { git('add', '-A'); git('commit', '-qm', 'base'); }
        write(turn.dirty ?? {});
        if (turn.staged) git('add', '-A');
        const tracker = new CodexFileChangeDiffTracker(path.join(root, turn.cwd ?? ''));
        await tracker.initialize();
        const steps = [];
        for (const step of turn.steps) {
            write(step.write);
            const paths = step.paths.map(p => p.replace('{root}', root).replace('{outside}', base));
            const { diff } = await tracker.enrichParameters(paths.map(p => ({ path: p, kind: 'update' })));
            // Blob ids are abbreviated by the machine's git settings.
            steps.push({ ...step, diff: diff?.replace(/^index .*$/gm, 'index') ?? null });
        }
        diffs.push({ ...turn, steps });
        fs.rmSync(base, { recursive: true });
    }
    return diffs;
}

const tokens = n => `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: n }, model_context_window: 100_000 } } })}\n`;
const compacted = `${JSON.stringify({ timestamp: 't', type: 'compacted', payload: { message: 'm' } })}\n`;
// `before` is the rollout when the turn begins (null: none yet); each of
// `appends` is written before one scan (null: the file is still missing).
const WATCHES = [
    { name: 'new thread', resumed: false, before: null, appends: [null, tokens(5), tokens(90_000) + compacted + tokens(9000), '', compacted + compacted] },
    { name: 'new thread, first line compacts', resumed: false, before: null, appends: [compacted, tokens(3)] },
    { name: 'resumed thread', resumed: true, before: tokens(80_000) + compacted + tokens(70_000), appends: ['', compacted, '', tokens(8000), tokens(8100) + compacted] },
    { name: 'resumed thread without usage', resumed: true, before: compacted, appends: [compacted, compacted + tokens(4), tokens(6)] },
    { name: 'resumed thread not found', resumed: true, before: null, appends: [compacted, tokens(5)] },
    { name: 'a line in two writes', resumed: false, before: tokens(1), appends: [compacted.slice(0, 30), compacted.slice(30) + tokens(2)] },
];

async function recordWatches() {
    const dir = temp('rollout');
    const watches = [];
    for (const [index, watch] of WATCHES.entries()) {
        const file = path.join(dir, `${index}.jsonl`);
        if (watch.before !== null) fs.writeFileSync(file, watch.before);
        let events = [];
        const watcher = createCodexCompactionWatcher({
            locate: async () => (fs.existsSync(file) ? file : undefined), emit: event => events.push(event),
        });
        await watcher.begin(watch.resumed);
        const scans = [];
        for (const append of watch.appends) {
            if (append !== null) fs.appendFileSync(file, append);
            await watcher.scan();
            scans.push(events.map(e => ({ offset: Number(e.id.replace('codex-compaction-', '')), before: e.tokensBefore, after: e.tokensAfter })));
            events = [];
        }
        watches.push({ ...watch, scans });
    }
    fs.rmSync(dir, { recursive: true });
    return watches;
}

(async () => {
    const golden = { rules: await recordRules(), configs: await recordConfigs(), diffs: await recordDiffs(), watches: await recordWatches() };
    const lines = Object.entries(golden).map(([name, cases]) => `${JSON.stringify(name)}: [\n${cases.map(c => JSON.stringify(c)).join(',\n')}\n]`);
    fs.writeFileSync(out, `{\n${lines.join(',\n')}\n}\n`);
    console.log(Object.entries(golden).map(([name, cases]) => `${name} ${cases.length}`).join(', '));
    process.exit(0);
})();
