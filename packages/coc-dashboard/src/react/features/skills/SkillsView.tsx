/** SkillsView — top-level route component for #skills. */

import { useCallback, useState } from 'react';
import { useApp } from '../../contexts/AppContext';
import { cn } from '../../ui/cn';
import type { SkillsSubTab } from '../../types/dashboard';
import { FeatureTip } from '../../welcome/FeatureTip';
import { SkillsInstalledPanel } from './SkillsInstalledPanel';
import { SkillsBundledPanel } from './SkillsBundledPanel';
import { SkillsConfigPanel } from './SkillsConfigPanel';
import { tr } from '../../../i18n';

const SUB_TABS: { id: SkillsSubTab; label: string }[] = [
    { id: 'installed', label: tr('skills.installed2') },
    { id: 'gallery', label: tr('skills.gallery') },
    { id: 'config', label: tr('skills.config') },
];

export function SkillsView({ embedded = false }: { embedded?: boolean }) {
    const { state, dispatch } = useApp();
    const [embeddedTab, setEmbeddedTab] = useState<SkillsSubTab>('installed');
    const activeSubTab = embedded ? embeddedTab : state.activeSkillsSubTab;

    const switchSubTab = useCallback((tab: SkillsSubTab) => {
        if (embedded) {
            setEmbeddedTab(tab);
            return;
        }
        dispatch({ type: 'SET_SKILLS_SUB_TAB', tab });
        location.hash = `#skills/${tab}`;
    }, [dispatch, embedded]);

    return (
        <div id={embedded ? undefined : 'view-skills'} className="flex flex-col h-full min-h-[400px] overflow-hidden">
            <FeatureTip tipId="skills-intro" className="mx-3 mt-2" />
            <div className="flex flex-1 min-h-0 overflow-hidden max-md:flex-col">
                {/* Left tab sidebar */}
                <div className="flex flex-col flex-shrink-0 w-36 border-r border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] py-2 max-md:w-full max-md:flex-row max-md:border-b max-md:border-r-0 max-md:py-0">
                    {SUB_TABS.map(({ id, label }) => (
                        <button
                            key={id}
                            className={cn(
                                'text-left px-4 py-2 text-sm transition-colors border-l-2 max-md:min-h-10 max-md:border-b-2 max-md:border-l-0',
                                activeSubTab === id
                                    ? 'border-[#5b4bdb] text-[#5b4bdb] font-medium bg-white dark:bg-[#1e1e1e]'
                                    : 'border-transparent text-[#616161] dark:text-[#999999] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2a2a]',
                            )}
                            data-subtab={id}
                            onClick={() => switchSubTab(id)}
                        >
                            {label}
                        </button>
                    ))}
                </div>

                {/* Right content area */}
                <div className="flex-1 min-w-0 overflow-auto">
                    {activeSubTab === 'installed' && <SkillsInstalledPanel />}
                    {activeSubTab === 'gallery' && <SkillsBundledPanel />}
                    {activeSubTab === 'config' && <SkillsConfigPanel />}
                </div>
            </div>
        </div>
    );
}
