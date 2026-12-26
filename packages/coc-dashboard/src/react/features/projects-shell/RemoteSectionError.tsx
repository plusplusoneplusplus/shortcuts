/**
 * The line under a remote server's heading when the server is online but its
 * project list failed to load: the error and a Retry that reloads the lists.
 */

import { useEffect, useRef, useState } from 'react';
import type { ProjectSectionError } from './projectsModel';
import { tr } from '../../../i18n';

export function RemoteSectionError({ error, onRetry, className }: {
    error: ProjectSectionError;
    onRetry?: () => void | Promise<void>;
    className?: string;
}) {
    const [retrying, setRetrying] = useState(false);
    const mounted = useRef(true);
    useEffect(() => () => { mounted.current = false; }, []);
    const retry = async () => {
        if (!onRetry || retrying) {return;}
        setRetrying(true);
        try { await onRetry(); } finally { if (mounted.current) {setRetrying(false);} }
    };
    return (
        <div role="alert" data-testid="projects-section-error" data-outdated={error.outdated ? 'true' : undefined}
            className={`flex items-start gap-2 text-[12px] text-[#a1260d] dark:text-danger-dark ${className ?? ''}`}>
            <span className="min-w-0 flex-1 break-words">{error.message}</span>
            {onRetry && (
                <button type="button" onClick={() => { void retry(); }} disabled={retrying} data-testid="projects-section-retry"
                    className="shrink-0 rounded px-1.5 text-accent hover:underline disabled:opacity-60 dark:text-accent-dark">
                    {retrying ? tr('projects.retrying') : tr('common.retry')}
                </button>
            )}
        </div>
    );
}
