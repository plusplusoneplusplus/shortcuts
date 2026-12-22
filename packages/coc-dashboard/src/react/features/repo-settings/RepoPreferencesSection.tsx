/** RepoPreferencesSection — Editable per-repo preferences form with auto-save. */

import React, { useState, useEffect, useCallback } from 'react';
import { usePreferences, type SkillMode, type ModelMode } from '../../hooks/preferences/usePreferences';
import { useModels, type ModelInfo } from '../../hooks/useModels';
import { useFilesViewMode } from '../git/hooks/useFilesViewMode';
import { useGlobalToast } from '../../contexts/ToastContext';
import { useRepos } from '../../contexts/ReposContext';
import { SkillPicker, type SkillOption } from '../../queue/SkillPicker';
import { useWorkspaceSettingsClient, useWorkspaceSettingsRepos } from './workspaceSettingsClient';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { getRepoPreferences, patchRepoPreferences } from '../../api/repoPreferences';
import { listSkills } from '../skills/skillExtensions';
import { tr } from '../../../i18n';

interface RepoPreferencesSectionProps {
    workspaceId: string;
}

const labelClass = 'text-xs w-28 shrink-0 text-[#616161] dark:text-[#999]';
const selectClass = 'flex-1 px-2 py-0.5 text-sm rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] w-full';
const sectionHeadClass = 'text-xs font-semibold text-[#616161] dark:text-[#999] uppercase tracking-wide mb-2';
const dividerClass = 'border-t border-[#e0e0e0] dark:border-[#3c3c3c] my-3';

const MODE_LABELS: Record<string, string> = {
    task: tr('repoSettings.task'),
    ask: 'Ask',
    note: tr('repoSettings.note'),
    schedule: tr('repoSettings.schedule'),
    followUp: 'Follow-up',
    memory: tr('repoSettings.memory'),
};

export function RepoPreferencesSection({ workspaceId }: RepoPreferencesSectionProps) {
    const { addToast } = useGlobalToast();
    const client = useWorkspaceSettingsClient(workspaceId);
    const owner = useWorkspaceOwner(workspaceId);
    const prefs = usePreferences(workspaceId);
    const { models: availableModels, loading: modelsLoading } = useModels(undefined, owner?.baseUrl);
    const { mode: filesViewMode, setMode: setFilesViewMode } = useFilesViewMode(workspaceId);
    const { repos } = useRepos();
    const ownerRepos = useWorkspaceSettingsRepos(workspaceId, repos) ?? repos;

    const [availableSkills, setAvailableSkills] = useState<SkillOption[]>([]);
    const [skillsLoading, setSkillsLoading] = useState(true);

    const [linkedRepoIds, setLinkedRepoIds] = useState<string[]>([]);
    const [linkedRepoLoading, setLinkedRepoLoading] = useState(true);
    const [showAddRepo, setShowAddRepo] = useState(false);

    const fetchAvailableSkills = useCallback(async () => {
        setSkillsLoading(true);
        try {
            setAvailableSkills(await listSkills(client, workspaceId));
        } catch {
            setAvailableSkills([]);
        } finally {
            setSkillsLoading(false);
        }
    }, [workspaceId, client]);

    useEffect(() => {
        fetchAvailableSkills();
    }, [fetchAvailableSkills]);

    // Default model preferences
    const [defaultModel, setDefaultModelState] = useState('');
    const [defaultModels, setDefaultModelsState] = useState<Record<string, string>>({});
    const [showPerModeDefaults, setShowPerModeDefaults] = useState(false);

    // Fetch linked repo IDs from preferences
    useEffect(() => {
        setLinkedRepoLoading(true);
        getRepoPreferences(client, workspaceId)
            .then(data => {
                setLinkedRepoIds(data?.linkedRepoIds ?? []);
                setDefaultModelState(typeof data?.defaultModel === 'string' ? data.defaultModel : '');
                const dm = data?.defaultModels;
                if (dm && typeof dm === 'object') {
                    const cleaned: Record<string, string> = {};
                    for (const [k, v] of Object.entries(dm)) {
                        if (typeof v === 'string' && v) cleaned[k] = v;
                    }
                    setDefaultModelsState(cleaned);
                }
            })
            .catch(() => setLinkedRepoIds([]))
            .finally(() => setLinkedRepoLoading(false));
    }, [workspaceId, client]);

    // Enabled models for dropdowns
    const enabledModels = availableModels.filter(m => m.enabled);

    // Model change handlers
    const handleModelChange = useCallback((mode: ModelMode, value: string) => {
        prefs.setModel(mode, value === 'default' ? '' : value);
    }, [prefs]);

    // Depth/effort change handlers
    const handleDepthChange = useCallback((value: string) => {
        prefs.setDepth(value === 'default' ? '' : value);
    }, [prefs]);

    const handleEffortChange = useCallback((value: string) => {
        prefs.setEffort(value === 'default' ? '' : value);
    }, [prefs]);

    // Skill toggle handler — toggles a skill in/out for the given mode
    const handleSkillToggle = useCallback((mode: SkillMode, name: string) => {
        const current = prefs.skills[mode];
        const next = current.includes(name)
            ? current.filter(s => s !== name)
            : [...current, name];
        prefs.setSkill(mode, next);
    }, [prefs]);

    // Linked repos handlers
    const handleRemoveLinkedRepo = useCallback(async (repoId: string) => {
        const nextIds = linkedRepoIds.filter(id => id !== repoId);
        const prevIds = linkedRepoIds;
        setLinkedRepoIds(nextIds);
        try {
            await patchRepoPreferences(client, workspaceId, { linkedRepoIds: nextIds });
        } catch (e: any) {
            setLinkedRepoIds(prevIds);
            addToast(e?.message ?? tr('repoSettings.failedToSaveLinkedRepos'), 'error');
        }
    }, [workspaceId, linkedRepoIds, addToast, client]);

    const handleAddLinkedRepo = useCallback(async (repoId: string) => {
        const nextIds = [...linkedRepoIds, repoId];
        const prevIds = linkedRepoIds;
        setLinkedRepoIds(nextIds);
        setShowAddRepo(false);
        try {
            await patchRepoPreferences(client, workspaceId, { linkedRepoIds: nextIds });
        } catch (e: any) {
            setLinkedRepoIds(prevIds);
            addToast(e?.message ?? tr('repoSettings.failedToSaveLinkedRepos'), 'error');
        }
    }, [workspaceId, linkedRepoIds, addToast, client]);

    // Default model handlers
    const handleDefaultModelChange = useCallback((value: string) => {
        const v = value === 'default' ? '' : value;
        setDefaultModelState(v);
        patchRepoPreferences(client, workspaceId, { defaultModel: v }).catch(() => {});
    }, [workspaceId, client]);

    const handleDefaultModelModeChange = useCallback((mode: string, value: string) => {
        const v = value === 'repo-default' ? '' : value;
        setDefaultModelsState(prev => {
            const next = { ...prev };
            if (v) {
                next[mode] = v;
            } else {
                delete next[mode];
            }
            return next;
        });
        patchRepoPreferences(client, workspaceId, { defaultModels: { [mode]: v } }).catch(() => {});
    }, [workspaceId, client]);

    // Available repos for linked repo picker (exclude self and already-linked)
    const linkableRepos = ownerRepos
        .map(r => r.workspace)
        .filter(w => w.id !== workspaceId && !linkedRepoIds.includes(w.id));

    // Loading state
    if (!prefs.loaded || modelsLoading) {
        return (
            <div id="repo-preferences-section" data-testid="repo-preferences-section">
                <div className="text-xs text-[#848484]" data-testid="repo-preferences-loading">{tr('common.loading')}</div>
            </div>
        );
    }

    return (
        <div id="repo-preferences-section" data-testid="repo-preferences-section">
            {/* ── Default Model ── */}
            <div className={sectionHeadClass} data-testid="section-default-model">{tr('repoSettings.defaultModel')}</div>
            <div className="flex flex-col gap-2 mb-1">
                <div className="flex flex-col gap-0.5">
                    <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                        <label className={labelClass}>{tr('repoSettings.repoDefault')}</label>
                        <select
                            className={selectClass}
                            value={defaultModel || 'default'}
                            onChange={e => handleDefaultModelChange(e.target.value)}
                            data-testid="pref-default-model"
                        >
                            <option value="default">{tr('repoSettings.cliDefault')}</option>
                            {enabledModels.map(m => (
                                <option key={m.id} value={m.id}>{m.name ?? m.id}</option>
                            ))}
                        </select>
                    </div>
                    <p className="text-[11px] text-[#848484] ml-28 pl-2">
                        {tr('repoSettings.fallbackModelWhenNoExplicitModel')}
                    </p>
                </div>
                <button
                    className="text-xs text-[#5b4bdb] hover:underline text-left ml-28 pl-2"
                    onClick={() => setShowPerModeDefaults(prev => !prev)}
                    data-testid="toggle-per-mode-defaults"
                >
                    {showPerModeDefaults ? tr('repoSettings.perModeOverrides') : tr('repoSettings.perModeOverrides2')}
                </button>
                {showPerModeDefaults && (
                    <div className="flex flex-col gap-2 ml-4">
                        {(['task', 'ask', 'note', 'schedule', 'followUp', 'memory'] as const).map(mode => (
                            <div key={mode} className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                                <label className={labelClass}>{MODE_LABELS[mode]}</label>
                                <select
                                    className={selectClass}
                                    value={defaultModels[mode] || 'repo-default'}
                                    onChange={e => handleDefaultModelModeChange(mode, e.target.value)}
                                    data-testid={`pref-default-model-${mode}`}
                                >
                                    <option value="repo-default">{tr('repoSettings.useRepoDefault')}</option>
                                    {enabledModels.map(m => (
                                        <option key={m.id} value={m.id}>{m.name ?? m.id}</option>
                                    ))}
                                </select>
                            </div>
                        ))}
                        <p className="text-[11px] text-[#848484] ml-28 pl-2">
                            {tr('repoSettings.precedenceExplicitSelectionPerModeDefault')}
                        </p>
                    </div>
                )}
            </div>

            <div className={dividerClass} />

            {/* ── Models ── */}
            <div className={sectionHeadClass} data-testid="section-models">{tr('repoSettings.lastUsedModels')}</div>
            <div className="flex flex-col gap-2 mb-1">
                <ModelRow label={tr('repoSettings.taskModel')} mode="task" value={prefs.models.task} models={enabledModels} onChange={handleModelChange} />
                <ModelRow label={tr('repoSettings.askModel')} mode="ask" value={prefs.models.ask} models={enabledModels} onChange={handleModelChange} />
                <ModelRow label={tr('repoSettings.noteModel')} mode="note" value={prefs.models.note} models={enabledModels} onChange={handleModelChange} helperText={tr('repoSettings.modelUsedWhenCreatingOrChatting')} />
            </div>

            <div className={dividerClass} />

            {/* ── Execution ── */}
            <div className={sectionHeadClass} data-testid="section-execution">{tr('repoSettings.execution')}</div>
            <div className="flex flex-col gap-2 mb-1">
                <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                    <label className={labelClass}>{tr('repoSettings.depth')}</label>
                    <select
                        className={selectClass}
                        value={prefs.depth || 'default'}
                        onChange={e => handleDepthChange(e.target.value)}
                        data-testid="pref-depth"
                    >
                        <option value="default">{tr('repoSettings.default')}</option>
                        <option value="normal">{tr('repoSettings.normal')}</option>
                        <option value="deep">{tr('repoSettings.deep')}</option>
                    </select>
                </div>
                <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                    <label className={labelClass}>{tr('repoSettings.effort')}</label>
                    <select
                        className={selectClass}
                        value={prefs.effort || 'default'}
                        onChange={e => handleEffortChange(e.target.value)}
                        data-testid="pref-effort"
                    >
                        <option value="default">{tr('repoSettings.default')}</option>
                        <option value="low">{tr('repoSettings.low')}</option>
                        <option value="medium">{tr('repoSettings.medium')}</option>
                        <option value="high">{tr('repoSettings.high')}</option>
                    </select>
                </div>
                <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                    <label className={labelClass}>{tr('repoSettings.fileListView')}</label>
                    <select
                        className={selectClass}
                        value={filesViewMode}
                        onChange={e => setFilesViewMode(e.target.value as 'flat' | 'tree')}
                        data-testid="pref-files-view-mode"
                    >
                        <option value="tree">{tr('repoSettings.tree')}</option>
                        <option value="flat">{tr('repoSettings.flat')}</option>
                    </select>
                </div>
                <RalphMaxIterationsRow
                    value={prefs.maxRalphIterations}
                    onChange={prefs.setMaxRalphIterations}
                />
            </div>

            <div className={dividerClass} />

            {/* ── Skills ── */}
            <div className={sectionHeadClass} data-testid="section-skills">{tr('repoSettings.skills')}</div>
            {skillsLoading ? (
                <div className="text-xs text-[#848484]">{tr('repoSettings.loadingSkills')}</div>
            ) : (
                <div className="flex flex-col gap-3 mb-1">
                    <div className="flex flex-col md:flex-row items-start gap-1 md:gap-2">
                        <label className={`${labelClass} mt-0.5`}>{tr('repoSettings.taskSkill')}</label>
                        <div className="flex-1 min-w-0" data-testid="pref-skill-task">
                            <SkillPicker
                                label=""
                                skills={availableSkills}
                                selectedSkills={prefs.skills.task}
                                onSkillChange={(name) => handleSkillToggle('task', name)}
                            />
                        </div>
                    </div>
                    <div className="flex flex-col md:flex-row items-start gap-1 md:gap-2">
                        <label className={`${labelClass} mt-0.5`}>{tr('repoSettings.askSkill')}</label>
                        <div className="flex-1 min-w-0" data-testid="pref-skill-ask">
                            <SkillPicker
                                label=""
                                skills={availableSkills}
                                selectedSkills={prefs.skills.ask}
                                onSkillChange={(name) => handleSkillToggle('ask', name)}
                            />
                        </div>
                    </div>
                </div>
            )}

            <div className={dividerClass} />

            {/* ── Advanced ── */}
            <div className={sectionHeadClass} data-testid="section-advanced">{tr('repoSettings.advanced')}</div>
            <div className="flex flex-col gap-2 mb-1">
                <div className="flex flex-col md:flex-row items-start gap-1 md:gap-2">
                    <label className={`${labelClass} mt-0.5`}>{tr('repoSettings.linkedRepos')}</label>
                    <div className="flex-1 min-w-0">
                        {linkedRepoLoading ? (
                            <div className="text-xs text-[#848484]">{tr('common.loading')}</div>
                        ) : (
                            <div className="flex flex-wrap items-center gap-1.5" data-testid="linked-repos-chips">
                                {linkedRepoIds.map(id => {
                                    const repoName = repos.find(r => r.workspace.id === id)?.workspace.name ?? id;
                                    return (
                                        <span
                                            key={id}
                                            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-full border border-[#e0e0e0] dark:border-[#555] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc]"
                                            data-testid={`linked-repo-${id}`}
                                        >
                                            {repoName}
                                            <button
                                                type="button"
                                                className="ml-0.5 text-[#848484] hover:text-red-500 transition-colors"
                                                onClick={() => handleRemoveLinkedRepo(id)}
                                                title={tr('repoSettings.removeRepoName', { repoName })}
                                                data-testid={`remove-linked-repo-${id}`}
                                            >
                                                ✕
                                            </button>
                                        </span>
                                    );
                                })}
                                {linkedRepoIds.length === 0 && !showAddRepo && (
                                    <span className="text-xs text-[#848484]">{tr('common.none')}</span>
                                )}
                                {showAddRepo ? (
                                    <LinkedRepoDropdown
                                        repos={linkableRepos}
                                        onSelect={handleAddLinkedRepo}
                                        onCancel={() => setShowAddRepo(false)}
                                    />
                                ) : (
                                    linkableRepos.length > 0 && (
                                        <button
                                            type="button"
                                            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-full border border-[#e0e0e0] dark:border-[#555] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] hover:border-[#5b4bdb] transition-colors"
                                            onClick={() => setShowAddRepo(true)}
                                            data-testid="add-linked-repo"
                                        >
                                            {tr('repoSettings.add')}
                                        </button>
                                    )
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* Footer note */}
            <div className="mt-4 text-[11px] text-[#848484]" data-testid="auto-save-note">
                {tr('repoSettings.changesAreSavedAutomatically')}
            </div>
        </div>
    );
}

// ── Sub-components ──────────────────────────────────────────────────────────

const RALPH_MAX_ITERATIONS_DEFAULT = 20;
const RALPH_MAX_ITERATIONS_MIN = 1;
const RALPH_MAX_ITERATIONS_MAX = 200;

function RalphMaxIterationsRow({ value, onChange }: {
    value: number | undefined;
    onChange: (n: number | undefined) => void;
}) {
    const [text, setText] = useState<string>(value !== undefined ? String(value) : '');
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        setText(value !== undefined ? String(value) : '');
        setError(null);
    }, [value]);

    const commit = useCallback((raw: string) => {
        const trimmed = raw.trim();
        if (trimmed === '') {
            setError(null);
            // Empty clears back to server default; we don't currently support
            // patch-clear via the server, so leave the saved value as-is.
            return;
        }
        const n = Number(trimmed);
        if (!Number.isInteger(n) || n < RALPH_MAX_ITERATIONS_MIN || n > RALPH_MAX_ITERATIONS_MAX) {
            setError(tr('repoSettings.enterAnIntegerBetweenRalphMax', { RALPH_MAX_ITERATIONS_MIN, RALPH_MAX_ITERATIONS_MAX }));
            return;
        }
        setError(null);
        if (n !== value) onChange(n);
    }, [value, onChange]);

    return (
        <div className="flex flex-col gap-0.5" data-testid="pref-max-ralph-iterations-row">
            <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                <label className={labelClass}>{tr('repoSettings.ralphMaxIterations')}</label>
                <input
                    type="number"
                    min={RALPH_MAX_ITERATIONS_MIN}
                    max={RALPH_MAX_ITERATIONS_MAX}
                    step={1}
                    placeholder={String(RALPH_MAX_ITERATIONS_DEFAULT)}
                    className={selectClass}
                    value={text}
                    onChange={e => setText(e.target.value)}
                    onBlur={e => commit(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            commit((e.target as HTMLInputElement).value);
                        }
                    }}
                    data-testid="pref-max-ralph-iterations"
                />
            </div>
            {error ? (
                <p
                    className="text-[11px] text-red-600 dark:text-red-400 ml-28 pl-2"
                    data-testid="pref-max-ralph-iterations-error"
                >
                    {error}
                </p>
            ) : (
                <p className="text-[11px] text-[#848484] ml-28 pl-2">
                    {tr('repoSettings.howManyIterationsARalphLoop')}
                </p>
            )}
        </div>
    );
}

function ModelRow({ label, mode, value, models, onChange, helperText }: {
    label: string;
    mode: ModelMode;
    value: string;
    models: ModelInfo[];
    onChange: (mode: ModelMode, value: string) => void;
    helperText?: string;
}) {
    return (
        <div className="flex flex-col gap-0.5">
            <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                <label className={labelClass}>{label}</label>
                <select
                    className={selectClass}
                    value={value || 'default'}
                    onChange={e => onChange(mode, e.target.value)}
                    data-testid={`pref-model-${mode}`}
                >
                    <option value="default">{tr('repoSettings.default')}</option>
                    {models.map(m => (
                        <option key={m.id} value={m.id}>{m.name ?? m.id}</option>
                    ))}
                </select>
            </div>
            {helperText && (
                <p className="text-[11px] text-[#848484] ml-28 pl-2">{helperText}</p>
            )}
        </div>
    );
}

function LinkedRepoDropdown({ repos, onSelect, onCancel }: {
    repos: { id: string; name?: string }[];
    onSelect: (id: string) => void;
    onCancel: () => void;
}) {
    return (
        <select
            className="px-2 py-1 text-xs rounded border border-[#5b4bdb] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none"
            autoFocus
            defaultValue=""
            onChange={e => {
                if (e.target.value) onSelect(e.target.value);
            }}
            onBlur={onCancel}
            data-testid="linked-repo-select"
        >
            <option value="" disabled>{tr('repoSettings.selectRepo')}</option>
            {repos.map(r => (
                <option key={r.id} value={r.id}>{r.name ?? r.id}</option>
            ))}
        </select>
    );
}
