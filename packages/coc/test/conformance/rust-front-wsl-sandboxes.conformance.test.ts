/**
 * A sandbox inside a real WSL distribution, made, parked, restored and deleted
 * through coc-server on Windows, with a Node server behind it and without one.
 * Runs where COC_WSL_DISTRO names a distribution (CI's wsl-sandbox-test job)
 * with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, SandboxService, SandboxState } from '@plusplusoneplusplus/coc-api';
import { runInWsl, runInWslOrThrow, wslFolder } from '../../src/agents';
import { everythingInRust } from '../helpers/rust-switches';
import { rustFrontUnavailable, startRustFront } from './targets';

const DISTRO = process.env.COC_WSL_DISTRO ?? '';
const why = DISTRO ? rustFrontUnavailable() : 'COC_WSL_DISTRO names no distribution';
const TEST_MS = 240_000;
const URL_APP = 'https://git.wsl-front.test/acme/app.git';

describe.skipIf(why !== undefined)(`Rust front with sandboxes in WSL${why ? ` [skipped: ${why}]` : ''}`, () => {
    let base: string;
    let hostDir: string;
    let noNode: string;
    const inDistro = (script: string, ...args: string[]) => runInWslOrThrow(DISTRO, ['/bin/sh', '-c', script, 'test', ...args]);

    beforeAll(async () => {
        base = `${(await inDistro('printf %s "$HOME"')).trim()}/wsl-front-test-${process.pid}`;
        hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-front-'));
        // An entry that ends whoever starts it.
        noNode = path.join(hostDir, 'entry.cjs');
        fs.writeFileSync(noNode, 'throw new Error("this server runs without Node");\n');
        fs.mkdirSync(path.join(hostDir, 'node_modules/@plusplusoneplusplus/forge/resources'), { recursive: true });
        await inDistro(`set -e
            mkdir -p "$1/remotes"; git init -q -b main "$1/work"; cd "$1/work"
            printf '.env\\nenv-link\\n' > .gitignore; echo hello > README.md; git add -A
            git -c user.name=T -c user.email=t@example.test commit -q -m init
            git clone -q --bare . "$1/remotes/app.git"
            git config --global "url.file://$1/remotes/app.git.insteadOf" "$2"`, base, URL_APP);
    }, TEST_MS);

    afterAll(async () => {
        await runInWsl(DISTRO, ['git', 'config', '--global', '--remove-section', `url.file://${base}/remotes/app.git`]);
        await runInWsl(DISTRO, ['rm', '-rf', base], { cwd: '/' });
        fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }, TEST_MS);

    it.each([['with a Node server', false], ['without Node', true]])('keeps a sandbox in the distribution %s', async (_name, alone) => {
        const location = `${base}/${alone ? 'alone' : 'node'}`;
        const front = await startRustFront('127.0.0.1', alone ? { ...everythingInRust(), COC_SERVER_WITHOUT_NODE: '1' } : {}, false, undefined,
            ['sandboxes:', '  hostEnabled: true', '  prewarm: false', '  minFreeGb: 0', '  wslEnabled: true', `  wslDistro: ${DISTRO}`, `  location: ${location}`], alone ? noNode : undefined);
        try {
            const client = createCocClient(SandboxService, createCocTransport({ baseUrl: front.url }));
            const settled = async (id: string) => {
                for (const end = Date.now() + 120_000; Date.now() < end;) {
                    const { sandbox } = await client.getSandbox({ id });
                    if (sandbox!.state !== SandboxState.PREPARING) {return sandbox!;}
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
                throw new Error('the sandbox is still being prepared');
            };
            const setState = (id: string, state: SandboxState) => client.updateSandbox({ sandbox: { id, state }, updateMask: { paths: ['state'] } });

            const made = (await client.createSandbox({ title: 'In WSL', repos: [{ url: URL_APP, setupCommand: 'uname -s > setup.txt; pwd >> setup.txt' }], origin: { server: 'srv', project: 'p' } })).sandbox!;
            const ready = await settled(made.id);
            expect(ready).toMatchObject({ state: SandboxState.READY, error: '' });
            const app = `${location}/${made.id}/app`;
            expect(wslFolder(ready.repoDetails[0].path)).toMatchObject({ distro: DISTRO, linuxPath: app });
            expect(await inDistro('cat "$1/README.md" "$1/setup.txt"', app)).toBe(`hello\nLinux\n${app}\n`);

            await inDistro('printf mine > "$1/.env"; chmod 600 "$1/.env"; ln -s .env "$1/env-link"; echo work > "$1/new.txt"', app);
            expect((await setState(made.id, SandboxState.PARKED)).sandbox!.state).toBe(SandboxState.PARKED);
            expect(await inDistro('[ -e "$1" ] || echo gone', app)).toBe('gone\n');
            expect((await setState(made.id, SandboxState.READY)).sandbox!.state).toBe(SandboxState.READY);
            expect(await inDistro('cat "$1/env-link" "$1/new.txt"; stat -c %a "$1/.env"', app)).toBe('minework\n600\n');

            await client.deleteSandbox({ id: made.id, force: true });
            expect(await inDistro('[ -e "$1" ] || echo gone', app)).toBe('gone\n');
        } finally {
            await front.close();
        }
    }, TEST_MS);
});
