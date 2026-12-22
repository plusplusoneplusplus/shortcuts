/**
 * SkillsConfigPanel — global skill configuration.
 *
 * Sections (top → bottom):
 *   1. Global Skills Directory — read-only managed install location (`~/.coc/skills`).
 *   2. Global Extra Skill Folders — configurable read-only skill sources (all workspaces).
 *   3. Detected Skill Folders — auto-detected OneDrive/CloudStorage folders + toggle.
 *   4. Effective Search Order — read-only diagnostic of what the agent will use.
 *   5. Globally Disabled Skills — skills disabled across all workspaces.
 *
 * The effective search order is fetched global-only (no active workspace on this global tab); repo-local and per-repo
 * extra folders are configured in each repo's own settings and are intentionally NOT claimed to apply globally here.
 */

import { useState, useEffect, useCallback } from 'react';
import type { EffectiveSkillPath, EffectiveSkillPathSource, EffectiveSkillPathStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { useAdminServer } from '../../admin/adminTarget';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getGlobalSkillSettings, listSkillPaths, setGlobalSkillSettings } from './skillExtensions';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

const SOURCE_BADGES: Record<EffectiveSkillPathSource, { label: string; className: string }> = {
    'managed-global': { label: tr('skills.managed'), className: 'bg-[#5b4bdb]/15 text-[#5b4bdb]' },
    'configured': { label: tr('skills.configured'), className: 'bg-[#8b5cf6]/15 text-[#8b5cf6]' },
    'auto-detected': { label: tr('skills.autoDetected'), className: 'bg-[#0ca678]/15 text-[#0ca678]' },
    'repo': { label: tr('skills.repo'), className: 'bg-[#d9822b]/15 text-[#d9822b]' },
    'repo-group-member': { label: tr('skills.projectMember'), className: 'bg-[#d9822b]/15 text-[#d9822b]' },
    'repo-extra': { label: tr('skills.repo'), className: 'bg-[#d9822b]/15 text-[#d9822b]' },
    'bundled': { label: tr('skills.bundled'), className: 'bg-[#6b7280]/15 text-[#6b7280]' },
};

const STATUS_BADGES: Record<EffectiveSkillPathStatus, { label: string; className: string }> = {
    'available': { label: tr('skills.available'), className: 'bg-[#2ea043]/15 text-[#2ea043]' },
    'no-skills': { label: tr('skills.noSkills'), className: 'bg-[#6b7280]/15 text-[#6b7280]' },
    'missing': { label: tr('skills.missing'), className: 'bg-[#f14c4c]/15 text-[#f14c4c]' },
    'skipped': { label: tr('skills.skipped'), className: 'bg-[#d4a72c]/15 text-[#d4a72c]' },
};

function SourceBadge({ source }: { source: EffectiveSkillPathSource }) {
    const badge = SOURCE_BADGES[source];
    return (
        <span className={`px-1.5 py-0.5 text-[10px] rounded font-medium whitespace-nowrap ${badge.className}`}>
            {badge.label}
        </span>
    );
}

function StatusBadge({ status }: { status: EffectiveSkillPathStatus }) {
    const badge = STATUS_BADGES[status];
    return (
        <span className={`px-1.5 py-0.5 text-[10px] rounded font-medium whitespace-nowrap ${badge.className}`}>
            {badge.label}
        </span>
    );
}

export function SkillsConfigPanel() {
    const adminServer = useAdminServer();
    const [disabledSkills, setDisabledSkills] = useState<string[]>([]);
    const [globalDir, setGlobalDir] = useState<string>('');
    const [globalExtraFolders, setGlobalExtraFolders] = useState<string[]>([]);
    const [autoDetect, setAutoDetect] = useState<boolean>(true);
    const [effectivePaths, setEffectivePaths] = useState<EffectiveSkillPath[]>([]);
    const [loading, setLoading] = useState(true);
    const [configAvailable, setConfigAvailable] = useState(false);
    const [newDisabledSkill, setNewDisabledSkill] = useState('');
    const [newExtraFolder, setNewExtraFolder] = useState('');
    const [error, setError] = useState<string | null>(null);

    const loadEffectivePaths = useCallback(() => {
        // Global-only view: no repo id, so the server lists global-scoped paths.
        return listSkillPaths(adminServer.client)
            .then(setEffectivePaths)
            .catch(err => setError(getSpaCocClientErrorMessage(err, tr('skills.couldNotLoadSkillPaths'))));
    }, [adminServer]);

    const loadConfig = useCallback(() => {
        setLoading(true);
        setError(null);
        Promise.all([
            getGlobalSkillSettings(adminServer.client)
                .then(data => {
                    setDisabledSkills(Array.isArray(data.globalDisabledSkills) ? data.globalDisabledSkills : []);
                    setGlobalDir(data.globalSkillsDir ?? '');
                    setGlobalExtraFolders(Array.isArray(data.globalExtraFolders) ? data.globalExtraFolders : []);
                    setAutoDetect(data.autoDetectDefaultFolders !== false);
                    setConfigAvailable(true);
                })
                .catch(err => {
                    setConfigAvailable(false);
                    setError(getSpaCocClientErrorMessage(err, tr('skills.couldNotLoadSkillSettings')));
                }),
            loadEffectivePaths(),
        ]).finally(() => setLoading(false));
    }, [adminServer, loadEffectivePaths]);

    useEffect(() => { loadConfig(); }, [loadConfig]);

    // ── Globally disabled skills ───────────────────────────────────────────
    const updateDisabledSkills = useCallback((updated: string[]) => {
        setError(null);
        setDisabledSkills(updated);
        setGlobalSkillSettings(adminServer.client, { globalDisabledSkills: updated })
            .catch(err => { loadConfig(); setError(getSpaCocClientErrorMessage(err, tr('skills.couldNotSaveSkillSettings'))); });
    }, [adminServer, loadConfig]);

    const handleAddDisabled = useCallback(() => {
        const name = newDisabledSkill.trim();
        if (!name || disabledSkills.includes(name)) return;
        updateDisabledSkills([...disabledSkills, name]);
        setNewDisabledSkill('');
    }, [newDisabledSkill, disabledSkills, updateDisabledSkills]);

    const handleRemoveDisabled = useCallback((name: string) => {
        updateDisabledSkills(disabledSkills.filter(s => s !== name));
    }, [disabledSkills, updateDisabledSkills]);

    // ── Global extra skill folders ─────────────────────────────────────────
    const persistExtraFolders = useCallback((updated: string[]) => {
        setError(null);
        setGlobalExtraFolders(updated);
        setGlobalSkillSettings(adminServer.client, { globalExtraFolders: updated })
            .then(() => loadEffectivePaths())
            .catch(err => { loadConfig(); setError(getSpaCocClientErrorMessage(err, tr('skills.couldNotSaveSkillFolders'))); });
    }, [adminServer, loadConfig, loadEffectivePaths]);

    const handleAddExtraFolder = useCallback(() => {
        const folder = newExtraFolder.trim();
        if (!folder || globalExtraFolders.includes(folder)) return;
        persistExtraFolders([...globalExtraFolders, folder]);
        setNewExtraFolder('');
    }, [newExtraFolder, globalExtraFolders, persistExtraFolders]);

    const handleRemoveExtraFolder = useCallback((folder: string) => {
        persistExtraFolders(globalExtraFolders.filter(f => f !== folder));
    }, [globalExtraFolders, persistExtraFolders]);

    // ── Auto-detect toggle ─────────────────────────────────────────────────
    const handleToggleAutoDetect = useCallback(() => {
        const next = !autoDetect;
        setError(null);
        setAutoDetect(next);
        setGlobalSkillSettings(adminServer.client, { autoDetectDefaultFolders: next })
            .then(() => loadEffectivePaths())
            .catch(err => { loadConfig(); setError(getSpaCocClientErrorMessage(err, tr('skills.couldNotSaveAutoDetection'))); });
    }, [adminServer, autoDetect, loadConfig, loadEffectivePaths]);

    if (loading) {
        return <div className="p-4 text-sm text-[#848484]">{tr('skills.loadingConfig')}</div>;
    }
    if (!configAvailable) {
        return <div className="p-4 text-sm" role="alert">
            {error}
            <button type="button" onClick={loadConfig} className="ml-2 underline">{tr('common.retry')}</button>
        </div>;
    }

    const detected = effectivePaths.filter(p => p.source === 'auto-detected');
    const detectedVisible = detected.filter(p => p.status !== 'skipped');
    const detectedSkipped = detected.filter(p => p.status === 'skipped');

    return (
        <div className="p-4 flex flex-col gap-5 max-w-2xl" data-testid="skills-config-panel">
            {error && <div role="alert" className="text-sm text-red-600">{error}</div>}
            {/* 1. Global skills directory (managed) */}
            <div>
                <label className="block text-xs font-medium text-[#616161] dark:text-[#999] mb-1">
                    {tr('skills.globalSkillsDirectory')}
                </label>
                <div className="text-sm font-mono text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#333] px-3 py-2 rounded border border-[#e0e0e0] dark:border-[#3c3c3c]">
                    {globalDir || '~/.coc/skills/'}
                </div>
                <div className="text-xs text-[#848484] mt-1">
                    {tr('skills.coCManagedInstallLocationSkillsInstalled')}
                </div>
            </div>

            {/* 2. Global extra skill folders (configured, read-only sources) */}
            <div data-testid="skills-global-extra-folders">
                <label className="block text-xs font-medium text-[#616161] dark:text-[#999] mb-1">
                    {tr('skills.globalExtraSkillFolders')}
                </label>
                <div className="text-xs text-[#848484] mb-2"><Tr k="skills.readOnlySkillSourceFoldersApplied" tags={{ code: <code /> }} /></div>
                <div className="flex flex-wrap gap-1.5 mb-2">
                    {globalExtraFolders.map(folder => (
                        <span
                            key={folder}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-full bg-[#5b4bdb]/10 text-[#5b4bdb] border border-[#5b4bdb]/30 font-mono"
                        >
                            {folder}
                            <button
                                onClick={() => handleRemoveExtraFolder(folder)}
                                className="hover:text-[#4a3bcc] ml-0.5"
                                title={tr('skills.removeFolder')}
                            >
                                ✕
                            </button>
                        </span>
                    ))}
                    {globalExtraFolders.length === 0 && (
                        <span className="text-xs text-[#848484]">{tr('skills.noGlobalExtraFoldersConfigured')}</span>
                    )}
                </div>
                <div className="flex items-center gap-2">
                    <input
                        type="text"
                        value={newExtraFolder}
                        onChange={(e) => setNewExtraFolder(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleAddExtraFolder()}
                        placeholder={tr('skills.extraSkillFolderPath')}
                        className="flex-1 text-sm px-2 py-1.5 border border-[#e0e0e0] dark:border-[#3c3c3c] rounded bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] font-mono"
                    />
                    <button
                        className="text-xs px-3 py-1.5 bg-[#5b4bdb] text-white rounded disabled:opacity-50"
                        disabled={!newExtraFolder.trim()}
                        onClick={handleAddExtraFolder}
                    >
                        {tr('common.add')}
                    </button>
                </div>
            </div>

            {/* 3. Detected skill folders (auto-detected OneDrive/CloudStorage) */}
            <div data-testid="skills-detected-folders">
                <label className="block text-xs font-medium text-[#616161] dark:text-[#999] mb-1">
                    {tr('skills.detectedSkillFolders')}
                </label>
                <label className="flex items-center gap-2 text-xs text-[#616161] dark:text-[#cccccc] mb-2 cursor-pointer">
                    <input
                        type="checkbox"
                        checked={autoDetect}
                        onChange={handleToggleAutoDetect}
                        aria-label={tr('skills.autoDetectDefaultSkillFolders')}
                    />
                    {tr('skills.autoDetectDefaultSkillFoldersOneDrive')}
                </label>
                {!autoDetect ? (
                    <div className="text-xs text-[#848484]">{tr('skills.autoDetectionIsDisabled')}</div>
                ) : detectedVisible.length === 0 && detectedSkipped.length === 0 ? (
                    <div className="text-xs text-[#848484]">{tr('skills.noOneDriveSkillFoldersDetected')}</div>
                ) : (
                    <div className="flex flex-col gap-1.5">
                        {detectedVisible.map((p, i) => (
                            <div
                                key={`${p.path}-${i}`}
                                className="flex items-center gap-2 text-xs bg-[#f3f3f3] dark:bg-[#2a2a2a] px-2 py-1.5 rounded border border-[#e0e0e0] dark:border-[#3c3c3c]"
                            >
                                <StatusBadge status={p.status} />
                                <code className="flex-1 break-all text-[#1e1e1e] dark:text-[#cccccc]">{p.path}</code>
                                {p.source === 'repo-group-member' && (p.sourceRepoName || p.sourceRepoId) && (
                                    <span className="text-[#848484] whitespace-nowrap" title={p.sourceRepoId}>
                                        {tr('skills.fromSourceRepoName', { sourceRepoName: p.sourceRepoName || p.sourceRepoId })}
                                    </span>
                                )}
                                {typeof p.skillCount === 'number' && (
                                    <span className="text-[#848484] whitespace-nowrap">
                                        {tr('skills.countSkills', { count: p.skillCount })}
                                    </span>
                                )}
                            </div>
                        ))}
                        {detectedSkipped.length > 0 && (
                            <details className="text-xs text-[#848484]">
                                <summary className="cursor-pointer">
                                    {tr('skills.diagnosticsCountSkipped', { count: detectedSkipped.length })}
                                </summary>
                                <div className="flex flex-col gap-1 mt-1">
                                    {detectedSkipped.map((p, i) => (
                                        <div key={`${p.path}-${i}`} className="flex items-center gap-2">
                                            <StatusBadge status={p.status} />
                                            <code className="flex-1 break-all">{p.path}</code>
                                            {p.note && <span className="italic">{p.note}</span>}
                                        </div>
                                    ))}
                                </div>
                            </details>
                        )}
                    </div>
                )}
            </div>

            {/* 4. Effective search order (read-only diagnostic) */}
            <div data-testid="skills-effective-search-order">
                <label className="block text-xs font-medium text-[#616161] dark:text-[#999] mb-1">
                    {tr('skills.effectiveSearchOrder')}
                </label>
                <div className="text-xs text-[#848484] mb-2">
                    {tr('skills.readOnlyTheOrderTheAgent')}
                </div>
                {effectivePaths.length === 0 ? (
                    <div className="text-xs text-[#848484]">{tr('skills.noEffectiveSkillPaths')}</div>
                ) : (
                    <ol className="flex flex-col gap-1.5">
                        {effectivePaths.map((p, i) => (
                            <li
                                key={`${p.source}-${p.path}-${i}`}
                                data-testid={`effective-path-${i}`}
                                className="flex items-center gap-2 text-xs bg-[#f3f3f3] dark:bg-[#2a2a2a] px-2 py-1.5 rounded border border-[#e0e0e0] dark:border-[#3c3c3c]"
                            >
                                <SourceBadge source={p.source} />
                                <StatusBadge status={p.status} />
                                <code className="flex-1 break-all text-[#1e1e1e] dark:text-[#cccccc]">{p.path}</code>
                                {typeof p.skillCount === 'number' && (
                                    <span className="text-[#848484] whitespace-nowrap">
                                        {tr('skills.countSkills', { count: p.skillCount })}
                                    </span>
                                )}
                            </li>
                        ))}
                    </ol>
                )}
            </div>

            {/* 5. Globally disabled skills */}
            <div>
                <label className="block text-xs font-medium text-[#616161] dark:text-[#999] mb-1">
                    {tr('skills.globallyDisabledSkills')}
                </label>
                <div className="text-xs text-[#848484] mb-2">
                    {tr('skills.skillsListedHereAreDisabledAcross')}
                </div>
                <div className="flex flex-wrap gap-1.5 mb-2">
                    {disabledSkills.map(name => (
                        <span
                            key={name}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-full bg-[#f14c4c]/10 text-[#f14c4c] border border-[#f14c4c]/30"
                        >
                            {name}
                            <button
                                onClick={() => handleRemoveDisabled(name)}
                                className="hover:text-[#d32f2f] ml-0.5"
                                title={tr('skills.reEnable')}
                            >
                                ✕
                            </button>
                        </span>
                    ))}
                    {disabledSkills.length === 0 && (
                        <span className="text-xs text-[#848484]">{tr('skills.noGloballyDisabledSkills')}</span>
                    )}
                </div>
                <div className="flex items-center gap-2">
                    <input
                        type="text"
                        value={newDisabledSkill}
                        onChange={(e) => setNewDisabledSkill(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleAddDisabled()}
                        placeholder={tr('skills.skillNameToDisable')}
                        className="flex-1 text-sm px-2 py-1.5 border border-[#e0e0e0] dark:border-[#3c3c3c] rounded bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc]"
                    />
                    <button
                        className="text-xs px-3 py-1.5 bg-[#f14c4c] text-white rounded disabled:opacity-50"
                        disabled={!newDisabledSkill.trim()}
                        onClick={handleAddDisabled}
                    >
                        {tr('skills.disable')}
                    </button>
                </div>
            </div>
        </div>
    );
}
