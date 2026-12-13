import { afterEach, describe, expect, it, vi } from 'vitest';

const loader = vi.hoisted(() => ({
    loadNativeAddon: vi.fn(),
    nativeAddonStatus: vi.fn(),
}));

vi.mock('../src/loader', async importOriginal => ({
    ...await importOriginal<typeof import('../src/loader')>(),
    ...loader,
}));

import { NativeAddonLoadError } from '../src/loader';
import { loadNativePty, nativePtyStatus, spawnPty } from '../src/pty';
import type { NativePtyEvent } from '../src/pty';

const status = { loaded: true, binaryPath: 'fixture.node' };

function fakeAddon() {
    const instances: Array<{ options: any; emit: (event: NativePtyEvent) => void; calls: unknown[][] }> = [];
    class NativePty {
        readonly pid = 4242;
        readonly calls: unknown[][] = [];
        constructor(readonly options: any, readonly emit: (event: NativePtyEvent) => void) {
            instances.push(this);
        }
        write(data: string) { this.calls.push(['write', data]); }
        resize(cols: number, rows: number) { this.calls.push(['resize', cols, rows]); }
        kill(signal?: number) { this.calls.push(['kill', signal]); }
    }
    return { addon: { NativePty }, instances };
}

afterEach(() => vi.resetAllMocks());

describe('native PTY capability guard', () => {
    it('rejects a binary without the PTY class', () => {
        loader.loadNativeAddon.mockReturnValue({});
        loader.nativeAddonStatus.mockReturnValue(status);
        expect(() => loadNativePty()).toThrow(NativeAddonLoadError);
        expect(nativePtyStatus()).toEqual({
            loaded: false,
            binaryPath: 'fixture.node',
            reason: 'fixture.node does not export the PTY capability',
        });
    });

    it('passes an unloaded status through without loading', () => {
        const unloaded = { loaded: false, binaryPath: null, reason: 'missing' };
        loader.nativeAddonStatus.mockReturnValue(unloaded);
        expect(nativePtyStatus()).toBe(unloaded);
        expect(loader.loadNativeAddon).not.toHaveBeenCalled();
    });
});

describe('spawnPty wrapper', () => {
    it.runIf(process.platform !== 'win32')('builds a node-pty style environment from process.env', () => {
        const { addon, instances } = fakeAddon();
        loader.loadNativeAddon.mockReturnValue(addon);
        const saved = { TMUX: process.env.TMUX, COLUMNS: process.env.COLUMNS };
        process.env.TMUX = '/tmp/tmux,1,0';
        process.env.COLUMNS = '200';
        try {
            spawnPty('bash', '--login', { cwd: '/work', name: 'xterm-color' });
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
        const { options } = instances[0];
        expect(options).toMatchObject({ file: 'bash', args: ['--login'], cwd: '/work', cols: 80, rows: 24 });
        expect(options.env).toMatchObject({ TERM: 'xterm-color', PWD: '/work' });
        expect(options.env).not.toHaveProperty('TMUX');
        expect(options.env).not.toHaveProperty('COLUMNS');
    });

    it('keeps a caller-supplied env apart from dropping undefined values', () => {
        const { addon, instances } = fakeAddon();
        loader.loadNativeAddon.mockReturnValue(addon);
        spawnPty('sh', [], { env: { COLUMNS: '10', GONE: undefined } });
        expect(instances[0].options.env.COLUMNS).toBe('10');
        expect(instances[0].options.env).not.toHaveProperty('GONE');
    });

    it('dispatches data and a single exit to listeners and stops killing after exit', () => {
        const { addon, instances } = fakeAddon();
        loader.loadNativeAddon.mockReturnValue(addon);
        const pty = spawnPty('sh', []);
        expect(pty.pid).toBe(4242);
        const data: string[] = [];
        const exits: unknown[] = [];
        const sub = pty.onData(chunk => data.push(chunk));
        pty.onExit(event => exits.push(event));
        const native = instances[0];
        native.emit({ kind: 'data', data: 'a' });
        sub.dispose();
        native.emit({ kind: 'data', data: 'b' });
        native.emit({ kind: 'exit', exitCode: 2, signal: 0 });
        native.emit({ kind: 'exit', exitCode: 9 });
        expect(data).toEqual(['a']);
        expect(exits).toEqual([{ exitCode: 2, signal: 0 }]);
        pty.kill();
        expect(native.calls.filter(call => call[0] === 'kill')).toEqual([]);
    });

    it('validates dimensions and forwards write, resize and kill', () => {
        const { addon, instances } = fakeAddon();
        loader.loadNativeAddon.mockReturnValue(addon);
        expect(() => spawnPty('sh', [], { cols: 0 })).toThrow('positive cols and rows');
        const pty = spawnPty('sh', []);
        pty.write('x');
        pty.resize(100, 50);
        expect(() => pty.resize(-1, 5)).toThrow('positive cols and rows');
        expect([pty.cols, pty.rows]).toEqual([100, 50]);
        pty.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
        expect(instances[0].calls).toEqual([
            ['write', 'x'],
            ['resize', 100, 50],
            ['kill', process.platform === 'win32' ? undefined : 15],
        ]);
    });
});
