import type { RepoGroupChatSource, RepoGroupChatStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { useBreakpoint } from '../hooks/ui/useBreakpoint';
import type { RepoGroupChatFeedFilters } from './useRepoGroupChatFeed';
import { tr } from '../../i18n';

export function RepoGroupChatFilters({ filters, sources, onChange }: {
    filters: RepoGroupChatFeedFilters;
    sources: RepoGroupChatSource[];
    onChange: (filters: RepoGroupChatFeedFilters) => void;
}) {
    const { isMobile, isTablet } = useBreakpoint();
    const controls = <div className="flex flex-wrap gap-1 px-2 py-1 text-xs">
        <select aria-label={tr('repos.repoFilter')} value={filters.owners?.[0] ?? ''} onChange={e =>
            onChange({ ...filters, owners: e.target.value ? [e.target.value] : undefined })}>
            <option value="">{tr('repos.allRepos')}</option>
            {sources.map(source => <option key={source.workspaceId} value={source.workspaceId}>
                {source.role === 'group' ? tr('repos.group') : source.name ?? source.workspaceId}
            </option>)}
        </select>
        <select aria-label={tr('repos.statusFilter')} value={filters.statuses?.[0] ?? ''} onChange={e =>
            onChange({ ...filters, statuses: e.target.value ? [e.target.value as RepoGroupChatStatus] : undefined })}>
            <option value="">{tr('repos.allStatuses')}</option>
            {(['running', 'queued', 'completed', 'failed', 'cancelled'] as const).map(status =>
                <option key={status} value={status}>{status}</option>)}
        </select>
        <select aria-label={tr('repos.archivedFilter')} value={filters.archived ?? 'exclude'} onChange={e =>
            onChange({ ...filters, archived: e.target.value === 'only' ? 'only' : e.target.value === 'include' ? 'include' : 'exclude' })}>
            <option value="exclude">{tr('repos.unarchived')}</option><option value="only">{tr('repos.archived')}</option><option value="include">{tr('repos.allChats')}</option>
        </select>
    </div>;
    return <div className="border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
        <input type="search" aria-label={tr('repos.searchProjectConversations')} placeholder={tr('repos.searchConversationText')}
            className="w-full px-2 py-1 text-xs bg-transparent"
            value={filters.q ?? ''} onChange={e => onChange({ ...filters, q: e.target.value })} />
        {isMobile || isTablet ? <details><summary className="px-2 text-xs">{tr('repos.filters')}</summary>{controls}</details> : controls}
    </div>;
}
