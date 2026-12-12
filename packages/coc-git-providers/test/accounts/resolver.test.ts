import { describe, expect, it } from 'vitest';
import {
    accountId,
    emptyAccountsFile,
    normalizeRulePattern,
    parseAccountRemote,
    resolveAccount,
    type AccountsFile,
    type ConnectedAccount,
} from '../../src/accounts';

function account(provider: 'github' | 'ado', host: string, login: string): ConnectedAccount {
    return { id: accountId({ provider, host, login }), provider, host, login, source: provider === 'ado' ? 'azure-cli' : 'oauth', addedAt: '2026-12-12T00:00:00Z' };
}

function file(partial: Partial<AccountsFile>): AccountsFile {
    return { ...emptyAccountsFile(), ...partial };
}

describe('parseAccountRemote', () => {
    it.each([
        ['https://github.com/Octo/Repo.git', { host: 'github.com', owner: 'octo', provider: 'github' }],
        ['git@github.com:octo/repo.git', { host: 'github.com', owner: 'octo', provider: 'github' }],
        ['ssh://git@github.com/octo/repo', { host: 'github.com', owner: 'octo', provider: 'github' }],
        ['https://ghe.corp.test/team/repo', { host: 'ghe.corp.test', owner: 'team', provider: 'github' }],
        ['https://user@dev.azure.com/Contoso/Proj/_git/repo', { host: 'dev.azure.com', owner: 'contoso', provider: 'ado' }],
        ['https://contoso.visualstudio.com/Proj/_git/repo', { host: 'dev.azure.com', owner: 'contoso', provider: 'ado' }],
        ['git@ssh.dev.azure.com:v3/Contoso/Proj/repo', { host: 'dev.azure.com', owner: 'contoso', provider: 'ado' }],
    ])('%s', (url, expected) => {
        expect(parseAccountRemote(url)).toEqual(expected);
    });

    it('returns null for unparseable remotes', () => {
        expect(parseAccountRemote('not a url')).toBeNull();
        expect(parseAccountRemote('https://github.com/')).toBeNull();
    });
});

describe('normalizeRulePattern', () => {
    it.each([
        ['github.com/Microsoft', 'github.com/microsoft'],
        ['https://github.com/microsoft/*', 'github.com/microsoft'],
        ['github.com', 'github.com'],
        ['github.com/*', 'github.com'],
        ['contoso.visualstudio.com', 'dev.azure.com/contoso'],
        ['dev.azure.com/contoso/', 'dev.azure.com/contoso'],
    ])('%s -> %s', (input, expected) => {
        expect(normalizeRulePattern(input)).toBe(expected);
    });

    it.each(['', 'github.com/a/b', 'has space', '*/x'])('rejects %j', input => {
        expect(normalizeRulePattern(input)).toBeNull();
    });
});

describe('resolveAccount', () => {
    const work = account('github', 'github.com', 'work-login');
    const personal = account('github', 'github.com', 'me');
    const ado = { ...account('ado', 'dev.azure.com', 'alice@contoso.test'), tenant: 't' };
    const base = file({
        accounts: [work, personal, ado],
        defaults: { 'github.com': 'me' },
        rules: [{ pattern: 'github.com', login: 'me' }, { pattern: 'github.com/microsoft', login: 'work-login' }],
        bindings: [
            { scope: 'project', key: 'p1', host: 'github.com', login: 'Work-Login' },
            { scope: 'repo', key: 'r1', host: 'github.com', login: 'me' },
        ],
    });

    it('prefers a repo binding over project, rule and default', () => {
        expect(resolveAccount(base, { remoteUrl: 'https://github.com/microsoft/x', repoId: 'r1', projectId: 'p1' }))
            .toEqual({ kind: 'account', account: personal, reason: 'repo' });
    });

    it('uses the project binding next (login match is case-insensitive)', () => {
        expect(resolveAccount(base, { remoteUrl: 'https://github.com/someone/x', projectId: 'p1' }))
            .toEqual({ kind: 'account', account: work, reason: 'project' });
    });

    it('prefers an owner rule over a host-wide rule', () => {
        expect(resolveAccount(base, { remoteUrl: 'git@github.com:Microsoft/x.git' }))
            .toEqual({ kind: 'account', account: work, reason: 'rule' });
        expect(resolveAccount(base, { remoteUrl: 'https://github.com/other/x' }))
            .toEqual({ kind: 'account', account: personal, reason: 'rule' });
    });

    it('falls back to the host default', () => {
        const f = { ...base, rules: [] };
        expect(resolveAccount(f, { remoteUrl: 'https://github.com/other/x' }))
            .toEqual({ kind: 'account', account: personal, reason: 'default' });
    });

    it('ignores bindings for other hosts', () => {
        expect(resolveAccount(base, { remoteUrl: 'https://dev.azure.com/contoso/p/_git/r', repoId: 'r1' }))
            .toEqual({ kind: 'none', host: 'dev.azure.com' });
    });

    it('reports a chosen login that is not signed in here', () => {
        const f = { ...base, accounts: [personal] };
        expect(resolveAccount(f, { remoteUrl: 'https://github.com/microsoft/x' }))
            .toEqual({ kind: 'missing', host: 'github.com', login: 'work-login', reason: 'rule' });
    });

    it('returns none when nothing is configured', () => {
        expect(resolveAccount(emptyAccountsFile(), { remoteUrl: 'https://github.com/a/b' }))
            .toEqual({ kind: 'none', host: 'github.com' });
        expect(resolveAccount(base, { remoteUrl: '' })).toEqual({ kind: 'none', host: null });
    });
});
