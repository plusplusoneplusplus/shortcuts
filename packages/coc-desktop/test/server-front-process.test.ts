/**
 * The front path with real processes: the real coc-server binary starts the
 * built `dist/server-entry.js` (run by this Node, as Electron-as-Node would)
 * on a temporary data dir; the controller sees it ready through the front,
 * requests carry the front's client address, and quit drains it over stdin
 * and leaves no process behind. Skipped (with the reason) when coc-server or
 * the built server is missing or coc-server is not executable here.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { attachOrStart, findFreePort, probeHealth, DEFAULT_HOST, type ServerHandle } from '../src/server-controller';
import { shutdownServer } from '../src/lifecycle';

const pkgRoot = path.join(__dirname, '..');
const entry = path.join(pkgRoot, 'dist', 'server-entry.js');

function frontBinary(): string | undefined {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return (require('@plusplusoneplusplus/coc-native') as { findCocServerBinary(env: NodeJS.ProcessEnv): string | undefined })
            .findCocServerBinary({});
    } catch {
        return undefined;
    }
}

function unavailable(): string | undefined {
    const binary = frontBinary();
    if (!binary) {return 'no coc-server binary (npm run build:native -w packages/coc-native)';}
    try {
        fs.accessSync(binary, fs.constants.X_OK);
    } catch {
        return `${binary} is not executable`;
    }
    for (const built of [entry, path.join(pkgRoot, '..', 'coc', 'dist', 'server', 'index.js')]) {
        if (!fs.existsSync(built)) {return `${path.relative(pkgRoot, built)} is not built`;}
    }
    return undefined;
}

const why = unavailable();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-desktop-front-'));
let handle: ServerHandle | undefined;

afterAll(async () => {
    try { handle?.child?.kill('SIGKILL'); } catch { /* already gone */ }
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe.skipIf(why !== undefined)(`desktop server through coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    it('starts, serves and drains on quit with nothing left running', async () => {
        const output: string[] = [];
        const fallback: Error[] = [];
        const port = await findFreePort(DEFAULT_HOST, 0);
        handle = await attachOrStart({
            dataDir,
            attachPort: port,
            serverEntryPath: entry,
            frontBinary: frontBinary(),
            onServerOutput: (chunk) => output.push(String(chunk)),
            onFrontFallback: (error) => fallback.push(error),
            startTimeoutMs: 90_000,
        });
        expect(fallback).toEqual([]);
        expect(handle).toMatchObject({ started: true, port });
        expect(handle.requestShutdown).toBeTypeOf('function');

        const health = await (await fetch(`${handle.url}/api/health`)).json() as { status?: string };
        expect(health.status).toBe('ok');
        // The server reports the front's address, not its private loopback port.
        const runtime = await (await fetch(`${handle.url}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        })).json() as { server?: { bindAddress?: string } };
        expect(runtime.server?.bindAddress).toBe(DEFAULT_HOST);

        const child = handle.child!;
        const outcome = await shutdownServer(handle, { timeoutMs: 30_000 });
        expect(outcome, output.join('')).toBe('drained');
        expect(child.exitCode, output.join('')).toBe(0);
        expect(await probeHealth(DEFAULT_HOST, port)).toBe(false);
        expect(output.join('')).toContain('[coc-server] ready');
    }, 120_000);
});
