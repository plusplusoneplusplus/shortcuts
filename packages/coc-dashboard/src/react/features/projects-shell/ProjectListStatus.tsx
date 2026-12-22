import { createContext, useContext } from 'react';
import type { RemoteServerRuntimeStatus } from '@plusplusoneplusplus/coc-shared/coc';

/** Whether the project list is still loading, failed to load, or answered. An empty list means "no projects" only when `ready`. */
export type ProjectListState = 'loading' | 'error' | 'ready';

export interface ProjectListStatus {
    state: ProjectListState;
    retry?: (serverId?: string, fallbackStatus?: RemoteServerRuntimeStatus) => void | Promise<void>;
}

const READY: ProjectListStatus = { state: 'ready' };

export const ProjectListStatusContext = createContext<ProjectListStatus>(READY);

export function useProjectListStatus(): ProjectListStatus {
    return useContext(ProjectListStatusContext);
}

export function projectListState(loading: boolean, loadError: boolean): ProjectListState {
    return loading ? 'loading' : loadError ? 'error' : 'ready';
}

/** Shown in place of a list that is empty only because it is not loaded. */
export function ProjectListProblem({ state, retry, className }: { state: 'loading' | 'error'; retry?: () => void; className?: string }) {
    if (state === 'loading') {
        return <div className={className} role="status" data-testid="projects-list-status-loading">Loading projects…</div>;
    }
    return (
        <div className={className} role="alert" data-testid="projects-list-status-error">
            Could not load projects.{' '}
            {retry && <button type="button" onClick={() => retry()} data-testid="projects-list-status-retry" className="text-[#5b4bdb] underline dark:text-[#8577f5]">Try again</button>}
        </div>
    );
}
