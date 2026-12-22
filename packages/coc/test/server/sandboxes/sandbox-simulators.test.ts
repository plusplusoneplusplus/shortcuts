/**
 * Closing a sandbox shuts down and deletes the iOS simulators its thread made
 * (named with the sandbox id), on macOS only and best effort. An injected
 * runner stands in for `xcrun simctl`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import { cleanupSandboxSimulators, type SimulatorCommandRunner } from '../../../src/server/sandboxes/sandbox-simulators';
import { SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { createMockProcessStore } from '../helpers/mock-process-store';

const ID = 'sb5ab8ba61c2d';

function simctl(devices: Record<string, { name: string; udid: string; state: string }[]>): { run: SimulatorCommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    const run: SimulatorCommandRunner = async (command, args) => {
        calls.push([command, ...args]);
        if (args[1] === 'list') {return JSON.stringify({ devices });}
        return '';
    };
    return { run, calls };
}

const simulatorBelongsToSandbox = (name: string, sandboxId: string) => runSandboxOpSync<boolean>('simulators.belongs', { name, sandboxId });

describe('whose simulator it is', () => {
    it('matches the whole id or a word that is a long enough prefix of it', () => {
        expect(simulatorBelongsToSandbox(`CoC Swipe Style ${ID}`, ID)).toBe(true);
        expect(simulatorBelongsToSandbox('CoC Image Paging sb5ab8ba6', ID)).toBe(true);
        expect(simulatorBelongsToSandbox('coc-sb5ab8ba61-iphone', ID)).toBe(true);
    });

    it('leaves simulators without the id alone', () => {
        expect(simulatorBelongsToSandbox('iPhone 16 Pro', ID)).toBe(false);
        // Too short to be this sandbox's id.
        expect(simulatorBelongsToSandbox('CoC sb5ab8b', ID)).toBe(false);
        // Another sandbox's id.
        expect(simulatorBelongsToSandbox('CoC Image Paging sb44287ccd2181', ID)).toBe(false);
        expect(simulatorBelongsToSandbox('CoC sb5ab8ba6ff', ID)).toBe(false);
    });
});

describe('cleanupSandboxSimulators', () => {
    const devices = Object.fromEntries([
        ['com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
            { name: 'CoC Image Paging sb5ab8ba6', udid: 'U1', state: 'Booted' },
            { name: 'iPhone 16 Pro', udid: 'U2', state: 'Booted' },
            { name: 'CoC Swipe Style sb44287ccd2181', udid: 'U3', state: 'Booted' },
        ]],
        ['com.apple.CoreSimulator.SimRuntime.iOS-17-5', [
            { name: `CoC iPad ${ID}`, udid: 'U4', state: 'Shutdown' },
        ]],
    ]);

    it('shuts down and deletes only the simulators named with the sandbox id', async () => {
        const { run, calls } = simctl(devices);
        const log = vi.fn();
        const deleted = await cleanupSandboxSimulators(ID, { platform: 'darwin', run, log });
        expect(deleted).toEqual(['CoC Image Paging sb5ab8ba6', `CoC iPad ${ID}`]);
        expect(calls).toEqual([
            ['xcrun', 'simctl', 'list', 'devices', '--json'],
            ['xcrun', 'simctl', 'shutdown', 'U1'],
            ['xcrun', 'simctl', 'delete', 'U1'],
            ['xcrun', 'simctl', 'delete', 'U4'],
        ]);
        expect(log).toHaveBeenCalledWith('Sandbox simulator cleanup: deleted simulator', expect.objectContaining({ udid: 'U1' }));
    });

    it('does nothing off macOS', async () => {
        const { run, calls } = simctl(devices);
        expect(await cleanupSandboxSimulators(ID, { platform: 'linux', run })).toEqual([]);
        expect(await cleanupSandboxSimulators(ID, { platform: 'win32', run })).toEqual([]);
        expect(calls).toEqual([]);
    });

    it('never throws: a failed list or delete is logged and skipped', async () => {
        const log = vi.fn();
        const noXcode: SimulatorCommandRunner = async () => { throw new Error('xcrun: not found'); };
        await expect(cleanupSandboxSimulators(ID, { platform: 'darwin', run: noXcode, log })).resolves.toEqual([]);
        expect(log).toHaveBeenCalledWith('Sandbox simulator cleanup: could not list simulators', expect.objectContaining({ error: 'xcrun: not found' }));

        const { run } = simctl(devices);
        const failingDelete: SimulatorCommandRunner = async (command, args) => {
            if (args[1] === 'delete' && args[2] === 'U1') {throw new Error('busy');}
            return run(command, args);
        };
        await expect(cleanupSandboxSimulators(ID, { platform: 'darwin', run: failingDelete, log })).resolves.toEqual([`CoC iPad ${ID}`]);
        expect(log).toHaveBeenCalledWith('Sandbox simulator cleanup: could not delete simulator', expect.objectContaining({ udid: 'U1', error: 'busy' }));
    });
});

describe('closing a sandbox cleans up its simulators', () => {
    let tmp: string;
    let remote: string;

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-sims-')));
        const work = path.join(tmp, 'app-work');
        fs.mkdirSync(work, { recursive: true });
        const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args]);
        git('init', '-q', '-b', 'main');
        git('-c', 'user.email=t@t', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init');
        remote = path.join(tmp, 'app.git');
        execFileSync('git', ['clone', '-q', '--bare', work, remote]);
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    function makeService(cleanupSimulators: (id: string) => Promise<unknown>) {
        const appUrl = 'https://github.com/acme/app.git';
        const runner: SandboxGitRunner = async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(a => a === appUrl ? remote : a)], { encoding: 'utf-8' });
        const service = new SandboxService({
            dataDir: path.join(tmp, 'data'), store: createMockProcessStore(), isEnabled: () => false, maxSandboxes: () => 10,
            git: runner, cleanupSimulators,
        });
        return { service, appUrl };
    }

    it('runs the cleanup with the sandbox id when the sandbox is closed', async () => {
        const cleanup = vi.fn(async () => []);
        const { service, appUrl } = makeService(cleanup);
        const sandbox = await service.create({ title: 'iOS', repos: [{ url: appUrl }] }, { local: true });
        await service.waitForPrepared(sandbox.id);
        await service.park(sandbox.id);
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith(sandbox.id));
    });

    it('a failing cleanup never fails the close', async () => {
        const { service, appUrl } = makeService(async () => { throw new Error('boom'); });
        const sandbox = await service.create({ title: 'iOS', repos: [{ url: appUrl }] }, { local: true });
        await service.waitForPrepared(sandbox.id);
        const parked = await service.park(sandbox.id);
        expect(parked.status).toBe('parked');
    });
});
