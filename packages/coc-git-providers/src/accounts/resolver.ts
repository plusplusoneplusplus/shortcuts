import type {
    AccountChoiceReason,
    AccountContext,
    AccountProvider,
    AccountResolution,
    AccountsFile,
    ConnectedAccount,
} from './types';

export const ADO_HOST = 'dev.azure.com';

export interface ParsedRemote {
    /** Lower-case host; Azure DevOps remotes (any form) map to `dev.azure.com`. */
    host: string;
    /** GitHub owner or Azure DevOps organization, lower-case. */
    owner: string;
    provider: AccountProvider;
}

/**
 * Host + owner of a git remote. HTTPS, `ssh://` and scp-style (`git@host:owner/repo`)
 * forms; `*.visualstudio.com` and `ssh.dev.azure.com/v3/...` map to `dev.azure.com/<org>`.
 * Any host that is not Azure DevOps is treated as GitHub (github.com or Enterprise).
 */
export function parseAccountRemote(remoteUrl: string): ParsedRemote | null {
    const url = remoteUrl.trim();
    let host: string;
    let segments: string[];
    const scp = url.match(/^[^@/]+@([^:/]+):(.+)$/);
    if (scp && !url.includes('://')) {
        host = scp[1];
        segments = scp[2].split('/');
    } else {
        let parsed: URL;
        try { parsed = new URL(url); } catch { return null; }
        host = parsed.hostname;
        segments = parsed.pathname.split('/');
    }
    host = host.toLowerCase();
    segments = segments.filter(Boolean).map(s => decodeURIComponent(s));
    const vs = host.match(/^([^.]+)\.visualstudio\.com$/);
    if (vs) return { host: ADO_HOST, owner: vs[1].toLowerCase(), provider: 'ado' };
    if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
        if (segments[0] === 'v3') segments = segments.slice(1);
        return segments[0] ? { host: ADO_HOST, owner: segments[0].toLowerCase(), provider: 'ado' } : null;
    }
    if (host === ADO_HOST) {
        return segments[0] ? { host, owner: segments[0].toLowerCase(), provider: 'ado' } : null;
    }
    return segments[0] ? { host, owner: segments[0].toLowerCase(), provider: 'github' } : null;
}

/**
 * Normalize a user-typed rule pattern to `host` (every owner on the host) or
 * `host/owner`. Accepts an optional scheme, a trailing `/*` and
 * `<org>.visualstudio.com`. Returns null for anything else.
 */
export function normalizeRulePattern(pattern: string): string | null {
    const p = pattern.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/\*$/, '').replace(/\/+$/, '');
    const m = p.match(/^([a-z0-9][a-z0-9.-]*)(?:\/([^/*\s]+))?$/);
    if (!m) return null;
    const vs = m[1].match(/^([^.]+)\.visualstudio\.com$/);
    if (vs) return m[2] ? null : `${ADO_HOST}/${vs[1]}`;
    return m[2] ? `${m[1]}/${m[2]}` : m[1];
}

/** A normalized rule pattern (`host` or `host/owner`) against a parsed remote. */
export function ruleMatches(pattern: string, remote: ParsedRemote): boolean {
    const [host, owner] = pattern.split('/');
    return host === remote.host && (owner === undefined || owner === remote.owner);
}

function sameLogin(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

function find(file: AccountsFile, host: string, login: string): ConnectedAccount | undefined {
    return file.accounts.find(a => a.host === host && sameLogin(a.login, login));
}

/**
 * Pick the account for a remote: per-repo binding, then per-project binding,
 * then the most specific owner/org rule, then the host default.
 */
export function resolveAccount(file: AccountsFile, context: AccountContext): AccountResolution {
    const remote = parseAccountRemote(context.remoteUrl);
    if (!remote) return { kind: 'none', host: null };
    const pick = (login: string, reason: AccountChoiceReason): AccountResolution => {
        const account = find(file, remote.host, login);
        return account
            ? { kind: 'account', account, reason }
            : { kind: 'missing', host: remote.host, login, reason };
    };
    const binding = (scope: 'repo' | 'project', key: string | undefined) =>
        key ? file.bindings.find(b => b.scope === scope && b.key === key && b.host === remote.host) : undefined;

    const repo = binding('repo', context.repoId);
    if (repo) return pick(repo.login, 'repo');
    const project = binding('project', context.projectId);
    if (project) return pick(project.login, 'project');
    const rules = file.rules.filter(r => ruleMatches(r.pattern, remote));
    // An owner rule beats a host-wide one.
    const rule = rules.find(r => r.pattern.includes('/')) ?? rules[0];
    if (rule) return pick(rule.login, 'rule');
    const fallback = file.defaults[remote.host];
    if (fallback) return pick(fallback, 'default');
    return { kind: 'none', host: remote.host };
}

export function emptyAccountsFile(): AccountsFile {
    return { version: 1, accounts: [], defaults: {}, rules: [], bindings: [] };
}

export function accountId(account: Pick<ConnectedAccount, 'provider' | 'host' | 'login' | 'tenant'>): string {
    const base = `${account.provider}:${account.host}:${account.login.toLowerCase()}`;
    return account.tenant ? `${base}:${account.tenant.toLowerCase()}` : base;
}
