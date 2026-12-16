import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const entry = fileURLToPath(new URL('../src/host-cli.ts', import.meta.url));
// Exercise the real CLI main/error path without requiring an already-built dist.
const bootstrap = `
const fs = require('node:fs');
const ts = require(${JSON.stringify(require.resolve('typescript'))});
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText, filename);
process.argv = [process.execPath, ${JSON.stringify(entry)}, ...process.argv.slice(1)];
require('node:module').runMain();
`;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanup.length) { await cleanup.pop()!(); } });
async function directory() {
    const value = await fs.mkdtemp(path.join(tmpdir(), 'devtunnel-host-cli-'));
    cleanup.push(() => fs.rm(value, { recursive: true, force: true }));
    return value;
}
function cli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', bootstrap, '--', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        const timeout = setTimeout(() => { child.kill(); reject(new Error('CLI test timed out')); }, 10_000);
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        child.on('error', error => { clearTimeout(timeout); reject(error); });
        child.on('close', code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
    });
}
async function adminFixture() {
    const stateDir = await directory();
    const secret = 'fixture-local-admin-token';
    const requests: Array<{ method: string; target: string; credential: string | string[] | undefined }> = [];
    const server = http.createServer((req, res) => {
        requests.push({ method: req.method!, target: req.url!, credential: req.headers['x-shortcuts-admin'] });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url === '/shortcuts/pair'
            ? { qrText: 'coc-pair:fixture-credential-payload', expiresAt: '2030-01-01T00:00:00Z' }
            : { fixture: true }));
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    await fs.writeFile(path.join(stateDir, 'host-status.json'), JSON.stringify({ adminPort: (server.address() as AddressInfo).port }));
    await fs.writeFile(path.join(stateDir, 'admin-token'), secret);
    return { stateDir, secret, requests };
}

// Subprocess/loopback/temp-file contracts only; no native addon or live Dev Tunnel.
describe('shortcuts-tunnel CLI system contracts', () => {
    it('prints opt-in help and fails strict argument parsing without echoing user input', async () => {
        const help = await cli(['--help']);
        expect(help.code).toBe(0);
        expect(help.stdout).toContain('--claim-tunnel');
        expect(help.stdout).toContain('--upstream');
        expect(help.stdout).toContain('--output FILE.png');
        const invalid = await cli(['--private-input-marker']);
        expect(invalid.code).toBe(1);
        expect(invalid.stdout).toBe('');
        expect(invalid.stderr).toContain('Shortcuts tunnel command failed');
        expect(invalid.stderr).not.toContain('private-input-marker');
        const missing = await cli(['serve']);
        expect(missing.code).toBe(1);
        expect(missing.stdout).toBe('');
    }, 20_000);

    it('routes status, devices, revoke and stop only to the loopback admin listener with its private credential', async () => {
        const f = await adminFixture();
        for (const command of [['status'], ['devices'], ['revoke', 'fixture-device'], ['stop']]) {
            const result = await cli([...command, '--state-dir', f.stateDir]);
            expect(result.code, result.stderr).toBe(0);
            expect(JSON.parse(result.stdout)).toEqual({ fixture: true });
            expect(result.stdout).not.toContain(f.secret);
        }
        expect(f.requests).toEqual([
            { method: 'GET', target: '/shortcuts/status', credential: f.secret },
            { method: 'GET', target: '/shortcuts/devices', credential: f.secret },
            { method: 'DELETE', target: '/shortcuts/devices/fixture-device', credential: f.secret },
            { method: 'POST', target: '/shortcuts/stop', credential: f.secret },
        ]);
    }, 20_000);

    it('requires an explicit QR output file, writes PNG privately, and never prints or overwrites enrollment credentials', async () => {
        const f = await adminFixture();
        const missing = await cli(['pair', '--state-dir', f.stateDir]);
        expect(missing.code).toBe(1);
        expect(f.requests).toEqual([]);
        const output = path.join(f.stateDir, 'pairing.png');
        const paired = await cli(['pair', '--state-dir', f.stateDir, '--output', output]);
        expect(paired.code, paired.stderr).toBe(0);
        expect(JSON.parse(paired.stdout)).toEqual({ output, expiresAt: '2030-01-01T00:00:00Z' });
        expect(paired.stdout).not.toContain('coc-pair:');
        expect(paired.stdout).not.toContain('fixture-credential-payload');
        expect(paired.stderr).toBe('');
        const bytes = await fs.readFile(output);
        expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        if (process.platform !== 'win32') { expect((await fs.stat(output)).mode & 0o777).toBe(0o600); }
        const again = await cli(['pair', '--state-dir', f.stateDir, '--output', output]);
        expect(again.code).toBe(1);
        expect(again.stdout).toBe('');
        expect(await fs.readFile(output)).toEqual(bytes);
        expect(again.stderr).not.toContain('fixture-credential-payload');
    }, 20_000);
});
