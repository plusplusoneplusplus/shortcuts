/**
 * The ACP capability through the real compiled addon. Parity: every
 * `rust/core/tests/fixtures/acp/scenarios.json` entry replayed through the
 * `AcpConnection` wrapper must reproduce the transcript the pre-port
 * TypeScript connection recorded (`golden.json`, from `generate-golden.cjs`);
 * `core/tests/acp.rs` replays the same goldens against the Rust core.
 */

import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import { AcpConnection, AcpConnectionClosedError, AcpRpcError, loadNativeAcp, nativeAcpStatus } from '../src/acp';

resetNativeAddonCache();
// Deliberately unguarded: a missing or stale binary fails the suite.
loadNativeAcp();

const FIXTURES = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'acp');
const { replay, scenarios } = createRequire(__filename)(path.join(FIXTURES, 'replay.cjs')) as {
    replay: (impl: unknown, name: string, scenario: Record<string, unknown>) => Promise<unknown>;
    scenarios: () => Record<string, { platforms?: string[] }>;
};
const golden = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'golden.json'), 'utf8')) as Record<string, unknown>;

describe('ACP capability', () => {
    it('reports itself loaded', () => {
        expect(nativeAcpStatus().loaded).toBe(true);
    });

    for (const [name, scenario] of Object.entries(scenarios())) {
        const skip = scenario.platforms?.includes('unix') && process.platform === 'win32';
        it.skipIf(skip)(`replays the TypeScript golden: ${name}`, async () => {
            const transcript = await replay({ AcpConnection, AcpRpcError }, name, scenario);
            // Stringified so key order is compared too.
            expect(JSON.stringify(transcript, null, 2)).toBe(JSON.stringify(golden[name], null, 2));
        });
    }

    it('answers a round trip with the agent', async () => {
        const script = [
            "process.stdin.setEncoding('utf8');",
            "let buf = '';",
            "process.stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) {",
            "  const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);",
            "  if (msg.method === 'ping') {",
            "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'note', params: { seen: msg.params } }) + '\\n');",
            "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'q', method: 'ask', params: {} }) + '\\n');",
            "  } else if (msg.id === 'q') {",
            "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { answer: msg.result } }) + '\\n');",
            "  }",
            "} });",
        ].join('\n');
        const notes: unknown[] = [];
        const exits: string[] = [];
        const connection = new AcpConnection({
            command: process.execPath,
            args: ['-e', script],
            onNotification: (method, params) => notes.push([method, params]),
            onRequest: async method => ({ from: method }),
            onExit: reason => exits.push(reason),
        });
        try {
            await expect(connection.request('ping', { b: 1, a: [2] })).resolves.toEqual({ answer: { from: 'ask' } });
            expect(notes).toEqual([['note', { seen: { b: 1, a: [2] } }]]);
        } finally {
            connection.dispose();
        }
        expect(connection.closed).toBe(true);
        expect(exits).toEqual(['connection disposed']);
        await expect(connection.request('late', {})).rejects.toBeInstanceOf(AcpConnectionClosedError);
    });
});
