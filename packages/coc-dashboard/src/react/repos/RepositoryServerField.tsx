import type { ServerSelection } from './useServerSelection';
import { tr } from '../../i18n';

export function RepositoryServerField({ id, server, onChange, disabled }: {
    id: string;
    server: ServerSelection;
    onChange: (id: string) => void;
    disabled?: boolean;
}) {
    return (
        <>
            <label className="text-xs font-medium text-ink-soft dark:text-ink-dark-faint" htmlFor={id}>{tr('repos.server')}</label>
            <select
                id={id}
                data-testid={id}
                value={server.serverId}
                onChange={e => onChange(e.target.value)}
                disabled={disabled}
                className="px-2 py-1 text-sm rounded border border-line dark:border-line-dark bg-white dark:bg-page-dark text-ink dark:text-ink-dark outline-none focus:border-accent disabled:opacity-60"
            >
                {server.choices.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
        </>
    );
}
