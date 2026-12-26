/**
 * The dashboard's page, scripts and other files, and the icon, of the
 * Rust front: every address, however it is written, gets the answer of the
 * snapshot. Runs with
 * COC_CONFORMANCE_TARGET=rust-front, and needs the built dashboard.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as zlib from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { createCocClient, createCocTransport, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { DASHBOARD_DIST_DIR } from '../../src/server/spa/dashboard-dist';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front'
    : !fs.existsSync(path.join(DASHBOARD_DIST_DIR, 'bundle.js')) ? 'packages/coc-dashboard is not built' : rustFrontUnavailable();

interface Ask { method?: string; headers?: http.OutgoingHttpHeaders }
interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/** One request with its target as written. */
function ask(front: RustFront, target: string, { method = 'GET', headers }: Ask = {}): Promise<Answer> {
    const { hostname, port } = new URL(front.url);
    return new Promise((resolve, reject) => {
        http.request({ host: hostname, port, path: target, method, headers, agent: false }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject).end();
    });
}

function unpacked({ headers, body }: Answer): Buffer {
    const encoding = headers['content-encoding'];
    if (body.length === 0) {return body;}
    return encoding === 'br' ? zlib.brotliDecompressSync(body) : encoding === 'gzip' ? zlib.gunzipSync(body) : body;
}

/** The answer as the snapshot keeps it, whatever build of the dashboard is there. */
function shown(answer: Answer) {
    const { 'content-type': type, 'cache-control': cache, 'content-encoding': encoding, vary, etag, ...other } = answer.headers;
    const body = unpacked(answer);
    const file = body.length > 0 && fs.readdirSync(DASHBOARD_DIST_DIR, { withFileTypes: true, recursive: true })
        .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name))
        .find(name => fs.readFileSync(name).equals(body));
    const headers = {
        type, cache, encoding, vary, etag: etag && 'a tag',
        policy: other['content-security-policy'], frame: other['x-frame-options'], sniff: other['x-content-type-options'],
        origin: other['access-control-allow-origin'], methods: other['access-control-allow-methods'], headers: other['access-control-allow-headers'],
    };
    return {
        status: answer.status, ...Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)),
        body: file ? `the file ${path.relative(DASHBOARD_DIST_DIR, file).replaceAll(path.sep, '/')}` : other['x-frame-options'] && body.length > 0 ? 'the page' : body.toString(),
    };
}

describe.skipIf(why !== undefined)(`the dashboard's pages and files${why ? ` (${why})` : ''}`, () => {
    let rust: RustFront;
    beforeAll(async () => {
        rust = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SETTINGS: 'server', COC_SERVICE_OWNER_SETTING_SERVICE: 'server', COC_STORE_OWNER_WEB_PAGES: 'server' },
            false, undefined, ['serve:', '  serverName: "Lab <1> & \\"2\\""']);
    });
    afterAll(() => rust?.close());

    it('answers every address', async () => {
        const seen: Record<string, unknown> = {};
        const same = async (target: string, request: Ask = {}) => {
            const answer = await ask(rust, target, request);
            seen[`${request.method ?? 'GET'} ${target} ${JSON.stringify(request.headers ?? {})}`.replace(/(?<=bundle\.)(?!0{16})[0-9a-f]{16}/, 'HASH')] = shown(answer);
            return answer;
        };
        const page = (await same('/')).body.toString();
        expect(page).toContain('<title>CoC @ Lab &lt;1&gt; &amp; &quot;2&quot;</title>');
        const [css, js] = [...page.matchAll(/\/assets\/bundle\.[0-9a-f]{16}\.(?:css|js)/g)].map(match => match[0]);
        const targets = [
            '/index.html', '/a/chat/1?x=/api/', '/api', '/mcp/x', '/ws', '//a//b', '/a/../../x', '/..%2f..%2fpackage.json', '/%5c..%5cx', '/%',
            '/%ff', '/a%00b', '/%62undle.css', '/editor.worker.js', '/x/../editor.worker.js', '/editor.worker.js/', '/canvas-vendor', '/canvas-vendor/recharts.js',
            '/assets/bundle.0000000000000000.css', '/assets/bundle.0000000000000000.map', '/assets/bundle.x.js', css, js,
            // Still Node's.
            '/api/none', '/%61pi/none', '/mcp', '/remote/x', '/rpc/none',
        ];
        for (const target of targets) {await same(target);}
        for (const target of ['/', '/editor.worker.js', css]) {
            await same(target, { method: 'HEAD' });
            await same(target, { method: 'POST' });
            await same(target, { headers: { origin: 'http://localhost:5173' } });
            await same(target, { headers: { origin: 'https://example.com' } });
        }
        expect((await same(js, { headers: { origin: 'http://localhost:1', 'accept-encoding': 'gzip, br' } })).headers['content-encoding']).toBe('br');
        expect((await same(css, { headers: { 'accept-encoding': 'br;q=0, gzip' } })).headers['content-encoding']).toBe('gzip');
        expect(seen).toMatchSnapshot();
    });

    it('says what browsers may send', async () => {
        const seen: Record<string, unknown> = {};
        const asked = { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' };
        for (const target of ['/', '/api/raw?root=repo', '/api/none', '/rpc/coc.v1.FileService/GetFile', '/rpc/none', '/%', '/a%00b', '/mcp', '/remote/x', '/__coc_internal/v1/query/x']) {
            for (const origin of ['http://localhost:5173', 'https://example.com', undefined]) {
                const headers = { ...asked, ...(origin ? { origin } : {}) };
                seen[`${target} from ${origin}`] = shown(await ask(rust, target, { method: 'OPTIONS', headers }));
            }
        }
        expect(seen).toMatchSnapshot();
    });

    it('sends nothing again that the browser has', async () => {
        for (const target of ['/', '/editor.worker.js', '/assets/bundle.0000000000000000.css']) {
            const etag = (await ask(rust, target)).headers.etag!;
            const again = await ask(rust, target, { headers: { 'if-none-match': etag } });
            expect([again.status, again.headers.etag, again.body.length], target).toEqual([304, etag, 0]);
            expect(again.headers['x-frame-options'], target).toBe(target === '/' ? 'SAMEORIGIN' : undefined);
        }
    });

    it('shows a new setting and language at once', async () => {
        const before = (await ask(rust, '/')).headers.etag!;
        const settings = createCocClient(SettingService, createCocTransport({ baseUrl: rust.url }));
        await settings.updateSettings({
            scope: { kind: SettingScopeKind.SERVER }, values: { 'serve.serverName': create(ValueSchema, { kind: { case: 'stringValue', value: 'Other' } }) },
        });
        const renamed = await ask(rust, '/', { headers: { 'if-none-match': before } });
        expect(renamed.status).toBe(200);
        expect(renamed.body.toString()).toContain("hostname: 'Other'");
        fs.writeFileSync(path.join(rust.dataDir, 'preferences.json'), JSON.stringify({ global: { language: 'zh-Hans' } }));
        const translated = await ask(rust, '/', { headers: { 'if-none-match': renamed.headers.etag! } });
        expect(translated.body.toString()).toContain("language: 'zh-Hans'");
    });

    it('has the same build id on the page and in the health check, and an icon', async () => {
        const health = JSON.parse((await ask(rust, '/api/health')).body.toString()) as { dashboardBuild: string };
        expect((await ask(rust, '/')).body.toString()).toContain(`buildId: '${health.dashboardBuild}'`);
        const icon = await ask(rust, '/icon.svg');
        expect(icon.body.toString()).toMatch(/^<svg /);
        expect([icon.headers['content-type'], icon.headers['cache-control']]).toEqual(['image/svg+xml', 'public, max-age=86400']);
    });
});
