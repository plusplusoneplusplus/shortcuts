/**
 * Connected hosting accounts: several GitHub and Azure DevOps sign-ins per
 * host, and the rules that pick one for a remote.
 *
 * Records hold metadata only. A GitHub account's token lives in a separate
 * secret store owned by the host process; an Azure DevOps account's token is
 * never stored by CoC (the Azure CLI token cache keeps it).
 */

export type AccountProvider = 'github' | 'ado';

/** Where the credential comes from. */
export type AccountSource =
    /** CoC's own GitHub OAuth device-flow sign-in. */
    | 'oauth'
    /** A personal access token pasted by the user. */
    | 'pat'
    /** A token copied once from a GitHub CLI (`gh`) sign-in; CoC never runs `gh` afterwards. */
    | 'gh-cli'
    /** An Azure CLI account (`az login`); tokens come from the CLI cache. */
    | 'azure-cli';

export interface ConnectedAccount {
    /** Stable local id (`github:github.com:octocat`, `ado:alice@contoso.com:<tenant>`). */
    id: string;
    provider: AccountProvider;
    /** `github.com`, a GitHub Enterprise host, or `dev.azure.com`. */
    host: string;
    /** GitHub login or Azure DevOps UPN. */
    login: string;
    displayName?: string;
    avatarUrl?: string;
    source: AccountSource;
    /** Azure DevOps: Entra tenant id. */
    tenant?: string;
    /** Azure DevOps: the Azure CLI subscription entry used to ask for tokens. */
    subscription?: string;
    /** OAuth scopes granted (GitHub). */
    scopes?: string[];
    /** Set when the last use failed with an authentication error. */
    needsSignIn?: boolean;
    addedAt: string;
}

/**
 * Owner or organization rule. `pattern` is `<host>/<owner>` with an optional
 * trailing `/*`, e.g. `github.com/microsoft` or `dev.azure.com/contoso/*`.
 */
export interface AccountRule {
    pattern: string;
    /** host + login of the account to use (so the rule survives re-sign-in). */
    login: string;
}

/** A per-repo or per-project account choice. */
export interface AccountBinding {
    scope: 'repo' | 'project';
    /** Workspace id for `repo`, project id for `project`. */
    key: string;
    host: string;
    login: string;
}

export interface AccountsFile {
    version: 1;
    accounts: ConnectedAccount[];
    /** host -> login of the default account for that host. */
    defaults: Record<string, string>;
    rules: AccountRule[];
    bindings: AccountBinding[];
}

/** What a caller knows about the work it needs a credential for. */
export interface AccountContext {
    remoteUrl: string;
    /** Workspace (repo) id, for per-repo overrides. */
    repoId?: string;
    /** Project id, for per-project overrides. */
    projectId?: string;
}

export type AccountChoiceReason = 'repo' | 'project' | 'rule' | 'default';

/**
 * The resolver's answer. `missing` means a binding, rule or default names a
 * login this machine has not signed in to: callers report it instead of
 * silently using another account. `none` means nothing is configured for the
 * host, so callers keep their pre-accounts behavior.
 */
export type AccountResolution =
    | { kind: 'account'; account: ConnectedAccount; reason: AccountChoiceReason }
    | { kind: 'missing'; host: string; login: string; reason: AccountChoiceReason }
    | { kind: 'none'; host: string | null };
