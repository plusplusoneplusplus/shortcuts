import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWslProbe, wslTextToLinux } from '@plusplusoneplusplus/coc-native';
import { probeWslDistro, wslCommand, wslFolder, wslHostPath, wslLinuxPath } from '../../../src/agents/wsl/wsl-distro';

const READY = 'home=/home/dev\narch=x86_64\nnetwork=nat\ngit=1\ndrives=1\ninterop=1\n';

describe('WSL paths', () => {
    it('reads the distribution and Linux folder from both UNC forms, and nothing else', () => {
        expect(wslFolder('\\\\wsl$\\Ubuntu\\home\\dev')).toMatchObject({ distro: 'Ubuntu', linuxPath: '/home/dev' });
        expect(wslFolder('\\\\wsl.localhost\\Ubuntu\\home\\dev')).toMatchObject({ distro: 'Ubuntu', linuxPath: '/home/dev' });
        for (const other of [undefined, '', 'C:\\work', '/home/dev', '\\\\server\\share\\x']) {expect(wslFolder(other)).toBeUndefined();}
    });

    it('maps paths both ways', () => {
        expect(wslHostPath('Ubuntu', '/home/dev/a b')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\dev\\a b');
        expect(wslLinuxPath('Ubuntu', '\\\\wsl$\\Ubuntu\\home\\dev\\a b')).toBe('/home/dev/a b');
        expect(wslLinuxPath('Ubuntu', 'C:\\Users\\dev')).toBe('/mnt/c/Users/dev');
        expect(() => wslLinuxPath('Ubuntu', '\\\\wsl$\\Debian\\home')).toThrow();
    });

    it('takes only a whole Windows path as one', () => {
        expect(wslTextToLinux('Ubuntu', 'C:\\Users\\dev\\file.txt')).toBe('/mnt/c/Users/dev/file.txt');
        expect(wslTextToLinux('Ubuntu', '\\\\wsl.localhost\\Ubuntu\\home')).toBe('/home');
        for (const text of ['see C:\\Users', 'C:\\one\nC:\\two', 'https://example.test/a', '/home/dev', 'C:', '\\\\wsl$\\Debian\\home']) {
            expect(wslTextToLinux('Ubuntu', text)).toBe(text);
        }
    });
});

describe('wslCommand', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('starts the program without a shell and hands variables over by name only', () => {
        vi.stubEnv('SystemRoot', 'C:\\Windows');
        vi.stubEnv('WSLENV', 'OTHER/p');
        const run = wslCommand('Ubuntu', ['git', 'commit', '-m', 'a "b" $c'], { cwd: '/home/dev', env: { TOKEN: 's3cret' }, runId: 'run-1' });
        expect(run.args).toEqual(['-d', 'Ubuntu', '--cd', '/home/dev', '--exec', 'git', 'commit', '-m', 'a "b" $c']);
        expect(run.args.join(' ')).not.toContain('s3cret');
        expect(run.env).toMatchObject({ TOKEN: 's3cret', COC_WSL_RUN: 'run-1', WSLENV: 'TOKEN:COC_WSL_RUN:OTHER/p', WSL_UTF8: '1' });
    });
});

describe('readWslProbe', () => {
    it('reads the facts', () => {
        expect(readWslProbe('Ubuntu', READY)).toEqual({ name: 'Ubuntu', home: '/home/dev', arch: 'x64', musl: false, sharesLoopback: false });
        expect(readWslProbe('Alpine', READY.replace('x86_64', 'aarch64').replace('nat', 'mirrored') + 'musl=1\n'))
            .toEqual({ name: 'Alpine', home: '/home/dev', arch: 'arm64', musl: true, sharesLoopback: true });
    });

    it.each([
        ['git=1\n', /Git is not installed in WSL distribution "Ubuntu"/],
        ['drives=1\n', /automount/],
        ['interop=1\n', /interop/],
        ['home=/home/dev\n', /no usable answer/],
    ])('says what to fix without %j', (line, message) => {
        expect(() => readWslProbe('Ubuntu', READY.replace(line, ''))).toThrow(message);
    });

    it('refuses a processor the agents have no build for', () => {
        expect(() => readWslProbe('Ubuntu', READY.replace('x86_64', 'riscv64'))).toThrow(/riscv64/);
    });
});

describe('probeWslDistro', () => {
    it.skipIf(process.platform === 'win32')('needs Windows', async () => {
        await expect(probeWslDistro('Ubuntu')).rejects.toThrow(/running on Windows/);
    });
});
