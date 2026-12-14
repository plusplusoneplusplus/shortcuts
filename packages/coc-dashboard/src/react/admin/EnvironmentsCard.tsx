import { useEffect, useMemo, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import { EnvironmentService, type SavedEnvironment } from '@plusplusoneplusplus/coc-api';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { createRpcClient } from '../api/rpc';

interface RepoRow { repoUrl: string; command: string; copy: string }
interface VariableRow { name: string; value: string }
/** An existing secret keeps its value unless `value` is typed; `removed` drops it. */
interface SecretRow { name: string; value: string; existing: boolean; removed: boolean }

export interface EnvironmentDraft {
    id?: string;
    name: string;
    repos: RepoRow[];
    variables: VariableRow[];
    secrets: SecretRow[];
}

export function draftFromEnvironment(env?: SavedEnvironment): EnvironmentDraft {
    if (!env) return { name: '', repos: [], variables: [], secrets: [] };
    return {
        id: env.id,
        name: env.name,
        repos: env.repos.map(r => ({ repoUrl: r.repoUrl, command: r.command, copy: r.copy.join(', ') })),
        variables: Object.entries(env.variables).map(([name, value]) => ({ name, value })),
        secrets: env.secretNames.map(name => ({ name, value: '', existing: true, removed: false })),
    };
}

/** What a save sends: whole repo list and variable map, plus only the secrets that changed. */
export function draftToRequest(draft: EnvironmentDraft) {
    const repos = draft.repos
        .filter(r => r.repoUrl.trim())
        .map(r => ({ repoUrl: r.repoUrl.trim(), command: r.command.trim(), copy: r.copy.split(',').map(p => p.trim()).filter(Boolean) }));
    const variables = Object.fromEntries(draft.variables.filter(v => v.name.trim()).map(v => [v.name.trim(), v.value]));
    const setSecrets = Object.fromEntries(draft.secrets.filter(s => !s.removed && s.name.trim() && s.value).map(s => [s.name.trim(), s.value]));
    const removeSecrets = draft.secrets.filter(s => s.removed && s.existing).map(s => s.name);
    return { environment: { id: draft.id ?? '', name: draft.name.trim(), repos, variables }, setSecrets, removeSecrets };
}

/** "2 repos · 3 variables · 1 secret". */
export function environmentSummary(env: SavedEnvironment): string {
    const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    return [count(env.repos.length, 'repo'), count(Object.keys(env.variables).length, 'variable'), count(env.secretNames.length, 'secret')].join(' · ');
}

function errorText(err: unknown, fallback: string): string {
    if (err instanceof ConnectError) {
        if (err.code === Code.Unimplemented || err.code === Code.NotFound && !err.rawMessage) return 'This machine runs an older CoC without environments.';
        return err.rawMessage || fallback;
    }
    return err instanceof Error ? err.message : fallback;
}

function EnvironmentEditor({ initial, busy, onSave, onCancel, onDelete }: {
    initial: EnvironmentDraft;
    busy: boolean;
    onSave: (draft: EnvironmentDraft) => void;
    onCancel: () => void;
    onDelete?: () => void;
}) {
    const [draft, setDraft] = useState(initial);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const set = (patch: Partial<EnvironmentDraft>) => setDraft(d => ({ ...d, ...patch }));
    const update = <K extends 'repos' | 'variables' | 'secrets'>(key: K, index: number, patch: Partial<EnvironmentDraft[K][number]>) =>
        set({ [key]: (draft[key] as Array<EnvironmentDraft[K][number]>).map((row, i) => i === index ? { ...row, ...patch } : row) } as Partial<EnvironmentDraft>);
    const remove = (key: 'repos' | 'variables', index: number) =>
        set({ [key]: (draft[key] as unknown[]).filter((_, i) => i !== index) } as Partial<EnvironmentDraft>);

    return (
        <div className="flex flex-col gap-3 rounded-md border border-[var(--ar-border)] p-3" data-testid="environment-editor">
            <label className="flex flex-col gap-1 text-[12.5px]">
                <span className="font-medium">Name</span>
                <input className="ar-input" value={draft.name} placeholder="Node app" maxLength={80} autoFocus
                    onChange={e => set({ name: e.target.value })} data-testid="environment-name" />
            </label>

            <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium">Setup steps</span>
                <span className="ar-hint">Run once in each fresh sandbox checkout of that repo.</span>
                {draft.repos.map((row, i) => (
                    <div key={i} className="flex flex-wrap gap-1.5" data-testid="environment-repo-row">
                        <input className="ar-input" style={{ flex: '2 1 200px' }} placeholder="github.com/owner/repo" value={row.repoUrl}
                            aria-label="Repo URL" onChange={e => update('repos', i, { repoUrl: e.target.value })} />
                        <input className="ar-input font-mono" style={{ flex: '2 1 200px' }} placeholder="npm ci" value={row.command}
                            aria-label="Setup command" onChange={e => update('repos', i, { command: e.target.value })} />
                        <input className="ar-input" style={{ flex: '1 1 140px' }} placeholder="Copy files, e.g. .env.local" value={row.copy}
                            aria-label="Ignored files to copy" onChange={e => update('repos', i, { copy: e.target.value })} />
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label="Remove setup step" onClick={() => remove('repos', i)}>✕</button>
                    </div>
                ))}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm self-start" data-testid="environment-add-repo"
                    onClick={() => set({ repos: [...draft.repos, { repoUrl: '', command: '', copy: '' }] })}>Add a repo</button>
            </div>

            <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium">Variables</span>
                {draft.variables.map((row, i) => (
                    <div key={i} className="flex gap-1.5" data-testid="environment-variable-row">
                        <input className="ar-input font-mono" style={{ flex: '1 1 160px' }} placeholder="NAME" value={row.name}
                            aria-label="Variable name" onChange={e => update('variables', i, { name: e.target.value })} />
                        <input className="ar-input font-mono" style={{ flex: '2 1 220px' }} placeholder="value" value={row.value}
                            aria-label="Variable value" onChange={e => update('variables', i, { value: e.target.value })} />
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label="Remove variable" onClick={() => remove('variables', i)}>✕</button>
                    </div>
                ))}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm self-start" data-testid="environment-add-variable"
                    onClick={() => set({ variables: [...draft.variables, { name: '', value: '' }] })}>Add a variable</button>
            </div>

            <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium">Secrets</span>
                <span className="ar-hint">Stored only on this machine. Values can be replaced but not shown.</span>
                {draft.secrets.map((row, i) => (
                    <div key={i} className="flex gap-1.5" data-testid="environment-secret-row" style={row.removed ? { opacity: 0.5 } : undefined}>
                        <input className="ar-input font-mono" style={{ flex: '1 1 160px' }} placeholder="NAME" value={row.name} disabled={row.existing}
                            aria-label="Secret name" onChange={e => update('secrets', i, { name: e.target.value })} />
                        <input className="ar-input font-mono" style={{ flex: '2 1 220px' }} type="password" autoComplete="off" value={row.value} disabled={row.removed}
                            placeholder={row.existing ? 'Saved. Type to replace' : 'value'} aria-label="Secret value"
                            onChange={e => update('secrets', i, { value: e.target.value })} />
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-label={row.removed ? 'Keep secret' : 'Remove secret'}
                            onClick={() => row.existing
                                ? update('secrets', i, { removed: !row.removed, value: '' })
                                : set({ secrets: draft.secrets.filter((_, j) => j !== i) })}>{row.removed ? 'Undo' : '✕'}</button>
                    </div>
                ))}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm self-start" data-testid="environment-add-secret"
                    onClick={() => set({ secrets: [...draft.secrets, { name: '', value: '', existing: false, removed: false }] })}>Add a secret</button>
            </div>

            <div className="flex items-center gap-2">
                <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy || !draft.name.trim()}
                    onClick={() => onSave(draft)} data-testid="environment-save">{busy ? 'Saving...' : 'Save'}</button>
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy} onClick={onCancel}>Cancel</button>
                {onDelete && <span className="ml-auto">
                    {confirmDelete
                        ? <button type="button" className="ar-btn ar-btn-danger ar-btn-sm" disabled={busy} onClick={onDelete} data-testid="environment-delete-confirm">Delete for good?</button>
                        : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm text-[var(--ar-danger)]" disabled={busy} onClick={() => setConfirmDelete(true)} data-testid="environment-delete">Delete</button>}
                </span>}
            </div>
        </div>
    );
}

/**
 * Saved environments on the configured machine: setup steps for fresh
 * sandboxes plus variables and secrets for setup and the agent. A project
 * picks one in its settings.
 */
export function EnvironmentsCard() {
    const server = useAdminServer();
    const environments = useMemo(() => createRpcClient(EnvironmentService, server), [server]);
    const [rows, setRows] = useState<SavedEnvironment[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [editing, setEditing] = useState<string | 'new' | null>(null);
    const [busy, setBusy] = useState(false);
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        void (async () => {
            try {
                const body = await environments.listSavedEnvironments({}, { signal: controller.signal });
                if (!controller.signal.aborted) { setRows(body.environments); setError(null); }
            } catch (err) {
                if (!controller.signal.aborted) setError(errorText(err, 'Environments unavailable.'));
            }
        })();
        return () => controller.abort();
    }, [environments, refresh]);

    const run = async (work: () => Promise<unknown>, fallback: string) => {
        setBusy(true);
        setError(null);
        try {
            await work();
            setEditing(null);
            setRefresh(n => n + 1);
        } catch (err) {
            setError(errorText(err, fallback));
        } finally {
            setBusy(false);
        }
    };

    const save = (draft: EnvironmentDraft) => run(async () => {
        const req = draftToRequest(draft);
        if (!draft.id) {
            await environments.createSavedEnvironment({ environment: req.environment, secrets: req.setSecrets });
        } else {
            await environments.updateSavedEnvironment({ ...req, updateMask: { paths: ['name', 'repos', 'variables'] } });
        }
    }, 'Could not save the environment.');

    return (
        <SettingsCard title="Environments" description="Setup steps, variables and secrets a project's sandboxes and chats start with." data-testid="environments-card">
            <div className="flex flex-col gap-2">
                {error && <p className="ar-teams-error" role="alert" data-testid="environments-error">{error}</p>}
                {rows === null && !error && <p className="ar-hint">Loading...</p>}
                {rows?.length === 0 && editing !== 'new' && <p className="ar-hint" data-testid="environments-empty">No environments yet.</p>}
                {rows?.map(env => editing === env.id
                    ? <EnvironmentEditor key={env.id} initial={draftFromEnvironment(env)} busy={busy} onSave={draft => void save(draft)} onCancel={() => setEditing(null)}
                        onDelete={() => void run(() => environments.deleteSavedEnvironment({ id: env.id }), 'Could not delete the environment.')} />
                    : (
                        <div key={env.id} className="flex items-center gap-3 border-b border-[var(--ar-border)] py-1.5" data-testid="environment-row">
                            <div className="min-w-0 flex-1">
                                <div className="font-semibold">{env.name}</div>
                                <div className="text-[11.5px] text-[var(--ar-text-mute)]">
                                    {environmentSummary(env)}{env.projectIds.length ? ` · used by ${env.projectIds.length} ${env.projectIds.length === 1 ? 'project' : 'projects'}` : ''}
                                </div>
                            </div>
                            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={editing !== null} onClick={() => setEditing(env.id)} data-testid="environment-edit">Edit</button>
                        </div>
                    ))}
                {editing === 'new'
                    ? <EnvironmentEditor initial={draftFromEnvironment()} busy={busy} onSave={draft => void save(draft)} onCancel={() => setEditing(null)} />
                    : rows !== null && <button type="button" className="ar-btn ar-btn-sm self-start" disabled={editing !== null} onClick={() => setEditing('new')} data-testid="environment-new">New environment</button>}
            </div>
        </SettingsCard>
    );
}
