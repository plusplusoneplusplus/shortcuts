/** TemplatesTab — displays saved (model, mode, skills) templates. */

import React from 'react';
import type { SkillTemplate } from '../features/templates/hooks/useSkillTemplates';
import type { PostAction } from '@plusplusoneplusplus/coc-shared/coc';
import { TaskDefs } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

interface TemplatesTabProps {
    templates: SkillTemplate[];
    loaded: boolean;
    currentModel: string;
    currentMode: 'ask' | 'task';
    currentSkills: string[];
    currentPostActions: PostAction[];
    selectedTemplateId: string | null;
    onSelect: (template: SkillTemplate) => void;
    onSave: () => void;
    onDelete: (id: string) => void;
}

export function TemplatesTab({
    templates,
    loaded,
    currentModel,
    currentMode,
    currentSkills,
    currentPostActions,
    selectedTemplateId,
    onSelect,
    onSave,
    onDelete,
}: TemplatesTabProps) {
    const canSave = !!currentModel || currentSkills.length > 0 || currentPostActions.length > 0;
    const filteredTemplates = templates.filter(t => t.mode === currentMode);

    if (!loaded) {
        return (
            <div className="flex items-center justify-center py-8 text-ink-faint text-sm">
                <span className="animate-spin mr-2">⟳</span>{' '}{tr('common.loading')}
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-2">
            {/* Header */}
            <div className="flex items-center justify-between">
                <span className="text-xs text-ink-faint">{tr('tasks.savedTemplates')}</span>
                <button
                    type="button"
                    onClick={onSave}
                    disabled={!canSave}
                    className="text-xs px-2 py-1 rounded border border-accent text-accent hover:bg-[#f2f1fd] dark:hover:bg-[#2b2752] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    title={canSave ? tr('tasks.saveCurrentModelModeSkillsAs') : tr('tasks.selectAModelOrSkillFirst')}
                    data-testid="save-template-btn"
                >
                    {tr('tasks.saveCurrent')}
                </button>
            </div>

            {filteredTemplates.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-ink-faint text-sm text-center px-4" data-testid="templates-empty-state">
                    <><Tr k="tasks.noCurrentModeTemplatesYetConfigureModel" vars={{ currentMode }} tags={{ b: <strong className="mx-0.5" />, b2: <strong className="mx-1" /> }} /></>
                </div>
            ) : (
                <div className="flex flex-col gap-2 overflow-y-auto max-h-[360px]">
                    {filteredTemplates.map(t => {
                        const isSelected = t.id === selectedTemplateId;
                        return (
                        <button
                            key={t.id}
                            type="button"
                            onClick={() => onSelect(t)}
                            className={`text-left w-full rounded border transition-colors px-2 py-1 relative group ${
                                isSelected
                                    ? 'border-accent ring-2 ring-accent/30 bg-[#f2f1fd] dark:bg-[#2b2752]'
                                    : 'border-line dark:border-line-dark bg-white dark:bg-raised-dark hover:border-accent hover:bg-[#f2f1fd] dark:hover:bg-[#2b2752]'
                            }`}
                            data-testid={`template-card-${t.id}`}
                        >
                            {/* Selected checkmark */}
                            {isSelected && (
                                <span
                                    className="absolute top-1 right-1 text-accent text-xs leading-none"
                                    data-testid={`template-selected-${t.id}`}
                                >
                                    ✓
                                </span>
                            )}

                            {/* Delete button — shifts left when selected to make room for checkmark */}
                            <span
                                role="button"
                                tabIndex={0}
                                onClick={e => { e.stopPropagation(); onDelete(t.id); }}
                                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onDelete(t.id); } }}
                                className={`absolute top-1 text-ink-faint hover:text-[#cc3333] opacity-0 group-hover:opacity-100 transition-opacity px-1 text-xs leading-none ${isSelected ? 'right-5' : 'right-1'}`}
                                title={tr('tasks.deleteTemplate')}
                                data-testid={`template-delete-${t.id}`}
                            >
                                ×
                            </span>

                            {/* Mode badge + model tag + name — single row */}
                            <div className="flex items-center gap-1 flex-wrap pr-5 min-w-0">
                                <span className={`text-[10px] px-1 py-0.5 rounded-full font-medium shrink-0 ${
                                    t.mode === 'ask'
                                        ? 'bg-[#e5e2fb] text-[#1d4ed8] dark:bg-[#2b2752] dark:text-[#93c5fd]'
                                        : 'bg-[#dcfce7] text-[#15803d] dark:bg-[#14532d] dark:text-[#86efac]'
                                }`}>
                                    {t.mode}
                                </span>
                                {t.model && (
                                    <span className="text-[10px] px-1 py-0.5 rounded font-mono bg-panel dark:bg-line-dark text-ink-faint shrink-0">
                                        {t.model}
                                    </span>
                                )}
                                {t.name && (
                                    <span className="text-[10px] font-medium text-ink dark:text-ink-dark truncate min-w-0">
                                        {t.name}
                                    </span>
                                )}
                            </div>

                            {/* Skill chips */}
                            {t.skills.length > 0 && (
                                <div className="flex flex-wrap gap-0.5 mt-0.5">
                                    {t.skills.map(s => (
                                        <span
                                            key={s}
                                            className="inline-flex items-center gap-0.5 text-[10px] px-1 py-0 rounded-full border border-line dark:border-line-dark-strong bg-[#f9f9f9] dark:bg-line-dark text-ink dark:text-ink-dark"
                                        >
                                            <span>⚡</span>
                                            <span>{s}</span>
                                        </span>
                                    ))}
                                </div>
                            )}

                            {/* Post-action chips */}
                            {t.postActions && t.postActions.length > 0 && (
                                <div className="flex flex-wrap gap-0.5 mt-0.5">
                                    {t.postActions.map((action, i) => (
                                        <span
                                            key={i}
                                            className="inline-flex items-center gap-0.5 text-[10px] px-1 py-0 rounded-full border border-line dark:border-line-dark-strong bg-[#f9f9f9] dark:bg-line-dark text-ink dark:text-ink-dark"
                                        >
                                            <span>{action.type === 'skill' ? '⚡' : '🔧'}</span>
                                            <span>{action.type === 'skill' ? action.skillName : action.script}</span>
                                            <span className="text-ink-faint">{tr('tasks.post')}</span>
                                        </span>
                                    ))}
                                </div>
                            )}
                        </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
