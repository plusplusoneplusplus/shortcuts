/** Manage marketplaces: add, refresh, auto-update and remove, plus the well-known ones as one-click adds. */

import { useState } from 'react';
import { Button, cn, Dialog } from '../../ui';
import { formatRelativeTime } from '../../utils/format';
import type { MarketplaceView, PluginsApi, PluginsState } from './pluginsApi';
import { suggestedMarketplaces } from './pluginsModel';
import { FIELD, LINE, MUTED, Switch, type Run } from './PluginParts';
import { tr } from '../../../i18n';

export function MarketplacesDialog({ api, state, run, onClose }: { api: PluginsApi; state: PluginsState; run: Run; onClose: () => void }) {
    const [source, setSource] = useState('');
    const [busy, setBusy] = useState<string | null>(null);
    const [removing, setRemoving] = useState<string | null>(null);
    const { marketplaces, settings } = state;
    const act = async (name: string, action: () => Promise<unknown>, success: string) => {
        setBusy(name);
        const ok = await run(action, success);
        setBusy(null);
        return ok;
    };

    return (
        <Dialog open onClose={onClose} title={tr('admin.marketplaces')} trapFocus className="max-w-[620px]">
            <div className="flex flex-col gap-4" data-testid="plugins-marketplaces">
                <form className="flex gap-2" data-testid="plugins-add-marketplace" onSubmit={async e => {
                    e.preventDefault();
                    const value = source.trim();
                    if (value && await act('add', () => api.addMarketplace(value), tr('admin.addedName', { name: value }))) setSource('');
                }}>
                    <input data-dialog-initial-focus className={cn(FIELD, 'min-w-0 flex-1')} value={source} onChange={e => setSource(e.target.value)}
                        placeholder={tr('admin.ownerRepoGitHubUrlOrFolder')} aria-label={tr('admin.marketplaceSource')} data-testid="plugins-marketplace-input" />
                    <Button type="submit" loading={busy === 'add'} disabled={busy !== null || !source.trim()} data-testid="plugins-marketplace-add">{tr('common.add')}</Button>
                </form>
                {marketplaces.length === 0
                    ? <p className={cn('m-0 text-[13px]', MUTED)} data-testid="plugins-marketplaces-empty">{tr('admin.noMarketplacesYet')}</p>
                    : (
                        <ul className={cn('m-0 list-none divide-y divide-[#e0e0e0] rounded-lg border p-0 dark:divide-[#3c3c3c]', LINE)}>
                            {marketplaces.map(m => (
                                <li key={m.name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5" data-testid={`marketplace-row-${m.name}`}>
                                    <span className="min-w-[180px] flex-1">
                                        <span className="block text-sm font-semibold">{m.name}</span>
                                        <span className={cn('block break-words text-xs', MUTED)}>{marketplaceFacts(m)}</span>
                                    </span>
                                    {removing === m.name ? (
                                        <span className="flex gap-2">
                                            <Button variant="danger" size="sm" data-testid="marketplace-remove-confirm"
                                                onClick={() => { setRemoving(null); void act(m.name, () => api.removeMarketplace(m.name, true), tr('admin.removedName', { name: m.name })); }}>{tr('admin.removeWithItsPlugins')}</Button>
                                            <Button variant="secondary" size="sm" onClick={() => setRemoving(null)}>{tr('admin.keep')}</Button>
                                        </span>
                                    ) : (
                                        <span className="flex items-center gap-2 text-xs">
                                            <span className={MUTED}>{tr('admin.autoUpdate')}</span>
                                            <Switch checked={m.autoUpdate ?? settings.autoUpdate} label={tr('admin.updatePluginsFromNameAutomatically', { name: m.name })} data-testid="marketplace-auto-update"
                                                onChange={on => { void run(() => api.setMarketplaceAutoUpdate(m.name, on), on ? tr('admin.pluginsFromNameUpdateAutomatically', { name: m.name }) : tr('admin.pluginsFromNameUpdateOnlyWhen', { name: m.name })); }} />
                                            <Button variant="secondary" size="sm" disabled={busy !== null} aria-label={tr('admin.refreshName', { name: m.name })} data-testid="marketplace-refresh"
                                                onClick={() => { void act(m.name, () => api.refreshMarketplace(m.name), tr('admin.refreshedName', { name: m.name })); }}>{tr('common.refresh')}</Button>
                                            <Button variant="ghost" size="sm" disabled={busy !== null} aria-label={tr('admin.removeName', { name: m.name })} data-testid="marketplace-remove" onClick={() => setRemoving(m.name)}>{tr('common.remove')}</Button>
                                        </span>
                                    )}
                                    {busy === m.name && <span className={cn('text-xs', MUTED)} role="status">{tr('admin.working')}</span>}
                                </li>
                            ))}
                        </ul>
                    )}
                <SuggestedMarketplaces api={api} marketplaces={marketplaces} run={run} heading />
                <label className="flex items-center justify-between gap-3 text-[13px]">
                    <span>{tr('admin.updatePluginsAutomaticallyInNewMarketplaces')}</span>
                    <Switch checked={settings.autoUpdate} label={tr('admin.updatePluginsAutomatically')} data-testid="plugins-auto-update"
                        onChange={on => { void run(() => api.setAutoUpdate(on), on ? tr('admin.pluginsWillUpdateAutomatically') : tr('admin.pluginsUpdateOnlyWhenYouAsk')); }} />
                </label>
                <p className={cn('m-0 text-xs', MUTED)}>
                    {tr('admin.automaticUpdatesSkipVersionsThatAdd')}
                </p>
            </div>
        </Dialog>
    );
}

function marketplaceFacts(m: MarketplaceView): string {
    return [
        m.source, tr('admin.countPlugins2', { count: m.plugins }),
        m.fetchedAt ? tr('admin.refreshedTime', { time: formatRelativeTime(m.fetchedAt) }) : '', m.fetchedWith ? tr('admin.readWith', { account: m.fetchedWith }) : '',
    ].filter(Boolean).join(' · ');
}

/** One-click adds for well-known public marketplaces not added yet. */
export function SuggestedMarketplaces({ api, marketplaces, run, heading }: { api: PluginsApi; marketplaces: MarketplaceView[]; run: Run; heading?: boolean }) {
    const [adding, setAdding] = useState<string | null>(null);
    const suggestions = suggestedMarketplaces(marketplaces);
    if (suggestions.length === 0) return null;
    return (
        <div data-testid="plugins-suggested-marketplaces">
            {heading && <h3 className="m-0 mb-1.5 text-[13px] font-semibold">{tr('admin.suggested')}</h3>}
            <ul className={cn('m-0 list-none divide-y divide-[#e0e0e0] rounded-lg border p-0 dark:divide-[#3c3c3c]', LINE)}>
                {suggestions.map(s => (
                    <li key={s.source} className="flex items-center gap-3 px-3 py-2.5" data-testid={`suggested-marketplace-${s.source}`}>
                        <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold">{s.label}</span>
                            <span className={cn('block text-xs', MUTED)}>{s.description} {s.source}</span>
                        </span>
                        <Button variant="secondary" size="sm" loading={adding === s.source} disabled={adding !== null} aria-label={tr('admin.addLabel', { label: s.label })} data-testid="suggested-marketplace-add"
                            onClick={async () => {
                                setAdding(s.source);
                                await run(() => api.addMarketplace(s.source), tr('admin.addedName', { name: s.label }));
                                setAdding(null);
                            }}>{tr('common.add')}</Button>
                    </li>
                ))}
            </ul>
        </div>
    );
}
