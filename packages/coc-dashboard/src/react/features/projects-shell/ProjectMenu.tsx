/**
 * ProjectMenu — the "⋯" menu on a project row in the Projects look, like the
 * Claude app's project menu: Pin/Unpin, Rename, Icon and color, Settings,
 * Archive and Delete. While it is open, each item's letter runs it.
 *
 * Also the dialogs it opens: Project settings (name, icon, color, a link to
 * the repos in the Context tab) and the Delete confirmation. Delete removes
 * only the project entry; its chats, threads and files stay.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Dialog, cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { ProjectIcon, PROJECT_COLORS, PROJECT_COLOR_KEYS, PROJECT_ICONS, PROJECT_ICON_KEYS } from './projectAppearance';
import { projectHash, type ShellProject } from './projectsModel';

export type ProjectMenuAction = 'pin' | 'rename' | 'appearance' | 'settings' | 'archive' | 'unarchive' | 'delete';

interface MenuItem { action: ProjectMenuAction; label: string; key: string; danger?: boolean; separatorBefore?: boolean }

/** The items for one project, in menu order (pure, for tests). */
export function projectMenuItems(project: Pick<ShellProject, 'archived'>, pinned: boolean): MenuItem[] {
    if (project.archived) {
        return [
            { action: 'unarchive', label: 'Unarchive', key: 'a' },
            { action: 'delete', label: 'Delete', key: 'Backspace', danger: true, separatorBefore: true },
        ];
    }
    return [
        { action: 'pin', label: pinned ? 'Unpin' : 'Pin', key: 'p' },
        { action: 'rename', label: 'Rename', key: 'r' },
        { action: 'appearance', label: 'Icon and color', key: 'i' },
        { action: 'settings', label: 'Settings', key: 's', separatorBefore: true },
        { action: 'archive', label: 'Archive', key: 'a', separatorBefore: true },
        { action: 'delete', label: 'Delete', key: 'Backspace', danger: true },
    ];
}

const MENU_WIDTH = 200;

/** `header`: an always-visible button beside a project's name (the orchestrator header) instead of a hover button on a sidebar row. */
export function ProjectMenuButton({ project, pinned, onAction, placement = 'row' }: { project: ShellProject; pinned: boolean; onAction: (action: ProjectMenuAction) => void; placement?: 'row' | 'header' }) {
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const items = projectMenuItems(project, pinned);
    const open = pos !== null;

    const close = () => setPos(null);
    const run = (action: ProjectMenuAction) => { close(); onAction(action); };

    const toggle = () => {
        if (open) { close(); return; }
        const rect = buttonRef.current?.getBoundingClientRect();
        if (!rect) return;
        setPos({ top: rect.bottom + 4, left: Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8)) });
    };

    // Keep the menu on screen: flip it above the button when it would run off the bottom.
    useLayoutEffect(() => {
        if (!open || !menuRef.current || !buttonRef.current) return;
        const height = menuRef.current.offsetHeight;
        const rect = buttonRef.current.getBoundingClientRect();
        if (rect.bottom + 4 + height > window.innerHeight - 8) {
            setPos(p => (p ? { ...p, top: Math.max(8, rect.top - 4 - height) } : p));
        }
    }, [open]);

    useEffect(() => {
        if (!open) return;
        menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); buttonRef.current?.focus(); return; }
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const item = items.find(i => i.key.length === 1 ? i.key === e.key.toLowerCase() : i.key === e.key || (i.key === 'Backspace' && e.key === 'Delete'));
            if (item) { e.preventDefault(); run(item.action); return; }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const els = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
                const at = els.indexOf(document.activeElement as HTMLElement);
                const next = e.key === 'ArrowDown' ? (at + 1) % els.length : (at - 1 + els.length) % els.length;
                els[next]?.focus();
            }
        };
        const onDown = (e: MouseEvent) => {
            const target = e.target as Node;
            if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
        };
        const onScroll = () => close();
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown);
        window.addEventListener('resize', onScroll);
        return () => {
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('mousedown', onDown);
            window.removeEventListener('resize', onScroll);
        };
    }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

    return (
        <>
            <button ref={buttonRef} type="button" onClick={toggle} aria-label={`More actions for ${project.name}`} aria-haspopup="menu" aria-expanded={open}
                title="More" data-testid={placement === 'header' ? 'projects-header-menu-btn' : 'projects-project-menu-btn'}
                className={cn('flex items-center justify-center rounded text-[#616161] hover:bg-[#dcdcdc] dark:text-[#a0a0a0] dark:hover:bg-[#3a3a3a]',
                    placement === 'header' ? 'h-7 w-7 flex-none' : 'absolute right-1 top-1/2 h-6 w-6 -translate-y-1/2 focus-visible:opacity-100 group-hover:opacity-100',
                    open ? 'bg-[#dcdcdc] opacity-100 dark:bg-[#3a3a3a]' : placement === 'row' && 'opacity-0 [@media(pointer:coarse)]:opacity-100')}>
                <svg aria-hidden="true" width={placement === 'header' ? 16 : 14} height={placement === 'header' ? 16 : 14} viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>
            </button>
            {open && (
                <div ref={menuRef} role="menu" aria-label={`${project.name} actions`} data-testid="projects-project-menu"
                    style={{ position: 'fixed', top: pos.top, left: pos.left, width: MENU_WIDTH }}
                    className="z-[1002] rounded-[10px] border border-[#d0d0d0] bg-white p-1 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                    {items.map(item => (
                        <div key={item.action}>
                            {item.separatorBefore && <div className="mx-1.5 my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]" />}
                            <button type="button" role="menuitem" onClick={() => run(item.action)} data-testid={`projects-menu-${item.action}`}
                                className={cn('flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none hover:bg-[#e8e8e8] focus:bg-[#e8e8e8] dark:hover:bg-[#37373d] dark:focus:bg-[#37373d]',
                                    item.danger ? 'text-[#dc2626] dark:text-[#f08080]' : 'text-[#1e1e1e] dark:text-[#cccccc]')}>
                                <span>{item.label}</span>
                                <span aria-hidden="true" className="text-[11.5px] text-[#8a8a8a]">{item.key === 'Backspace' ? '⌫' : item.key.toUpperCase()}</span>
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </>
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
            setError(getSpaCocClientErrorMessage(err, 'Could not rename the project.'));
            setBusy(false);
        }
    };
    return (
        <div className="flex flex-col gap-0.5 px-1 py-0.5">
            <div className="flex items-center gap-2 rounded-md bg-white px-1 py-1 ring-1 ring-[#0078d4] dark:bg-[#1e1e1e]">
                <ProjectIcon icon={project.icon} color={project.color} />
                <input ref={ref} value={value} disabled={busy} onChange={e => setValue(e.target.value)} aria-label="Project name" data-testid="projects-rename-input"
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

export interface ProjectSettingsValues { name: string; icon: string | null; color: string | null }

/** Project settings: name, icon and color. `appearanceOnly` hides the name (the menu's "Icon and color"). */
export function ProjectSettingsDialog({ project, appearanceOnly = false, onClose, onSave }: {
    project: ShellProject | null;
    appearanceOnly?: boolean;
    onClose: () => void;
    onSave: (project: ShellProject, values: ProjectSettingsValues) => Promise<void>;
}) {
    const [name, setName] = useState('');
    const [icon, setIcon] = useState<string | null>(null);
    const [color, setColor] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        if (!project) return;
        setName(project.name);
        setIcon(project.icon ?? null);
        setColor(project.color ?? null);
        setBusy(false);
        setError(null);
    }, [project]);
    if (!project) return null;

    const save = async () => {
        if (!name.trim()) { setError('Enter a project name.'); return; }
        setBusy(true);
        setError(null);
        try {
            await onSave(project, { name: name.trim(), icon, color });
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not save the project.'));
            setBusy(false);
        }
    };

    return (
        <Dialog open onClose={onClose} title={appearanceOnly ? 'Icon and color' : 'Project settings'} id="projects-settings-dialog" trapFocus
            footer={<>
                <Button variant="secondary" onClick={onClose}>Cancel</Button>
                <Button variant="primary" onClick={save} disabled={busy} data-testid="projects-settings-save">{busy ? 'Saving…' : 'Save'}</Button>
            </>}>
            <div className="flex flex-col gap-3 text-[13px]" data-testid="projects-settings-dialog">
                <div className="flex items-center gap-3">
                    <ProjectIcon icon={icon ?? undefined} color={color ?? undefined} size="lg" />
                    {appearanceOnly
                        ? <span className="font-semibold">{project.name}</span>
                        : (
                            <label className="flex flex-1 flex-col gap-1 text-[12px] font-semibold">
                                Name
                                <input value={name} onChange={e => setName(e.target.value)} data-testid="projects-settings-name"
                                    className="rounded-md border border-[#d4d4d4] bg-white px-2 py-1.5 text-[13px] font-normal dark:border-[#3c3c3c] dark:bg-[#1e1e1e]" />
                            </label>
                        )}
                </div>
                <fieldset className="flex flex-col gap-1.5">
                    <legend className="mb-1 text-[12px] font-semibold">Icon</legend>
                    <div className="grid grid-cols-8 gap-1.5" role="radiogroup" aria-label="Icon">
                        {PROJECT_ICON_KEYS.map(key => (
                            <button key={key} type="button" role="radio" aria-checked={icon === key} aria-label={key} title={key}
                                onClick={() => setIcon(icon === key ? null : key)} data-testid="projects-icon-option" data-key={key}
                                className={cn('flex h-9 items-center justify-center rounded-md border hover:bg-[#f0f0f0] dark:hover:bg-[#2a2d2e]',
                                    icon === key ? 'border-[#0078d4] bg-[#eaf3fc] dark:border-[#3794ff] dark:bg-[#2d3540]' : 'border-transparent bg-[#f7f7f7] dark:bg-[#1e1e1e]')}
                                style={icon === key && color ? { color: PROJECT_COLORS[color]?.fg } : undefined}>
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">{PROJECT_ICONS[key]}</svg>
                            </button>
                        ))}
                    </div>
                </fieldset>
                <fieldset className="flex flex-col gap-1.5">
                    <legend className="mb-1 text-[12px] font-semibold">Color</legend>
                    <div className="flex flex-wrap gap-2.5" role="radiogroup" aria-label="Color">
                        {PROJECT_COLOR_KEYS.map(key => (
                            <button key={key} type="button" role="radio" aria-checked={color === key} aria-label={PROJECT_COLORS[key].label} title={PROJECT_COLORS[key].label}
                                onClick={() => setColor(color === key ? null : key)} data-testid="projects-color-option" data-key={key}
                                className={cn('h-6 w-6 rounded-full', color === key && 'ring-2 ring-[#1e1e1e] ring-offset-2 dark:ring-white dark:ring-offset-[#252526]')}
                                style={{ background: PROJECT_COLORS[key].fg }} />
                        ))}
                    </div>
                </fieldset>
                {!appearanceOnly && (
                    <div className="flex flex-col gap-1">
                        <div className="text-[12px] font-semibold">Repos and folders</div>
                        <p className="m-0 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                            Attach repos and choose where chats run in the project's Context tab.{' '}
                            <a href={projectHash(project.selectionId)} onClick={onClose} data-testid="projects-settings-open-context" className="text-[#0078d4] no-underline hover:underline dark:text-[#3794ff]">Open the project</a>
                        </p>
                    </div>
                )}
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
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
        <Dialog open onClose={onClose} title={`Delete “${project.name}”?`} id="projects-delete-dialog" trapFocus
            footer={<>
                <Button variant="secondary" onClick={onClose}>Cancel</Button>
                {!project.archived && <Button variant="secondary" onClick={act(onArchive, 'Could not archive the project.')} disabled={busy} data-testid="projects-delete-archive-instead">Archive instead</Button>}
                <Button variant="danger" onClick={act(onDelete, 'Could not delete the project.')} disabled={busy} data-testid="projects-delete-confirm">{busy ? 'Deleting…' : 'Delete project'}</Button>
            </>}>
            <div className="flex flex-col gap-2 text-[13px] text-[#3c3c3c] dark:text-[#cccccc]" data-testid="projects-delete-dialog">
                <p className="m-0">This removes the project from CoC. Its chats, threads and files are <strong>not</strong> deleted: the chats stay searchable, and its repos stay registered.</p>
                <p className="m-0 text-[#616161] dark:text-[#a0a0a0]">You can't undo this from the app. To just hide the project, archive it instead.</p>
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}
