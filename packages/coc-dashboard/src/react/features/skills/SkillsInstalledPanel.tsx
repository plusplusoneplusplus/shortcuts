/**
 * SkillsInstalledPanel — lists the globally installed skills (ExtensionService).
 * Each item shows name, version badge, description, toggle, and delete button.
 */

import { useState, useEffect, useCallback } from 'react';
import { Button } from '../../ui';
import { SkillListItem } from '../../shared';
import type { SkillInfo } from '../../shared';
import { useAdminServer } from '../../admin/adminTarget';
import { deleteSkill, getGlobalSkillSettings, getSkill, listSkills, setGlobalSkillSettings } from './skillExtensions';


export function SkillsInstalledPanel() {
    const adminServer = useAdminServer();
    const [skills, setSkills] = useState<SkillInfo[]>([]);
    const [loading, setLoading] = useState(true);
    const [expandedSkill, setExpandedSkill] = useState<string | null>(null);
    const [skillDetail, setSkillDetail] = useState<SkillInfo | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [disabledSkills, setDisabledSkills] = useState<string[]>([]);
    const [deleteConfirmName, setDeleteConfirmName] = useState<string | null>(null);

    const loadSkills = useCallback(() => {
        setLoading(true);
        listSkills(adminServer.client, '')
            .then(setSkills)
            .catch(() => {})
            .finally(() => setLoading(false));
    }, [adminServer]);

    const loadConfig = useCallback(() => {
        getGlobalSkillSettings(adminServer.client)
            .then(data => setDisabledSkills(Array.isArray(data.globalDisabledSkills) ? data.globalDisabledSkills : []))
            .catch(() => {});
    }, [adminServer]);

    useEffect(() => {
        loadSkills();
        loadConfig();
    }, [loadSkills, loadConfig]);

    const handleExpandSkill = useCallback((name: string) => {
        if (expandedSkill === name) {
            setExpandedSkill(null);
            setSkillDetail(null);
            return;
        }
        setExpandedSkill(name);
        setDetailLoading(true);
        getSkill(adminServer.client, '', name)
            .then(setSkillDetail)
            .catch(() => setSkillDetail(null))
            .finally(() => setDetailLoading(false));
    }, [adminServer, expandedSkill]);

    const handleToggleSkill = useCallback((name: string, enabled: boolean) => {
        const updated = enabled
            ? disabledSkills.filter(s => s !== name)
            : [...disabledSkills, name];
        setDisabledSkills(updated);
        setGlobalSkillSettings(adminServer.client, { globalDisabledSkills: updated }).catch(() => {});
    }, [adminServer, disabledSkills]);

    const handleDeleteSkill = useCallback((name: string) => {
        deleteSkill(adminServer.client, '', name)
            .then(() => {
                setSkills(prev => prev.filter(s => s.name !== name));
                setDeleteConfirmName(null);
                if (expandedSkill === name) {
                    setExpandedSkill(null);
                    setSkillDetail(null);
                }
            })
            .catch(() => {});
    }, [adminServer, expandedSkill]);

    if (loading) {
        return <div className="p-4 text-sm text-[#848484]">Loading global skills…</div>;
    }

    if (skills.length === 0) {
        return (
            <div className="p-4 text-sm text-[#848484]" data-testid="skills-installed-empty">
                No global skills installed. Install from the <strong>Bundled</strong> tab or from a GitHub URL.
            </div>
        );
    }

    return (
        <div className="p-3">
            <div className="flex items-center justify-between mb-2">
                <div className="text-xs text-[#848484]">{skills.length} global skill(s) installed</div>
                <Button variant="ghost" size="sm" onClick={() => { loadSkills(); loadConfig(); }} disabled={loading} title="Refresh Installed Skills" data-testid="skills-installed-refresh-btn">
                    <span className={loading ? 'inline-block animate-spin' : 'inline-block'}>↻</span> Refresh
                </Button>
            </div>
            <ul className="flex flex-col gap-2">
                {skills.map(skill => (
                    <SkillListItem
                        key={skill.name}
                        skill={skill}
                        isExpanded={expandedSkill === skill.name}
                        isEnabled={!disabledSkills.includes(skill.name)}
                        detail={skillDetail}
                        detailLoading={detailLoading}
                        deleteConfirm={deleteConfirmName === skill.name}
                        onExpand={() => handleExpandSkill(skill.name)}
                        onToggle={(enabled) => handleToggleSkill(skill.name, enabled)}
                        onDelete={() => handleDeleteSkill(skill.name)}
                        onSetDeleteConfirm={(c) => setDeleteConfirmName(c ? skill.name : null)}
                        testIdPrefix="skills-installed"
                    />
                ))}
            </ul>
        </div>
    );
}

