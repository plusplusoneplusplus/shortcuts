/**
 * ProjectsListView — every project (repo group) as a card grid, like the
 * Claude app's Projects page, with a button to create one.
 */

import { useMemo, useState } from 'react';
import { projectHash, type ProjectSection } from './projectsModel';
import { ProjectIcon } from './projectAppearance';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';

export function ProjectsListView({ projectSections, onNewProject }: { projectSections: ProjectSection[]; onNewProject: () => void }) {
    const [query, setQuery] = useState('');
    const sections = useMemo(() => {
        const q = query.trim().toLowerCase();
        return projectSections
            .map(s => ({ ...s, projects: q ? s.projects.filter(p => p.name.toLowerCase().includes(q)) : s.projects }))
            .filter(s => s.projects.length > 0);
    }, [projectSections, query]);
    const total = projectSections.reduce((n, s) => n + s.projects.length, 0);
    return (
        <div className="h-full overflow-y-auto" data-testid="projects-list-view">
            <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-4 py-6 md:px-8">
                <header className="flex items-center justify-between gap-3">
                    <h1 className="m-0 text-[24px] font-semibold">Projects</h1>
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
                        className="rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] outline-none focus:border-[#0078d4] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                )}
                {total === 0 && (
                    <div className="rounded-xl border border-dashed border-[#d4d4d4] px-6 py-10 text-center text-[13px] text-[#616161] dark:border-[#3c3c3c]">
                        No projects yet. Create one, then attach the repos and folders it works on.
                    </div>
                )}
                {sections.map(section => (
                    <section key={section.label} className="flex flex-col gap-2">
                        {projectSections.length > 1 && (
                            <h2 className="m-0 flex items-center gap-1.5 text-[12px] font-medium text-[#616161] dark:text-[#a0a0a0]">
                                {section.remote && <RemoteStatusDot serverId={section.serverId} label={section.label}
                                    fallbackStatus={section.connection} fallbackBaseUrl={section.baseUrl} />}
                                {section.remote ? `${section.label} (remote)` : section.label}
                            </h2>
                        )}
                        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]">
                            {section.projects.map(project => (
                                <a key={project.selectionId} href={projectHash(project.selectionId)} data-testid="projects-list-card"
                                    className="flex min-h-[96px] flex-col gap-1 rounded-xl border border-[#e0e0e0] p-4 text-[#1e1e1e] no-underline hover:border-[#a0a0a0] hover:shadow-sm dark:border-[#3c3c3c] dark:text-[#e0e0e0]">
                                    <span className="flex items-center gap-2"><ProjectIcon icon={project.icon} color={project.color} /><span className="truncate text-[14px] font-semibold">{project.name}</span></span>
                                    <span className="text-[12px] text-[#616161] dark:text-[#a0a0a0]">{project.offline ? 'Server offline' : project.serverLabel ? `On ${project.serverLabel}` : 'On this machine'}</span>
                                </a>
                            ))}
                        </div>
                    </section>
                ))}
            </div>
        </div>
    );
}
