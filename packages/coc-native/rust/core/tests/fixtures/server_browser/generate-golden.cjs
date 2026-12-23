/**
 * Records `golden.json`: what coc's pre-port TypeScript answered for viewer
 * inputs, dialable peers and thread messages from other servers.
 * `rust/core/tests/server_browser.rs` and `test/server-browser-boundary.test.ts`
 * replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/server-browser/tab-input.ts`,
 * `server/peers/peer-links.ts` and `server/peers/thread-messages.ts` from
 * before the port (its parent commit).
 */

const fs = require('node:fs');
const path = require('node:path');

const old = require(path.resolve(process.argv[2]));
const plain = value => JSON.parse(JSON.stringify(value));
const rows = { inputs: [], peers: [], messages: [] };

const size = { width: 1001, height: 333 };
const modifiers = [{}, { shift: true }, { control: true }, { alt: true, primary: true }, { primary: true, shift: true }];
const inputs = [
    ...['move', 'down', 'up'].map(event => ({ kind: 'mouse', event, x: 0.37, y: 1, button: 'left', buttons: 1, clicks: 2 })),
    { kind: 'wheel', x: 0.1, y: 0.2, deltaX: 3, deltaY: -20.5 }, { kind: 'text', text: 'pasted\ntext' },
    ...['a', 'Z', 'y', 'k', 'Enter', 'ArrowLeft', 'å', '😀', ' ', ''].flatMap(key => [
        { kind: 'key', event: 'down', key, code: 'C', keyCode: 65 }, { kind: 'key', event: 'up', key, code: 'C', keyCode: 65, repeat: true },
    ]),
    { kind: 'key', event: 'down', key: 'x', code: 'KeyX', keyCode: 88, repeat: true },
];
for (const input of inputs.flatMap(input => modifiers.map(extra => ({ ...input, ...extra })))) {
    for (const platform of ['linux', 'darwin']) rows.inputs.push(plain({ input, size, platform, call: old.browserInputCall(input, size, platform) }));
}

for (const servers of [
    [], [{ serverIdentity: 'a', effectiveUrl: 'u1' }, { serverIdentity: 'b' }, { effectiveUrl: 'u2' }, { serverIdentity: 'me', effectiveUrl: 'u3' }, { serverIdentity: 'c', effectiveUrl: '' },
        { serverIdentity: 'a', effectiveUrl: 'u4' }, { serverIdentity: 'd', effectiveUrl: 'u5' }],
]) rows.peers.push(plain({ servers, self: 'me', peers: old.dialablePeers(servers, 'me') }));

/** Every combination of these fields. */
const combine = fields => Object.entries(fields).reduce((all, [key, values]) => all.flatMap(one => values.map(value => ({ ...one, [key]: value }))), [{}]);

const base = { content: ' hi ', target: 'project', from: { chatId: 'c1', title: 'Sender' }, project: 'group-p', sandboxId: 'sb' };
const payloads = [
    ...['project', 'chat-x'].flatMap(target => [{ ...base, target }, { ...base, target, from: { chatId: 'c1' } }, { ...base, target, project: undefined }, { ...base, target, sandboxId: '' }]),
    { ...base, content: ' ' }, { ...base, content: 4 }, { ...base, target: undefined }, { ...base, from: undefined }, { ...base, from: {} }, null,
];

void (async () => {
    for (const payload of payloads) {
        const readable = typeof payload?.content === 'string' && payload.content.trim() && payload.from?.chatId;
        const looked = !readable ? {} : payload.target === 'project' ? { projectChat: [undefined, 'orch'] } : {
            local: [undefined, { projectId: 'group-p' }, { projectId: 'group-q' }, { hostedFor: 'arm' }, { hostedFor: 'mac' }, {}],
            sibling: [undefined, { serverId: 's', processId: 'chat-x' }], peer: [undefined, 'mac'],
        };
        for (const stored of combine({ thread: [undefined, { workspaceId: 'ws', title: 'Stored' }], ...looked })) {
            let sent;
            const answer = await old.handleThreadMessage({
                channel: { send: (peer, type, payload) => { sent = { peer, type, payload }; } },
                projectChat: () => stored.projectChat, threadOnPeer: () => stored.thread, remoteThread: () => stored.sibling,
                peerIdentity: () => stored.peer, localChat: async () => stored.local,
                post: async input => { sent = input; return {}; },
            }, { payload, from: 'arm' });
            rows.messages.push(plain({ payload, stored, answer, sent }));
        }
    }
    const text = Object.entries(rows).map(([key, list]) => `${JSON.stringify(key)}: [\n${list.map(row => JSON.stringify(row)).join(',\n')}\n]`).join(',\n');
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `{\n${text}\n}\n`);
    console.log(Object.entries(rows).map(([key, list]) => `${key} ${list.length}`).join(', '));
})();
