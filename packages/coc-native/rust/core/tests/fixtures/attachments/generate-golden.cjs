/**
 * Records `golden.json`: how coc's pre-port TypeScript checked, saved and
 * described the files and images sent with a message.
 * `rust/core/tests/attachments.rs` and `test/attachments-boundary.test.ts`
 * replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/core/attachment-utils.ts`,
 * `image-utils.ts` and `hostname-utils.ts` from before the port (its parent
 * commit), with the packages left external.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const old = require(path.resolve(process.argv[2]));

const url = (mime, text) => `data:${mime};base64,${Buffer.from(text).toString('base64')}`;
const file = (name, mimeType, text, extra = {}) => ({ name, mimeType, size: Buffer.byteLength(text), dataUrl: url(mimeType, text), ...extra });

const dataUrls = [
    '', 'nope', 'data:', 'data:text/plain,hi', url('text/plain', 'hi'), url('image/png', 'png'), url('image/jpeg', 'jpg'), url('image/svg+xml', '<svg/>'),
    'data:image/png;base64,', 'data:image/png;base64,!!!', 'data:image/PNG;base64,QUJD', 'data:text/plain;charset=utf-8;base64,QUJD', 'data:;base64,QUJD',
    'data:image/png;base64,QU JD\nREVG', 'data:image/png;base64,QUJD=REVG', 'data:image/png;base64,-_-_', 'data:image/png;base64,QUJ', 'data:image/;base64,QUJD',
    ' data:image/png;base64,QUJD', 'data:image/x_1;base64,QUJD', 'data:a b;base64,\n',
];

const long = 'long text '.repeat(30);
const bodies = [
    {}, { attachments: [] }, { attachments: 'x' }, { attachments: [null, 5, 'x', {}, { name: 'a' }, { name: 'a', dataUrl: 'x' }, { name: 5, dataUrl: 'x', size: 1 }] },
    { attachments: [file('note.txt', 'text/plain', 'Hello')] },
    { attachments: [file('exact.txt', 'text/plain', 'a'.repeat(200)), file('over.txt', 'text/plain', 'é'.repeat(201))] },
    { attachments: [file('big.txt', 'text/plain', long), file('data.json', 'application/json', '{"a":1}'), file('a.pdf', 'application/pdf', '%PDF')] },
    { attachments: [file('pic', 'image/png', 'png'), file('pic.txt', 'image/png', 'png'), file('photo.JPEG', 'image/jpeg', 'jpg'), file('photo.jpg', 'image/jpeg', 'jpg'), file('.png', 'image/webp', 'w')] },
    { attachments: [file('  ', 'image/png', 'png'), file('', 'text/plain', 'x'), file('', 'application/zip', 'zip')] },
    { attachments: [file('../../etc/passwd', 'text/plain', 'x'), file('a\\b<c>:"|?*.txt', 'text/plain', 'x'), file(`${'n'.repeat(250)}.txt`, 'text/plain', 'x'), file('...', 'text/plain', 'x')] },
    { attachments: [file('q"&<>.bin', 'application/x-"&<>', 'bin'), file('t.txt', 'text/"&<>', long)] },
    { attachments: [file('vector.svg', 'image/svg+xml', '<svg/>'), file('liar.png', 'image/png', 'x', { dataUrl: url('text/plain', 'not an image') }), file('liar.txt', 'text/plain', 'x', { dataUrl: url('image/png', 'png') })] },
    { attachments: [{ name: 'untyped.md', size: 3, dataUrl: url('text/markdown', 'abc') }, { name: 'untyped', mimeType: 7, size: 3, dataUrl: url('text/markdown', 'abc') }] },
    { attachments: [file('bad.txt', 'text/plain', 'x', { dataUrl: 'junk' }), file('huge.txt', 'text/plain', 'x', { size: 10 * 1024 * 1024 + 1 }), file('limit.txt', 'text/plain', 'x', { size: 10 * 1024 * 1024 })] },
    { attachments: [null, ...Array.from({ length: 12 }, (_, i) => file(`f${i}.txt`, 'text/plain', `${i}`))] },
    { attachments: [file('same.txt', 'text/plain', 'one'), file('same.txt', 'text/plain', 'two')] },
    { attachments: [file('bytes.txt', 'text/plain', Buffer.from([0x61, 0xff, 0xfe, 0x62]))] },
    { images: [url('image/png', 'png'), 'junk', 5, url('image/jpeg', 'jpg'), url('text/plain', 'x')] },
    { images: ['junk'] }, { images: [5] }, { images: Array.from({ length: 12 }, (_, i) => url('image/png', `${i}`)) },
    { attachments: [file('note.txt', 'text/plain', 'Hello')], images: [url('image/png', 'png')] },
    { attachments: [file('pic.png', 'image/png', 'png')], images: [url('image/png', 'other')] },
    { attachments: [{}], images: [url('image/png', 'png')] },
];

const contexts = [
    [[], []],
    [[{ name: 'a.txt', content: 'x'.repeat(300) }], []],
    [[{ name: 'a.txt', content: 'x'.repeat(50_001) }], []],
    [[{ name: 'a.txt', content: 'x', filePath: '/tmp/a.txt', mimeType: 'text/plain', size: 0 }], [{ name: 'b', filePath: '/tmp/b', mimeType: 'application/zip', size: 5 }]],
    [[], [{ name: 'b', filePath: '/tmp/b', mimeType: 'application/zip', size: 5 }]],
];

const files = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]));
const relative = (value, dir) => JSON.parse(JSON.stringify(value).replaceAll(dir, '<dir>'));

const parsed = dataUrls.map(dataUrl => {
    const generic = old.parseGenericDataUrl(dataUrl);
    const image = old.parseDataUrl(dataUrl);
    const flat = value => value && { ...value, buffer: value.buffer.toString('base64') };
    return { dataUrl, generic: flat(generic), image: flat(image) };
});
const messages = bodies.map(body => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attachments-'));
    const dir = path.join(root, 'files');
    const { imageTempDir: _, ...result } = old.processMessageAttachments(body, dir);
    const saved = fs.existsSync(dir) ? files(dir) : null;
    const legacy = saved === null && result.sdkAttachments.length ? path.dirname(result.sdkAttachments[0].path) : undefined;
    const row = { body, result: relative(result, legacy ?? dir), saved: legacy ? files(legacy) : saved, legacy: !!legacy };
    row.wire = old.isWireAttachmentArray(body.attachments);
    fs.rmSync(root, { recursive: true });
    if (legacy) fs.rmSync(legacy, { recursive: true });
    return row;
});
const described = contexts.map(([texts, binaries]) => ({ texts, binaries, context: old.buildTextAttachmentContext(texts, binaries) }));
const hosts = ['My-Mac.local', 'server.localdomain', 'PC.LAN', 'a.home', 'b.internal', 'ci-runner', 'x.local.lan', '.local', '', 'local', 'host.locale']
    .map(host => ({ host, short: old.shortenHostname(host) }));
fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify({ parsed, messages, described, hosts }, null, 1)}\n`);
