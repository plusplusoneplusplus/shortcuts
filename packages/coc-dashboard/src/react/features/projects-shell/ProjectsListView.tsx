/**
 * ProjectsListView — every project (repo group) as a card grid, like the
 * Claude app's Projects page, with a button to create one.
 */

import { ProjectListProblem } from './ProjectListStatus';
import { useMemo, useState } from 'react';
import { cn } from '../../ui';
import { projectHash, type ProjectSection, type ShellProject } from './projectsModel';
import { ProjectIcon } from './projectAppearance';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';
import { RemoteSectionError } from './RemoteSectionError';
import { RemoteSectionBoundary, ServerOfflineNote } from './RemoteSectionStatus';
import { OFFLINE_SETTLE_MS } from '../remote-shell/useDelayedFlag';
import { projectStatusParts, repoCountLabel, type ProjectStatus } from './projectStatus';

/** The location line a project card shows under its name. */
export function projectLocationLabel(project: ShellProject): string {
    return project.offline ? 'Server offline' : project.serverLabel ? `On ${project.serverLabel}` : 'On this machine';
}

/**
 * Keep the projects whose name, server label or section heading contains the
 * query (trimmed, case-insensitive). The heading and card labels are what the
 * page shows, so typing a host name like `ubuntu` finds that server's projects.
 * Sections left empty are dropped, except a server whose list failed to load:
 * it keeps its heading, error and Retry.
 */
export function filterProjectSections(sections: readonly ProjectSection[], query: string): ProjectSection[] {
    const q = query.trim().toLowerCase();
    return sections
        .map(section => {
            if (!q) {return section;}
            const fields = (p: ShellProject) => [p.name, section.label, p.serverLabel ?? 'this machine'];
            return { ...section, projects: section.projects.filter(p => fields(p).some(f => f.toLowerCase().includes(q))) };
        })
        .filter(section => section.projects.length > 0 || section.error);
}

/** A card's status line: working and needs-you counts, then time since the last activity. */
function ProjectCardStatus({ status, ready }: { status: ProjectStatus | undefined; ready: boolean }) {
    const allParts = projectStatusParts(status);
    // The activity time can still change once thread states arrive; keep its space until then.
    const parts = ready ? allParts : allParts.filter(part => part.key !== 'activity');
    if (allParts.length === 0) {return null;}
    return (
        <span className="flex min-w-0 flex-wrap items-center gap-x-3 text-[12px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-list-card-status">
            {parts.map(part => (
                <span key={part.key} className="flex items-center gap-1.5 whitespace-nowrap" data-testid={`projects-list-card-${part.key}`}>
                    {part.key === 'working' && <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#5b4bdb]" />}
                    {part.key === 'needs-you' && <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#c27c0e]" />}
                    <span className={part.key === 'needs-you' ? 'font-semibold text-[#9a5b00] dark:text-[#e0a040]' : undefined}>{part.text}</span>
                </span>
            ))}
            {!ready && <span aria-hidden="true" className="invisible whitespace-nowrap" data-testid="projects-list-card-activity-pending">Active 0m ago</span>}
        </span>
    );
}

export function ProjectsListView({ projectSections, statuses, statusesReady = true, onNewProject, onRetry, loading = false, loadError = false }: {
    projectSections: ProjectSection[];
    /** Each project's status by selection id, from data the shell already reads. Missing projects show no status line. */
    statuses?: ReadonlyMap<string, ProjectStatus>;
    /** False until thread states are known; the card then holds back the activity time, which they can change. */
    statusesReady?: boolean;
    onNewProject: () => void;
    /** Reload the project lists (Retry on a remote server whose list failed to load). */
    onRetry?: () => void | Promise<void>;
    /** True until the first project list arrives; keeps "No projects yet" from flashing. */
    loading?: boolean;
    /** True when the project list could not be loaded; shows the error instead of "No projects yet". */
    loadError?: boolean;
}) {
    const [query, setQuery] = useState('');
    const sections = useMemo(() => filterProjectSections(projectSections, query), [projectSections, query]);
    const total = projectSections.reduce((n, s) => n + s.projects.length, 0);
    const hasErrors = projectSections.some(s => s.error);
    return (
        <div className="h-full overflow-y-auto" data-testid="projects-list-view">
            <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-4 py-6 md:px-8">
                <header className="flex items-center justify-between gap-3">
                    <h1 className="m-0 max-md:sr-only text-[24px] font-semibold">Projects</h1>
                    <button type="button" onClick={onNewProject} data-testid="projects-list-new"
                        className="rounded-lg bg-[#1e1e1e] px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-[#333] dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                        + New project
                    </button>
                </header>
                <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">
                    A project groups the repos and folders its chats work on. Chats started in a project get all of them as context.
                </p>
                {total > 0 && (
                    <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search projects" aria-label="Search projects"
                        className="rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] outline-none focus:border-[#5b4bdb] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                )}
                {total === 0 && loading && <div className="text-[13px] text-[#616161]" data-testid="projects-list-loading">Loading…</div>}
                {total === 0 && !loading && loadError && <ProjectListProblem state="error" retry={onRetry ? () => { void onRetry(); } : undefined} className="text-[13px] text-[#b3261e]" />}
                {(total === 0 && !loading && !loadError && !hasErrors) || (total > 0 && sections.length === 0) ? (
                    <div className="rounded-xl border border-dashed border-[#d4d4d4] px-6 py-10 text-center text-[13px] text-[#616161] dark:border-[#3c3c3c]" data-testid="projects-list-empty">
                        {total > 0 ? 'No projects match.' : 'No projects yet. Create one, then attach the repos and folders it works on.'}
                    </div>
                ) : null}
                {sections.map(section => (
                    <RemoteSectionBoundary key={section.label} section={section} onRetry={onRetry}>{state => (
                    <section className="flex flex-col gap-2">
                        {(projectSections.length > 1 || (section.error && !section.error.unreachable) || state.offline) && (
                            <h2 className="m-0 flex items-center gap-1.5 text-[12px] font-medium text-[#616161] dark:text-[#a0a0a0]">
                                {section.remote && <RemoteStatusDot serverId={section.serverId} label={section.label}
                                    fallbackStatus={section.connection} fallbackBaseUrl={section.baseUrl} settleMs={OFFLINE_SETTLE_MS} retrying={state.retrying} />}
                                {section.remote ? `${section.label} (remote)` : section.label}
                            </h2>
                        )}
                        {state.offline
                            ? <ServerOfflineNote label={section.label} state={state} />
                            : section.error && !section.error.unreachable && <RemoteSectionError error={section.error} onRetry={onRetry} />}
                        <div className={cn('grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]', state.offline && 'opacity-60')}>
                            {section.projects.map(project => (
                                <a key={project.selectionId} href={projectHash(project.selectionId)} data-testid="projects-list-card"
                                    className="flex min-h-[96px] flex-col gap-1 rounded-xl border border-[#e0e0e0] p-4 text-[#1e1e1e] no-underline hover:border-[#a0a0a0] hover:shadow-sm dark:border-[#3c3c3c] dark:text-[#e0e0e0]">
                                    <span className="flex items-center gap-2"><ProjectIcon icon={project.icon} color={project.color} /><span className="truncate text-[14px] font-semibold">{project.name}</span></span>
                                    <span className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-list-card-location">
                                        {[projectLocationLabel(project), repoCountLabel(statuses?.get(project.selectionId)?.repoCount)].filter(Boolean).join(' · ')}
                                    </span>
                                    <ProjectCardStatus status={statuses?.get(project.selectionId)} ready={statusesReady} />
                                </a>
                            ))}
                        </div>
                    </section>
                    )}</RemoteSectionBoundary>
                ))}
            </div>
        </div>
    );
}
