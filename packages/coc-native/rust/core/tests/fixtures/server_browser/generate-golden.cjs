/**
 * Records `golden.json`: what coc's pre-port TypeScript answered for viewer
 * inputs, allowed pages, shared sign-ins, dialable peers and thread messages from other servers.
 * `rust/core/tests/server_browser.rs` and `test/server-browser-boundary.test.ts`
 * replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/server-browser/tab-input.ts`,
 * `server-browser.ts`, `server-browser-tab.ts`,
 * `server/peers/peer-links.ts` and `server/peers/thread-messages.ts` from
 * before the port (its parent commit).
 */

const fs = require('node:fs');
const path = require('node:path');

const old = require(path.resolve(process.argv[2]));
const plain = value => JSON.parse(JSON.stringify(value));
const rows = { inputs: [], pages: [], signIns: [], peers: [], messages: [] };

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

const urls = [
    'http://localhost:3000/a', 'https://localhost', 'http://app.localhost/', 'http://127.0.0.1:1', 'http://127.9.9.9', 'http://[::1]:80/', 'http://LOCALHOST/', 'http://0.0.0.0:3000/', 'http://192.168.1.4/',
    'https://example.test/', 'http://example.test/', 'https://a.b.example.test/x', 'https://example.test.evil.test/', 'https://notexample.test/', 'HTTPS://example.test/', 'https://user:pw@example.test/', 'https:example.test',
    'https://foo.co.uk/', 'https://bar.foo.co.uk/', 'https://co.uk/', 'https://93.184.216.34/', 'https://localhost.example.test/',
    'file:///etc/passwd', 'about:blank', 'javascript:alert(1)', 'data:text/html,x', 'ftp://localhost/', 'chrome://version', 'localhost:3000', '', 'nope', ' http://localhost/', 'blob:http://localhost/x', 'view-source:http://localhost',
];
const cookie = (domain, extra) => ({ name: 'n', value: 'v', domain, path: '/', secure: true, httpOnly: true, sameSite: 'Lax', ...extra });
const cookies = [cookie('example.test'), cookie('.example.test', { path: '/p', expires: 5 }), cookie('www.example.test', { sameSite: undefined }), cookie('..example.test'), cookie('other.test'), cookie('foo.co.uk'), cookie('.bar.co.uk'), cookie('localhost'), cookie(''), cookie('93.184.216.34'), cookie('bad host')];

async function pageRules() {
    for (const url of urls) {
        for (const sites of [[], ['example.test'], ['foo.co.uk', '93.184.216.34']]) {
            const policy = new old.PagePolicy();
            for (const site of sites) policy.sites.add(site);
            rows.pages.push(plain({ url, sites, allowed: policy.allows(url), refusal: policy.refusal(url) }));
        }
        for (const shared of [cookies, [cookies[4]], []]) {
            // Stands in for the browser: what would be stored, without starting one.
            const browser = new old.ServerBrowser();
            let signIn;
            browser.signIn = async (_chat, _url, site, own) => { signIn = { site, cookies: own.map(old.cookieParam) }; };
            browser.use = work => work();
            const error = await browser.openSignedIn('chat', url, shared).then(() => undefined, error => error.message);
            rows.signIns.push(plain({ url, cookies: shared, signIn, error }));
        }
    }
}

/** Every combination of these fields. */
const combine = fields => Object.entries(fields).reduce((all, [key, values]) => all.flatMap(one => values.map(value => ({ ...one, [key]: value }))), [{}]);

const base = { content: ' hi ', target: 'project', from: { chatId: 'c1', title: 'Sender' }, project: 'group-p', sandboxId: 'sb' };
const payloads = [
    ...['project', 'chat-x'].flatMap(target => [{ ...base, target }, { ...base, target, from: { chatId: 'c1' } }, { ...base, target, project: undefined }, { ...base, target, sandboxId: '' }]),
    { ...base, content: ' ' }, { ...base, content: 4 }, { ...base, target: undefined }, { ...base, from: undefined }, { ...base, from: {} }, null,
];

void (async () => {
    await pageRules();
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
