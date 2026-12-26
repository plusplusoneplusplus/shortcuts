/** Compact skill row used by the global installed-skills surface. */

import type { SkillInfo } from './SkillDetailPanel';
import { SkillDetailPanel } from './SkillDetailPanel';
import { SkillVersionBadge } from './SkillMetadata';
import { tr } from '../../i18n';

export interface SkillListItemProps {
    skill: SkillInfo;
    isExpanded: boolean;
    isEnabled: boolean;
    detail: SkillInfo | null;
    detailLoading: boolean;
    deleteConfirm: boolean;
    onExpand: () => void;
    onToggle: (enabled: boolean) => void;
    onDelete: () => void;
    onSetDeleteConfirm: (confirming: boolean) => void;
    toggleDisabled?: boolean;
    testIdPrefix?: string;
    /** Repo name badge shown for skills from a linked repo (e.g. "shared-tooling"). */
    sourceRepoName?: string;
    /** When true the delete button is hidden (linked-repo skills cannot be deleted here). */
    hideDelete?: boolean;
}

export function SkillListItem({
    skill,
    isExpanded,
    isEnabled,
    detail,
    detailLoading,
    deleteConfirm,
    onExpand,
    onToggle,
    onDelete,
    onSetDeleteConfirm,
    toggleDisabled = false,
    testIdPrefix = 'skill',
    sourceRepoName,
    hideDelete = false,
}: SkillListItemProps) {
    const detailForPanel = detail?.name === skill.name ? detail : skill;

    return (
        <li
            id={testIdPrefix === 'skills-installed' ? `global-skill-${encodeURIComponent(skill.name)}` : undefined}
            tabIndex={testIdPrefix === 'skills-installed' ? -1 : undefined}
            className={`skill-item flex flex-col rounded border border-line dark:border-line-dark hover:border-accent/40 group${!isEnabled ? ' opacity-60' : ''}`}
            data-testid={`${testIdPrefix}-item-${skill.name}`}
        >
            <div
                className="flex items-start justify-between gap-3 p-3 cursor-pointer"
                onClick={onExpand}
                data-testid={`${testIdPrefix}-expand-${skill.name}`}
            >
                <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-ink dark:text-ink-dark flex items-center gap-2 flex-wrap">
                        🧩 {skill.name}
                        <SkillVersionBadge version={skill.version} />
                        {sourceRepoName && (
                            <span
                                className="text-[10px] bg-panel dark:bg-[#333] text-ink-faint px-1.5 py-0.5 rounded-full"
                                data-testid={`${testIdPrefix}-source-badge-${skill.name}`}
                                title={tr('shared.fromLinkedRepoSourceRepoName', { sourceRepoName })}
                            >
                                {sourceRepoName}
                            </span>
                        )}
                        <span className="text-[10px] text-ink-faint">{isExpanded ? '▾' : '▸'}</span>
                    </div>
                    {skill.description && (
                        <div className="text-xs text-ink-soft dark:text-ink-dark-faint mt-0.5 truncate">{skill.description}</div>
                    )}
                    {skill.readError && (
                        <div className="text-xs text-red-600 dark:text-red-400 mt-1" role="status">
                            {tr('shared.unavailableFilesCantBeReadReadError', { readError: skill.readError })}{skill.folderPath && ` — ${skill.folderPath}`}
                        </div>
                    )}
                </div>
                <div className="flex-shrink-0 flex items-center gap-2" onClick={e => e.stopPropagation()}>
                    <label className="relative inline-flex items-center cursor-pointer" title={isEnabled ? tr('common.enabled') : tr('common.disabled')}>
                        <input
                            type="checkbox"
                            className="sr-only peer"
                            checked={isEnabled}
                            disabled={toggleDisabled}
                            aria-label={skill.name}
                            onChange={(e) => onToggle(e.target.checked)}
                            data-testid={`${testIdPrefix}-toggle-${skill.name}`}
                        />
                        <div className="w-9 h-5 bg-gray-300 dark:bg-gray-600 peer-focus:ring-2 peer-focus:ring-accent rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-accent" />
                    </label>
                    {!hideDelete && (deleteConfirm ? (
                        <span className="flex items-center gap-1 text-xs">
                            <span className="text-ink-soft dark:text-ink-dark-faint">{tr('shared.delete')}</span>
                            <button
                                className="text-red-600 dark:text-red-400 hover:underline"
                                onClick={() => onDelete()}
                                data-testid={`${testIdPrefix}-delete-confirm-${skill.name}`}
                            >{tr('common.yes')}</button>
                            <button
                                className="text-ink-soft dark:text-ink-dark-faint hover:underline"
                                onClick={() => onSetDeleteConfirm(false)}
                            >{tr('common.no')}</button>
                        </span>
                    ) : (
                        <button
                            className="opacity-0 group-hover:opacity-100 text-ink-soft dark:text-ink-dark-faint hover:text-red-600 dark:hover:text-red-400 transition-opacity text-base leading-none"
                            title={tr('shared.deleteName', { name: skill.name })}
                            onClick={() => onSetDeleteConfirm(true)}
                            data-testid={`${testIdPrefix}-delete-btn-${skill.name}`}
                        >
                            🗑
                        </button>
                    ))}
                </div>
            </div>
            {isExpanded && (
                <SkillDetailPanel detail={detailForPanel} loading={detailLoading} />
            )}
        </li>
    );
}
