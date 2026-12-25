import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseGhHosts } from '@plusplusoneplusplus/coc-native';
import { ghConfigDir, listGhCliAccounts } from '../../../src/server/accounts/gh-cli-import';

describe('gh-cli-import', () => {
    let dir: string | undefined;
    afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; });

    it('resolves the gh config directory the way gh does', () => {
        expect(ghConfigDir({ GH_CONFIG_DIR: '/x/gh', XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe('/x/gh');
        expect(ghConfigDir({ XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe(path.join('/xdg', 'gh'));
        expect(ghConfigDir({ AppData: 'C:\\Users\\me\\AppData\\Roaming' }, 'win32')).toBe(path.join('C:\\Users\\me\\AppData\\Roaming', 'GitHub CLI'));
        expect(ghConfigDir({}, 'darwin')).toBe(path.join(os.homedir(), '.config', 'gh'));
    });

    it('lists every account in hosts.yml, including the legacy single user', () => {
        const text = [
            'github.com:',
            '    git_protocol: https',
            '    users:',
            '        alice:',
            '            oauth_token: gho_secret',
            '        bob: {}',
            '    user: alice',
            'GHE.Example.com:',
            '    user: carol',
            '    oauth_token: gho_old',
        ].join('\n');
        expect(parseGhHosts(text)).toEqual([
            { host: 'github.com', login: 'alice' },
            { host: 'github.com', login: 'bob' },
            { host: 'ghe.example.com', login: 'carol' },
        ]);
    });

    it('ignores malformed files and odd logins', () => {
        expect(parseGhHosts(': : :\n  - [')).toEqual([]);
        expect(parseGhHosts('just text')).toEqual([]);
        expect(parseGhHosts('github.com:\n  user: "../evil"\n')).toEqual([]);
    });

    it('reads hosts.yml from the config directory and returns nothing when it is missing', async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-gh-'));
        expect(await listGhCliAccounts(dir)).toEqual([]);
        fs.writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n  users:\n    dana: {}\n  user: dana\n');
        expect(await listGhCliAccounts(dir)).toEqual([{ host: 'github.com', login: 'dana' }]);
    });

    it.skipIf(process.platform === 'win32')('says which file could not be read', async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-gh-'));
        fs.mkdirSync(path.join(dir, 'hosts.yml'));
        await expect(listGhCliAccounts(dir)).rejects.toThrow(`Could not read the GitHub CLI's ${path.join(dir, 'hosts.yml')}: EISDIR`);
    });
});
