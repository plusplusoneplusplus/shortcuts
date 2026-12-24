/**
 * One-click install of toolchain servers into CoC's data folder: the command
 * each package manager runs, and finding what it installed. Running one is
 * covered by coc-native's `rust/core/tests/language_server_install.rs`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    buildInstallCommand,
} from '@plusplusoneplusplus/coc-native';

const onPath = (tools: Record<string, string>) => (command: string) => tools[command];

let dataDir: string;
beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-install-'));
});
afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('buildInstallCommand', () => {
    const root = '/data/language-servers/x';

    it('points GOBIN at the managed bin folder for gopls', () => {
        const command = buildInstallCommand('go', root, { platform: 'linux', env: { HOME: '/h' }, resolveOnPath: onPath({ go: '/usr/bin/go' }) });
        expect(command).toMatchObject({ command: '/usr/bin/go', args: ['install', 'golang.org/x/tools/gopls@latest'] });
        expect(command?.env.GOBIN).toBe(path.posix.join(root, 'bin'));
        expect(command?.env.HOME).toBe('/h');
    });
});
