/**
 * The Codex app-server capability through the real compiled addon. Parity:
 * every `rust/core/tests/fixtures/codex/scenarios.json` entry replayed through
 * the `CodexAppServerConnection` wrapper must reproduce the transcript the
 * pre-port TypeScript connection recorded (`golden.json`, from
 * `generate-golden.cjs`); `core/tests/codex_app_server.rs` replays the same
 * goldens against the Rust core.
 */

import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import { CodexAppServerConnection, loadNativeCodexAppServer, nativeCodexAppServerStatus } from '../src/codex-app-server';

resetNativeAddonCache();
// Deliberately unguarded: a missing or stale binary fails the suite.
loadNativeCodexAppServer();

const FIXTURES = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'codex');
const { replay, scenarios } = createRequire(__filename)(path.join(FIXTURES, 'replay.cjs')) as {
    replay: (impl: unknown, name: string, scenario: Record<string, unknown>) => Promise<unknown>;
    scenarios: () => Record<string, { platforms?: string[] }>;
};
const golden = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'golden.json'), 'utf8')) as Record<string, unknown>;

describe('Codex app-server capability', () => {
    it('reports itself loaded', () => {
        expect(nativeCodexAppServerStatus().loaded).toBe(true);
    });

    for (const [name, scenario] of Object.entries(scenarios())) {
        const skip = scenario.platforms?.includes('unix') && process.platform === 'win32';
        it.skipIf(skip)(`replays the TypeScript golden: ${name}`, async () => {
            const transcript = await replay({ CodexAppServerConnection }, name, scenario);
            // Stringified so key order is compared too.
            expect(JSON.stringify(transcript, null, 2)).toBe(JSON.stringify(golden[name], null, 2));
        });
    }

    it('runs the handshake and a request round trip, then closes', async () => {
        const script = [
            "process.stdin.setEncoding('utf8');",
            "let buf = '';",
            "process.stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) {",
            "  const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);",
            "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
            "  if (msg.method === 'ping') {",
            "    process.stdout.write(JSON.stringify({ method: 'note', params: { seen: msg.params } }) + '\\n');",
            "    process.stdout.write(JSON.stringify({ id: msg.id, result: { pong: process.argv.slice(1) } }) + '\\n');",
            "  }",
            "} });",
        ].join('\n');
        const notes: unknown[] = [];
        const exits: string[] = [];
        const connection = new CodexAppServerConnection({ command: process.execPath, prefixArgs: ['-e', script] });
        connection.onNotification((method, params) => notes.push([method, params]));
        connection.onExit_(error => exits.push(error.message));
        expect(connection.alive).toBe(false);
        await connection.start();
        expect(connection.alive).toBe(true);
        await expect(connection.request('ping', { b: 1, a: [2] })).resolves.toEqual({ pong: ['app-server', '--listen', 'stdio://'] });
        expect(notes).toEqual([['note', { seen: { b: 1, a: [2] } }]]);
        connection.close();
        expect(connection.alive).toBe(false);
        expect(exits).toEqual(['Codex app-server closed']);
        await expect(connection.request('late', {})).rejects.toThrow('Codex app-server closed');
    });
});
