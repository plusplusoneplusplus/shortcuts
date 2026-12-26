/**
 * API-surface guardrails.
 *
 * 1. Every `/api/...` path and `/rpc/coc.v1....` method written as a literal in
 *    the shipped TypeScript sources must be served by the real server. Callers
 *    of deleted routes used to fail silently at runtime.
 * 2. The public REST route table is pinned to a committed snapshot, so a new
 *    `/api` route cannot slip in unnoticed: new features add an RPC (or a field
 *    on one) instead.
 *
 * One real server start serves both checks.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { DescService } from '@bufbuild/protobuf';
import * as api from '@plusplusoneplusplus/coc-api';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SNAPSHOT_FILE = path.join(__dirname, 'api-surface-routes.txt');

/** Source trees whose literals must target served routes. */
const SCAN_ROOTS = [
    'packages/coc/src',
    'packages/coc-dashboard/src',
    'packages/coc-api/src',
    'packages/coc-desktop/src',
    'packages/coc-mobile/src',
    'packages/coc-mobile/App.tsx',
    'packages/coc-mobile/index.ts',
];
const SKIP_DIRS = new Set(['node_modules', 'gen', 'mock', 'dist', 'out']);

/**
 * Literals that look like calls but no server route has to serve, keyed by
 * `<repo-relative file> <normalized path>` (placeholders as `{}`). Keep each
 * entry commented with why it is here.
 */
const ALLOWLIST = new Map<string, string>([
    // Claude plan usage is read from Anthropic's own API, not from a CoC route.
    ['packages/coc/src/agents/claude-sdk-service.ts /api.anthropic.com/api/oauth/usage', 'external Anthropic API'],
]);

// ---------------------------------------------------------------------------
// Source scan
// ---------------------------------------------------------------------------

const isService = (value: unknown): value is DescService => typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'service';

/** Stands for a `${...}` substitution while matching. */
const HOLE = '\u0000';

interface Call { file: string; line: number; text: string }

function* walk(target: string): Generator<string> {
    if (!fs.existsSync(target)) {return;}
    const stat = fs.statSync(target);
    if (stat.isFile()) {
        if (/\.(ts|tsx|mts|cts)$/.test(target) && !target.endsWith('.d.ts')) {yield target;}
        return;
    }
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) {continue;}
        yield* walk(path.join(target, entry.name));
    }
}

/** Whether a literal names a REST path or an RPC method, and where that path starts. */
function callStart(text: string): number {
    const rpc = text.indexOf('/rpc/coc.v1.');
    if (rpc >= 0) {return rpc;}
    // `/api/...`, `${base}/api/...` or `http://host/api/...`.
    const m = /^(?:\u0000|https?:\/\/[^/\u0000]*(?:\u0000)?)?\/api(?:\/|$)/.exec(text);
    return m ? m[0].indexOf('/api') : -1;
}

function collectCalls(): Call[] {
    const calls: Call[] = [];
    for (const root of SCAN_ROOTS) {
        for (const file of walk(path.join(REPO_ROOT, root))) {
            const source = fs.readFileSync(file, 'utf8');
            if (!source.includes('/api') && !source.includes('/rpc/coc.v1.')) {continue;}
            const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
            const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false,
                file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
            const visit = (node: ts.Node): void => {
                let text: string | undefined;
                if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
                    text = node.text;
                } else if (ts.isTemplateExpression(node)) {
                    text = node.head.text + node.templateSpans.map(span => HOLE + span.literal.text).join('');
                }
                if (text !== undefined) {
                    const start = callStart(text);
                    if (start >= 0) {
                        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
                        calls.push({ file: rel, line, text: text.slice(start).replace(/[?#].*$/s, '') });
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
        }
    }
    return calls;
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Concrete values a hole may take: one segment, digits, several segments, nothing. */
const HOLE_SAMPLES = ['placeholder', '1', 'a/b', ''];

function isServedPath(text: string, routes: ExecutionServer['routes']): boolean {
    // A hole may expand to any segment(s), so compare string routes as a pattern.
    const asPattern = new RegExp('^' + text.split(HOLE).map(escapeRegExp).join('.*') + '$');
    for (const route of routes) {
        if (typeof route.pattern === 'string' ? asPattern.test(route.pattern) : false) {return true;}
    }
    return HOLE_SAMPLES.some(sample => {
        const concrete = text.split(HOLE).join(sample);
        return routes.some(route => typeof route.pattern === 'string'
            ? route.pattern === concrete
            : route.pattern.test(concrete));
    });
}

/**
 * A bare base such as '/api' or '/api/' (or `${base}/api/`) is joined to a
 * path elsewhere; only check that something is mounted under it.
 */
function isBase(text: string): boolean {
    return /^\/api\/?$/.test(text) || /^\/rpc\/coc\.v1\.$/.test(text);
}

function isServedRpc(text: string, methods: readonly string[]): boolean {
    const name = text.slice('/rpc/'.length);
    const [service, method] = name.split('/');
    if (service.includes(HOLE)) {return true;}
    if (method === undefined || method === '' || method.startsWith(HOLE)) {
        // A service base joined to a method name elsewhere.
        return methods.some(m => m.startsWith(service + '/'));
    }
    return methods.includes(`${service}/${method.split(HOLE).join('')}`)
        || (method.includes(HOLE) && methods.some(m => m.startsWith(`${service}/${method.split(HOLE)[0]}`)));
}

function describeRoute(route: { method?: string; pattern: string | RegExp }): string {
    return `${(route.method ?? 'GET').toUpperCase()} ${String(route.pattern)}`;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('API surface guard', () => {
    let server: ExecutionServer;
    let store: SqliteProcessStore;
    let dataDir: string;
    let methods: string[];

    beforeAll(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-surface-guard-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', store, dataDir });
        // A method that is served refuses this content type; any other is not found.
        const declared = Object.values(api).flatMap(value => isService(value) ? value.methods.map(method => `${value.typeName}/${method.name}`) : []);
        const statuses: number[] = [];
        // One by one: Windows refuses the connections past its queue of 200.
        for (const method of declared) {
            const answer = await fetch(`http://127.0.0.1:${server.port}/rpc/${method}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
            await answer.arrayBuffer();
            statuses.push(answer.status);
        }
        methods = declared.filter((_, i) => statuses[i] !== 404);
        expect(new Set(statuses.filter(status => status !== 404))).toEqual(new Set([415]));
    });

    afterAll(async () => {
        await server?.close();
        store?.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('serves RPC methods and REST routes (sanity)', () => {
        expect(methods).toContain('coc.v1.ServerService/GetServer');
        expect(server.routes.map(describeRoute)).toContain('GET /api/health');
        expect(isServedPath(`/api/workspaces/${HOLE}/schedules/${HOLE}/fire`, server.routes)).toBe(true);
        expect(isServedPath('/api/no-such-route', server.routes)).toBe(false);
        expect(isServedRpc('/rpc/coc.v1.ServerService/GetServer', methods)).toBe(true);
        expect(isServedRpc('/rpc/coc.v1.ServerService/NoSuchMethod', methods)).toBe(false);
    });

    it('every outbound call in the sources targets a served route or RPC', () => {
        const calls = collectCalls();
        expect(calls.length).toBeGreaterThan(0);
        const unserved: string[] = [];
        for (const call of calls) {
            if (isBase(call.text)) {continue;}
            const served = call.text.startsWith('/rpc/')
                ? isServedRpc(call.text, methods)
                : isServedPath(call.text, server.routes);
            if (served) {continue;}
            const shown = call.text.split(HOLE).join('{}');
            if (ALLOWLIST.has(`${call.file} ${shown}`)) {continue;}
            unserved.push(`${call.file}:${call.line}  ${shown}`);
        }
        expect(unserved, [
            'These literals call a REST route or RPC the server does not serve.',
            'Fix the caller (or the server); add an ALLOWLIST entry in this test only with a reason.',
        ].join(' ')).toEqual([]);
    });

    it('the public REST route table matches the committed snapshot', () => {
        const live = [...new Set(server.routes.map(describeRoute))].sort();
        const pinned = fs.readFileSync(SNAPSHOT_FILE, 'utf8')
            .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
        const added = live.filter(r => !pinned.includes(r));
        const removed = pinned.filter(r => !live.includes(r));
        expect(added, [
            `New REST routes are not accepted: ${added.join(', ')}.`,
            'New features should add an RPC (or a field on an existing message) in packages/coc-api/proto instead.',
            `If a REST route is truly required, add it to ${path.basename(SNAPSHOT_FILE)} with an explicit reason in the PR.`,
        ].join(' ')).toEqual([]);
        expect(removed, [
            `REST routes removed from the server: ${removed.join(', ')}.`,
            `Delete them from ${path.basename(SNAPSHOT_FILE)} to keep the snapshot exact.`,
        ].join(' ')).toEqual([]);
    });
});
