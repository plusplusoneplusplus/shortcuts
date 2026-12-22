/**
 * Settings > Providers > Accounts: the GitHub and Azure DevOps accounts this server can use, the host defaults, and
 * owner/organization rules.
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
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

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
            setLoadError(getSpaCocClientErrorMessage(err, tr('admin.couldNotLoadAccounts')));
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
            onError(getSpaCocClientErrorMessage(err, tr('admin.somethingWentWrong')));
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
            const result = await api.checkGitHubAccount(account.id);
            setAccess(result ? { login: account.login, access: result } : null);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotCheckThisToken')));
        } finally {
            setChecking(null);
        }
    };

    const accountRows = (accounts: ConnectedAccountView[]) => accounts.map(account => (
        <AccountRow key={account.id} account={account} checking={checking === account.id}
            onCheck={account.provider === 'github' ? () => checkAccess(account) : undefined}
            onDefault={() => run(() => api.setDefault(account.id), tr('admin.loginIsNowTheDefaultFor', { login: account.login, host: account.host }))}
            onRemove={() => run(() => api.remove(account.id), tr('admin.removedName', { name: account.login }))} />
    ));

    return (
        <div data-testid="accounts-section">
            <SettingsCard title={tr('admin.gitHubAccounts')}
                description={tr('admin.clonesPushesAndPullRequestsUse')}
                data-testid="accounts-github-card">
                {github.length === 0 && <p className="ar-hint ar-card-pad" data-testid="accounts-github-empty">{tr('admin.noGitHubAccountsYet')}</p>}
                {github.map(g => (
                    <div key={g.host} data-testid={`accounts-host-${g.host}`}>
                        {github.length > 1 && <p className="ar-hint ar-card-pad" style={{ marginTop: 8 }}>{g.host}</p>}
                        {accountRows(g.accounts)}
                    </div>
                ))}
                {access && <TokenAccessPanel login={access.login} access={access.access} onClose={() => setAccess(null)} />}
                <GitHubAdd api={api} onAccess={(login, result) => setAccess(result ? { login, access: result } : null)} signInAvailable={state?.githubSignIn ?? false} legacyToken={state?.legacyGithubToken ?? false} onAdded={refresh} onError={onError} onSuccess={onSuccess} />
            </SettingsCard>

            <SettingsCard title={tr('admin.azureDevOpsAccounts')}
                description={tr('admin.usesTheAzureCLIsOwnSign')}
                data-testid="accounts-ado-card">
                {ado.length === 0 && <p className="ar-hint ar-card-pad" data-testid="accounts-ado-empty">{tr('admin.noAzureDevOpsAccountsYet')}</p>}
                {ado.map(g => <div key={g.host}>{accountRows(g.accounts)}</div>)}
                <AzureAdd api={api} connected={state?.accounts ?? []} onAdded={refresh} onError={onError} onSuccess={onSuccess} />
            </SettingsCard>

            {state && (
                <RulesCard rules={state.rules} accounts={state.accounts}
                    onSave={rules => run(() => api.setRules(rules), tr('admin.accountRulesSaved'))} />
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
                    <div className="ar-hint">{sourceLabel(account)}{account.tenant ? ` ${tr('admin.tenantTenant', { tenant: account.tenant })}` : ''}</div>
                </div>
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {account.needsSignIn && <span className="ar-badge ar-badge-warning" data-testid="account-needs-sign-in">{tr('admin.needsSignIn')}</span>}
                {onCheck && <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={checking} onClick={onCheck} data-testid="account-check-access">{checking ? tr('admin.checking') : tr('admin.checkAccess')}</button>}
                {account.isDefault
                    ? <span className="ar-badge ar-badge-accent" data-testid="account-default">{tr('common.default')}</span>
                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onDefault} data-testid="account-make-default">{tr('admin.makeDefault')}</button>}
                {confirm
                    ? <>
                        <button type="button" className="ar-btn ar-btn-sm" onClick={() => { setConfirm(false); onRemove(); }} data-testid="account-remove-confirm">{tr('common.remove')}</button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(false)}>{tr('admin.keep')}</button>
                    </>
                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(true)} aria-label={tr('admin.removeLogin', { login: account.login })} data-testid="account-remove">{tr('common.remove')}</button>}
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
                    <div className="ar-name"><Tr k="admin.enterThisCodeAtVerificationUri" vars={{ verificationUri: status.verificationUri }} tags={{ link: <a href={status.verificationUri} target="_blank" rel="noreferrer" data-testid="device-code-link" /> }} /></div>
                    <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 22, letterSpacing: 2, margin: '6px 0' }} data-testid="device-code">{status.userCode}</div>
                    <div className="ar-hint">{tr('admin.waitingForApprovalTheCodeExpires', { expiresAt: Math.ceil(secondsLeft(status.expiresAt, now) / 60) })}</div>
                </> : <div className="ar-hint">{tr('admin.startingSignIn')}</div>}
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {status.state === 'waiting' && (
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-copy"
                        onClick={() => void navigator.clipboard?.writeText(status.userCode)}>{tr('admin.copyCode')}</button>
                )}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-cancel"
                    onClick={() => { void api.cancelSignIn(session.id).catch(() => undefined); onCancel(); }}>{tr('common.cancel')}</button>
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
            onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotStartGitHubSignIn')));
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
            onSuccess(tr('admin.addedName', { name: account.login }));
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('admin.gitHubDidNotAcceptThisToken')));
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
            onSuccess(tr('admin.importedTheOldGitHubTokenAs', { login: account.login }));
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotImportTheOldGitHub')));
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
                onSuccess(tr('admin.importedValueFromTheGitHubCli', { value: imported.map(a => a.login).join(', ') }));
            }
            if (failed.length) {
                onError(failed.map(f => `${f.login} (${f.host}): ${f.error}`).join(' '));
            } else if (!imported.length) {
                onError(tr('admin.noGitHubCliSignInsFound'));
            }
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotImportGitHubCliSign')));
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            {legacyToken && (
                <div className="ar-row" data-testid="github-legacy-token">
                    <div className="ar-label-block">
                        <div className="ar-name">{tr('admin.anOldGitHubTokenIsSaved')}</div>
                        <div className="ar-hint">{tr('admin.itStillWorksForCodeThat')}</div>
                    </div>
                    <div className="ar-control">
                        <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy} onClick={importLegacy} data-testid="github-import-legacy">{tr('admin.importTheOldToken')}</button>
                    </div>
                </div>
            )}
            {session && (
                <DeviceCodePanel api={api} session={session} onCancel={() => setSession(null)}
                    onDone={async next => {
                        setSession(null);
                        if (next.status.state === 'done') {
                            await onAdded();
                            onSuccess(tr('admin.signedInAsLogin', { login: next.status.account.login }));
                        } else if (next.status.state === 'failed') {
                            onError(next.status.error);
                        }
                    }} />
            )}
            {tokenOpen && (
                <div className="ar-row" data-testid="github-token-form">
                    <div className="ar-label-block" style={{ display: 'flex', gap: 6, flex: 1 }}>
                        <input className="ar-input" type="password" placeholder={tr('admin.ghpOrGithubPat')} value={token} autoFocus
                            onChange={e => setToken(e.target.value)} aria-label={tr('admin.gitHubToken')} data-testid="github-account-token-input" />
                        <input className="ar-input" placeholder="github.com" value={host} style={{ maxWidth: 160 }}
                            onChange={e => setHost(e.target.value)} aria-label={tr('admin.gitHubHost')} data-testid="github-account-host-input" />
                    </div>
                    <div className="ar-control" style={{ gap: 6 }}>
                        <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={!token.trim() || busy} onClick={addToken} data-testid="github-account-token-save">{tr('common.add')}</button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setTokenOpen(false)}>{tr('common.cancel')}</button>
                    </div>
                </div>
            )}
            <div className="ar-card-pad" style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={!signInAvailable || busy || !!session}
                    onClick={signIn} data-testid="github-sign-in">{tr('admin.signInWithGitHub')}</button>
                {!tokenOpen && <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setTokenOpen(true)} data-testid="github-add-token">{tr('admin.addAToken')}</button>}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy} onClick={importGhCli}
                    title={tr('admin.copyTheTokensOfTheAccounts')}
                    data-testid="github-import-gh-cli">{tr('admin.importFromGitHubCli')}</button>
                {!signInAvailable && <span className="ar-hint" data-testid="github-sign-in-unavailable">{tr('admin.gitHubSignInIsNotSet')}</span>}
            </div>
        </>
    );
}

/** What the token just added can do. Warnings only: a read-only token is a valid choice. */
function TokenAccessPanel({ login, access, onClose }: { login: string; access: TokenAccessView; onClose: () => void }) {
    const pushLabel = { 'can-push': tr('admin.canPush'), 'read-only': tr('admin.readOnlyLower'), unknown: tr('admin.gitHubDidNotSay') } as const;
    return (
        <div className="ar-row" data-testid="github-token-access" role="status">
            <div className="ar-label-block">
                <div className="ar-name">{tr('admin.whatThisTokenCanDoLogin', { login })}</div>
                <div className="ar-hint" data-testid="github-token-access-kind">
                    {access.perRepository
                        ? tr('admin.fineGrainedTokenGitHubChecksIts')
                        : access.scopes.length ? access.tokenKind === 'classic' ? tr('admin.classicTokenScopesScopes', { scopes: access.scopes.join(', ') }) : tr('admin.tokenScopesScopes', { scopes: access.scopes.join(', ') }) : tr('admin.gitHubReportedNoScopesForThis')}
                </div>
                {access.repos.length > 0 && (
                    <ul className="ar-hint" style={{ margin: '4px 0 0 16px' }} data-testid="github-token-access-repos">
                        {access.repos.map(r => <li key={r.repo}>{r.repo}: {pushLabel[r.push]}</li>)}
                    </ul>
                )}
                {access.warnings.map(w => <div key={w} className="ar-hint" style={{ color: 'var(--ar-warning, #b45309)' }} data-testid="github-token-access-warning">⚠ {w}</div>)}
            </div>
            <div className="ar-control">
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onClose}>{tr('common.dismiss')}</button>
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
            setCliError(getSpaCocClientErrorMessage(err, tr('admin.couldNotListAzureCliAccounts')));
        }
    };
    const isConnected = (a: AzureCliAccountView) => connected.some(c => c.provider === 'ado'
        && c.login.toLowerCase() === a.upn.toLowerCase() && (c.tenant ?? '').toLowerCase() === a.tenant.toLowerCase());
    const add = async (a: AzureCliAccountView) => {
        try {
            await api.addAzureCliAccount(a.upn, a.tenant);
            await onAdded();
            onSuccess(tr('admin.connectedName', { name: a.upn }));
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotConnectThisAccount')));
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
                            onSuccess(tr('admin.signedInAsLogin', { login: next.status.account.login }));
                        } else if (next.status.state === 'failed') {
                            onError(next.status.error);
                        }
                    }} />
            )}
            {cli && (
                <div data-testid="azure-cli-accounts">
                    {cli.length === 0 && <p className="ar-hint ar-card-pad">{tr('admin.theAzureCliHasNoSigned')}</p>}
                    {cli.map(a => (
                        <div key={`${a.upn}|${a.tenant}`} className="ar-row" data-testid={`azure-cli-account-${a.upn}`}>
                            <div className="ar-label-block">
                                <div className="ar-name">{a.upn}</div>
                                <div className="ar-hint">{a.label ?? a.tenant}{a.isActive ? ` ${tr('admin.activeInAz')}` : ''}</div>
                            </div>
                            <div className="ar-control">
                                {isConnected(a)
                                    ? <span className="ar-badge">{tr('common.connected')}</span>
                                    : <button type="button" className="ar-btn ar-btn-sm" onClick={() => add(a)} data-testid="azure-cli-account-add">{tr('common.connect')}</button>}
                            </div>
                        </div>
                    ))}
                </div>
            )}
            {cliError && <p className="ar-teams-error" role="alert" data-testid="azure-cli-error">{cliError}</p>}
            <div className="ar-card-pad" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" onClick={loadCli} data-testid="azure-cli-list">
                    {cli ? tr('admin.refreshAzureCliAccounts') : tr('admin.connectFromAzureCli')}
                </button>
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={!!session} data-testid="azure-sign-in"
                    onClick={async () => {
                        try { setSession(await api.startAzureCliSignIn()); } catch (err) { onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotStartAzLogin'))); }
                    }}>{tr('admin.signInAnotherAccount')}</button>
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
        <SettingsCard title={tr('admin.accountRules')}
            description={tr('admin.useASpecificAccountForAn')}
            dirty={dirty} saving={saving}
            onSave={invalid ? undefined : async () => { setSaving(true); try { await onSave(draft); } finally { setSaving(false); } }}
            onCancel={() => setDraft(rules)}
            data-testid="accounts-rules-card">
            {draft.length === 0 && <p className="ar-hint">{tr('admin.noRulesEveryRepoUsesIts')}</p>}
            {draft.map((rule, i) => {
                const host = ruleHost(rule.pattern);
                const options = accounts.filter(a => a.host === host);
                const bad = rule.pattern.trim() !== '' && !normalizeRulePatternDraft(rule.pattern);
                return (
                    <div key={i} className="ar-row" data-testid={`account-rule-${i}`}>
                        <div className="ar-label-block">
                            <input className="ar-input" value={rule.pattern} placeholder="github.com/owner" aria-label={tr('admin.ownerOrOrganization')}
                                aria-invalid={bad} onChange={e => update(i, { pattern: e.target.value })} data-testid="account-rule-pattern" />
                            {bad && <div className="ar-hint" role="alert">{tr('admin.useHostOrHostOwnerLike')}</div>}
                        </div>
                        <div className="ar-control" style={{ gap: 6 }}>
                            <select className="ar-select" value={rule.login} aria-label={tr('admin.account')} onChange={e => update(i, { login: e.target.value })} data-testid="account-rule-login">
                                <option value="">{tr('admin.chooseAccount')}</option>
                                {options.map(a => <option key={a.id} value={a.login}>{a.login}</option>)}
                                {rule.login && !options.some(a => a.login.toLowerCase() === rule.login.toLowerCase()) && <option value={rule.login}>{tr('admin.loginNotSignedIn', { login: rule.login })}</option>}
                            </select>
                            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label={tr('admin.removeRule')}
                                onClick={() => setDraft(d => d.filter((_, j) => j !== i))} data-testid="account-rule-remove">{tr('common.remove')}</button>
                        </div>
                    </div>
                );
            })}
            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" style={{ marginTop: 8 }}
                onClick={() => setDraft(d => [...d, { pattern: '', login: '' }])} data-testid="account-rule-add">{tr('admin.addRule')}</button>
        </SettingsCard>
    );
}
