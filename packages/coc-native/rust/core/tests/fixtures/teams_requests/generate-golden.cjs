// Generates golden.json from the server TypeScript that the Rust modules
// messaging::{teams_reactions, teams_own_commands, teams_history} replaced
// (packages/coc/src/server/messaging/*.ts at 9231ba25):
//   git worktree add /tmp/base 9231ba25, build it, then
//   node generate-golden.cjs golden.json /tmp/base/packages/coc/dist/server [runs]
// `runs` scales the number of generated cases; raise it for a longer
// comparison. Rust's tests/teams_requests.rs replays them.
//
// `@@é*900@@` in an input stands for é repeated 900 times, and a result over
// 400 characters is recorded as its SHA-256.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const server = path.resolve(process.argv[3]);
const RUNS = Number(process.argv[4] ?? 1);
const load = name => require(path.join(server, 'messaging', name));
const { normalizeTeamsRobotReaction } = load('teams-reaction-evidence.js');
const { createTeamsReactionAdmission } = load('teams-reaction-admission.js');
const { resolveTeamsReactionOutcome, teamsReactionOutcomeInstructions } = load('teams-reaction-outcome.js');
const { formatTeamsReactionNotice } = load('teams-reaction-reply.js');
const { collectTeamsReactionContext } = load('teams-reaction-context.js');
const { buildTeamsIc3CommandPrompt } = load('teams-ic3-command-context.js');
const { admitTeamsIc3OwnCommand } = load('teams-ic3-own-command-admission.js');
const { sendTeamsIc3OwnCommandReply } = load('teams-ic3-own-command-reply.js');
const { Ic3DirectMessageClient } = require('@plusplusoneplusplus/coc-native');

let seed = 0x5e7;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
}
const int = (from, to) => from + Math.floor(random() * (to - from + 1));
const pick = list => list[int(0, list.length - 1)];
const chance = p => random() < p;
const many = (count, make) => Array.from({ length: Math.ceil(count * RUNS) }, make);
const signal = new AbortController().signal;

const expand = text => text.replace(/@@(.+?)\*(\d+)@@/gu, (_, unit, count) => unit.repeat(Number(count)));
const expanded = value => JSON.parse(expand(JSON.stringify(value)));
const short = text => text.length > 400 ? 'sha256:' + crypto.createHash('sha256').update(text).digest('hex') : text;
function attempt(run) {
    try { return { ok: run() }; } catch (error) { return { error: error.message }; }
}

const TENANT = '11111111-1111-4111-8111-11111111111A';
const OWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'BBBBBBBB-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const START = Date.parse('2026-10-06T12:00:00Z');
const CHATS = ['48:notes', '19:a b@thread.v2', '19:meeting_x@thread.v2', '19:x_y@unq.gbl.spaces', '19:@thread.v2',
    '19:x@thread.v2x', '19:x@thread_v2', '19:a/b@thread.v2', '19:a?b@thread.v2', '19:a#b@thread.v2',
    '19:a\\b@thread.v2', '19:a\u00a0b@thread.v2', '19:a\ufeffb@thread.v2', '19:é@thread.v2', '19:x@thread.v2\n', '48:NOTES', '',
    '19:x@thread.tacv2', 'x19:x@thread.v2', '19:x@thread.v2@unq.gbl.spaces'];
const IDS = ['1759752000000', 'm', '', ' ', 'a b', 'a/b', 'a\\b', 'a?', 'a#', 'a\u0000', 'a\u007f', 'a\u00a0', 'é',
    '@@x*4096@@', '@@x*4097@@', '@@😀*2048@@', '@@😀*2049@@'];
const MRIS = [`8:orgid:${OWN}`, `8:orgid:${OTHER}`, `8:ORGID:${OWN.toUpperCase()}`, `8:orgid:${OTHER.toLowerCase()}`];
const BAD_MRIS = ['', '8:orgid:', `8:live:${OWN}`, OWN, `8:orgid:${OWN}x`, '8:orgid:------------------------------------',
    '8:orgid:éaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'é8:orgid', 7, null, undefined];
const BAD = [undefined, null, true, 0, -1, 1.5, 2 ** 53, '', 'x', [], {}, [1]];

// ── Reaction events ──
const TIMES = [START, `${START}`, '2026-10-06T12:00:00Z', '2026-10-06T12:00:00.1234567Z', '2026-10-06T12:00:00.12345678Z',
    '2026-10-06T12:00:00.Z', '2026-10-06T12:00:00', '2026-10-06T12:00:00+00:00', '2026-02-30T12:00:00Z', '2026-02-29T12:00:00Z',
    '2024-02-29T12:00:00Z', '2026-10-06T24:00:00Z', '2026-10-06T23:59:60Z', '2026-13-06T12:00:00Z', '1970-01-01T00:00:00Z',
    '1970-01-01T00:00:00.001Z', '1969-12-31T23:59:59Z', '0000-01-01T00:00:00Z', '2026-10-06t12:00:00Z', '2026-10-06T12:00:00Z\n', ...BAD];
function robotUser(eventAt) {
    const user = { mri: pick(MRIS), time: eventAt - pick([0, 0, 1, 500, 40_000]) };
    if (chance(0.05)) user.mri = pick(BAD_MRIS);
    if (chance(0.05)) user.time = pick([...BAD, eventAt + 1]);
    return chance(0.03) ? pick(BAD) : user;
}
function reactions(eventAt) {
    const emotions = Array.from({ length: int(0, 3) }, () => {
        const key = pick(['smilerobot', 'like', 'heart', `k${int(0, 99)}`]);
        const emotion = { key, users: Array.from({ length: int(0, 2) }, () => robotUser(eventAt)) };
        if (chance(0.05)) emotion.users = pick(BAD);
        if (chance(0.05)) emotion.key = pick([...BAD, '@@k*128@@', '@@k*129@@']);
        return chance(0.03) ? pick(BAD) : emotion;
    });
    if (chance(0.05)) return pick(BAD);
    if (chance(0.3)) return JSON.stringify(emotions);
    return emotions;
}
const event = (conversationId, messageId, eventTime, emotions) => {
    const input = { conversationId, messageId, event: JSON.stringify({ eventTime, emotions }) };
    const { event: text, ...ids } = expanded(input);
    const result = normalizeTeamsRobotReaction({ ...ids, ...JSON.parse(text) });
    return { ...input, result: result.kind === 'ignored' ? result.reason : [result.evidence.eventAt, result.evidence.robotUsers] };
};
const robot = [{ key: 'smilerobot', users: [{ mri: MRIS[0], time: START }] }];
const events = [
    ...CHATS.map(chat => event(chat, 'm', START, robot)), ...IDS.map(id => event('48:notes', id, START, robot)),
    ...TIMES.map(time => event('48:notes', 'm', time, [])),
    ...['[', 'null', '"[]"', '[]x', `${' '.repeat(3)}[]`, '[1,]'].map(text => event('48:notes', 'm', START, text)),
    event('48:notes', 'm', START, '[]' + '@@ *262142@@'), event('48:notes', 'm', START, '[]' + '@@ *262143@@'),
    ...[256, 257].map(count => event('48:notes', 'm', START, Array.from({ length: count }, (_, i) => ({ key: `k${i}` })))),
    ...many(300, () => {
        const at = START - int(0, 3);
        return event(pick(CHATS.slice(2, 4)), 'm', at, reactions(at));
    }),
];

// ── Admission ──
const sessions = [
    ...[[TENANT, OWN, START], ['x', OWN, START], [TENANT, `${OWN} `, START], [TENANT, OWN, 0], [TENANT, OWN, 1.5]].map(args => ({
        args, steps: [], error: attempt(() => { createTeamsReactionAdmission({ tenantId: args[0], userId: args[1] }, args[2]); }).error ?? null,
    })),
    ...many(40, () => {
        const args = [TENANT, chance(0.5) ? OWN : OWN.toUpperCase(), START];
        const admit = createTeamsReactionAdmission({ tenantId: args[0], userId: args[1] }, args[2]);
        let now = START;
        const added = {};
        const steps = Array.from({ length: 14 }, () => {
            now += pick([0, 1, 50, 1_000, 9_000, 31_000]);
            const at = now - pick([0, 0, 1, 50, 1_000, 30_000, 30_001]);
            const evidence = {
                conversationId: pick(['48:notes', '19:é"@thread.v2']), messageId: pick(['1', '2']), eventAt: at,
                robotUsers: MRIS.slice(0, 2).filter(() => chance(0.7)).map(mri => {
                    if (!added[mri] || chance(0.4)) added[mri] = at - pick([0, 0, 1, 50, 29_000]);
                    return { mri, addedAt: Math.min(added[mri], at) };
                }),
            };
            if (chance(0.04)) evidence.robotUsers = pick([...BAD, [{ mri: pick(BAD_MRIS), addedAt: at }], [{ mri: MRIS[0], addedAt: at },
                { mri: MRIS[2], addedAt: at }], [{ mri: MRIS[1], addedAt: at + 1 }], [null]]);
            if (chance(0.03)) evidence.eventAt = pick(BAD);
            if (chance(0.03)) evidence.messageId = pick(IDS.slice(0, 13));
            if (chance(0.03)) evidence.conversationId = pick(CHATS);
            const receivedAt = chance(0.03) ? now - 60_000 : now;
            const text = JSON.stringify(evidence);
            const result = admit(JSON.parse(text), receivedAt);
            return [text, receivedAt, result.requestId ?? result.reason];
        });
        return { args, steps, error: null };
    }),
];
/** One message more than are remembered at once, then one after the first are forgotten. */
const crowd = (() => {
    const admit = createTeamsReactionAdmission({ tenantId: TENANT, userId: OWN }, START);
    const add = (n, now) => {
        const { requestId, reason } = admit({ conversationId: '48:notes', messageId: String(n), eventAt: now, robotUsers: [{ mri: MRIS[0], addedAt: now }] }, now);
        return requestId ?? reason;
    };
    const first = Array.from({ length: 4_096 }, (_, n) => add(n, START + 1));
    if (first.some(result => !result.startsWith('teams-reaction-'))) throw new Error('Refused too early');
    return [add('x', START + 1), add(5, START + 2), add('x', START + 30_001), add('x', START + 30_002)];
})();

// ── Reports and notices ──
const REQUEST = 'teams-reaction-1';
const FENCE = '```teams-delegation-result\n';
const report = value => `${FENCE}${typeof value === 'string' ? value : JSON.stringify(value)}\n\`\`\``;
const fields = { requestId: REQUEST, kind: 'approval', outcome: 'done' };
const good = report(fields);
const ANSWERS = [good, `Findings\n${good}`, `Findings ${good}`, `${good}\n \u00a0\ufeff`, `${good}\nMore`, good.replace(/\n/g, '\r\n'),
    `${good}\n${good}`, `\n${good}`, `x\r${good}`, '', FENCE, `${FENCE}\`\`\``, `${FENCE}\n\`\`\``, good.slice(0, -3), `~~~\n${good}\n~~~`,
    ...['done', 'rejected', 'DONE', '', null].flatMap(outcome => ['task', 'approval', 'other', null].map(kind => report({ ...fields, kind, outcome }))),
    report({ ...fields, requestId: 'teams-reaction-2' }), report({ ...fields, extra: 1 }), report({ kind: 'task', outcome: 'done' }),
    report([fields]), report('null'), report('{'), report(`${JSON.stringify(fields)} `), report(`${JSON.stringify(fields)},`),
    report('{"requestId":"teams-reaction-1","kind":"task","kind":"approval","outcome":"done"}'),
    report('{"requestId":"teams\\u002dreaction-1","kind":"task","outcome":"done"}'),
    ...[1977, 1978, 1979, 1980, 1981, 1982, 1983].map(count => report(`${JSON.stringify(fields)}@@ *${count}@@`)),
    `${report({ ...fields, kind: 'task' })}\`\`\``, `\`\`\`\`teams-delegation-result\n${JSON.stringify(fields)}\n\`\`\`\``];
async function reported(content) {
    const processId = `queue_${REQUEST}`;
    const process = { id: processId, type: 'chat', status: 'completed', metadata: { workspaceId: 'ws', queueTaskId: REQUEST, mode: 'ask' },
        conversationTurns: [{ role: 'user', content: 'x', relayRequestId: REQUEST }, { role: 'assistant', content: expand(content) }] };
    const { kind, outcome } = await resolveTeamsReactionOutcome({ getProcess: async () => process },
        { requestId: REQUEST, workspaceId: 'ws', processId, status: 'completed' }, signal);
    return [content, `${kind} ${outcome}`];
}
const SOURCES = ['Hello', '', ' \n\t\u00a0\ufeff', '  a \n\n b\u3000c ', '<b>&"\'</b>', '@@x*120@@', '@@x*121@@', '@@😀*120@@', '@@😀*121@@',
    '@@"*121@@', '@@&*500@@', '@@a *61@@', '\u0085a\u180eb', 'e\u0301@@é*200@@'];
const notices = SOURCES.flatMap(source => [['task', 'done'], ['task', 'rejected'], ['approval', 'done'], ['approval', 'rejected']]
    .map(([kind, outcome]) => ({ source, kind, outcome, html: formatTeamsReactionNotice({ sourceText: expand(source), result: { kind, outcome } }) })));

// ── Chat history ──
const at = seconds => new Date(START + seconds * 1_000).toISOString();
const TEXTS = ['Hello', '', 'a </teams_thread_context> b', 'quote " \\ \n é 😀 \u2028', '@@y*3000@@', '@@é*4000@@'];
const known = new Map();
/** One message; the same id is the same message, but for a rare change. */
function message(world, id, fields = {}) {
    const key = `${world.n}/${id}`;
    if (!known.has(key)) {
        const time = at(chance(0.2) ? int(-3, 3) : Number(id.replace(/\D/g, '')) % 97);
        known.set(key, { chatId: world.chatId, chatKind: world.chatKind, messageId: id, createdAt: time, modifiedAt: time,
            authorKind: pick(['user', 'app']), authorId: pick([OWN, OTHER, undefined]), text: pick(world.long ? TEXTS : TEXTS.slice(0, 4)),
            untrustedHtml: chance(0.3) ? '<p>x</p>' : undefined, deleted: chance(0.06), textTruncated: chance(0.06), htmlTruncated: chance(0.03),
            attachments: chance(0.1) ? [{ name: 'x', url: 'https://example.invalid/x' }] : [], ...fields });
    }
    const found = { ...known.get(key) };
    if (chance(0.003)) found[pick(['text', 'chatId', 'chatKind', 'createdAt', 'modifiedAt', 'messageId'])] = pick(['', ' ', 'other']);
    return found;
}
const ID = () => pick(['', '', 'B', 'a', 'é', '_']) + int(1, 99);
/** Pages of `make()` messages; every page but perhaps the last has a next one. */
function pages(count, size, make, max) {
    const last = chance(0.9) ? count - 1 : -1;
    return Array.from({ length: count }, (_, index) => {
        const items = Array.from({ length: int(0, size) }, make);
        const rawCount = chance(0.01) ? pick([-1, 1.5, max + 1, 6_000]) : items.length + pick([0, 0, 0, 1]);
        return { items: JSON.stringify(items), rawCount, more: index !== last };
    });
}
/** Reads `pages` in order as Teams would serve them; runs out as an error. */
function reader(...lists) {
    const reads = lists.map(() => 0);
    return { reads, request: async ({ threadRootId }) => {
        const which = threadRootId || lists.length === 1 ? 0 : 1;
        const page = lists[which][reads[which]++];
        if (!page) throw new Error('no page');
        return { page: { items: JSON.parse(expand(page.items)), rawCount: page.rawCount, next: page.more ? { n: reads[which] } : undefined } };
    } };
}
const settled = promise => promise.then(ok => ({ ok }), error => ({ error: error.message }));
async function reactionCase(chatId, messageId, list) {
    const source = reader(list);
    const { ok, error } = await settled(collectTeamsReactionContext(source, { chatId, messageId }, signal));
    return { chatId, messageId, pages: list.slice(0, source.reads[0]), reads: source.reads[0], result: ok
        ? { context: short(ok.messageContext), text: short(ok.sourceText), html: ok.sourceHtml ?? null } : { error } };
}
let worlds = 0;
const newWorld = () => ({ n: worlds++, chatId: '19:x@thread.v2', chatKind: pick(['oneOnOne', 'group', 'meeting', undefined]), long: chance(0.3) });
const sound = { deleted: false, textTruncated: false, htmlTruncated: false };
async function randomReaction() {
    const world = newWorld();
    const target = pick(['50', 'é60', '3', 'B90']);
    message(world, target, chance(0.9) ? sound : {});
    const make = () => message(world, chance(0.1) ? target : ID());
    return reactionCase(world.chatId, target, pages(int(1, 6), 14, make, 50));
}
const row = (id, patch = {}) => ({ chatId: '48:notes', messageId: id, createdAt: at(0), modifiedAt: at(0), text: 'x', ...sound, ...patch });
const page = (items, more = false, rawCount = items.length) => ({ items: JSON.stringify(items), rawCount, more });
async function reactionCases() {
    const cases = [
        ...CHATS.map(chat => [chat, 'm', [page([row('m', { chatId: chat })])]]),
        ['48:notes', ' ', []], ['48:notes', 'm', [page([])]],
        ['48:notes', 'm', [page([row('m')], true, 5_000)]], ['48:notes', 'm', [page([row('m')], true, 5_001)]],
        ['48:notes', 'm', [page([], true, 4_999), page([row('m')], true)]],
        ['48:notes', 'm', [page([row('m', { text: '@@x*530000@@' })])]],
        ['48:notes', 'm', [page([row('n', { text: '@@x*4200000@@' }), row('o', { text: '@@x*4200000@@' })])]],
        ['48:notes', 'm', Array.from({ length: 101 }, (_, i) => page(i ? [] : [row('m')], true))],
        ['48:notes', 'm', [page([row('m')], true), page([row('m', { attachments: [1], extra: 1 })])]],
        ['48:notes', 'm', [page([row('m')], true), page([row('m', { text: 'changed' })])]],
        ['48:notes', 'm', [page([row('m', { deleted: true })])]], ['48:notes', 'm', [page([row('m', { htmlTruncated: true })])]],
    ];
    const found = [];
    for (const args of cases) found.push(await reactionCase(...args));
    for (const run of many(45, () => randomReaction)) found.push(await run());
    return found;
}
async function commandCase(command, thread, chat) {
    const source = reader(thread, chat);
    const { ok, error } = await settled(buildTeamsIc3CommandPrompt(source, JSON.parse(expand(JSON.stringify(command))), 'Do <it>\n', signal));
    return { command: JSON.stringify(command), thread: thread.slice(0, source.reads[0]), chat: chat.slice(0, source.reads[1]), reads: source.reads, result: error === undefined ? { prompt: short(ok) } : { error } };
}
async function randomCommand() {
    const world = newWorld();
    const rootId = '10';
    const command = { ...message(world, '70', { rootMessageId: rootId, createdAt: at(chance(0.95) ? 70 : -9) }) };
    message(world, rootId, { rootMessageId: undefined, text: pick([...TEXTS, '@@z*60000@@', '@@<*50000@@']) });
    const reply = () => chance(0.15) ? message(world, rootId) : message(world, String(int(11, 96)), { rootMessageId: rootId });
    const top = () => {
        const id = `t${int(1, 60)}`;
        return chance(0.05) ? message(world, rootId)
            : message(world, id, { rootMessageId: pick([undefined, undefined, id, '999']), createdAt: at(int(-60, 20)) });
    };
    return commandCase(command, pages(int(1, 7), 12, reply, 51), pages(int(1, 7), 8, top, 50));
}
async function commandCases() {
    const command = { chatId: 'c', chatKind: 'group', messageId: '2', rootMessageId: '1', createdAt: at(1), modifiedAt: at(1), text: '@coc x' };
    const root = { ...command, messageId: '1', rootMessageId: undefined, createdAt: at(0), modifiedAt: at(0), ...sound };
    const endless = Array.from({ length: 7 }, () => page([root], true));
    const found = [
        ...[undefined, '', '2', 'x', '123456789012345678901', '1'].map(rootMessageId => [{ ...command, rootMessageId }, [page([root])], [page([])]]),
        [{ ...command, createdAt: 'x' }, [page([root])], []], [command, [page([])], []], [command, endless, endless],
        [command, [page([{ ...root, createdAt: at(2) }])], [page([])]], [{ ...command, chatKind: 'meeting' }, [page([{ ...root, chatKind: 'meeting' }])], []],
        [command, [page([{ ...root, authorId: '@@a*50000@@' }])], [page([])]], [command, [page([root], false, 52)], []],
        [command, [page([root], false, 0)], [page([root], false, 0)]], [command, [page([root])], [page([], false, 51)]],
        [command, [page([root], true), page([{ ...root, text: 'changed' }])], []],
        [command, [page([root])], [page([{ ...root, text: 'changed' }])]], [command, [page([root])], [page([{ ...root, messageId: ' ' }])]],
    ];
    const cases = [];
    for (const args of found) cases.push(await commandCase(...args));
    for (const run of many(60, () => randomCommand)) cases.push(await run());
    return cases;
}

// ── Own commands ──
const COMMANDS = ['@coc do it', '@COC\tdo\n it \u00a0', '@coc', '@coc ', '@coc\u3000x', '@cocx', ' @coc x', '\n@coc x', '@coc: x', '> quoted\n@coc x',
    '> quoted\n\n@coc x', '@coc x\n> quoted\n\ny', '@coc > x', '', 'é@coc x', '@coé x', '@co\u212a x', '@coc\u0085x', '@coc \ufeffx\ufeff', '`@coc x`', '@coc @coc x'];
const account = { tenantId: TENANT, userId: OWN };
const chat = { chatId: '48:notes', kind: 'self' };
const own = { chatId: '48:notes', messageId: '1', createdAt: at(0), modifiedAt: at(0), authorKind: 'user', authorId: OWN.toUpperCase(),
    text: '@coc x', deleted: false, textTruncated: false, htmlTruncated: false };
const command = (chatPatch, messagePatch, accountPatch = {}) => {
    const reader = { ...account, ...accountPatch, ...chat, ...chatPatch };
    const message = { ...own, ...messagePatch };
    const result = admitTeamsIc3OwnCommand({ account: reader, chat: reader }, expanded(message));
    return { reader, message: JSON.stringify(message), result: result.kind === 'command' ? { prompt: result.prompt } : { reason: result.reason } };
};
const own_commands = [
    ...COMMANDS.map(text => command({}, { text })),
    ...['self', 'oneOnOne', 'group', 'meeting', 'channel', ''].flatMap(kind => ['48:notes', '19:x@thread.v2', ''].map(chatId => command({ kind, chatId }, { chatId }))),
    ...['', ' ', '\u00a0', 'x'].flatMap(id => [command({}, {}, { tenantId: id }), command({}, {}, { userId: id }), command({}, { messageId: id }), command({}, { chatId: id }),
        command({}, { authorId: id }), command({}, { authorKind: id })]),
    ...[{ authorId: undefined }, { deleted: true }, { textTruncated: true }, { htmlTruncated: true }, { createdAt: 'x' }, { modifiedAt: 'x' }, { modifiedAt: at(1) },
        { modifiedAt: at(0).replace('.000Z', 'Z') }, { modifiedAt: at(0).replace('.000Z', '+00:00') }, { text: '@coc @@x*16379@@' }, { text: '@coc @@x*16380@@' }, { text: '@coc @@é*8190@@' },
        { text: '', untrustedHtml: '@@x*16384@@' }, { text: '', untrustedHtml: '@@x*16385@@' }].map(patch => command({}, patch)),
];

const sent = [];
Ic3DirectMessageClient.prototype.sendToSourceChat = async function (_chat, html) { sent.push(html); };
const ANSWER = `# Title\n\nHello **you**\n\n${'| a | b |\n| - | - |\n| 1 | <2> |\n\n'.repeat(3)}`;
async function reply(replyTo, requestId, answer) {
    sent.length = 0;
    const { error } = await settled(sendTeamsIc3OwnCommandReply({ account, chatId: '48:notes', region: 'amer', verifyAccess: async () => {},
        replyTo: expanded(replyTo) }, requestId, expand(answer), signal));
    return { replyTo, requestId, answer, result: error ? { error } : { parts: sent.map(short) } };
}
async function replies() {
    const found = [];
    const base = { kind: 'quote', messageId: '12', text: '@coc x' };
    for (const patch of [{}, { kind: 'thread' }, { kind: 'thread', rootMessageId: '1' }, { rootMessageId: 'x' }, { messageId: '' }, { messageId: '1x' }, { messageId: '123456789012345678901' },
        { messageId: '\u0661' }, { text: ' \n' }, { text: '@@&*200@@' }, { text: '@@&*201@@' }, { text: '@@😀*200@@' }, { text: '@@😀*201@@' }, { text: '<b>"\'' }]) {
        for (const answer of [ANSWER, '@@word *6000@@', '@@é *9000@@']) found.push(await reply({ ...base, ...patch }, 'teams-ic3-0123456789abcdef', answer));
    }
    for (const id of ['short', '', 'bad label!!', 'queue-é123456789012']) found.push(await reply(base, id, 'Hi'));
    return found;
}

(async () => {
    const golden = {
        events, sessions, crowd, instructions: [REQUEST, 'a"\\\u2028'].map(id => [id, teamsReactionOutcomeInstructions(id)]),
        reports: await Promise.all(ANSWERS.map(reported)), notices, reactions: await reactionCases(), commands: await commandCases(),
        ownCommands: own_commands, replies: await replies(),
    };
    fs.writeFileSync(process.argv[2], JSON.stringify(golden).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n');
    const tally = (list, name) => {
        const counts = {};
        for (const item of list) { const key = name(item); counts[key] = (counts[key] ?? 0) + 1; }
        return counts;
    };
    console.log('events', tally(events, e => Array.isArray(e.result) ? `users ${e.result[1].length}` : e.result));
    console.log('admission', tally(sessions.flatMap(s => s.steps), s => s[2].startsWith('teams-reaction-') ? 'admitted' : s[2]));
    console.log('reports', tally(golden.reports, r => r[1]));
    console.log('reactions', tally(golden.reactions, r => r.result.error ?? 'ok'));
    console.log('commands', tally(golden.commands, r => r.result.error ?? 'ok'));
    console.log('own', tally(own_commands, r => r.result.reason ?? 'command'));
    console.log('replies', tally(golden.replies, r => r.result.error ?? r.result.parts.length));
})();
