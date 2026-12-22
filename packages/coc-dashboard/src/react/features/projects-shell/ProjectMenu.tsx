/**
 * ProjectMenu — the "⋯" menu on a project row in the Projects look, like the Claude app's project menu: Open in new
 * window, Pin/Unpin, Rename, Icon and color, Settings, Archive and Delete.
 *
 * Delete removes only the project entry; its chats, threads and files stay.
 */

import { useEffect, useRef, useState } from 'react';
import { RowMenuButton } from './RowMenu';
import { Button, Dialog, cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { ProjectIcon, PROJECT_COLORS, PROJECT_COLOR_KEYS, PROJECT_ICONS, PROJECT_ICON_KEYS } from './projectAppearance';
import type { ShellProject } from './projectsModel';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export type ProjectMenuAction = 'open-window' | 'pin' | 'rename' | 'appearance' | 'settings' | 'archive' | 'unarchive' | 'delete';

interface MenuItem { action: ProjectMenuAction; label: string; key: string; danger?: boolean; separatorBefore?: boolean }

/** The items for one project, in menu order (pure, for tests). */
export function projectMenuItems(project: Pick<ShellProject, 'archived'>, pinned: boolean): MenuItem[] {
    if (project.archived) {
        return [
            { action: 'unarchive', label: tr('projects.unarchive'), key: 'a' },
            { action: 'delete', label: tr('common.delete'), key: 'Backspace', danger: true, separatorBefore: true },
        ];
    }
    return [
        { action: 'open-window', label: tr('projects.openInNewWindow'), key: 'o' },
        { action: 'pin', label: pinned ? tr('projects.unpin') : tr('projects.pin'), key: 'p', separatorBefore: true },
        { action: 'rename', label: tr('common.rename'), key: 'r' },
        { action: 'appearance', label: tr('projects.iconAndColor'), key: 'i' },
        { action: 'settings', label: tr('common.settings'), key: 's', separatorBefore: true },
        { action: 'archive', label: tr('common.archive'), key: 'a', separatorBefore: true },
        { action: 'delete', label: tr('common.delete'), key: 'Backspace', danger: true },
    ];
}

/** `header`: an always-visible button beside a project's name (the orchestrator header) instead of a hover button on a sidebar row. */
/** Items a caller adds after Settings (the orchestrator header's Pause / Resume and Restart). */
export interface ProjectMenuExtra {
    items: Array<{ id: string; label: string; key: string; separatorBefore?: boolean }>;
    onSelect: (id: string) => void;
}

export function ProjectMenuButton({ project, pinned, onAction, placement = 'row', extra }: { project: ShellProject; pinned: boolean; onAction: (action: ProjectMenuAction) => void; placement?: 'row' | 'header'; extra?: ProjectMenuExtra }) {
    const items: Array<{ id: string; label: string; key: string; danger?: boolean; separatorBefore?: boolean }> =
        projectMenuItems(project, pinned).map(item => ({ id: item.action, label: item.label, key: item.key, danger: item.danger, separatorBefore: item.separatorBefore }));
    const extraIds = new Set(extra?.items.map(item => item.id));
    if (extra?.items.length) {
        const at = items.findIndex(item => item.id === 'settings') + 1;
        items.splice(at > 0 ? at : items.length, 0, ...extra.items);
    }
    return (
        <RowMenuButton
            items={items}
            onSelect={id => (extraIds.has(id) ? extra?.onSelect(id) : onAction(id as ProjectMenuAction))}
            name={project.name}
            placement={placement}
            buttonTestId={placement === 'header' ? 'projects-header-menu-btn' : 'projects-project-menu-btn'}
            menuTestId="projects-project-menu"
            itemTestIdPrefix="projects-menu-"
        />
    );
}

/** Inline rename field that replaces a project row's label. Enter saves, Escape or an unchanged name cancels. */
export function ProjectRenameInput({ project, onSubmit, onCancel }: { project: ShellProject; onSubmit: (name: string) => Promise<void>; onCancel: () => void }) {
    const [value, setValue] = useState(project.name);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
    const submit = async () => {
        const name = value.trim();
        if (!name || name === project.name) { onCancel(); return; }
        setBusy(true);
        try {
            await onSubmit(name);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotRenameTheProject')));
            setBusy(false);
        }
    };
    return (
        <div className="flex flex-col gap-0.5 px-1 py-0.5">
            <div className="flex items-center gap-2 rounded-md bg-white px-1 py-1 ring-1 ring-[#5b4bdb] dark:bg-[#1e1e1e]">
                <ProjectIcon icon={project.icon} color={project.color} />
                <input ref={ref} value={value} disabled={busy} onChange={e => setValue(e.target.value)} aria-label={tr('projects.projectName')} data-testid="projects-rename-input"
                    onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); void submit(); }
                        else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
                    }}
                    onBlur={() => { if (!busy) void submit(); }}
                    className="min-w-0 flex-1 bg-transparent text-[13px] text-[#1e1e1e] outline-none dark:text-[#e0e0e0]" />
            </div>
            {error && <div role="alert" className="px-1 text-[11.5px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

export interface ProjectAppearanceValues { icon: string | null; color: string | null }

/** The menu's "Icon and color": the project's icon and color, saved together. */
export function ProjectAppearanceDialog({ project, onClose, onSave }: {
    project: ShellProject | null;
    onClose: () => void;
    onSave: (project: ShellProject, values: ProjectAppearanceValues) => Promise<void>;
}) {
    const [icon, setIcon] = useState<string | null>(null);
    const [color, setColor] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        if (!project) return;
        setIcon(project.icon ?? null);
        setColor(project.color ?? null);
        setBusy(false);
        setError(null);
    }, [project]);
    if (!project) return null;

    const save = async () => {
        setBusy(true);
        setError(null);
        try {
            await onSave(project, { icon, color });
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotSaveTheProject')));
            setBusy(false);
        }
    };

    return (
        <Dialog open onClose={onClose} title={tr('projects.iconAndColor')} id="projects-settings-dialog" trapFocus
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                <Button variant="primary" onClick={save} disabled={busy} data-testid="projects-settings-save">{busy ? tr('common.saving') : tr('common.save')}</Button>
            </>}>
            <div className="flex flex-col gap-3 text-[13px]" data-testid="projects-settings-dialog">
                <div className="flex items-center gap-3">
                    <ProjectIcon icon={icon ?? undefined} color={color ?? undefined} size="lg" />
                    <span className="font-semibold">{project.name}</span>
                </div>
                <AppearancePicker icon={icon} color={color} onIcon={setIcon} onColor={setColor} />
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}

/** The icon grid and color swatches; clicking the picked one again clears it. */
export function AppearancePicker({ icon, color, onIcon, onColor }: {
    icon: string | null;
    color: string | null;
    onIcon: (icon: string | null) => void;
    onColor: (color: string | null) => void;
}) {
    return (
        <>
            <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1 text-[12px] font-semibold">{tr('projects.icon')}</legend>
                <div className="grid grid-cols-8 gap-1.5" role="radiogroup" aria-label={tr('projects.icon')}>
                    {PROJECT_ICON_KEYS.map(key => (
                        <button key={key} type="button" role="radio" aria-checked={icon === key} aria-label={key} title={key}
                            onClick={() => onIcon(icon === key ? null : key)} data-testid="projects-icon-option" data-key={key}
                            className={cn('flex h-9 items-center justify-center rounded-md border hover:bg-[#f0f0f0] dark:hover:bg-[#2a2d2e]',
                                icon === key ? 'border-[#5b4bdb] bg-[#eaf3fc] dark:border-[#8577f5] dark:bg-[#2d3540]' : 'border-transparent bg-[#f7f7f7] dark:bg-[#1e1e1e]')}
                            style={icon === key && color ? { color: PROJECT_COLORS[color]?.fg } : undefined}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">{PROJECT_ICONS[key]}</svg>
                        </button>
                    ))}
                </div>
            </fieldset>
            <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1 text-[12px] font-semibold">{tr('projects.color')}</legend>
                <div className="flex flex-wrap gap-2.5" role="radiogroup" aria-label={tr('projects.color')}>
                    {PROJECT_COLOR_KEYS.map(key => (
                        <button key={key} type="button" role="radio" aria-checked={color === key} aria-label={PROJECT_COLORS[key].label} title={PROJECT_COLORS[key].label}
                            onClick={() => onColor(color === key ? null : key)} data-testid="projects-color-option" data-key={key}
                            className={cn('h-6 w-6 rounded-full', color === key && 'ring-2 ring-[#1e1e1e] ring-offset-2 dark:ring-white dark:ring-offset-[#252526]')}
                            style={{ background: PROJECT_COLORS[key].fg }} />
                    ))}
                </div>
            </fieldset>
        </>
    );
}

/** Confirm before deleting: says plainly that chats and files are kept, and offers Archive instead. */
export function DeleteProjectDialog({ project, onClose, onDelete, onArchive }: {
    project: ShellProject | null;
    onClose: () => void;
    onDelete: (project: ShellProject) => Promise<void>;
    onArchive: (project: ShellProject) => Promise<void>;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => { setBusy(false); setError(null); }, [project]);
    if (!project) return null;
    const act = (fn: (p: ShellProject) => Promise<void>, fallback: string) => async () => {
        setBusy(true);
        setError(null);
        try {
            await fn(project);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, fallback));
            setBusy(false);
        }
    };
    return (
        <Dialog open onClose={onClose} title={tr('projects.deleteName2', { name: project.name })} id="projects-delete-dialog" trapFocus
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                {!project.archived && <Button variant="secondary" onClick={act(onArchive, tr('projects.couldNotArchiveTheProject'))} disabled={busy} data-testid="projects-delete-archive-instead">{tr('projects.archiveInstead')}</Button>}
                <Button variant="danger" onClick={act(onDelete, tr('projects.couldNotDeleteTheProject'))} disabled={busy} data-testid="projects-delete-confirm">{busy ? tr('common.deleting') : tr('projects.deleteProject')}</Button>
            </>}>
            <div className="flex flex-col gap-2 text-[13px] text-[#3c3c3c] dark:text-[#cccccc]" data-testid="projects-delete-dialog">
                <p className="m-0"><Tr k="projects.thisRemovesTheProjectFromCoC" tags={{ b: <strong /> }} /></p>
                <p className="m-0 text-[#616161] dark:text-[#a0a0a0]">{tr('projects.youCantUndoThisFromThe')}</p>
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}
