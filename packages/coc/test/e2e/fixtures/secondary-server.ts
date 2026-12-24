/**
 * A second, independent CoC server in a process of its own, standing in for a
 * machine reached over SSH or a tunnel.
 *
 * Direct remote clones are routed by origin, not by transport: the browser
 * talks straight to the owning server's `baseUrl`. A second server on its own
 * port and data dir is therefore a faithful remote host for anything that has
 * to prove a request landed on the right machine, and it needs no real network.
 *
 * Used by the remote removal-routing suite and by the direct-remote language
 * cases in explorer-lsp.spec.ts.
 */

import { fork, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect } from '@playwright/test';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { safeRmSync } from '../../helpers/safe-rm';
import { E2E_SERVER_CONFIG_YAML } from './e2e-server-config';
import { spawnE2EFront } from './rust-front';
import { registerSeedStore, request } from './seed';

/** A second, independent CoC server standing in for the remote host. */
export interface SecondaryServer {
    url: string;
    dataDir: string;
    /** Stop the HTTP server (the temp dir stays until `cleanup`). */
    stop(): Promise<void>;
    /** Stop if still running, then remove the temp dir. */
    cleanup(): Promise<void>;
}

/** What `secondary-process.cjs` answers: where it listens, or what a store call gave. */
type Answer = { url: string } | { id: number; value?: unknown; error?: string };

/** The store of the server in `child`, whose methods run over there. */
function storeIn(child: ChildProcess): ProcessStore {
    const waiting = new Map<number, (answer: { value?: unknown; error?: string }) => void>();
    let calls = 0;
    child.on('message', (answer: Answer) => {
        if ('id' in answer) {waiting.get(answer.id)?.(answer);}
    });
    child.once('exit', () => { for (const done of waiting.values()) {done({ error: 'The second server ended.' });} });
    return new Proxy({} as ProcessStore, {
        get: (_, method) => (...args: unknown[]) => new Promise((resolve, reject) => {
            const id = ++calls;
            waiting.set(id, ({ value, error }) => {
                waiting.delete(id);
                if (error === undefined) {resolve(value);} else {reject(new Error(error));}
            });
            child.send({ id, method, args });
        }),
    });
}

/**
 * Boot a second CoC server on its own port + data dir. Mirrors the primary
 * fixture's setup (mock AI, isolated config, pre-dismissed onboarding, with
 * COC_E2E_OWNERS=all a coc-server in front) so the remote behaves like a real
 * peer rather than a stub.
 */
export async function startSecondaryServer(configYaml = E2E_SERVER_CONFIG_YAML): Promise<SecondaryServer> {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-e2e-remote-'));
    fs.writeFileSync(
        path.join(dataDir, 'preferences.json'),
        JSON.stringify({ global: { hasSeenWelcome: true } }),
    );
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), configYaml);

    const started = await spawnE2EFront();
    const child = fork(path.join(__dirname, 'secondary-process.cjs'), [dataDir], {
        env: { ...process.env, ...started?.env },
        // Dates of seeded chats stay dates.
        serialization: 'advanced',
        execArgv: [],
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const store = storeIn(child);

    let unregisterSeedStore: (() => void) | undefined;
    let stopped = false;
    const stop = async () => {
        if (stopped) return;
        stopped = true;
        unregisterSeedStore?.();
        if (child.connected) {child.disconnect();}
        await exited;
        await started?.front.close();
    };
    const listening = await Promise.race([
        new Promise<string>(resolve => child.on('message', (answer: Answer) => {
            if ('url' in answer) {resolve(answer.url);}
        })),
        exited,
    ]);
    if (!listening) {
        await stop();
        throw new Error(`The second server did not start.\n${started?.front.log() ?? ''}`);
    }
    const url = started?.front.url ?? listening;
    unregisterSeedStore = registerSeedStore(url, store);
    return {
        url,
        dataDir,
        stop,
        cleanup: async () => {
            await stop();
            await new Promise(r => setTimeout(r, process.platform === 'win32' ? 500 : 0));
            safeRmSync(dataDir);
        },
    };
}

/** Register `remoteUrl` on `serverUrl` as a `url`-kind remote server (ServerService). */
export async function registerRemoteServer(
    serverUrl: string,
    label: string,
    remoteUrl: string,
): Promise<{ id: string; status?: string }> {
    const res = await request(`${serverUrl}/rpc/coc.v1.ServerService/CreateRemoteServer`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'REMOTE_SERVER_KIND_URL', label, address: remoteUrl }),
    });
    expect(res.status, `AddRemoteServer -> ${res.body}`).toBe(200);
    const { server } = JSON.parse(res.body) as { server: { id: string; status?: string } };
    return { id: server.id, status: statusWord(server.status) };
}

/** Remove a registered remote server; missing ones are ignored. */
export async function removeRemoteServer(serverUrl: string, id: string): Promise<void> {
    await request(`${serverUrl}/rpc/coc.v1.ServerService/DeleteRemoteServer`, { method: 'POST', body: JSON.stringify({ id }) });
}

/** `REMOTE_SERVER_STATUS_ONLINE` -> `online`. */
const statusWord = (status: string | undefined) => (status ?? '').replace(/^REMOTE_SERVER_STATUS_/, '').toLowerCase();

/** Runtime status the primary server currently reports for a registered remote. */
export async function remoteServerStatus(serverUrl: string, id: string): Promise<string> {
    const res = await request(`${serverUrl}/rpc/coc.v1.ServerService/ListRemoteServers`, { method: 'POST', body: '{}' });
    if (res.status !== 200) return '';
    const { servers = [] } = JSON.parse(res.body) as { servers?: Array<{ id: string; status?: string }> };
    return statusWord(servers.find(s => s.id === id)?.status);
}
