/** LanguageServersPanel — workspace settings for language support. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { LanguageServerConfigUpdate, LanguageServerDefinition, LanguageServerRuntimeState } from '@plusplusoneplusplus/coc-shared/coc';
import { languageServersApi, languageServersFor, parseLanguageServerRejection } from './languageServersApi';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { tr } from '../../../i18n';
import { copyText } from '../../utils/format';

interface LanguageServersPanelProps {
    workspaceId: string;
}

/** Editable projection of a definition — list fields become comma-separated text. */
interface DefinitionDraft {
    id: string;
    displayName: string;
    command: string;
    args: string;
    filePatterns: string;
    languageIds: string;
    rootMarkers: string;
    /** Set when editing a definition that already exists in the effective list. */
    originalId: string | null;
    builtIn: boolean;
}

const EMPTY_DRAFT: DefinitionDraft = {
    id: '',
    displayName: '',
    command: '',
    args: '',
    filePatterns: '',
    languageIds: '',
    rootMarkers: '',
    originalId: null,
    builtIn: false,
};

function splitList(value: string): string[] {
    return value.split(',').map(part => part.trim()).filter(part => part.length > 0);
}

function toDraft(def: LanguageServerDefinition): DefinitionDraft {
    return {
        id: def.id,
        displayName: def.displayName,
        command: def.command,
        args: def.args.join(', '),
        filePatterns: def.filePatterns.join(', '),
        languageIds: def.languageIds.join(', '),
        rootMarkers: def.rootMarkers.join(', '),
        originalId: def.id,
        builtIn: !!def.builtIn,
    };
}

function fromDraft(draft: DefinitionDraft, base: LanguageServerDefinition | undefined): LanguageServerDefinition {
    return {
        ...base,
        id: draft.id.trim(),
        displayName: draft.displayName.trim(),
        command: draft.command.trim(),
        args: splitList(draft.args),
        filePatterns: splitList(draft.filePatterns),
        languageIds: splitList(draft.languageIds),
        rootMarkers: splitList(draft.rootMarkers),
    };
}

/** Replace the entry with `id`, or append when the workspace has no override yet. */
function upsert(
    definitions: LanguageServerDefinition[],
    id: string | null,
    next: LanguageServerDefinition,
): LanguageServerDefinition[] {
    const index = id === null ? -1 : definitions.findIndex(d => d.id === id);
    if (index < 0) {
        return [...definitions, next];
    }
    const copy = [...definitions];
    copy[index] = next;
    return copy;
}

/** Field errors for the definition submitted at `index`, keyed by field name. */
function fieldErrorsFor(
    rejection: { errors: { field: string; message: string }[] },
    index: number,
): { fields: Record<string, string>; other: string[] } {
    const fields: Record<string, string> = {};
    const other: string[] = [];
    const prefix = `definitions.${index}.`;
    for (const err of rejection.errors) {
        if (err.field.startsWith(prefix)) {
            fields[err.field.slice(prefix.length)] = err.message;
        } else {
            other.push(err.message);
        }
    }
    return { fields, other };
}

const INPUT_CLASS =
    'w-full text-xs font-mono border border-[#e0e0e0] dark:border-[#3c3c3c] rounded px-2 py-1 bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] placeholder-[#999]';

/** Errors for submitted search paths, mapped back to the draft row each came from. */
function searchPathErrorsFor(
    rejection: { errors: { field: string; message: string }[] },
    rowIndexes: number[],
): { rows: Record<number, string>; other: string[] } {
    const rows: Record<number, string> = {};
    const other: string[] = [];
    for (const err of rejection.errors) {
        const match = /^searchPaths\.(\d+)$/.exec(err.field);
        const row = match ? rowIndexes[Number(match[1])] : undefined;
        if (row !== undefined) rows[row] = err.message;
        else other.push(err.message);
    }
    return { rows, other };
}

function sameList(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function runtimeSummary(runtimes: LanguageServerRuntimeState[]): string {
    if (runtimes.length === 0) return tr('languageServers.notStarted');
    const counts = { ready: 0, starting: 0, setup: 0, failed: 0, notStarted: 0 };
    for (const runtime of runtimes) {
        if (runtime.status === 'ready') counts.ready++;
        else if (runtime.status === 'starting' || runtime.status === 'reconnecting' || runtime.status === 'indexing') counts.starting++;
        else if (runtime.status === 'unavailable') counts.setup++;
        else if (runtime.status === 'failed' || runtime.status === 'timeout') counts.failed++;
        else counts.notStarted++;
    }
    const parts: string[] = [];
    const add = (label: string, count: number) => {
        if (count > 0) parts.push(tr('languageServers.labelInCountRoots', { count, label }));
    };
    add(tr('languageServers.ready'), counts.ready);
    add(tr('languageServers.starting'), counts.starting);
    add(tr('languageServers.needsSetup'), counts.setup);
    add(tr('languageServers.failed'), counts.failed);
    add(tr('languageServers.notStarted'), counts.notStarted);
    return parts.join(' · ') || tr('languageServers.notStarted');
}

export function LanguageServersPanel({ workspaceId }: LanguageServersPanelProps) {
    const owner = useWorkspaceOwner(workspaceId)?.client;
    const api = useMemo(() => (owner ? languageServersFor(owner) : languageServersApi), [owner]);
    const [stored, setStored] = useState<LanguageServerDefinition[]>([]);
    const [effective, setEffective] = useState<LanguageServerDefinition[]>([]);
    const [disabled, setDisabled] = useState<string[]>([]);
    const [installable, setInstallable] = useState<string[]>([]);
    const [installing, setInstalling] = useState<string | null>(null);
    const [installError, setInstallError] = useState<{ id: string; message: string } | null>(null);
    const [warnings, setWarnings] = useState<string[]>([]);
    const [runtimes, setRuntimes] = useState<LanguageServerRuntimeState[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [draft, setDraft] = useState<DefinitionDraft | null>(null);
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const [expandedServer, setExpandedServer] = useState<string | null>(null);
    const [retrying, setRetrying] = useState<Set<string>>(new Set());
    const [searchPaths, setSearchPaths] = useState<string[]>([]);
    const [pathDraft, setPathDraft] = useState<string[]>([]);
    const [pathErrors, setPathErrors] = useState<Record<number, string>>({});
    const [pathMessage, setPathMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
    const [savingPaths, setSavingPaths] = useState(false);

    const applyResponse = useCallback((res: Awaited<ReturnType<typeof languageServersApi.get>>) => {
        setStored(res.definitions);
        setEffective(res.effective);
        setDisabled(res.disabled ?? []);
        setInstallable(res.installable ?? []);
        setWarnings(res.warnings.map(w => w.message));
        setRuntimes(res.runtimes ?? []);
        setSearchPaths(res.searchPaths ?? []);
    }, []);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        api.get(workspaceId)
            .then(res => {
                if (cancelled) return;
                applyResponse(res);
                setPathDraft(res.searchPaths ?? []);
                setError(null);
            })
            .catch((err: unknown) => {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : tr('languageServers.failedToLoadLanguageServerSettings'));
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [workspaceId, applyResponse, api]);

    /** Write `definitions`, reporting field errors against `draftIndex` when the server rejects the body. */
    const save = useCallback(async (
        next: Pick<LanguageServerConfigUpdate, 'definitions' | 'disabled'>,
        draftIndex = -1,
    ): Promise<boolean> => {
        setSaving(true);
        setError(null);
        setFieldErrors({});
        try {
            applyResponse(await api.update(workspaceId, next));
            return true;
        } catch (err: unknown) {
            const rejection = parseLanguageServerRejection(err);
            if (rejection) {
                const { fields, other } = fieldErrorsFor(rejection, draftIndex);
                setFieldErrors(fields);
                // The echoed config is the untouched on-disk state, so the panel
                // keeps showing the last valid configuration.
                if (rejection.config) {
                    setStored(rejection.config.definitions);
                }
                setError(other[0] ?? tr('languageServers.fixTheHighlightedFieldsAndSave'));
            } else {
                setError(err instanceof Error ? err.message : tr('languageServers.failedToSaveLanguageServerSettings'));
            }
            return false;
        } finally {
            setSaving(false);
        }
    }, [workspaceId, applyResponse, api]);

    const removeDefinition = useCallback((def: LanguageServerDefinition) => {
        save({ definitions: stored.filter(d => d.id !== def.id) });
    }, [stored, save]);

    const toggleServer = useCallback((def: LanguageServerDefinition, on: boolean) => {
        const next = on ? disabled.filter(id => id !== def.id) : [...disabled, def.id];
        void save({ disabled: next });
    }, [disabled, save]);

    const startEdit = useCallback((def: LanguageServerDefinition) => {
        setFieldErrors({});
        setError(null);
        setDraft(toDraft(def));
    }, []);

    const startCreate = useCallback(() => {
        setFieldErrors({});
        setError(null);
        setDraft({ ...EMPTY_DRAFT });
    }, []);

    const submitDraft = useCallback(async () => {
        if (!draft) return;
        const base = effective.find(d => d.id === draft.originalId);
        const next = upsert(stored, draft.originalId, fromDraft(draft, base));
        const index = next.findIndex(d => d.id === draft.id.trim());
        if (await save({ definitions: next }, index)) {
            setDraft(null);
        }
    }, [draft, effective, stored, save]);

    const storedIds = useMemo(() => new Set(stored.map(d => d.id)), [stored]);
    const runtimesByDefinition = useMemo(() => {
        const grouped = new Map<string, LanguageServerRuntimeState[]>();
        for (const runtime of runtimes) {
            const existing = grouped.get(runtime.definitionId) ?? [];
            const duplicate = existing.findIndex(item => item.projectRoot === runtime.projectRoot);
            if (duplicate < 0) existing.push(runtime);
            else if ((runtime.lastAttemptAt ?? '') > (existing[duplicate].lastAttemptAt ?? '')) existing[duplicate] = runtime;
            grouped.set(runtime.definitionId, existing);
        }
        return grouped;
    }, [runtimes]);

    const retryRuntime = useCallback(async (runtime: LanguageServerRuntimeState) => {
        setRetrying(current => new Set(current).add(runtime.sessionId));
        setError(null);
        try {
            applyResponse(await api.retry(workspaceId, runtime.sessionId));
        } catch (err) {
            setError(err instanceof Error ? err.message : tr('languageServers.failedToRetryLanguageServer'));
        } finally {
            setRetrying(current => {
                const next = new Set(current);
                next.delete(runtime.sessionId);
                return next;
            });
        }
    }, [applyResponse, workspaceId, api]);

    const installServer = useCallback(async (definitionId: string) => {
        setInstalling(definitionId);
        setInstallError(null);
        try {
            applyResponse(await api.install(workspaceId, definitionId));
        } catch (err) {
            setInstallError({ id: definitionId, message: err instanceof Error ? err.message : tr('languageServers.installFailed') });
        } finally {
            setInstalling(null);
        }
    }, [api, workspaceId, applyResponse]);

    const savePaths = useCallback(async () => {
        const rowIndexes: number[] = [];
        const submitted: string[] = [];
        pathDraft.forEach((value, index) => {
            // Blank rows are dropped rather than reported.
            if (value.trim()) {
                rowIndexes.push(index);
                submitted.push(value.trim());
            }
        });
        setSavingPaths(true);
        setPathErrors({});
        setPathMessage(null);
        try {
            const res = await api.update(workspaceId, { searchPaths: submitted });
            applyResponse(res);
            setPathDraft(res.searchPaths ?? []);
            setPathMessage({
                tone: 'ok',
                text: tr('languageServers.savedRunningLanguageServersInThis'),
            });
        } catch (err: unknown) {
            const rejection = parseLanguageServerRejection(err);
            if (rejection) {
                const { rows, other } = searchPathErrorsFor(rejection, rowIndexes);
                setPathErrors(rows);
                setPathMessage({ tone: 'error', text: other[0] ?? tr('languageServers.fixTheHighlightedPathsAndSave') });
            } else {
                setPathMessage({ tone: 'error', text: err instanceof Error ? err.message : tr('languageServers.failedToSaveSearchPaths') });
            }
        } finally {
            setSavingPaths(false);
        }
    }, [pathDraft, api, workspaceId, applyResponse]);

    const pathsChanged = !sameList(pathDraft.map(value => value.trim()).filter(Boolean), searchPaths);

    if (loading) {
        return <div className="text-xs text-[#848484]" data-testid="language-servers-loading">{tr('common.loading')}</div>;
    }

    return (
        <div data-testid="language-servers-section">
            <div className="text-[10px] text-[#848484] mb-4">
                {tr('languageServers.languageServersStartOnDemandAfter')}
            </div>

            {warnings.map(message => (
                <div key={message} className="text-xs text-[#bf8700] dark:text-[#d29922] mb-2" data-testid="language-servers-warning">{message}</div>
            ))}

            <div className="text-xs font-medium text-[#1e1e1e] dark:text-[#cccccc] mb-1.5">{tr('languageServers.servers')}</div>
            {effective.length === 0 ? (
                <div className="text-xs text-[#848484] mb-2" data-testid="no-language-servers">{tr('languageServers.noLanguageServersConfigured')}</div>
            ) : (
                <div className="flex flex-col gap-1.5 mb-3">
                    {effective.map(def => {
                        const serverRuntimes = runtimesByDefinition.get(def.id) ?? [];
                        const hasFailure = serverRuntimes.some(runtime =>
                            runtime.status === 'unavailable' || runtime.status === 'failed' || runtime.status === 'timeout'
                        );
                        const expanded = expandedServer === def.id;
                        const off = disabled.includes(def.id);
                        return (
                        <div
                            key={def.id}
                            className="px-2 py-1.5 text-xs border border-[#e0e0e0] dark:border-[#3c3c3c] rounded bg-white dark:bg-[#1e1e1e]"
                            data-testid="language-server-row"
                            data-server-id={def.id}
                        >
                            <div className="flex items-center gap-2">
                                <input
                                    type="checkbox"
                                    checked={!off}
                                    disabled={saving}
                                    onChange={e => toggleServer(def, e.target.checked)}
                                    aria-label={tr('languageServers.useDisplayNameInThisWorkspace', { displayName: def.displayName })}
                                    data-testid="language-server-toggle"
                                />
                                <span className={`flex-1 min-w-0${off ? ' opacity-50' : ''}`}>
                                    <span className="text-[#1e1e1e] dark:text-[#cccccc]">{def.displayName}</span>
                                    <span className="block truncate font-mono text-[10px] text-[#848484]">
                                        {[def.command, ...def.args].join(' ')} · {def.filePatterns.join(' ')}
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    className={hasFailure ? 'text-[#cc3333] dark:text-[#f48771]' : 'text-[#848484]'}
                                    onClick={() => hasFailure && setExpandedServer(expanded ? null : def.id)}
                                    data-testid="language-server-runtime-status"
                                    aria-expanded={hasFailure ? expanded : undefined}
                                >
                                    {off ? tr('common.off') : runtimeSummary(serverRuntimes)}
                                </button>
                                {def.builtIn && (
                                    <span className="text-[10px] bg-[#f0f0f0] dark:bg-[#3c3c3c] text-[#848484] rounded px-1" data-testid="built-in-badge">{tr('languageServers.preset')}</span>
                                )}
                                <button
                                    className="tap-target text-[#5b4bdb] hover:underline px-1"
                                    disabled={saving}
                                    onClick={() => startEdit(def)}
                                    data-testid="edit-server-btn"
                                >{tr('common.edit')}</button>
                                {!def.builtIn && storedIds.has(def.id) && (
                                    <button
                                        className="text-[#cc3333] hover:text-red-700 px-1"
                                        title={tr('common.remove')}
                                        disabled={saving}
                                        onClick={() => removeDefinition(def)}
                                        data-testid="remove-server-btn"
                                    >✕</button>
                                )}
                            </div>
                            {expanded && hasFailure && (
                                <div className="mt-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c] pt-2" data-testid="language-server-runtime-details">
                                    {serverRuntimes.filter(runtime =>
                                        runtime.status === 'unavailable' || runtime.status === 'failed' || runtime.status === 'timeout'
                                    ).map(runtime => (
                                        <div key={runtime.sessionId} className="mb-2 last:mb-0">
                                            <div className="font-medium">{runtime.projectRoot}</div>
                                            {runtime.lastAttemptAt && <div className="text-[10px] text-[#848484]">{tr('languageServers.lastAttemptValue', { value: new Date(runtime.lastAttemptAt).toLocaleString() })}</div>}
                                            {runtime.runtime && <div className="text-[10px] text-[#848484]">{runtime.runtime}</div>}
                                            {runtime.detail && <div className="my-1">{runtime.detail}</div>}
                                            {runtime.status === 'unavailable' && (
                                                <div className="text-[10px] text-[#848484] mb-1" data-testid="language-server-search-path-hint">
                                                    {tr('languageServers.installedInAFolderThisServer')}
                                                </div>
                                            )}
                                            {runtime.status === 'unavailable' && installable.includes(def.id) && (
                                                <div className="mb-1">
                                                    <button
                                                        type="button"
                                                        className="px-2 py-0.5 rounded border border-[#5b4bdb] text-[#5b4bdb] hover:bg-[#5b4bdb] hover:text-white disabled:opacity-50"
                                                        disabled={installing !== null}
                                                        onClick={() => { void installServer(def.id); }}
                                                        data-testid="language-server-install"
                                                    >{installing === def.id ? tr('languageServers.installingThisCanTakeAFew') : tr('languageServers.install')}</button>
                                                    {installError?.id === def.id && (
                                                        <div className="text-[10px] text-[#cc3333] mt-0.5 whitespace-pre-wrap" data-testid="language-server-install-error">{installError.message}</div>
                                                    )}
                                                </div>
                                            )}
                                            {runtime.recoveryCommand && (
                                                <div className="flex items-center gap-2 mb-1">
                                                    <code className="rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5">{runtime.recoveryCommand}</code>
                                                    <button
                                                        type="button"
                                                        className="text-[#5b4bdb] hover:underline"
                                                        onClick={() => { void copyText(runtime.recoveryCommand!); }}
                                                        data-testid="language-server-copy-command"
                                                    >{tr('languageServers.copyCommand')}</button>
                                                </div>
                                            )}
                                            <button
                                                type="button"
                                                className="text-[#5b4bdb] hover:underline disabled:opacity-50"
                                                disabled={retrying.has(runtime.sessionId) || runtime.status === 'starting' || runtime.status === 'reconnecting'}
                                                onClick={() => { void retryRuntime(runtime); }}
                                                data-testid="language-server-retry"
                                            >{retrying.has(runtime.sessionId) ? tr('languageServers.retrying') : tr('common.retry')}</button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    );})}
                </div>
            )}

            {draft === null ? (
                <button
                    className="text-xs px-2 py-1 rounded border border-[#5b4bdb] text-[#5b4bdb] hover:bg-[#5b4bdb] hover:text-white"
                    disabled={saving}
                    onClick={startCreate}
                    data-testid="add-server-btn"
                >{tr('languageServers.addServer')}</button>
            ) : (
                <div className="flex flex-col gap-2 p-2 border border-[#e0e0e0] dark:border-[#3c3c3c] rounded" data-testid="server-editor">
                    {([
                        ['id', 'ID', 'my-language-server'],
                        ['displayName', tr('languageServers.displayName'), tr('languageServers.myLanguageServer')],
                        ['command', tr('languageServers.command'), 'my-language-server'],
                        ['args', tr('languageServers.argumentsCommaSeparated'), '--stdio'],
                        ['filePatterns', tr('languageServers.filePatternsCommaSeparated'), '**/*.my'],
                        ['languageIds', tr('languageServers.languageIDsCommaSeparated'), 'mylang'],
                        ['rootMarkers', tr('languageServers.rootMarkersCommaSeparated'), 'mylang.json'],
                    ] as const).map(([field, label, placeholder]) => (
                        <div key={field}>
                            <div className="text-[10px] text-[#848484] mb-0.5">{label}</div>
                            <input
                                type="text"
                                className={INPUT_CLASS}
                                value={draft[field]}
                                placeholder={placeholder}
                                disabled={saving || (field === 'id' && draft.builtIn)}
                                onChange={e => setDraft({ ...draft, [field]: e.target.value })}
                                aria-label={label}
                                data-testid={`server-field-${field}`}
                            />
                            {fieldErrors[field] && (
                                <div className="text-[10px] text-[#cc3333] mt-0.5" data-testid={`server-field-error-${field}`}>{fieldErrors[field]}</div>
                            )}
                        </div>
                    ))}
                    <div className="flex items-center gap-2">
                        <button
                            className="text-xs px-2 py-1 rounded border border-[#5b4bdb] text-[#5b4bdb] hover:bg-[#5b4bdb] hover:text-white"
                            disabled={saving}
                            onClick={submitDraft}
                            data-testid="save-server-btn"
                        >{tr('common.save')}</button>
                        <button
                            className="text-xs px-2 py-1 rounded border border-[#e0e0e0] dark:border-[#3c3c3c] text-[#848484]"
                            disabled={saving}
                            onClick={() => { setDraft(null); setFieldErrors({}); }}
                            data-testid="cancel-server-btn"
                        >{tr('common.cancel')}</button>
                    </div>
                </div>
            )}

            {error && (
                <div className="text-xs text-[#cc3333] mt-2" data-testid="language-servers-error">{error}</div>
            )}

            <section className="mt-4" aria-labelledby="language-server-search-paths-heading" data-testid="language-server-search-paths">
                <div id="language-server-search-paths-heading" className="text-xs font-medium text-[#1e1e1e] dark:text-[#cccccc] mb-0.5">
                    {tr('languageServers.executableSearchPaths')}
                </div>
                <div id="language-server-search-paths-help" className="text-[10px] text-[#848484] mb-1.5">
                    {tr('languageServers.foldersSearchedBeforeThisServersOwn')}
                </div>
                <div className="flex flex-col gap-1 mb-1.5">
                    {pathDraft.map((value, index) => (
                        <div key={index}>
                            <div className="flex items-center gap-1">
                                <input
                                    type="text"
                                    className={INPUT_CLASS}
                                    value={value}
                                    placeholder="~/.cargo/bin"
                                    disabled={savingPaths}
                                    spellCheck={false}
                                    autoComplete="off"
                                    onChange={e => {
                                        const next = [...pathDraft];
                                        next[index] = e.target.value;
                                        setPathDraft(next);
                                    }}
                                    aria-label={tr('languageServers.searchPathIndex', { index: index + 1 })}
                                    aria-describedby="language-server-search-paths-help"
                                    aria-invalid={pathErrors[index] ? true : undefined}
                                    aria-errormessage={pathErrors[index] ? `language-server-search-path-error-${index}` : undefined}
                                    data-testid={`search-path-input-${index}`}
                                />
                                <button
                                    type="button"
                                    className="text-[#cc3333] hover:text-red-700 px-1 text-xs"
                                    disabled={savingPaths}
                                    onClick={() => {
                                        setPathDraft(pathDraft.filter((_, i) => i !== index));
                                        setPathErrors({});
                                    }}
                                    aria-label={tr('languageServers.removeSearchPathIndex', { index: index + 1 })}
                                    data-testid={`search-path-remove-${index}`}
                                >✕</button>
                            </div>
                            {pathErrors[index] && (
                                <div
                                    id={`language-server-search-path-error-${index}`}
                                    className="text-[10px] text-[#cc3333] mt-0.5"
                                    data-testid={`search-path-error-${index}`}
                                >{pathErrors[index]}</div>
                            )}
                        </div>
                    ))}
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        className="text-xs px-2 py-1 rounded border border-[#e0e0e0] dark:border-[#3c3c3c] text-[#5b4bdb]"
                        disabled={savingPaths}
                        onClick={() => setPathDraft([...pathDraft, ''])}
                        data-testid="search-path-add"
                    >{tr('languageServers.addPath')}</button>
                    <button
                        type="button"
                        className="text-xs px-2 py-1 rounded border border-[#5b4bdb] text-[#5b4bdb] hover:bg-[#5b4bdb] hover:text-white disabled:opacity-50"
                        disabled={savingPaths || !pathsChanged}
                        onClick={() => { void savePaths(); }}
                        data-testid="search-path-save"
                    >{savingPaths ? tr('common.saving') : tr('languageServers.savePaths')}</button>
                </div>
                <div role="status" aria-live="polite" className="text-xs mt-1.5">
                    {pathMessage && (
                        <span
                            className={pathMessage.tone === 'ok' ? 'text-[#848484]' : 'text-[#cc3333]'}
                            data-testid="search-path-message"
                        >{pathMessage.text}</span>
                    )}
                </div>
            </section>
        </div>
    );
}
