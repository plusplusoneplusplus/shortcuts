import { describe, expect, it } from 'vitest';
import { groupAccountsByHost, normalizeRulePatternDraft, projectBinding, ruleHost, secondsLeft, sourceLabel } from '../../../../src/react/admin/accounts/accountsModel';
import type { ConnectedAccountView } from '../../../../src/react/admin/accounts/accountsApi';

const acct = (provider: 'github' | 'ado', host: string, login: string, isDefault = false): ConnectedAccountView =>
    ({ id: `${provider}:${host}:${login}`, provider, host, login, source: provider === 'ado' ? 'azure-cli' : 'oauth', isDefault });

describe('accountsModel', () => {
    it('groups by host: github.com, Enterprise, then Azure DevOps; default first', () => {
        const groups = groupAccountsByHost([
            acct('ado', 'dev.azure.com', 'a@x'), acct('github', 'ghe.test', 'e'),
            acct('github', 'github.com', 'zed'), acct('github', 'github.com', 'amy'), acct('github', 'github.com', 'me', true),
        ]);
        expect(groups.map(g => g.host)).toEqual(['github.com', 'ghe.test', 'dev.azure.com']);
        expect(groups[0].accounts.map(a => a.login)).toEqual(['me', 'amy', 'zed']);
    });

    it('normalizes rule drafts like the server', () => {
        expect(normalizeRulePatternDraft('https://GitHub.com/Microsoft/*')).toBe('github.com/microsoft');
        expect(normalizeRulePatternDraft('contoso.visualstudio.com')).toBe('dev.azure.com/contoso');
        expect(normalizeRulePatternDraft('a/b/c')).toBeNull();
        expect(ruleHost('github.com/microsoft')).toBe('github.com');
    });

    it('reads a project binding and labels sources', () => {
        const state = { bindings: [{ scope: 'project' as const, key: 'p', host: 'github.com', login: 'me' }] };
        expect(projectBinding(state, 'p', 'github.com')).toBe('me');
        expect(projectBinding(state, 'p', 'dev.azure.com')).toBe('');
        expect(sourceLabel(acct('ado', 'dev.azure.com', 'a'))).toBe('Azure CLI');
        expect(sourceLabel({ ...acct('github', 'github.com', 'g'), source: 'gh-cli' })).toBe('Imported from GitHub CLI');
        expect(secondsLeft(5_000, 10_000)).toBe(0);
    });
});
