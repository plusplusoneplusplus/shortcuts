#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as http from 'node:http';
import { parseArgs } from 'node:util';
import { HttpHostStartError, startHttpProfileHost } from './http-host';

function number(value: string | undefined, fallback?: number): number {
    if (value === undefined && fallback !== undefined) { return fallback; }
    if (!value || !/^\d+$/.test(value) || Number(value) > 65535) { throw new Error('Invalid port'); }
    return Number(value);
}

export async function runHostCli(args = process.argv.slice(2)): Promise<void> {
    const { values, positionals } = parseArgs({
        args, allowPositionals: true, strict: true,
        options: {
            profile: { type: 'string' }, upstream: { type: 'string' }, port: { type: 'string' },
            'admin-port': { type: 'string' }, 'state-dir': { type: 'string' }, 'tunnel-id': { type: 'string' },
            'claim-tunnel': { type: 'boolean', default: false }, output: { type: 'string' }, help: { type: 'boolean' },
        },
    });
    if (values.help || !positionals.length) {
        process.stdout.write('shortcuts-tunnel serve --profile teapot --upstream http://127.0.0.1:PORT --port PORT --admin-port PORT --state-dir DIR --tunnel-id ID --claim-tunnel\n'
            + 'shortcuts-tunnel <status|pair|devices|revoke DEVICE_ID|stop> --state-dir DIR\n'
            + 'pair requires --output FILE.png (private QR image; enrollment grants access to the configured instance)\n');
        return;
    }
    if (!values['state-dir']) { throw new Error('--state-dir is required'); }
    const stateDir = path.resolve(values['state-dir']);
    if (positionals[0] === 'serve' && positionals.length === 1) {
        if (!values.upstream || !values['tunnel-id'] || number(values.port) === 0) { throw new Error('Missing host settings or stable listening port'); }
        const profileFile = values.profile === undefined || values.profile === 'teapot'
            ? path.join(__dirname, 'profiles', 'teapot.json') : path.resolve(values.profile);
        const host = await startHttpProfileHost({
            profileFile, upstream: values.upstream, stateDir, port: number(values.port),
            adminPort: number(values['admin-port'], 0), tunnelId: values['tunnel-id'], claimTunnel: values['claim-tunnel'] === true,
        });
        const stop = () => { void host.close().catch(() => { process.exitCode = 1; }); };
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        process.stdout.write(JSON.stringify({ application: 'shortcuts-tunnel', ...host.status() }) + '\n');
        return;
    }
    const status = JSON.parse(await fs.readFile(path.join(stateDir, 'host-status.json'), 'utf8')) as { adminPort: number };
    if (!Number.isInteger(status.adminPort) || status.adminPort < 1 || status.adminPort > 65535) { throw new Error('Invalid local status'); }
    const secret = (await fs.readFile(path.join(stateDir, 'admin-token'), 'utf8')).trim();
    let method = 'GET';
    let target = '/shortcuts/status';
    const command = positionals[0];
    if (command === 'pair' && positionals.length === 1 && values.output) { method = 'POST'; target = '/shortcuts/pair'; }
    else if (command === 'devices' && positionals.length === 1) { target = '/shortcuts/devices'; }
    else if (command === 'revoke' && positionals.length === 2 && /^[A-Za-z0-9_-]+$/.test(positionals[1])) { method = 'DELETE'; target = '/shortcuts/devices/' + positionals[1]; }
    else if (command === 'stop' && positionals.length === 1) { method = 'POST'; target = '/shortcuts/stop'; }
    else if (command !== 'status' || positionals.length !== 1) { throw new Error('Invalid command'); }
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const request = http.request({ host: '127.0.0.1', port: status.adminPort, method, path: target,
            headers: { 'x-shortcuts-admin': secret, 'content-type': 'application/json' } }, response => {
            let size = 0;
            const chunks: Buffer[] = [];
            response.on('data', chunk => { size += chunk.length; if (size > 1_048_576) { request.destroy(new Error('Response too large')); } else { chunks.push(chunk); } });
            response.on('error', reject);
            response.on('end', () => {
                try {
                    if (response.statusCode !== 200) { throw new Error('Local administration request failed'); }
                    resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
                } catch (error) { reject(error); }
            });
        });
        request.on('error', reject);
        request.setTimeout(30_000, () => request.destroy(new Error('Local administration timed out')));
        request.end(method === 'POST' ? '{}' : undefined);
    });
    if (command === 'pair') {
        if (typeof result.qrText !== 'string') { throw new Error('Pairing unavailable'); }
        const qrcode = require('qrcode') as { toBuffer(text: string, options: { type: 'png'; width: number; errorCorrectionLevel: string }): Promise<Buffer> };
        const bytes = await qrcode.toBuffer(result.qrText, { type: 'png', width: 1400, errorCorrectionLevel: 'M' });
        // Never overwrite or print a credential-bearing QR payload.
        const file = path.resolve(values.output!);
        await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
        process.stdout.write(JSON.stringify({ output: file, expiresAt: result.expiresAt }) + '\n');
    } else { process.stdout.write(JSON.stringify(result) + '\n'); }
}

if (require.main === module) {
    void runHostCli().catch(error => {
        const categories = new Set(['cli-missing', 'unauthenticated', 'not-owned', 'multiple-http-ports', 'reconcile-failed', 'url-timeout', 'unexpected-exit', 'host-disconnected', 'tunnel-not-ready']);
        const suffix = error instanceof HttpHostStartError && categories.has(error.category) ? ` (${error.category})` : '';
        process.stderr.write(`Shortcuts tunnel command failed${suffix}. Check profile/settings, local permissions, and CLI sign-in.\n`);
        process.exitCode = 1;
    });
}
