/** What the suites with a real WSL distribution share: the stand-in model API there, and a look at its processes. */

import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
import { runInWslOrThrow, wslCommand, wslLinuxPath } from '../../../src/agents/wsl/wsl-distro';

export interface ModelCall {
    name: string;
    input: unknown;
}

export interface MockModel {
    url: string;
    /** To kill when done. */
    server: ChildProcess;
    /** All it was sent. */
    requests(): Promise<string>;
}

let started = 0;

/** Start `mock-model.py` in the distribution, at an address its own network reaches. `dir` is a folder there. */
export async function startMockModel(distro: string, dir: string, calls: ModelCall[] = []): Promise<MockModel> {
    const inDistro = (script: string, ...args: string[]) => runInWslOrThrow(distro, ['/bin/sh', '-c', script, 'test', ...args]);
    const log = `${dir}/requests-${++started}`;
    await inDistro('cp "$1" "$2"; : > "$3"', wslLinuxPath(distro, path.join(__dirname, 'mock-model.py')), `${dir}/mock.py`, log);
    const launch = wslCommand(distro, ['python3', `${dir}/mock.py`, log, JSON.stringify(calls)], { cwd: '/' });
    const server = spawn(launch.command, launch.args, { env: launch.env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const port = await new Promise<string>((resolve, reject) => {
        server.stdout!.setEncoding('utf8').on('data', (text: string) => { const found = /port=(\d+)/.exec(text); if (found) {resolve(found[1]);} });
        server.on('close', code => reject(new Error(`mock model ended with ${code}`)));
    });
    const address = (await inDistro('hostname -I')).trim().split(/\s+/)[0];
    return { url: `http://${address}:${port}`, server, requests: () => inDistro('cat "$1"', log) };
}

/** Command lines in the distribution that match `pattern`. */
export async function runningInDistro(distro: string, pattern: string): Promise<string> {
    return (await runInWslOrThrow(distro, ['/bin/sh', '-c', 'ps -eo args | grep -E -- "$1" || true', 'test', pattern])).trim();
}
