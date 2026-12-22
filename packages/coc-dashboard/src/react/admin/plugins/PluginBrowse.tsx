/** Browse: every plugin the added marketplaces offer, with search and filters. */

import { useMemo, useState } from 'react';
import { Button, cn } from '../../ui';
import type { CatalogEntryView, MarketplaceView, PluginsApi } from './pluginsApi';
import { catalogCategories, filterCatalog, pluginTitle } from './pluginsModel';
import { SuggestedMarketplaces } from './MarketplacesDialog';
import { ErrorNote, FIELD, LINE, MUTED, PluginIcon, type Run } from './PluginParts';
import { tr } from '../../../i18n';

const PAGE = 60;

export function PluginBrowse({ api, run, marketplaces, entries, error, onRetry, onOpen, onManage }: {
    api: PluginsApi;
    run: Run;
    marketplaces: MarketplaceView[];
    /** Null while loading. */
    entries: CatalogEntryView[] | null;
    error: string | null;
    onRetry: () => void;
    onOpen: (id: string) => void;
    onManage: () => void;
}) {
    const [query, setQuery] = useState('');
    const [marketplace, setMarketplace] = useState('');
    const [category, setCategory] = useState('');
    const [limit, setLimit] = useState(PAGE);
    const inMarket = useMemo(() => filterCatalog(entries ?? [], { marketplace }), [entries, marketplace]);
    const categories = useMemo(() => catalogCategories(inMarket), [inMarket]);
    const shown = useMemo(() => filterCatalog(inMarket, { query, category }), [inMarket, query, category]);
    const filter = (change: () => void) => { change(); setLimit(PAGE); };

    if (marketplaces.length === 0) {
        return (
            <div className="mx-auto max-w-[640px] py-6" data-testid="plugins-browse-start">
                <h2 className="m-0 text-base font-semibold">{tr('admin.addAMarketplaceToStart')}</h2>
                <p className={cn('mb-4 mt-1 text-[13px]', MUTED)}>{tr('admin.aMarketplaceIsAGitHubRepo')}</p>
                <SuggestedMarketplaces api={api} marketplaces={marketplaces} run={run} />
                <Button variant="ghost" size="sm" className="mt-3" onClick={onManage} data-testid="plugins-browse-add-marketplace">{tr('admin.addAnotherMarketplace')}</Button>
            </div>
        );
    }

    return (
        <div data-testid="plugins-browse">
            <div className="mb-3 flex flex-wrap items-center gap-2">
                <input type="search" className={cn(FIELD, 'min-w-[200px] flex-1')} value={query} onChange={e => filter(() => setQuery(e.target.value))}
                    placeholder={tr('admin.searchPlugins')} aria-label={tr('admin.searchPlugins')} data-testid="plugins-search" />
                <select className={cn(FIELD, 'max-w-[220px]')} value={marketplace} aria-label={tr('admin.marketplace')} data-testid="plugins-marketplace-filter"
                    onChange={e => filter(() => { setMarketplace(e.target.value); setCategory(''); })}>
                    <option value="">{tr('admin.allMarketplaces')}</option>
                    {marketplaces.map(m => <option key={m.name} value={m.name}>{m.name}</option>)}
                </select>
                {categories.length > 0 && (
                    <select className={cn(FIELD, 'max-w-[180px]')} value={category} aria-label={tr('admin.category')} data-testid="plugins-category-filter"
                        onChange={e => filter(() => setCategory(e.target.value))}>
                        <option value="">{tr('admin.allCategories')}</option>
                        {categories.map(c => <option key={c} value={c}>{c.charAt(0).toUpperCase() + c.slice(1)}</option>)}
                    </select>
                )}
            </div>
            {error !== null && <ErrorNote message={error} onRetry={onRetry} />}
            {error === null && entries === null && <p className={cn('text-[13px]', MUTED)}>{tr('admin.loadingPlugins')}</p>}
            {entries !== null && (
                <p className={cn('mb-2 mt-0 text-xs', MUTED)} role="status" data-testid="plugins-browse-count">
                    {shown.length === 0 ? tr('admin.noPluginsMatch') : tr('admin.countPlugins', { count: shown.length })}
                </p>
            )}
            <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,290px),1fr))] gap-3 p-0">
                {shown.slice(0, limit).map(e => <PluginCard key={e.id} entry={e} onOpen={() => onOpen(e.id)} />)}
            </ul>
            {shown.length > limit && (
                <div className="mt-4 text-center">
                    <Button variant="secondary" size="sm" onClick={() => setLimit(n => n + PAGE)} data-testid="plugins-show-more">{tr('common.showMore')}</Button>
                </div>
            )}
        </div>
    );
}

function PluginCard({ entry, onOpen }: { entry: CatalogEntryView; onOpen: () => void }) {
    const title = pluginTitle(entry);
    return (
        <li className={cn('relative flex min-h-[132px] flex-col rounded-lg border p-3 hover:border-[#8577f5]', LINE)} data-testid={`catalog-row-${entry.id}`}>
            <div className="flex items-center gap-2.5">
                <PluginIcon name={entry.name} />
                <div className="min-w-0 flex-1">
                    {/* The whole card opens the details; Install sits above this stretched button. */}
                    <button type="button" onClick={onOpen} data-testid="catalog-open"
                        className="block max-w-full truncate text-left text-sm font-semibold after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:outline-[#5b4bdb]">
                        {title}
                    </button>
                    <div className={cn('truncate text-xs', MUTED)}>{entry.author ?? entry.marketplace}</div>
                </div>
                {entry.installed
                    ? <span className="text-xs text-[#1a7f37] dark:text-[#7ee2a0]" data-testid="catalog-installed">{tr('admin.installed')}</span>
                    : !entry.supported
                        ? <span className={cn('text-xs', MUTED)} title={tr('admin.coCInstallsPluginsFromGitHubOnly')} data-testid="catalog-unsupported">{tr('admin.notSupported')}</span>
                        : <Button variant="secondary" size="sm" className="relative" aria-label={tr('admin.installTitle', { title })} onClick={onOpen} data-testid="catalog-install">{tr('admin.install')}</Button>}
            </div>
            {entry.description && <p className={cn('mb-2 mt-2 line-clamp-2 text-[13px]', MUTED)}>{entry.description}</p>}
            <div className={cn('mt-auto flex gap-1.5 truncate text-xs', MUTED)}>
                {[entry.author ? entry.marketplace : '', entry.category?.toLowerCase() ?? ''].filter(Boolean).join(' · ')}
            </div>
        </li>
    );
}
