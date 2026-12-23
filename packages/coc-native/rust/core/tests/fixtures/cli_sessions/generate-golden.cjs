/**
 * Records `golden.json`: how coc's pre-port TypeScript listed the Copilot CLI
 * sessions of a `session-state` folder, narrowed them to a repo, and turned one
 * into a chat. `rust/core/tests/cli_sessions.rs` and
 * `test/cli-sessions-boundary.test.ts` replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/copilot-cli-sessions/index.ts`
 * and `session-import.ts` from before the port (its parent commit), with the
 * packages left external.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const old = require(path.resolve(process.argv[2]));

const message = (content, extra = {}) => JSON.stringify({ type: 'user.message', data: { content }, ...extra });
const cli = (lines = '') => `client_name: github/cli\ncwd: /work/repo\n${lines}`;
const at = (day, ms = 0) => Date.UTC(2026, 11, day) + ms;
let next = 0;
/** One session folder; `yaml` or `events` null leaves the file out. */
const session = (id, yaml, events, mtimeMs = at(1, ++next * 1000)) => ({ id, yaml, events, mtimeMs });

const sessions = [
    session('summary', cli('summary: Fix the build\nbranch: main\ncreated_at: 2026-12-01T10:00:00.000Z\n'), message('hello')),
    session('named', cli('name: "Quoted: name"\n'), message('hello')),
    session('both', cli('summary: The summary\nname: The name\n'), message('hello')),
    session('blank-summary', cli('summary: "  "\nname: Named\n'), message('hello')),
    session('first-message', cli(), `{"type":"session.start"}\n${message('first   prompt\n\tsecond\u00a0line ')}\n${message('later')}\n`),
    session('git-root', 'git_root: /work/other\ncwd: /work/other/deep\nclient_name: github/autopilot\n', message('x')),
    session('no-folder', 'client_name: github/cli\n', message('x')),
    session('inside', 'client_name: github/cli\ncwd: /work/repo/packages/a\n', message('Look INSIDE')),
    session('sibling', 'client_name: github/cli\ncwd: /work/repo-other\n', message('x')),
    session('sdk', 'client_name: sdk\ncwd: /work/repo\n', message('x')),
    session('no-client', 'cwd: /work/repo\n', message('x')),
    session('numeric-client', 'client_name: 12\ncwd: /work/repo\n', message('x')),
    session('no-yaml', null, message('x')),
    session('no-events', cli('summary: Named but empty\n'), null),
    session('no-message', cli('summary: Nothing said\n'), '{"type":"session.start"}\n'),
    session('blank-message', cli('summary: Blank\n'), `${message('   ')}\n${message('not looked at')}\n`),
    session('not-text', cli(), `{"type":"user.message","data":{"content":5}}\n${message('text after')}\n`),
    session('torn-line', cli(), `{"type":"user.message","data":{"cont\n\n${message('whole')}\r\n`),
    session('mentions-type', cli(), `{"type":"assistant.message","data":{"content":"\\"user.message\\""}}\n${message('real')}`),
    session('long-title', cli(), message('word '.repeat(60))),
    session('title-120', cli(), message('a'.repeat(120))),
    session('title-121', cli(), message('é'.repeat(121))),
    session('emoji-title', cli(), message(`${'a'.repeat(100)}${'😀'.repeat(11)}`)),
    // workspace.yaml scalars, as js-yaml reads them
    session('yaml-empty', '', message('x')),
    session('yaml-list', '- client_name: github/cli\n', message('x')),
    session('yaml-text', 'client_name github/cli\n', message('x')),
    session('yaml-broken', 'client_name: github/cli\nsummary: "open\n', message('x')),
    session('yaml-colon', 'client_name: github/cli\nsummary: a: b\n', message('x')),
    session('yaml-twice', 'client_name: github/cli\nclient_name: github/cli\n', message('x')),
    session('yaml-literal', cli('summary: |-\n  Line one\n  line two\n\n  line four\nbranch: b\n'), message('x')),
    session('yaml-folded', cli('summary: >-\n  Folded one\n  line two\nbranch: b\n'), message('x')),
    session('yaml-plain-lines', cli('summary: Plain one\n  goes on\nbranch: b\n'), message('x')),
    session('yaml-single', cli("summary: 'It''s # quoted'\n"), message('x')),
    session('yaml-escapes', cli('summary: "tab\\there \\u00e9 \\x41"\n'), message('x')),
    session('yaml-comment', cli('summary: Kept # dropped\n# whole line\n'), message('x')),
    session('yaml-number', cli('summary: 42\nname: Fallback\n'), message('x')),
    session('yaml-float', cli('summary: 1.5e3\nname: Fallback\n'), message('x')),
    session('yaml-hex', cli('summary: 0x1F\nname: Fallback\n'), message('x')),
    session('yaml-octal', cli('summary: 0o17\nname: Fallback\n'), message('x')),
    session('yaml-binary', cli('summary: 0b101\nname: Fallback\n'), message('x')),
    session('yaml-underscore', cli('summary: 1_000\nname: Fallback\n'), message('x')),
    session('yaml-version', cli('summary: 1.2.3\nname: Fallback\n'), message('x')),
    session('yaml-inf', cli('summary: .inf\nname: Fallback\n'), message('x')),
    session('yaml-bool', cli('summary: true\nname: Fallback\n'), message('x')),
    session('yaml-yes', cli('summary: yes\nname: Fallback\n'), message('x')),
    session('yaml-null', cli('summary: ~\nname: null\n'), message('x')),
    session('yaml-none', cli('summary:\nname: Fallback\n'), message('x')),
    session('yaml-date-summary', cli('summary: 2026-12-01\nname: Fallback\n'), message('x')),
    session('yaml-quoted-number', cli("summary: '42'\n"), message('x')),
    session('yaml-tagged', cli('summary: !!str 42\n'), message('x')),
    session('yaml-nested', cli('summary: { a: b }\nname: Fallback\nextra:\n  summary: not this\n  list: [1, 2]\n'), message('x')),
    session('yaml-anchor', cli('extra: &a Shared\nsummary: *a\n'), message('x')),
    session('yaml-crlf', 'client_name: github/cli\r\ncwd: /work/repo\r\nsummary: Windows lines\r\n', message('x')),
    session('yaml-document', '---\nclient_name: github/cli\nsummary: Marked\n', message('x')),
    session('yaml-two-documents', '---\nclient_name: github/cli\n---\nclient_name: github/cli\n', message('x')),
    session('date-day', cli('created_at: 2026-12-01\n'), message('x')),
    session('date-space', cli('created_at: 2026-12-01 10:20:30\n'), message('x')),
    session('date-offset', cli('created_at: 2026-12-01T10:20:30.5+02:30\n'), message('x')),
    session('date-micros', cli('created_at: 2026-12-01T10:20:30.123456Z\n'), message('x')),
    session('date-quoted', cli('created_at: "2026-12-01T10:20:30.000Z"\n'), message('x')),
    session('date-quoted-day', cli('created_at: "2026-12-01"\n'), message('x')),
    session('date-bad', cli('created_at: "soon"\n'), message('x')),
    session('date-number', cli('created_at: 1764583200000\n'), message('x')),
    session('same-time-b', cli(), message('b'), at(9)),
    session('same-time-a', cli(), message('a'), at(9)),
];

const ids = ['summary', 'named', 'inside', 'git-root', 'first-message', 'sibling'];
const queries = [
    { root: '/work/repo' },
    { root: '/work/repo', repoFolderOnly: true },
    { root: '/work/repo/', repoFolderOnly: true, limit: 3 },
    { root: '/work/other', repoFolderOnly: true },
    { root: '/work/../work/repo', repoFolderOnly: true, limit: 2, offset: 2 },
    { root: '/work', repoFolderOnly: true, limit: 500 },
    { root: '/work/repo', query: ' InSiDe ' },
    { root: '/work/repo', query: 'repo-OTHER' },
    { root: '/work/repo', query: 'no such session' },
    { root: '/work/repo', limit: 4, offset: 3 },
    { root: '/work/repo', limit: 0, offset: -5 },
    { root: '/work/repo', limit: -1, offset: 1000 },
    { root: '/work/repo', limit: 1000 },
    { root: '/work/repo', hidden: ids, limit: 5 },
];

const tool = extra => ({ id: 't1', toolName: 'bash', args: { command: 'ls' }, status: 'completed', ...extra });
const time = second => `2026-12-01T10:00:${String(second).padStart(2, '0')}.000Z`;
const imports = [
    {
        title: 'Fix it',
        conversation: [
            { role: 'user', content: 'Fix the build', timestamp: time(1), timeline: [], images: ['data:image/png;base64,AA=='] },
            {
                role: 'assistant', content: 'Done.', timestamp: time(5), model: 'gpt-5', thinking: 'look at tsc\n\nthen fix', images: [],
                toolCalls: [tool({ startTime: time(2), endTime: time(3), result: 'ok' })],
                timeline: [
                    { type: 'tool-start', timestamp: time(2), toolCall: tool({ status: 'running', startTime: time(2) }) },
                    { type: 'content', timestamp: time(5), content: 'Done.' },
                ],
            },
        ],
    },
    { title: '   ', conversation: [{ role: 'user', content: `  spaced\n\nout ${'text '.repeat(30)}`, timeline: [] }] },
    { conversation: [{ role: 'assistant', content: 'Nobody asked', timestamp: 'not a date', model: '', timeline: [{ type: 'content', timestamp: '', content: '' }] }] },
    {
        title: 'x'.repeat(81), conversation: [
            { role: 'user', content: 'a', timeline: [] },
            { role: 'assistant', content: 'b', timestamp: time(9), model: 'm1', thinking: '', toolCalls: [], timeline: [] },
            { role: 'assistant', content: 'c', model: 'm2', timeline: [{ type: 'tool-failed', timestamp: 'bad', toolCall: tool({ args: undefined, status: 'failed', error: 'no', startTime: 'bad', endTime: 'bad' }) }] },
            { role: 'user', content: 'd', timestamp: time(1), timeline: [] },
        ],
    },
    ...[null, 'text', 5, [1, 2], {}, false].map(args => ({ title: 'x'.repeat(80), noFolder: true, conversation: [{ role: 'assistant', content: '', toolCalls: [tool({ args })], timeline: [] }] })),
    { title: 'Old turn', conversation: [{ role: 'user' }] },
];

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-sessions-'));
    for (const { id, yaml, events, mtimeMs } of sessions) {
        fs.mkdirSync(path.join(dir, id));
        if (yaml !== null) fs.writeFileSync(path.join(dir, id, 'workspace.yaml'), yaml);
        if (events === null) continue;
        fs.writeFileSync(path.join(dir, id, 'events.jsonl'), events);
        fs.utimesSync(path.join(dir, id, 'events.jsonl'), new Date(mtimeMs), new Date(mtimeMs));
    }
    const plain = value => JSON.parse(JSON.stringify(value));
    const listed = plain(await new old.CopilotCliSessionIndex(dir).list());
    const answers = [];
    for (const { root, hidden = [], ...options } of queries) {
        const store = {
            getWorkspaces: async () => [{ id: 'ws', rootPath: root }],
            getAllProcesses: async () => hidden.map(id => ({ id: `chat-${id}`, sdkSessionId: id })),
        };
        const answer = await old.createCopilotCliSessionOps({ store, sessionStateDir: dir }).list('ws', options);
        answers.push({ root, hidden, options, ids: answer.sessions.map(s => s.id), total: answer.total });
    }
    const now = '2026-12-19T00:00:00.000Z';
    const chats = imports.map(({ noFolder, ...input }) => {
        const request = { workspaceId: 'ws1', sessionId: 'abc', ...(noFolder ? {} : { workingDirectory: '/work/repo' }), ...input };
        const chat = old.buildImportedCopilotChatProcess({ ...request, now: new Date(now) });
        return { request, now, chat: { ...chat, id: 'queue_new' } };
    });
    const homes = [[undefined, '/home/u'], ['', '/home/u'], ['cp', '/home/u'], ['/opt/cp', '/home/u'], ['../x/', '/home/u']]
        .map(([copilotHome, home]) => ({ copilotHome, home, dir: old.defaultCopilotSessionStateDir({ COPILOT_HOME: copilotHome }, home) }));
    const golden = { sessions, listed, answers, chats, homes };
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(golden, null, 1)}\n`);
    fs.rmSync(dir, { recursive: true });
})();
