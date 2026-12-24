/**
 * The light `coc serve` launcher (commands/serve-launcher.ts): when the entry
 * point takes it, how the helper's answer becomes the launcher's, and that the
 * launcher process loads neither the CLI nor the native addon.
 */

import { EventEmitter } from 'events';
import { spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { transformSync } from 'esbuild';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    answerFrontAddress, resolveFrontAddress, runServeLauncher, SERVE_FRONT_RESOLVE_ENV, usesServeLauncher,
} from '../../src/commands/serve-launcher';

const SRC = path.resolve(__dirname, '../../src');

describe('usesServeLauncher', () => {
    const argv = ['node', 'coc.js', 'serve', '-p', '4000'];

    it('is taken for `coc serve` with COC_SERVE_RUST_FRONT=1 only', () => {
        expect(usesServeLauncher(argv, { COC_SERVE_RUST_FRONT: '1' })).toBe(true);
        expect(usesServeLauncher(argv, {})).toBe(false);
        expect(usesServeLauncher(argv, { COC_SERVE_RUST_FRONT: 'true' })).toBe(false);
        expect(usesServeLauncher(['node', 'coc.js', 'queue', 'list'], { COC_SERVE_RUST_FRONT: '1' })).toBe(false);
        expect(usesServeLauncher(['node', 'coc.js', '--no-color', 'serve'], { COC_SERVE_RUST_FRONT: '1' })).toBe(false);
    });

    it('is never taken by the server behind the front or by the helper', () => {
        expect(usesServeLauncher(argv, { COC_SERVE_RUST_FRONT: '1', COC_FRONT_SECRET: 's' })).toBe(false);
        expect(usesServeLauncher(argv, { COC_SERVE_RUST_FRONT: '1', [SERVE_FRONT_RESOLVE_ENV]: '1' })).toBe(false);
    });
});

describe('answerFrontAddress', () => {
    it('sends the address and answers 0 in the helper', async () => {
        const send = vi.fn((_m: unknown, _h: unknown, _o: unknown, cb?: (error: Error | null) => void) => { cb?.(null); return true; });
        await expect(answerFrontAddress({ host: '::', port: Number.NaN }, { [SERVE_FRONT_RESOLVE_ENV]: '1' }, send as NodeJS.Process['send']))
            .resolves.toBe(0);
        expect(send.mock.calls[0][0]).toEqual({ kind: 'coc-serve-front-address', host: '::', port: Number.NaN });
    });

    it('answers 1 when the launcher is gone', async () => {
        const send = vi.fn((_m: unknown, _h: unknown, _o: unknown, cb?: (error: Error | null) => void) => { cb?.(new Error('channel closed')); return false; });
        await expect(answerFrontAddress({ host: undefined, port: 1 }, { [SERVE_FRONT_RESOLVE_ENV]: '1' }, send as NodeJS.Process['send']))
            .resolves.toBe(1);
    });

    it('does nothing outside the helper', async () => {
        const send = vi.fn();
        await expect(answerFrontAddress({ host: undefined, port: 1 }, {}, send as unknown as NodeJS.Process['send'])).resolves.toBeUndefined();
        await expect(answerFrontAddress({ host: undefined, port: 1 }, { [SERVE_FRONT_RESOLVE_ENV]: '1' }, null)).resolves.toBeUndefined();
        expect(send).not.toHaveBeenCalled();
    });
});

function fakeHelper(): ChildProcess {
    return new EventEmitter() as ChildProcess;
}

describe('resolveFrontAddress', () => {
    const argv = ['/usr/bin/node', '/opt/coc/dist/index.js', 'serve', '-p', '5000', '--log-level', 'debug'];

    it('runs this entry with the same arguments and the helper switch, and answers the address it sent', async () => {
        const helper = fakeHelper();
        const spawnHelper = vi.fn(() => helper);
        const pending = resolveFrontAddress({ argv, env: { KEEP: 'x' }, spawnHelper });
        expect(spawnHelper).toHaveBeenCalledWith(process.execPath, argv.slice(1), { KEEP: 'x', [SERVE_FRONT_RESOLVE_ENV]: '1' });
        helper.emit('message', { kind: 'other' });
        helper.emit('message', { kind: 'coc-serve-front-address', host: undefined, port: 5000 });
        helper.emit('exit', 0, null);
        helper.emit('close', 0, null);
        await expect(pending).resolves.toEqual({ address: { host: undefined, port: 5000 } });
    });

    it.each([
        ['--help (no address, code 0)', false, 0, null, 0],
        ['a bad flag or config file', false, 1, null, 1],
        ['a helper that sent the address and then failed', true, 2, null, 2],
        ['a helper killed by a signal', false, null, 'SIGTERM', 143],
    ] as const)('ends with the helper\'s own code after %s', async (_name, sent, code, signal, expected) => {
        const helper = fakeHelper();
        const pending = resolveFrontAddress({ argv, env: {}, spawnHelper: () => helper });
        if (sent) helper.emit('message', { kind: 'coc-serve-front-address', host: '127.0.0.1', port: 1 });
        helper.emit('close', code, signal);
        await expect(pending).resolves.toEqual({ exitCode: expected });
    });

    it('ends with 1 when the helper cannot be started', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        const helper = fakeHelper();
        const pending = resolveFrontAddress({ argv, env: {}, spawnHelper: () => helper });
        helper.emit('error', new Error('spawn EACCES'));
        helper.emit('close', null, null);
        await expect(pending).resolves.toEqual({ exitCode: 1 });
        await expect(resolveFrontAddress({ argv, env: {}, spawnHelper: () => { throw new Error('EMFILE'); } }))
            .resolves.toEqual({ exitCode: 1 });
        expect(stderr.mock.calls.map(call => String(call[0]))).toEqual([
            'coc serve: could not resolve its options (spawn EACCES)\n',
            'coc serve: could not resolve its options (EMFILE)\n',
        ]);
        stderr.mockRestore();
    });
});

describe('runServeLauncher', () => {
    it('ends with 78 and the usual line when no coc-server binary is found', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        const helper = fakeHelper();
        const pending = runServeLauncher({
            argv: ['node', 'coc.js', 'serve'],
            env: { COC_SERVE_RUST_FRONT: '1', COC_SERVER_BIN: path.join(os.tmpdir(), 'no-such-coc-server') },
            spawnHelper: () => helper,
        });
        helper.emit('message', { kind: 'coc-serve-front-address', host: undefined, port: undefined });
        helper.emit('close', 0, null);
        await expect(pending).resolves.toBe(78);
        expect(String(stderr.mock.calls[0][0])).toMatch(/^coc serve: coc-server can't start: COC_SERVE_RUST_FRONT=1 but no coc-server binary was found/);
        stderr.mockRestore();
    });

    it('answers undefined (serve in this process) when serveStart says so', async () => {
        const helper = fakeHelper();
        const pending = runServeLauncher({ argv: ['node', 'coc.js', 'serve'], env: {}, spawnHelper: () => helper });
        helper.emit('message', { kind: 'coc-serve-front-address', host: undefined, port: undefined });
        helper.emit('close', 0, null);
        await expect(pending).resolves.toBeUndefined();
    });
});

describe('coc serve with COC_CLI_OWNER=server', () => {
    const argv = ['node', '/opt/coc/dist/index.js', 'serve', '--port', '5000', '--help'];
    const env = { COC_SERVE_RUST_FRONT: '1', COC_CLI_OWNER: 'server', COC_SERVER_BIN: process.execPath };
    /** Start it with a coc-server that ends as `end` says. */
    const launch = (end: (front: ChildProcess, readyFile: string) => void | Promise<void>) => {
        const front = new EventEmitter() as ChildProcess;
        const spawnHelper = vi.fn(fakeHelper);
        const spawnFront = vi.fn((_binary: string, args: string[]) => {
            setImmediate(() => { front.emit('spawn'); void end(front, args[args.indexOf('--ready-file') + 1]); });
            return front;
        });
        return { code: runServeLauncher({ argv, env, spawnHelper, spawnFront }), spawnFront, spawnHelper };
    };

    it('hands the words as they are to coc-server, without the helper, and answers its exit code', async () => {
        const { code, spawnFront, spawnHelper } = launch(front => { front.emit('exit', 1, null); });
        await expect(code).resolves.toBe(1);
        expect(spawnHelper).not.toHaveBeenCalled();
        const [binary, args] = spawnFront.mock.calls[0];
        expect(binary).toBe(process.execPath);
        expect(args.slice(args.indexOf('--node'), args.indexOf('--node') + 4)).toEqual(['--node', process.execPath, '--entry', argv[1]]);
        expect(args.slice(args.indexOf('--'))).toEqual(['--', 'serve', '--port', '5000', '--help']);
    });

    it('says that it started once the ready file is there, and leaves no file behind', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        let file = '';
        const { code } = launch(async (front, readyFile) => {
            file = readyFile;
            fs.writeFileSync(readyFile, '');
            await vi.waitFor(() => expect(stderr).toHaveBeenCalled(), 5_000);
            front.emit('exit', 75, null);
        });
        await expect(code).resolves.toBe(75);
        expect(stderr.mock.calls.map(call => String(call[0]))).toEqual([`coc serve: started through coc-server (${process.execPath})\n`]);
        expect(fs.existsSync(path.dirname(file))).toBe(false);
        stderr.mockRestore();
    });

    it('ends with 78 when the system stops coc-server before it is ready', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        await expect(launch(front => { front.emit('exit', null, 'SIGKILL'); }).code).resolves.toBe(78);
        expect(String(stderr.mock.calls[0][0])).toContain('exited (signal SIGKILL) before the server was ready');
        stderr.mockRestore();
    });
});

/** The files `file` imports at load time (not `import type`, not `await import(...)`), inside src/. */
function staticImports(file: string): string[] {
    const text = fs.readFileSync(file, 'utf8');
    const found: string[] = [];
    for (const match of text.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?\sfrom\s+'(\.[^']*)'/gm)) {
        found.push(path.resolve(path.dirname(file), `${match[1]}.ts`));
    }
    return found;
}

describe('the launcher process', () => {
    let tmp: string | undefined;
    afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = undefined; });

    it('loads only the entry, serve-front and coc-native\'s coc-server subpath: no CLI, no native addon', () => {
        // Everything index.ts loads up front, followed file by file.
        const seen = new Set<string>();
        const queue = [path.join(SRC, 'index.ts')];
        while (queue.length) {
            const file = queue.pop()!;
            if (seen.has(file)) continue;
            seen.add(file);
            queue.push(...staticImports(file));
        }
        const light = [...seen].map(file => path.relative(SRC, file).split(path.sep).join('/')).sort();
        expect(light).toEqual([
            'cli-owner.ts', 'commands/rust-cli.ts', 'commands/serve-front.ts', 'commands/serve-launcher.ts', 'exit-codes.ts', 'index.ts', 'logger.ts', 'server/core/build-metadata.ts',
        ]);

        // Compile just those, with a stand-in CLI for the helper, and run the
        // entry for real: the helper sends its address over IPC, the "front"
        // (Node itself, which refuses coc-server's flags) ends at once.
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-serve-launcher-'));
        const out = path.join(tmp, 'dist');
        for (const file of light) {
            const target = path.join(out, file.replace(/\.ts$/, '.js'));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, transformSync(fs.readFileSync(path.join(SRC, file), 'utf8'), { loader: 'ts', format: 'cjs', platform: 'node', supported: { 'dynamic-import': false } }).code);
        }
        const helperOut = path.join(tmp, 'helper.json');
        fs.writeFileSync(path.join(out, 'cli.js'), `
            exports.createProgram = () => ({
                parseAsync: async argv => {
                    require('fs').writeFileSync(${JSON.stringify(helperOut)}, JSON.stringify({ args: argv.slice(2), resolve: process.env.${SERVE_FRONT_RESOLVE_ENV} }));
                    const code = await require('./commands/serve-launcher').answerFrontAddress({ host: undefined, port: Number(argv[argv.indexOf('-p') + 1]) });
                    process.exit(code === undefined ? 2 : code);
                },
            });
        `);
        const loadedOut = path.join(tmp, 'loaded.json');
        const hook = path.join(tmp, 'hook.cjs');
        fs.writeFileSync(hook, `
            const addons = [];
            const dlopen = process.dlopen;
            process.dlopen = function (module, filename, ...rest) { addons.push(filename); return dlopen.call(this, module, filename, ...rest); };
            process.on('exit', () => require('fs').writeFileSync(${JSON.stringify(loadedOut)}, JSON.stringify({ addons, modules: Object.keys(require.cache) })));
        `);

        const result = spawnSync(process.execPath, ['--require', hook, path.join(out, 'index.js'), 'serve', '-p', '4999', '--log-level', 'debug'], {
            env: {
                ...process.env,
                COC_SERVE_RUST_FRONT: '1',
                COC_SERVER_BIN: process.execPath,
                COC_FRONT_SECRET: undefined,
                [SERVE_FRONT_RESOLVE_ENV]: undefined,
                // The compiled files live outside the repo: find the workspace packages from there.
                NODE_PATH: path.resolve(__dirname, '../../../../node_modules'),
            },
            encoding: 'utf8',
            timeout: 60_000,
        });

        expect(result.stderr).toMatch(/coc serve: coc-server can't start: .* exited \(code \d+\) before the server was ready/);
        expect(result.status).toBe(78);
        expect(JSON.parse(fs.readFileSync(helperOut, 'utf8'))).toEqual({ args: ['serve', '-p', '4999', '--log-level', 'debug'], resolve: '1' });

        const loaded = JSON.parse(fs.readFileSync(loadedOut, 'utf8')) as { addons: string[]; modules: string[] };
        expect(loaded.addons).toEqual([]);
        const modules = loaded.modules.map(file => file.split(path.sep).join('/'));
        const ours = modules.filter(file => file.includes('/coc-serve-launcher-') && file.includes('/dist/')).map(file => file.slice(file.indexOf('/dist/') + 6)).sort();
        expect(ours).toEqual(light.map(file => file.replace(/\.ts$/, '.js')));
        const native = modules.filter(file => file.includes('/coc-native/')).map(file => file.slice(file.indexOf('/coc-native/') + 12)).sort();
        expect(native).toContain('dist/src/coc-server.js');
        expect(native).not.toContain('dist/src/index.js');
    }, 90_000);
});
