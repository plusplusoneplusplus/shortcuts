/** Installed plugins: on/off, updates and removal. */

import { useState } from 'react';
import { Button, cn } from '../../ui';
import { RowMenuButton } from '../../features/projects-shell/RowMenu';
import type { InstalledPluginView, PluginsApi, PluginsState } from './pluginsApi';
import { componentSummary, filterCatalog, isGloballyOn, pluginTitle, updateLabel, versionLabel } from './pluginsModel';
import { FIELD, LINE, MUTED, PluginIcon, Switch, type Run } from './PluginParts';

export function PluginInstalled({ api, state, plugins, run, onOpen, onRemove, onBrowse, onToast }: {
    api: PluginsApi;
    state: PluginsState;
    /** Installed plugins without the built-in Global one. */
    plugins: InstalledPluginView[];
    run: Run;
    onOpen: (id: string) => void;
    onRemove: (plugin: InstalledPluginView) => void;
    onBrowse: () => void;
    onToast: (message: string) => void;
}) {
    const [query, setQuery] = useState('');
    const [busy, setBusy] = useState<'check' | 'update' | null>(null);
    const waiting = plugins.filter(p => p.update);
    // Updates that add code to run are left for the user to look at one by one.
    const safe = waiting.filter(p => !p.update?.needsConfirm);
    const shown = filterCatalog(plugins, { query });

    const check = async () => {
        setBusy('check');
        let found = 0;
        if (await run(async () => { found = (await api.checkUpdates()).results.length; })) {
            onToast(found ? `${found} update${found === 1 ? '' : 's'} available` : 'All plugins are up to date');
        }
        setBusy(null);
    };
    const updateAll = async () => {
        setBusy('update');
        await run(async () => { for (const p of safe) await api.update(p.id); }, `Updated ${safe.length} plugin${safe.length === 1 ? '' : 's'}`);
        setBusy(null);
    };

    if (plugins.length === 0) {
        return (
            <div className="py-10 text-center" data-testid="plugins-installed-empty">
                <p className={cn('mb-3 mt-0 text-sm', MUTED)}>No plugins installed.</p>
                <Button size="sm" onClick={onBrowse}>Browse plugins</Button>
            </div>
        );
    }
    return (
        <div data-testid="plugins-installed">
            <div className="mb-3 flex flex-wrap items-center gap-2">
                <input type="search" className={cn(FIELD, 'min-w-[200px] flex-1')} value={query} onChange={e => setQuery(e.target.value)}
                    placeholder="Search installed plugins" aria-label="Search installed plugins" data-testid="plugins-installed-search" />
                {safe.length > 1 && <Button size="sm" loading={busy === 'update'} disabled={busy !== null} onClick={() => { void updateAll(); }} data-testid="plugins-update-all">Update all ({safe.length})</Button>}
                <Button variant="secondary" size="sm" loading={busy === 'check'} disabled={busy !== null} onClick={() => { void check(); }} data-testid="plugins-check-updates">Check for updates</Button>
            </div>
            <ul className={cn('m-0 list-none divide-y divide-[#e0e0e0] rounded-lg border p-0 dark:divide-[#3c3c3c]', LINE)} data-testid="plugins-installed-card">
                {shown.map(p => (
                    <InstalledRow key={p.id} plugin={p} on={isGloballyOn(state.enablement, p.id)} onOpen={() => onOpen(p.id)}
                        onToggle={on => { void run(() => api.setEnabled(p.id, 'global', on ? null : false), `${pluginTitle(p)} turned ${on ? 'on' : 'off'}`); }}
                        onUpdate={() => { if (p.update?.needsConfirm) onOpen(p.id); else void run(() => api.update(p.id), `Updated ${pluginTitle(p)}`); }}
                        onRemove={() => onRemove(p)} />
                ))}
                {shown.length === 0 && <li className={cn('px-3 py-4 text-[13px]', MUTED)}>No plugins match.</li>}
            </ul>
            <p className={cn('mt-3 text-xs', MUTED)}>
                A project or chat can turn a plugin on or off for itself. Plugins installed straight into Claude Code or Copilot CLI are not loaded in CoC.
            </p>
        </div>
    );
}

function InstalledRow({ plugin, on, onOpen, onToggle, onUpdate, onRemove }: {
    plugin: InstalledPluginView;
    on: boolean;
    onOpen: () => void;
    onToggle: (on: boolean) => void;
    onUpdate: () => void;
    onRemove: () => void;
}) {
    const title = pluginTitle(plugin);
    const update = updateLabel(plugin);
    const components = componentSummary(plugin.components);
    return (
        <li className="flex flex-wrap items-center gap-3 px-3 py-2.5" data-testid={`plugin-row-${plugin.id}`}>
            <span className={cn('flex min-w-[200px] flex-1 items-center gap-3', !on && 'opacity-60')}>
                <PluginIcon name={plugin.name} />
                <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                        <button type="button" className="truncate text-left text-sm font-semibold hover:underline" onClick={onOpen} data-testid="plugin-open">{title}</button>
                        <span className={cn('flex-none text-xs', MUTED)}>{versionLabel(plugin)} · {plugin.marketplace}</span>
                    </span>
                    {plugin.description && <span className={cn('block truncate text-[13px]', MUTED)}>{plugin.description}</span>}
                    {components && <span className={cn('block text-xs', MUTED)} data-testid="plugin-components">{components}</span>}
                </span>
            </span>
            <span className="flex flex-none items-center gap-2">
                {update && <Button variant="secondary" size="sm" onClick={onUpdate} data-testid="plugin-update">{update}</Button>}
                <Switch checked={on} onChange={onToggle} label={`${title} on for all chats`} data-testid={`plugin-toggle-${plugin.id}`} />
                <RowMenuButton name={title} placement="header" buttonTestId="plugin-menu" menuTestId="plugin-menu-list" itemTestIdPrefix="plugin-menu-"
                    items={[{ id: 'details', label: 'Details' }, { id: 'remove', label: 'Remove…', danger: true, separatorBefore: true }]}
                    onSelect={id => (id === 'remove' ? onRemove() : onOpen())} />
            </span>
        </li>
    );
}
