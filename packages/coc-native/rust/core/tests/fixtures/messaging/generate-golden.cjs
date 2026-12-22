// Generates golden.json from the server TypeScript that the Rust `messaging`
// module replaced (packages/coc/src/server/messaging/*.ts at BASE):
//   git worktree add /tmp/base 9231ba25, build it, then
//   node generate-golden.cjs golden.json /tmp/base/packages/coc/dist/server [count]
// Run it from a checkout that has `marked` 12 in node_modules. `count` is the
// number of generated Markdown samples; raise it for a longer comparison.
// Rust's tests/messaging.rs and test/messaging-boundary.test.ts replay it.
const fs = require('fs');
const path = require('path');
const { marked } = require('marked');

const server = path.resolve(process.argv[3]);
const COUNT = Number(process.argv[4] ?? 260);
const load = name => require(path.join(server, name));
const outbound = load('messaging/teams-outbound-format.js');
const answers = load('messaging/teams-answer-format.js');
const whatsapp = load('messaging/whatsapp-answer-format.js');
const relay = load('messaging/ask-user-relay.js');
const relayAnswer = load('messaging/relay-answer.js');
const { CHAT_IMAGE_FAILURE_TEXT } = load('executors/chat-image-policy.js');

// Deterministic PRNG so the golden is reproducible.
let seed = 0x5eed;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
}
const pick = list => list[Math.floor(random() * list.length)];

const MARKDOWN = [
    '', ' ', '\n\n', '\r\n', 'Hello', 'Hello **bold** and *em* and ~~gone~~ `code`', 'a\nb', 'a  \nb', 'a\\\nb', '# Title', '## Title ##', '#nope',
    'Title\n===', 'Title\n---', '---', '***', '- a\n- b', '* a\n\n* b', '1. a\n2. b', '3) a\n4) b', '0. zero', '- a\n  - b\n    - c\n- d',
    '- [ ] todo\n- [x] done', '- a\n\n  para\n\n- b', '- \n- b', '-\n\n  x', '- a\nlazy', '- ```\n  code\n  ```', '10. ten\n    cont',
    '```js\nlet a = 1 < 2;\n```', '~~~\nx\n~~~', '```\nunclosed', '    indented\n    code', '\tx', 'para\n    not code',
    '> quote\nlazy\n\nafter', '> a\n> > b', '> - a\n> - b\n\nx', '>', '> a\n\n> b',
    '| a | b |\n|---|:-:|\n| 1 | 2 |', 'a | b\n--|--\n1 | 2 | 3\n4', '| a |\n|:--|\n| `x\\|y` |\n\nafter', '| a | b |\n|--:|---|\n| **x** | <b>y</b> |\ntext',
    '| a | b |\n|---|\n| 1 |', '[link](https://a.example/x?y=1&z=2 "title")', '[bad](javascript:alert(1))', '[rel](/x)', '[mail](mailto:a@example.com)',
    '[ref][r]\n\n[r]: https://b.example "T"', '[r]\n\n[r]: <https://b.example>', '[none][x]', '![img](https://a.example/i.png)', '![a **b**](x)',
    'https://auto.example/path_(x).', 'www.example.com, ok', 'me@example.com', '<https://angle.example>', '<me@example.com>', '<div>\nblock\n</div>\n\nafter',
    '<b>inline</b> html', '<!-- c -->', '<a href="https://x.example">https://y.example</a>', '<pre>\n*x*\n</pre>', '<script>x</script>', '<br>', '&amp; &lt; &copy; &#39;',
    '***both***', '**a*b*c**', '*a**b**c*', '__u__ _v_', 'snake_case_name', '**not closed', '*a *b*', '**a **b**', '~one~ ~~two~~ ~~~three~~~', '``a ` b``', '` a `', '`a', '\\*esc\\*',
    '[a [b] c](https://x.example)', '[a](https://x.example/(b))', '[a](<https://x.example/ b>)', '[*a*](https://x.example)', '[![i](u)](https://x.example)',
    'emoji 👍🏽 **👨‍👩‍👧‍👦** 🇺🇸', 'ünï **çödé**', 'a\u00a0b', '\ufeffx', 'tab\tsep', 'x\u2028y', 'a\u0000b',
    '<p></p><p>hi</p>', '<div><p>hi</p></div>', '<ul><li><p>x</p></li></ul>', '<strong>x</strong>', '<table><tr><td>1</td></tr></table>', '<br/><br>text', '<P> <BR> </P>x', '<h2>T</h2>',
];
const PIECES = [
    '# ', '## ', '- ', '* ', '+ ', '1. ', '2) ', '> ', '```', '~~~', '    ', '  ', '\t', '\n', '\n', '\n', '\n\n', '| ', ' | ', '|---|---|\n', '--- ', '===', '---\n', '**', '*', '_', '__', '~~', '~', '`', '``',
    '[', ']', '(', ')', '](', '![', '<', '>', '<b>', '</b>', '<div>', '</div>', '<a href="x">', '</a>', '<!-- ', ' -->', '<br>', '&amp;', '&', '\\', '\\*', '"', "'", ':', '!',
    'https://e.example/a_b', 'www.e.example', 'a@e.example', '[x](https://e.example)', '[r]', '[r]: https://r.example\n', '[ ] ', '[x] ',
    'word', 'two words', 'a', 'Z', '9', 'é', '👍🏽', '。', ' ', ' ', '.', ',', '- a\n- b\n', '| a | b |\n|---|:-:|\n| 1 | 2 |\n', '```js\nx\n```\n', '**bold**', '`code`', '*em*',
];
const samples = [...MARKDOWN];
for (let i = 0; i < COUNT; i++) {
    let text = '';
    for (let n = 1 + Math.floor(random() * 22); n > 0; n--) text += pick(PIECES);
    samples.push(text);
}

/** teams-ic3-own-command-admission.ts `commandText` after its HTML step. */
function withoutBlockquotes(text) {
    const tokens = marked.lexer(text);
    const result = tokens.map(token => token.type === 'blockquote' ? '\n' : token.raw).join('');
    return tokens[0]?.type === 'blockquote' ? result.trimStart() : result;
}
const attempt = run => {
    try { return { value: run() }; } catch (error) { return { error: error.name, message: error.message }; }
};

const golden = {};
golden.markdown = samples.map(text => ({
    text,
    teams: attempt(() => outbound.formatTeamsOutbound(text, 'markdown')),
    html: outbound.formatTeamsOutbound(text, 'html'),
    answer: attempt(() => answers.formatTeamsAnswerChunks(text, 'r-1')),
    whatsapp: attempt(() => whatsapp.formatWhatsAppAnswer(text)),
    command: attempt(() => withoutBlockquotes(text)),
}));
golden.escapes = ['', 'plain', '`', '``a`', 'a`b``c', '*_[]~\\', `<a href="x">'&'</a>`, '\n', '👍'].map(text => ({
    text, markdown: outbound.escapeTeamsMarkdown(text), code: outbound.teamsCodeSpan(text), html: outbound.escapeTeamsHtml(text),
}));

const long = {
    words: 'lorem ipsum <dolor> & sit '.repeat(260), solid: 'x'.repeat(5000), emoji: '👨‍👩‍👧‍👦👍🏽'.repeat(300), quotes: '"'.repeat(1500),
    code: '```\n' + 'const a = "1" < 2;\n'.repeat(150) + '```\nafter', lines: Array.from({ length: 220 }, (_, i) => `- item **${i}** done`).join('\n'),
    table: '| name | value |\n|---|---:|\n' + Array.from({ length: 90 }, (_, i) => `| row ${i} | **${i}** |`).join('\n') + '\n\nend',
    wide: '| name | value |\n|---|---|\n| a | b |\n| ' + 'wide '.repeat(300) + ' | c |\n| d | e |', header: `| ${'h'.repeat(700)} | v |\n|---|---|\n| 1 | 2 |`,
    fence: '```ts\n' + 'open\n'.repeat(200), crlf: 'one\r\ntwo\rthree\n'.repeat(80), combining: 'e\u0301'.repeat(900),
};
const labels = [
    ['r-1'], ['r-1', 'Desktop & <result>'], ['r-1', undefined, 'c'.repeat(200)], ['r-1', 'c'.repeat(200), 'z', 'legacy'], ['r-1', '', 'reserved', 'legacy'],
    ['r-1', '👍'.repeat(100)],
];
golden.answers = [];
for (const [name, text] of Object.entries(long)) {
    for (const args of labels) {
        for (const max of [512, 1200, undefined]) {
            // The label sets differ only in the header, so replay them at one limit.
            if (max !== 1200 && args !== labels[0]) continue;
            golden.answers.push({ name, args: args.map(arg => arg ?? null), max: max ?? null, result: attempt(() =>
                answers.formatTeamsAnswerChunks(text, args[0], args[1], args[2], args[3], max)) });
        }
    }
}
golden.long = long;
for (const [args, max] of [[['bad label'], undefined], [[''], undefined], [['a'.repeat(65)], undefined], [['r'], 511], [['r'], 20001], [['r'], 600.5], [['r'], 512]]) {
    golden.answers.push({ name: 'solid', args, max: max ?? null, result: attempt(() => answers.formatTeamsAnswerChunks(long.solid, args[0], undefined, undefined, undefined, max)) });
}
golden.labeled = Object.keys(long).concat('none').map(name => ({ name, receipt: `queue_${name}`, chunks: whatsapp.formatLabeledWhatsAppChunks(
    long[name] ?? '', (part, total) => `CoC · Desktop result · Receipt queue_${name} · Part ${part}/${total}\n\n`) }));

const teamsQuestions = [
    { question: 'Which?', options: [], hint: 'Reply: 1' },
    { progress: '(Question 1 of 2)', question: 'a <b>\nc', options: ['1. x & y', '2. "z"'], hint: 'Reply "1"' },
    { progress: '', question: 'Edit', options: [], draft: 'line <1>\nline 2', hint: 'send' }, { question: 'Edit', options: [], draft: '', hint: 'h' },
    { progress: 'p', question: 'q&'.repeat(1400), options: ['o'.repeat(3100), 'short\nline'], draft: 'd\n'.repeat(1700) + '👍', hint: 'h' },
];
golden.teamsQuestions = teamsQuestions.map(question => ({ question, html: outbound.formatTeamsQuestion(question), chunks: outbound.formatTeamsQuestionChunks(question) }));

const options = [{ value: 'pg', label: 'Postgres', description: 'solid' }, { value: 'my', label: 'MySQL' }, { value: '3', label: 'Ünï', description: '' }];
const shapes = [
    { type: 'text' }, { type: 'yes-no' }, { type: 'confirm' }, { type: 'select', options, recommended: 1 }, { type: 'multi-select', options, recommended: 0 }, { type: 'select', options: options.slice(0, 1) },
    { type: 'multi-select', options: options.slice(0, 1) }, { type: 'select', options: [] }, { type: 'select' }, { type: 'text', options }, { type: 'textarea' },
    { type: 'textarea', defaultValue: 'draft' }, { type: 'textarea', defaultValue: '' }, { type: 'textarea', defaultValue: '  ' }, { type: 'yes-no', defaultValue: true },
];
const replies = ['', '  ', 'skip', ' SKIP ', 'ſkip', 'send', 'SEND', ' send', 'y', 'YES', 'n', 'No', 'yes!', '1', '2', '0', '4', '01', '99999999999999999999', '1,2', '2 1 2', '1, 4', ', ,', 'postgres', 'MY',
    'ünï', 'ÜNÏ', '3', 'postgres mysql', 'draft', ' draft ', 'free text\nmore', '１', '\u00a01\u00a0', '1\u20282', 'x'.repeat(20)];
golden.questions = shapes.map(shape => ({
    shape, layout: relay.buildQuestionLayout({ question: ' Q? ', ...shape }, 1, 3), hint: relay.questionHint(shape),
    replies: replies.map(text => ({ text, reply: relay.parseQuestionReply(shape, text) })),
}));
const big = 'x'.repeat(1_000_001);
golden.oversizedReply = relay.parseQuestionReply({ type: 'textarea' }, big);

const errors = [
    undefined, '', 'boom', 'session limit', 'You have hit your Session Limit. Resets at 3pm (UTC)', 'usage limit; resets 3:05 am (gmt)', 'weekly limit reset 23:59 (UTC)', 'weekly limit resets at 24:00 (UTC)',
    'usage limit resets at 13pm (UTC)', 'usage limit resets at 9:30 (PST)', 'usage  limit', 'my usage limits', 'usage limit\nresets\u00a0at 7:00\t(UTC)', 'ſession limit', ...Object.values(CHAT_IMAGE_FAILURE_TEXT),
];
golden.safeTexts = Object.values(CHAT_IMAGE_FAILURE_TEXT);
golden.failures = [];
for (const error of errors) {
    const evidences = [undefined, { interruptionReason: error }, { content: `Error: ${error}` }, { content: error }, { interruptionReason: 'usage limit', content: `Error: ${error}` }];
    for (const evidence of evidences) for (const closed of [true, false]) for (const processError of [undefined, error]) {
        golden.failures.push({ evidence: evidence ?? null, closed, processError: processError ?? null, text: relayAnswer.relayFailureText(evidence, closed, processError) });
    }
}
fs.writeFileSync(process.argv[2], `${JSON.stringify(golden)}\n`);
