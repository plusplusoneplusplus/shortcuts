import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WslDistro } from '../../../src/agents';
import { configureWslClone, copyTree, findHostGit, removeTree, withWslCredentialHelper, wslCredentialHelper, WslSandboxLocation, type WslSandboxSettings } from '../../../src/server/sandboxes/sandbox-wsl';

const UBUNTU: WslDistro = { name: 'Ubuntu', home: '/home/dev', arch: 'x64', musl: false, sharesLoopback: false };
const GIT_EXE = 'C:\\Program Files\\Git\\cmd\\git.exe';

describe('WslSandboxLocation', () => {
    const location = (settings: WslSandboxSettings, probe = vi.fn(async () => UBUNTU)) => ({ probe, location: new WslSandboxLocation(() => settings, probe) });

    it('is off, and looks for nothing, until the setting is on', async () => {
        const { probe, location: off } = location({ enabled: false, location: '/srv/sandboxes' });
        await off.prepare();
        expect(off.current()).toBeUndefined();
        expect(probe).not.toHaveBeenCalled();
    });

    it('uses the distribution\'s home, or the location setting when that is a Linux path', async () => {
        const settings: WslSandboxSettings = { enabled: true, distro: 'Ubuntu', location: 'D:\\sandboxes' };
        const { probe, location: found } = location(settings);
        expect(found.current()).toBeUndefined();
        await found.prepare();
        await found.prepare();
        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe).toHaveBeenCalledWith('Ubuntu');
        expect(found.current()).toBe('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.coc\\sandboxes');

        settings.location = '/srv/sandboxes';
        expect(found.current()).toBeUndefined();
        await found.prepare();
        expect(found.current()).toBe('\\\\wsl.localhost\\Ubuntu\\srv\\sandboxes');

        settings.enabled = false;
        expect(found.current()).toBeUndefined();
    });

    it('tries again after a failure', async () => {
        const probe = vi.fn(async () => UBUNTU).mockRejectedValueOnce(new Error('Git is not installed'));
        const { location: retried } = location({ enabled: true }, probe);
        await expect(retried.prepare()).rejects.toThrow('Git is not installed');
        await retried.prepare();
        expect(retried.current()).toContain('Ubuntu');
    });
});

describe('Git sign-ins in WSL', () => {
    it('finds git.exe on a Windows PATH', () => {
        const exists = (file: string) => file === GIT_EXE;
        expect(findHostGit('C:\\Windows;"C:\\Program Files\\Git\\cmd";.', exists)).toBe(GIT_EXE);
        expect(findHostGit('C:\\Windows;relative', exists)).toBeUndefined();
    });

    it('adds the helper before the variables Git already gets, so they can drop it for one host', () => {
        const env = withWslCredentialHelper({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'h' }, GIT_EXE)!;
        expect(env).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_KEY_1: 'http.extraheader', GIT_CONFIG_VALUE_1: 'h' });
        expect(env.GIT_CONFIG_VALUE_0).toContain('/mnt/c/Program Files/Git/cmd');
        expect(withWslCredentialHelper(undefined, GIT_EXE)).toMatchObject({ GIT_CONFIG_COUNT: '1' });
    });

    describe.skipIf(process.platform === 'win32')('the helper itself', () => {
        const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-helper-')));
        afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

        it('is a shell command Git runs, asking git.exe from outside the repository', () => {
            const bin = path.join(tmp, "it's git");
            fs.mkdirSync(bin, { recursive: true });
            fs.writeFileSync(path.join(bin, 'git.exe'), '#!/bin/sh\necho "$PWD|$*|$GIT_TERMINAL_PROMPT|$WSLENV" >> "$(dirname "$0")/log"\ncat >/dev/null\necho username=u\necho password=p\n', { mode: 0o755 });
            // The stand-in for the Windows folder is a plain Linux one.
            const helper = wslCredentialHelper("C:\\x\\it's git\\git.exe").replace("/mnt/c/x/it", `${tmp}/it`);
            const out = execFileSync('git', ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'credential', 'fill'], { cwd: tmp, input: 'protocol=https\nhost=git.example.test\n\n', encoding: 'utf-8' });
            expect(out).toContain('password=p');
            expect(fs.readFileSync(path.join(bin, 'log'), 'utf-8').trim()).toBe(`${bin}|credential fill|0|GIT_TERMINAL_PROMPT`);
        });
    });

    it('gives a new clone the helper, and this computer\'s author only when the distribution has none', async () => {
        const calls: string[][] = [];
        const git = async (args: string[]) => {
            calls.push(args);
            if (args[1] === '--get') {
                if (args[2] === 'user.name') {return 'Linux Name\n';}
                throw new Error('unset');
            }
            return '';
        };
        await configureWslClone('clone', git, GIT_EXE, async (_exe, key) => (key === 'user.email' ? 'dev@example.test' : 'Host Name'));
        expect(calls.filter(args => args[1] !== '--get')).toEqual([
            ['config', 'credential.helper', wslCredentialHelper(GIT_EXE)],
            ['config', 'user.email', 'dev@example.test'],
        ]);
    });
});

describe('folders outside WSL', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-tree-'));
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it('are copied and deleted by Node', async () => {
        fs.mkdirSync(path.join(tmp, 'a', 'b'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'a', 'b', 'f'), '1');
        await copyTree(path.join(tmp, 'a'), path.join(tmp, 'c'));
        expect(fs.readFileSync(path.join(tmp, 'c', 'b', 'f'), 'utf-8')).toBe('1');
        await removeTree(path.join(tmp, 'c'));
        await removeTree(path.join(tmp, 'c'));
        expect(fs.existsSync(path.join(tmp, 'c'))).toBe(false);
    });
});
