// Generates golden.json from the coc-connector TypeScript that the Rust
// `connector` module replaced (shared/commands.ts, whatsapp/message-utils.ts):
//   node generate-golden.cjs golden.json [source-dir]
// Without a source dir the two files are read from git at BASE, the commit
// before the port. (Node >= 22.18 loads the .ts directly.) Rust's
// tests/connector.rs and test/connector-boundary.test.ts replay every case.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const BASE = 'b5429f3';
const FILES = { commands: 'shared/commands.ts', whatsapp: 'whatsapp/message-utils.ts' };

function load(sourceDir) {
    let dir = sourceDir && path.resolve(sourceDir);
    if (!dir) {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-golden-'));
        const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
        for (const file of Object.values(FILES)) {
            const text = execFileSync('git', ['show', `${BASE}:packages/coc-connector/src/${file}`], { cwd: root, encoding: 'utf8' });
            fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
            fs.writeFileSync(path.join(dir, file), text);
        }
    }
    return { commands: require(path.join(dir, FILES.commands)), whatsapp: require(path.join(dir, FILES.whatsapp)) };
}

// Deterministic PRNG so the golden is reproducible.
let seed = 0x5eed;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
}
const pick = list => list[Math.floor(random() * list.length)];

// JavaScript whitespace, a non-whitespace lookalike (U+0085) and line terminators.
const SPACES = [' ', '  ', '\t', '\n', '\r\n', ' ', '﻿', ' ', '　', '\u0085', '​'];

const PARSE_INPUTS = [
    'list repos', '/list repos', '/LIST Repo', 'list agents', '/List Agent', 'select repo 2', '/Select Repos My Repo',
    'select topic ws-b/topic-b', 'list topics', '/list chat topic', 'list remotes', '/LIST Remote', 'list topics 1.2',
    '/List Topics 10.3', 'list topics shortcuts@devbox', '/list chat topics Shortcuts@DevBox', 'list topics -v',
    '/List Chat Topics  -V', 'list topics 1.2 -v', 'list topics shortcuts@devbox -v', 'create topic', '/CREATE chat topic',
    'select topic 1', '/select chat topic abc-123', 'help', '/HELP', 'quota', '/Quota', 'git status', '/GIT   STATUS',
    'status', '/git status --short', '/git status; fetch', 'git status; fetch', 'git status --short', 'compact', '/compact',
    '/CoMpAcT', 'Compact focus on the WhatsApp relay work', '/compact  keep the plan\nand open TODOs ', 'compacting is slow',
    '  /list repos  ', '/autopilot fix the build', '/AUTOPILOT [abc] go', '/ask what changed?', '/ASK [abc] look only',
    'ask me anything', '[abc-123] Hello world', '[abc]\nmulti\nline', 'Hello, how are you?', 'List the files in src',
    'Create a function that adds', 'help me debug this', 'autopilot mode is broken', '/select repo', 'select repo',
    'list topics please', 'list topics 1.', 'list topics a@b c', 'list topics -x', 'list topics -v 1.2', 'list topics -v -v',
    '/list topics -verbose', 'list remotes now', '/select remote 1', '/list nonsense', '/unknown', '/Unknown thing',
    '/autopilot', '/autopilot   ', '/ask', '/asking for help', '/help me', '/ralph ship it', '/RALPH', '/ralph [x] go',
    '/sentinel watch', 'list todos', 'todo', '/todo', '', ' ', '/', '//list repos', '/ /help', '[] x', '[a', '[a]', '[a] ',
    '[ a ]  b ', '[a]b', '[a][b] c', '/ask [a]', '/ask [] x', '/ask\n[a] x', '/ask x', '/ask x', '/ask\u0085x',
    'select repo a\nb', 'select repo a b', 'select repo  spaced name  ', 'select topic 👍', 'select repo 👍x',
    'list topics １.２', 'list topics 1.2.3', 'list topics a@b@c', 'list topics @b', 'list topics a@', 'list topics 1.2 -v',
    'list topics　-v', 'ſelect repo 1', 'git ſtatus', 'Kompact', 'lıst repos', 'LİST REPOS', 'HELP', 'Help!',
    'help\u0085', '﻿help﻿', '​help', 'compact more', 'compact\u0085x', '/compact x', 'list', 'select',
    'create', 'LIST', 'list ', 'list\tx', 'create chat', 'create topics', 'create chat topics', 'select repos', 'select agents',
    'list reposx', 'list repos-x', 'list repos_x', 'list repos/x', 'list reposé', 'git status-x', 'git statusé', 'gitstatus',
    'git\nstatus', '/git status', 'quota please', '/quota\n', '\n/quota\n', 'list topics -V', 'list topics -v\n',
    '[chat id] hello', '[ ] hi', '[x] y', '/ask [x] y', 'ask', '/autopilotx', '/ask-me', '/ask:x', '/ask\tx',
    '🙂 hi', '/🙂', '[🙂] hi', 'select topic 🙂 tail',
];

// Random command-ish strings from fragments, cased and spaced at random.
const FRAGMENTS = ['list', 'select', 'create', 'git', 'status', 'repo', 'repos', 'agent', 'remote', 'chat', 'topic', 'topics',
    'compact', 'help', 'quota', '-v', '1.2', 'a@b', '[id]', '/ask', '/ralph', '/autopilot', 'x', '👍', 'é', '2'];
function randomCase(text) {
    return [...text].map(c => (random() < 0.3 ? c.toUpperCase() : c)).join('');
}
for (let i = 0; i < 250; i++) {
    const parts = [];
    const n = 1 + Math.floor(random() * 5);
    for (let j = 0; j < n; j++) parts.push(randomCase(pick(FRAGMENTS)));
    let text = parts.map((part, j) => (j ? pick(SPACES) : '') + part).join('');
    if (random() < 0.3) text = '/' + text;
    if (random() < 0.2) text = pick(SPACES) + text + pick(SPACES);
    PARSE_INPUTS.push(text);
}

const PLATFORMS = [undefined, 'teams', 'whatsapp'];
const FIXED = [undefined, false, true];

// The formatters a help case applies, by name; tests/connector.rs and the
// boundary test define the same three.
const FORMATTERS = {
    strong: t => `<b>${t}</b>`,
    code: t => `<c>${t}</c>`,
    escape: t => t.replace(/[<>*_`\\|]/g, '\\$&'),
};
const FORMAT_SETS = [[], ['strong'], ['code'], ['escape'], ['strong', 'code'], ['strong', 'escape'], ['code', 'escape'], ['strong', 'code', 'escape']];
const formatOf = names => Object.fromEntries(names.map(name => [name, FORMATTERS[name]]));

const CUSTOM_COMMANDS = [
    [],
    [{ group: 'Status', usage: 'status', summary: 'Show *status*' }],
    [
        { group: 'Jobs', usage: 'jobs <n>', summary: 'List jobs | top n', example: 'jobs 5' },
        { group: 'Other', usage: 'ping', summary: 'Ping_it', example: '' },
        { group: 'Jobs', usage: 'cancel <id>', summary: 'Cancel a job', example: 'cancel a_b' },
        { group: '', usage: '', summary: '' },
    ],
];

function main() {
    const out = process.argv[2];
    if (!out) throw new Error('usage: node generate-golden.cjs golden.json [source-dir]');
    const { commands, whatsapp } = load(process.argv[3]);

    const parse = [];
    for (const input of PARSE_INPUTS) {
        for (const platform of PLATFORMS) {
            for (const fixed of FIXED) {
                if (fixed !== undefined && platform === undefined) continue;
                const result = commands.parseMessagingCommand(input, platform, fixed === undefined ? undefined : { fixedTeamsChannel: fixed });
                parse.push({
                    input, platform: platform ?? null, fixedTeamsChannel: fixed ?? null,
                    keys: Object.keys(result), expected: result,
                    control: commands.isMessagingControlCommand(result),
                });
            }
        }
    }

    const help = [];
    for (const platform of PLATFORMS) {
        for (const fixed of FIXED) {
            for (const names of FORMAT_SETS) {
                const format = { ...formatOf(names), platform, fixedTeamsChannel: fixed };
                help.push({ platform: platform ?? null, fixedTeamsChannel: fixed ?? null, formatters: names, expected: commands.formatMessagingHelp(format) });
            }
        }
    }
    const helpCommands = [];
    for (const specs of CUSTOM_COMMANDS) {
        for (const names of FORMAT_SETS) {
            helpCommands.push({ specs, formatters: names, expected: commands.formatMessagingHelpCommands(specs, formatOf(names)) });
        }
    }

    const outbound = [];
    for (const role of ['user', 'assistant', 'system', '']) {
        for (const userName of [undefined, '', 'Owner']) {
            for (const title of ['', 'Topic']) {
                for (const content of ['  hello', ' ﻿\n x \n', '', 'a\nb', '\u0085kept']) {
                    const opts = { role, agent: 'A', repo: 'r/x', title, content, ...(userName === undefined ? {} : { userName }) };
                    outbound.push({ opts, expected: whatsapp.formatWhatsAppOutbound(opts) });
                }
            }
        }
    }

    const question = [];
    for (const progress of [undefined, '', '(1/3)']) {
        for (const q of ['Pick one', 'Name the repo\n\n for the release ', '   ', 'line same\r\nnext', '*already*']) {
            for (const options of [[], ['1. a', '2. b'], ['']]) {
                for (const draft of [undefined, '', ' Hi Alex,\n\nThanks!  ']) {
                    const opts = { question: q, options, hint: 'Reply: n', ...(progress === undefined ? {} : { progress }), ...(draft === undefined ? {} : { draft }) };
                    question.push({ opts, expected: whatsapp.formatWhatsAppQuestion(opts) });
                }
            }
        }
    }

    const chunk = [];
    const PIECES = ['a', 'bb', ' ', '\n', '👍', 'é', 'word ', 'line\n', ' ', '中文', '  ', '\t'];
    const texts = ['', 'short', 'hello world\n' + 'x'.repeat(4090) + '👍end', 'x'.repeat(10000), ' '.repeat(50), '👍'.repeat(40)];
    for (let i = 0; i < 150; i++) {
        const n = Math.floor(random() * 200);
        let text = '';
        for (let j = 0; j < n; j++) text += pick(PIECES);
        texts.push(text);
    }
    // Chunks are pinned as UTF-16 lengths: with the text, they fix every chunk.
    for (const text of texts) {
        const limits = [undefined, 2, 3, 4, 5, 7, 10, 16, 33, 100]
            .filter(limit => text.length <= 2000 || limit === undefined || limit >= 33);
        chunk.push({ text, results: limits.map(limit => ({
            limit: limit ?? null, lengths: whatsapp.chunkWhatsAppText(text, limit).map(part => part.length),
        })) });
    }

    const strip = [];
    for (const text of ['[global] Ask', 'regular', '[global]', '[GLOBAL]\n\nx', '[Global] ﻿y', '[global]\u0085z',
        ' [global] x', '[global ] x', '[globalx', '[glob', '[globé]x', 'ſ[global]', '[global]   tail ']) {
        strip.push({ text, expected: whatsapp.stripWhatsAppGlobalPrefix(text) });
    }

    const golden = {
        source: BASE,
        commandSpecs: commands.MESSAGING_COMMAND_SPECS.map(({ pattern, ...spec }) => spec),
        modeSpecs: commands.MESSAGING_MODE_SPECS,
        helpText: commands.MESSAGING_HELP_TEXT,
        parse, help, helpCommands, outbound, question, chunk, strip,
    };
    fs.writeFileSync(out, JSON.stringify(golden) + '\n');
    console.log(`wrote ${out}: ${parse.length} parse, ${help.length + helpCommands.length} help, ${chunk.length} chunk texts`);
}

main();
