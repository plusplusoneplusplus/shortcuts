/** Pure helpers for the Accounts settings card and the project account pickers. */

import type { AccountBindingView, AccountsState, ConnectedAccountView } from './accountsApi';
import { tr } from '../../../i18n';

export interface HostGroup {
    provider: 'github' | 'ado';
    host: string;
    accounts: ConnectedAccountView[];
}

/** Accounts grouped per host: GitHub hosts first (github.com before Enterprise), then Azure DevOps; default account first. */
export function groupAccountsByHost(accounts: ConnectedAccountView[]): HostGroup[] {
    const groups = new Map<string, HostGroup>();
    for (const account of accounts) {
        const key = `${account.provider}|${account.host}`;
        let group = groups.get(key);
        if (!group) {
            group = { provider: account.provider, host: account.host, accounts: [] };
            groups.set(key, group);
        }
        group.accounts.push(account);
    }
    const rank = (g: HostGroup) => (g.provider === 'github' ? (g.host === 'github.com' ? 0 : 1) : 2);
    return [...groups.values()]
        .sort((a, b) => rank(a) - rank(b) || a.host.localeCompare(b.host))
        .map(g => ({ ...g, accounts: [...g.accounts].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.login.localeCompare(b.login)) }));
}

export function sourceLabel(account: ConnectedAccountView): string {
    switch (account.source) {
        case 'oauth': return tr('admin.signedInWithGitHub');
        case 'pat': return tr('admin.personalAccessToken');
        case 'gh-cli': return tr('admin.importedFromGitHubCli');
        case 'azure-cli': return tr('admin.azureCli');
    }
}

/** Client-side mirror of the server's rule normalization, for inline validation. */
export function normalizeRulePatternDraft(pattern: string): string | null {
    const p = pattern.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/\*$/, '').replace(/\/+$/, '');
    const m = p.match(/^([a-z0-9][a-z0-9.-]*)(?:\/([^/*\s]+))?$/);
    if (!m) return null;
    const vs = m[1].match(/^([^.]+)\.visualstudio\.com$/);
    if (vs) return m[2] ? null : `dev.azure.com/${vs[1]}`;
    return m[2] ? `${m[1]}/${m[2]}` : m[1];
}

/** The host a rule pattern applies to. */
export function ruleHost(pattern: string): string {
    return (normalizeRulePatternDraft(pattern) ?? pattern).split('/')[0];
}

/** The login a project uses on a host, or '' for Automatic. */
export function projectBinding(state: Pick<AccountsState, 'bindings'>, projectId: string, host: string): string {
    return state.bindings.find((b: AccountBindingView) => b.scope === 'project' && b.key === projectId && b.host === host)?.login ?? '';
}

/** Seconds left on a device code, never negative. */
export function secondsLeft(expiresAt: number, now: number): number {
    return Math.max(0, Math.round((expiresAt - now) / 1000));
}
