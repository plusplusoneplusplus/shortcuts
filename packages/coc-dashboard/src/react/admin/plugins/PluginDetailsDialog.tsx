/**
 * One plugin: what it adds, where it comes from, and install, update or remove. Installing always goes through here, so
 * the user sees what the plugin runs first.
 */

import { useCallback, useEffect, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { Button, cn, Dialog } from '../../ui';
import type { CatalogEntryView, InstalledPluginView, PluginComponentsView, PluginsApi } from './pluginsApi';
import { componentGroups, pluginTitle, runsCode, updateLabel, versionLabel } from './pluginsModel';
import { ErrorNote, LINE, MUTED, PluginIcon, Switch, type Run } from './PluginParts';
import { tr } from '../../../i18n';

export function PluginDetailsDialog({ api, entry, installed, on, run, onChanged, onRemove, onClose }: {
    api: PluginsApi;
    /** The catalog entry; undefined for an installed plugin that no marketplace lists. */
    entry?: CatalogEntryView;
    installed?: InstalledPluginView;
    /** Whether the installed plugin is on globally. */
    on: boolean;
    run: Run;
    /** Installed or updated: the catalog has to be read again. */
    onChanged: () => void;
    onRemove: (plugin: InstalledPluginView) => void;
    onClose: () => void;
}) {
    const plugin = installed ?? entry;
    const id = plugin?.id ?? '';
    const readable = !installed && !!entry?.supported;
    const [found, setFound] = useState<PluginComponentsView | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (!readable) return;
        let active = true;
        setFound(null);
        setError(null);
        api.details(id).then(
            d => { if (active) setFound(d.components); },
            err => { if (active) setError(getSpaCocClientErrorMessage(err, tr('admin.couldNotReadWhatThisPlugin'))); },
        );
        return () => { active = false; };
    }, [api, id, readable, attempt]);

    const act = useCallback(async (action: () => Promise<unknown>, success: string) => {
        setBusy(true);
        if (await run(action, success)) onChanged();
        setBusy(false);
    }, [run, onChanged]);

    if (!plugin) return null;
    const title = pluginTitle(plugin);
    const components = installed?.components ?? found;
    const groups = components ? componentGroups(components) : [];
    const update = installed ? updateLabel(installed) : null;
    const facts = [plugin.author ? tr('admin.byAuthor', { author: plugin.author }) : '', installed ? versionLabel(installed) : plugin.version ? versionLabel(plugin) : '', plugin.marketplace, plugin.category?.toLowerCase() ?? ''].filter(Boolean);

    return (
        <Dialog open onClose={onClose} title={title} trapFocus className="max-w-[600px]" footer={
            <div className="flex w-full flex-wrap items-center justify-end gap-2" data-testid="plugin-details-actions">
                {installed && <>
                    <Button variant="ghost" size="md" className="mr-auto !text-[#b42318] dark:!text-[#f08080]" disabled={busy} onClick={() => onRemove(installed)} data-testid="plugin-remove">{tr('admin.remove')}</Button>
                    {update && <Button loading={busy} onClick={() => { void act(() => api.update(id), tr('admin.updatedName', { name: title })); }} data-testid="plugin-details-update">{update}</Button>}
                </>}
                {readable && <>
                    <Button variant="secondary" disabled={busy} onClick={onClose}>{tr('common.cancel')}</Button>
                    <Button loading={busy} onClick={() => { void act(() => api.install(id), tr('admin.installedName', { name: title })); }} data-testid="plugin-details-install">{busy ? tr('admin.installing') : tr('admin.install')}</Button>
                </>}
                {!installed && !readable && <span className={cn('text-[13px]', MUTED)}>{tr('admin.coCInstallsPluginsFromGitHubOnly')}</span>}
            </div>
        }>
            <div data-testid="plugin-details">
                <div className="flex items-start gap-3">
                    <PluginIcon name={plugin.name} large />
                    <div className="min-w-0 flex-1">
                        <div className={cn('text-[13px]', MUTED)}>{facts.join(' · ')}</div>
                        {plugin.homepage && <a className="text-[13px] text-accent hover:underline dark:text-accent-dark" href={plugin.homepage} target="_blank" rel="noopener noreferrer" data-testid="plugin-homepage">{tr('admin.viewSourceOrWebsite')}</a>}
                    </div>
                    {installed && <Switch checked={on} label={tr('admin.titleOnForAllChats', { title })} data-testid="plugin-details-toggle"
                        onChange={next => { void run(() => api.setEnabled(id, 'global', next ? null : false), tr(next ? 'admin.nameTurnedOn' : 'admin.nameTurnedOff', { name: title })); }} />}
                </div>
                {plugin.description && <p className="mb-0 mt-3 whitespace-pre-line text-sm">{plugin.description}</p>}
                {(installed || readable) && (
                    <section className={cn('mt-4 border-t pt-3', LINE)}>
                        <h3 className="m-0 mb-2 text-[13px] font-semibold">{installed ? tr('admin.includes') : tr('admin.whatItAdds')}</h3>
                        {error !== null && <ErrorNote message={error} onRetry={() => setAttempt(n => n + 1)} />}
                        {error === null && !components && <p className={cn('m-0 text-[13px]', MUTED)} role="status">{tr('admin.readingThePlugin')}</p>}
                        {components && groups.length === 0 && <p className={cn('m-0 text-[13px]', MUTED)}>{tr('admin.nothingCoCCanList')}</p>}
                        <dl className="m-0 grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 text-[13px]" data-testid="plugin-contents">
                            {groups.map(g => (
                                <div key={g.title} className="contents">
                                    <dt className={MUTED}>{g.title}</dt>
                                    <dd className="m-0 flex flex-wrap gap-1.5">
                                        {g.names.map(n => <span key={n} className="max-w-full truncate rounded bg-[#efefef] px-1.5 py-0.5 text-xs dark:bg-[#333333]">{n}</span>)}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </section>
                )}
                {(readable || installed?.update?.needsConfirm) && (
                    <p className="mb-0 mt-4 rounded-md bg-[#fff4dc] px-3 py-2 text-[13px] text-[#6b4a00] dark:bg-[#3a2f14] dark:text-[#f0d590]" data-testid="plugin-trust-warning">
                        {installed
                            ? tr('admin.thisUpdateAddsHooksMcpServers')
                            : components && runsCode(components) ? tr('admin.thisPluginRunsCodeOnThis') : tr('admin.pluginsCanRunCodeOnThis')}
                    </p>
                )}
            </div>
        </Dialog>
    );
}
