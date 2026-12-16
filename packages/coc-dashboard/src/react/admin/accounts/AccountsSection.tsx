/**
 * Settings > Providers > Accounts: the GitHub and Azure DevOps accounts this
 * server can use, the host defaults, and owner/organization rules.
 *
 * GitHub accounts sign in with GitHub's device flow (CoC shows a code, the
 * user approves it on github.com) or a pasted token. Azure DevOps accounts
 * come from the Azure CLI; "Sign in" runs `az login --use-device-code`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { SettingsCard } from '../SettingsCard';
import { useAdminServer } from '../adminTarget';
import {
    accountsApi,
    type AccountRuleView,
    type AccountsState,
    type AzureCliAccountView,
    type ConnectedAccountView,
    type SignInSession,
    type TokenAccessView,
} from './accountsApi';
import { groupAccountsByHost, normalizeRulePatternDraft, ruleHost, secondsLeft, sourceLabel } from './accountsModel';

interface AccountsSectionProps {
    onError: (msg: string) => void;
    onSuccess: (msg: string) => void;
}

const POLL_MS = 2000;

/** Tolerate partial responses (older servers, test doubles) so the cards never crash. */
function normalizeState(s: Partial<AccountsState> | null | undefined): AccountsState {
    return { accounts: s?.accounts ?? [], rules: s?.rules ?? [], bindings: s?.bindings ?? [], githubSignIn: s?.githubSignIn === true, legacyGithubToken: s?.legacyGithubToken === true };
}

export function AccountsSection({ onError, onSuccess }: AccountsSectionProps) {
    const server = useAdminServer();
    const api = useMemo(() => accountsApi(server.client), [server.client]);
    const [state, setState] = useState<AccountsState | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [access, setAccess] = useState<{ login: string; access: TokenAccessView } | null>(null);
    const [checking, setChecking] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        try {
            setState(normalizeState(await api.list()));
            setLoadError(null);
        } catch (err) {
            setLoadError(getSpaCocClientErrorMessage(err, 'Could not load accounts'));
        }
    }, [api]);
    useEffect(() => { void refresh(); }, [refresh]);

    const run = useCallback(async (action: () => Promise<unknown>, success?: string) => {
        try {
            const result = await action();
            if (result && typeof result === 'object' && 'accounts' in result) setState(normalizeState(result as Partial<AccountsState>));
            else await refresh();
            if (success) onSuccess(success);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'Something went wrong'));
        }
    }, [refresh, onError, onSuccess]);

    const groups = useMemo(() => groupAccountsByHost(state?.accounts ?? []), [state]);
    const github = groups.filter(g => g.provider === 'github');
    const ado = groups.filter(g => g.provider === 'ado');

    if (loadError) {
        return <p className="ar-teams-error" role="alert" data-testid="accounts-load-error">{loadError}</p>;
    }

    const checkAccess = async (account: ConnectedAccountView) => {
        setChecking(account.id);
        try {
            const result = (await api.checkGitHubAccount(account.id)).access;
            setAccess(result ? { login: account.login, access: result } : null);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'Could not check this token'));
        } finally {
            setChecking(null);
        }
    };

    const accountRows = (accounts: ConnectedAccountView[]) => accounts.map(account => (
        <AccountRow key={account.id} account={account} checking={checking === account.id}
            onCheck={account.provider === 'github' ? () => checkAccess(account) : undefined}
            onDefault={() => run(() => api.setDefault(account.id), `${account.login} is now the default for ${account.host}`)}
            onRemove={() => run(() => api.remove(account.id), `Removed ${account.login}`)} />
    ));

    return (
        <div data-testid="accounts-section">
            <SettingsCard title="GitHub accounts"
                description="Clones, pushes and pull requests use the account picked for each repo: its project's or repo's choice, an owner rule, or the default."
                data-testid="accounts-github-card">
                {github.length === 0 && <p className="ar-hint ar-card-pad" data-testid="accounts-github-empty">No GitHub accounts yet.</p>}
                {github.map(g => (
                    <div key={g.host} data-testid={`accounts-host-${g.host}`}>
                        {github.length > 1 && <p className="ar-hint ar-card-pad" style={{ marginTop: 8 }}>{g.host}</p>}
                        {accountRows(g.accounts)}
                    </div>
                ))}
                {access && <TokenAccessPanel login={access.login} access={access.access} onClose={() => setAccess(null)} />}
                <GitHubAdd api={api} onAccess={(login, result) => setAccess(result ? { login, access: result } : null)} signInAvailable={state?.githubSignIn ?? false} legacyToken={state?.legacyGithubToken ?? false} onAdded={refresh} onError={onError} onSuccess={onSuccess} />
            </SettingsCard>

            <SettingsCard title="Azure DevOps accounts"
                description="Uses the Azure CLI's own sign-in. CoC remembers which account to use and asks az for its token; it stores no Azure DevOps tokens."
                data-testid="accounts-ado-card">
                {ado.length === 0 && <p className="ar-hint ar-card-pad" data-testid="accounts-ado-empty">No Azure DevOps accounts yet.</p>}
                {ado.map(g => <div key={g.host}>{accountRows(g.accounts)}</div>)}
                <AzureAdd api={api} connected={state?.accounts ?? []} onAdded={refresh} onError={onError} onSuccess={onSuccess} />
            </SettingsCard>

            {state && (
                <RulesCard rules={state.rules} accounts={state.accounts}
                    onSave={rules => run(() => api.setRules(rules), 'Account rules saved')} />
            )}
        </div>
    );
}

function AccountRow({ account, checking, onCheck, onDefault, onRemove }: {
    account: ConnectedAccountView; checking: boolean; onCheck?: () => void; onDefault: () => void; onRemove: () => void;
}) {
    const [confirm, setConfirm] = useState(false);
    return (
        <div className="ar-row" data-testid={`account-row-${account.login}`}>
            <div className="ar-label-block" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {account.avatarUrl
                    ? <img src={account.avatarUrl} alt="" width={24} height={24} style={{ borderRadius: '50%' }} />
                    : <span aria-hidden="true" style={{ width: 24, height: 24, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--ar-chip-bg, #e8e8e8)', fontSize: 12 }}>
                        {account.login.slice(0, 1).toUpperCase()}
                    </span>}
                <div className="min-w-0">
                    <div className="ar-name">
                        {account.login}
                        {account.displayName && account.displayName !== account.login && <span className="ar-muted"> · {account.displayName}</span>}
                    </div>
                    <div className="ar-hint">{sourceLabel(account)}{account.tenant ? ` · tenant ${account.tenant}` : ''}</div>
                </div>
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {account.needsSignIn && <span className="ar-badge ar-badge-warning" data-testid="account-needs-sign-in">Needs sign-in</span>}
                {onCheck && <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={checking} onClick={onCheck} data-testid="account-check-access">{checking ? 'Checking…' : 'Check access'}</button>}
                {account.isDefault
                    ? <span className="ar-badge ar-badge-accent" data-testid="account-default">Default</span>
                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onDefault} data-testid="account-make-default">Make default</button>}
                {confirm
                    ? <>
                        <button type="button" className="ar-btn ar-btn-sm" onClick={() => { setConfirm(false); onRemove(); }} data-testid="account-remove-confirm">Remove</button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(false)}>Keep</button>
                    </>
                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(true)} aria-label={`Remove ${account.login}`} data-testid="account-remove">Remove</button>}
            </div>
        </div>
    );
}

/** Polls a sign-in session until it ends; shows the device code meanwhile. */
function DeviceCodePanel({ api, session, onDone, onCancel }: {
    api: ReturnType<typeof accountsApi>;
    session: SignInSession;
    onDone: (session: SignInSession) => void;
    onCancel: () => void;
}) {
    const [current, setCurrent] = useState(session);
    const [now, setNow] = useState(Date.now());
    const done = useRef(onDone);
    done.current = onDone;
    useEffect(() => {
        let live = true;
        const timer = setInterval(async () => {
            setNow(Date.now());
            try {
                const next = await api.getSignIn(session.id);
                if (!live) return;
                setCurrent(next);
                if (next.status.state === 'done' || next.status.state === 'failed') {
                    clearInterval(timer);
                    done.current(next);
                }
            } catch { /* keep polling; the server may be restarting */ }
        }, POLL_MS);
        return () => { live = false; clearInterval(timer); };
    }, [api, session.id]);

    const status = current.status;
    return (
        <div className="ar-row" data-testid="device-code-panel">
            <div className="ar-label-block">
                {status.state === 'waiting' ? <>
                    <div className="ar-name">Enter this code at <a href={status.verificationUri} target="_blank" rel="noreferrer" data-testid="device-code-link">{status.verificationUri}</a></div>
                    <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 22, letterSpacing: 2, margin: '6px 0' }} data-testid="device-code">{status.userCode}</div>
                    <div className="ar-hint">Waiting for approval… the code expires in {Math.ceil(secondsLeft(status.expiresAt, now) / 60)} min.</div>
                </> : <div className="ar-hint">Starting sign-in…</div>}
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {status.state === 'waiting' && (
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-copy"
                        onClick={() => void navigator.clipboard?.writeText(status.userCode)}>Copy code</button>
                )}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-cancel"
                    onClick={() => { void api.cancelSignIn(session.id).catch(() => undefined); onCancel(); }}>Cancel</button>
            </div>
        </div>
    );
}

function GitHubAdd({ api, onAccess, signInAvailable, legacyToken, onAdded, onError, onSuccess }: {
    api: ReturnType<typeof accountsApi>;
    onAccess: (login: string, access: TokenAccessView | undefined) => void;
    signInAvailable: boolean;
    legacyToken: boolean;
    onAdded: () => Promise<void>;
    onError: (msg: string) => void;
    onSuccess: (msg: string) => void;
}) {
    const [session, setSession] = useState<SignInSession | null>(null);
    const [tokenOpen, setTokenOpen] = useState(false);
    const [token, setToken] = useState('');
    const [host, setHost] = useState('');
    const [busy, setBusy] = useState(false);

    const signIn = async () => {
        setBusy(true);
        try {
            setSession(await api.startGitHubSignIn());
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'Could not start GitHub sign-in'));
        } finally {
            setBusy(false);
        }
    };
    const addToken = async () => {
        setBusy(true);
        try {
            const { account, access: result } = await api.addGitHubTokenChecked(token.trim(), host.trim() || undefined);
            setToken(''); setHost(''); setTokenOpen(false);
            onAccess(account.login, result);
            await onAdded();
            onSuccess(`Added ${account.login}`);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'GitHub did not accept this token'));
        } finally {
            setBusy(false);
        }
    };

    const importLegacy = async () => {
        setBusy(true);
        try {
            const { account, access: result } = await api.importLegacyGitHubToken();
            onAccess(account.login, result);
            await onAdded();
            onSuccess(`Imported the old GitHub token as ${account.login}`);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'Could not import the old GitHub token'));
        } finally {
            setBusy(false);
        }
    };

    const importGhCli = async () => {
        setBusy(true);
        try {
            const { imported, failed } = await api.importGitHubCli();
            if (imported.length) {
                await onAdded();
                onSuccess(`Imported ${imported.map(a => a.login).join(', ')} from the GitHub CLI`);
            }
            if (failed.length) {
                onError(failed.map(f => `${f.login} (${f.host}): ${f.error}`).join(' '));
            } else if (!imported.length) {
                onError('No GitHub CLI sign-ins found on this machine. Run `gh auth login` first.');
            }
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'Could not import GitHub CLI sign-ins'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            {legacyToken && (
                <div className="ar-row" data-testid="github-legacy-token">
                    <div className="ar-label-block">
                        <div className="ar-name">An old GitHub token is saved on this server</div>
                        <div className="ar-hint">It still works for code that reads it while no account is connected. Import it to use it as an account; once an account is connected, sandboxes use only connected accounts.</div>
                    </div>
                    <div className="ar-control">
                        <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy} onClick={importLegacy} data-testid="github-import-legacy">Import the old token</button>
                    </div>
                </div>
            )}
            {session && (
                <DeviceCodePanel api={api} session={session} onCancel={() => setSession(null)}
                    onDone={async next => {
                        setSession(null);
                        if (next.status.state === 'done') {
                            await onAdded();
                            onSuccess(`Signed in as ${next.status.account.login}`);
                        } else if (next.status.state === 'failed') {
                            onError(next.status.error);
                        }
                    }} />
            )}
            {tokenOpen && (
                <div className="ar-row" data-testid="github-token-form">
                    <div className="ar-label-block" style={{ display: 'flex', gap: 6, flex: 1 }}>
                        <input className="ar-input" type="password" placeholder="ghp_… or github_pat_…" value={token} autoFocus
                            onChange={e => setToken(e.target.value)} aria-label="GitHub token" data-testid="github-account-token-input" />
                        <input className="ar-input" placeholder="github.com" value={host} style={{ maxWidth: 160 }}
                            onChange={e => setHost(e.target.value)} aria-label="GitHub host" data-testid="github-account-host-input" />
                    </div>
                    <div className="ar-control" style={{ gap: 6 }}>
                        <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={!token.trim() || busy} onClick={addToken} data-testid="github-account-token-save">Add</button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setTokenOpen(false)}>Cancel</button>
                    </div>
                </div>
            )}
            <div className="ar-card-pad" style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={!signInAvailable || busy || !!session}
                    onClick={signIn} data-testid="github-sign-in">Sign in with GitHub</button>
                {!tokenOpen && <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setTokenOpen(true)} data-testid="github-add-token">Add a token</button>}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy} onClick={importGhCli}
                    title="Copy the tokens of the accounts the GitHub CLI (gh) is signed in to on this machine. CoC does not run gh afterwards."
                    data-testid="github-import-gh-cli">Import from GitHub CLI</button>
                {!signInAvailable && <span className="ar-hint" data-testid="github-sign-in-unavailable">GitHub sign-in is not set up on this server yet. Import from the GitHub CLI or add a token instead.</span>}
            </div>
        </>
    );
}

/** What the token just added can do. Warnings only: a read-only token is a valid choice. */
function TokenAccessPanel({ login, access, onClose }: { login: string; access: TokenAccessView; onClose: () => void }) {
    const pushLabel = { 'can-push': 'can push', 'read-only': 'read-only', unknown: 'GitHub did not say' } as const;
    return (
        <div className="ar-row" data-testid="github-token-access" role="status">
            <div className="ar-label-block">
                <div className="ar-name">What this token can do ({login})</div>
                <div className="ar-hint" data-testid="github-token-access-kind">
                    {access.perRepository
                        ? 'Fine-grained token: GitHub checks its access per repository, not by scopes.'
                        : access.scopes.length ? `${access.tokenKind === 'classic' ? 'Classic token' : 'Token'} scopes: ${access.scopes.join(', ')}` : 'GitHub reported no scopes for this token.'}
                </div>
                {access.repos.length > 0 && (
                    <ul className="ar-hint" style={{ margin: '4px 0 0 16px' }} data-testid="github-token-access-repos">
                        {access.repos.map(r => <li key={r.repo}>{r.repo}: {pushLabel[r.push]}</li>)}
                    </ul>
                )}
                {access.warnings.map(w => <div key={w} className="ar-hint" style={{ color: 'var(--ar-warning, #b45309)' }} data-testid="github-token-access-warning">⚠ {w}</div>)}
            </div>
            <div className="ar-control">
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onClose}>Dismiss</button>
            </div>
        </div>
    );
}

function AzureAdd({ api, connected, onAdded, onError, onSuccess }: {
    api: ReturnType<typeof accountsApi>;
    connected: ConnectedAccountView[];
    onAdded: () => Promise<void>;
    onError: (msg: string) => void;
    onSuccess: (msg: string) => void;
}) {
    const [cli, setCli] = useState<AzureCliAccountView[] | null>(null);
    const [cliError, setCliError] = useState<string | null>(null);
    const [session, setSession] = useState<SignInSession | null>(null);

    const loadCli = async () => {
        try {
            const result = await api.listAzureCliAccounts();
            setCli(result.accounts);
            setCliError(result.error ?? null);
        } catch (err) {
            setCliError(getSpaCocClientErrorMessage(err, 'Could not list Azure CLI accounts'));
        }
    };
    const isConnected = (a: AzureCliAccountView) => connected.some(c => c.provider === 'ado'
        && c.login.toLowerCase() === a.upn.toLowerCase() && (c.tenant ?? '').toLowerCase() === a.tenant.toLowerCase());
    const add = async (a: AzureCliAccountView) => {
        try {
            await api.addAzureCliAccount(a.upn, a.tenant);
            await onAdded();
            onSuccess(`Connected ${a.upn}`);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, 'Could not connect this account'));
        }
    };

    return (
        <>
            {session && (
                <DeviceCodePanel api={api} session={session} onCancel={() => setSession(null)}
                    onDone={async next => {
                        setSession(null);
                        if (next.status.state === 'done') {
                            await onAdded();
                            await loadCli();
                            onSuccess(`Signed in as ${next.status.account.login}`);
                        } else if (next.status.state === 'failed') {
                            onError(next.status.error);
                        }
                    }} />
            )}
            {cli && (
                <div data-testid="azure-cli-accounts">
                    {cli.length === 0 && <p className="ar-hint ar-card-pad">The Azure CLI has no signed-in accounts.</p>}
                    {cli.map(a => (
                        <div key={`${a.upn}|${a.tenant}`} className="ar-row" data-testid={`azure-cli-account-${a.upn}`}>
                            <div className="ar-label-block">
                                <div className="ar-name">{a.upn}</div>
                                <div className="ar-hint">{a.label ?? a.tenant}{a.isActive ? ' · active in az' : ''}</div>
                            </div>
                            <div className="ar-control">
                                {isConnected(a)
                                    ? <span className="ar-badge">Connected</span>
                                    : <button type="button" className="ar-btn ar-btn-sm" onClick={() => add(a)} data-testid="azure-cli-account-add">Connect</button>}
                            </div>
                        </div>
                    ))}
                </div>
            )}
            {cliError && <p className="ar-teams-error" role="alert" data-testid="azure-cli-error">{cliError}</p>}
            <div className="ar-card-pad" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" onClick={loadCli} data-testid="azure-cli-list">
                    {cli ? 'Refresh Azure CLI accounts' : 'Connect from Azure CLI'}
                </button>
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={!!session} data-testid="azure-sign-in"
                    onClick={async () => {
                        try { setSession(await api.startAzureCliSignIn()); } catch (err) { onError(getSpaCocClientErrorMessage(err, 'Could not start az login')); }
                    }}>Sign in another account</button>
            </div>
        </>
    );
}

function RulesCard({ rules, accounts, onSave }: { rules: AccountRuleView[]; accounts: ConnectedAccountView[]; onSave: (rules: AccountRuleView[]) => Promise<void> }) {
    const [draft, setDraft] = useState<AccountRuleView[]>(rules);
    const [saving, setSaving] = useState(false);
    useEffect(() => { setDraft(rules); }, [rules]);
    const dirty = JSON.stringify(draft) !== JSON.stringify(rules);
    const invalid = draft.some(r => !normalizeRulePatternDraft(r.pattern) || !r.login);
    const update = (i: number, patch: Partial<AccountRuleView>) => setDraft(d => d.map((r, j) => (j === i ? { ...r, ...patch } : r)));

    return (
        <SettingsCard title="Account rules"
            description="Use a specific account for an owner or organization, e.g. github.com/microsoft or dev.azure.com/contoso. A repo's or project's own choice wins over a rule."
            dirty={dirty} saving={saving}
            onSave={invalid ? undefined : async () => { setSaving(true); try { await onSave(draft); } finally { setSaving(false); } }}
            onCancel={() => setDraft(rules)}
            data-testid="accounts-rules-card">
            {draft.length === 0 && <p className="ar-hint">No rules. Every repo uses its host's default account.</p>}
            {draft.map((rule, i) => {
                const host = ruleHost(rule.pattern);
                const options = accounts.filter(a => a.host === host);
                const bad = rule.pattern.trim() !== '' && !normalizeRulePatternDraft(rule.pattern);
                return (
                    <div key={i} className="ar-row" data-testid={`account-rule-${i}`}>
                        <div className="ar-label-block">
                            <input className="ar-input" value={rule.pattern} placeholder="github.com/owner" aria-label="Owner or organization"
                                aria-invalid={bad} onChange={e => update(i, { pattern: e.target.value })} data-testid="account-rule-pattern" />
                            {bad && <div className="ar-hint" role="alert">Use host or host/owner, like github.com/microsoft.</div>}
                        </div>
                        <div className="ar-control" style={{ gap: 6 }}>
                            <select className="ar-select" value={rule.login} aria-label="Account" onChange={e => update(i, { login: e.target.value })} data-testid="account-rule-login">
                                <option value="">Choose account</option>
                                {options.map(a => <option key={a.id} value={a.login}>{a.login}</option>)}
                                {rule.login && !options.some(a => a.login.toLowerCase() === rule.login.toLowerCase()) && <option value={rule.login}>{rule.login} (not signed in)</option>}
                            </select>
                            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label="Remove rule"
                                onClick={() => setDraft(d => d.filter((_, j) => j !== i))} data-testid="account-rule-remove">Remove</button>
                        </div>
                    </div>
                );
            })}
            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" style={{ marginTop: 8 }}
                onClick={() => setDraft(d => [...d, { pattern: '', login: '' }])} data-testid="account-rule-add">Add rule</button>
        </SettingsCard>
    );
}
