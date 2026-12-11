/**
 * ProjectHome — a project's overview: what is attached (repos and folders),
 * and its threads with their state. Local projects can attach and detach;
 * remote projects are read-only here.
 */

import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getRepoGroup, type RepoGroupMember } from '../../repos/repoGroupService';
import { AttachDialog } from './ProjectDialogs';
import { ThreadStateBadge } from './ThreadStateDot';
import { detachFromProject } from './projectActions';
import { chatHash, newChatHash, projectHash, type ShellChat, type ShellProject } from './projectsModel';

function useGroupMembers(project: ShellProject) {
    const [members, setMembers] = useState<RepoGroupMember[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    useEffect(() => {
        if (project.kind !== 'group') { setMembers(null); return; }
        let live = true;
        getRepoGroup(project.workspaceId, project.baseUrl)
            .then(details => { if (live) { setMembers(details.members); setError(null); } })
            .catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, 'Could not load attached repos.')); });
        return () => { live = false; };
    }, [project.kind, project.workspaceId, project.baseUrl, tick]);
    return { members, error, reload: useCallback(() => setTick(t => t + 1), []) };
}

function timeAgo(iso: string | undefined): string {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) return '';
    const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (minutes < 1) return 'now';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

export function ProjectHome({ project, chats }: { project: ShellProject; chats: ShellChat[] }) {
    const { members, error, reload } = useGroupMembers(project);
    const [attachOpen, setAttachOpen] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const canEdit = !project.baseUrl;
    const kindLabel = project.kind === 'group'
        ? (members && members.length === 0 ? 'Empty project' : `Multi-repo project${members ? ` · ${members.length} attached` : ''}`)
        : 'Single-repo project';

    const detach = async (workspaceId: string) => {
        setActionError(null);
        try {
            await detachFromProject(project.workspaceId, workspaceId, project.baseUrl);
            reload();
        } catch (err) {
            setActionError(getSpaCocClientErrorMessage(err, 'Could not detach.'));
        }
    };

    return (
        <div className="h-full overflow-y-auto" data-testid="projects-home">
            <div className="mx-auto flex max-w-[980px] flex-col gap-5 px-4 py-4 md:px-7 md:py-6">
                <header className="flex flex-wrap items-end justify-between gap-3">
                    <div>
                        <div className="text-[12px] text-[#616161] dark:text-[#a0a0a0]">{project.serverLabel ? `On ${project.serverLabel} · ` : ''}{kindLabel}</div>
                        <h1 className="m-0 text-[22px] font-bold text-[#1e1e1e] dark:text-[#e0e0e0]">{project.name}</h1>
                    </div>
                    <a href={newChatHash(project.selectionId)} data-testid="projects-home-new-thread"
                        className="rounded-lg bg-[#0078d4] px-3 py-1.5 text-[13px] font-semibold text-white no-underline hover:bg-[#005a9e]">
                        + New thread
                    </a>
                </header>

                <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))]">
                    <section className="flex flex-col gap-2 rounded-xl border border-[#e0e0e0] p-4 dark:border-[#3c3c3c]" aria-labelledby="projects-threads-heading">
                        <h2 id="projects-threads-heading" className="m-0 text-[14px] font-semibold">Threads</h2>
                        <p className="m-0 text-[12px] text-[#616161] dark:text-[#a0a0a0]">Each thread is a Copilot or Claude session in this project.</p>
                        {chats.length === 0 && <div className="text-[12.5px] text-[#616161]">No threads yet. Start one to begin.</div>}
                        {chats.slice(0, 12).map(chat => (
                            <a key={chat.summary.id} href={chatHash(project.selectionId, chat.summary.id)} data-testid="projects-home-thread"
                                className="flex items-center gap-2 rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]">
                                <span className="min-w-0 flex-1 truncate font-medium">{chat.title}</span>
                                {chat.threads.length > 0 && <span className="text-[11.5px] text-[#616161]">{chat.threads.length} sub-thread{chat.threads.length === 1 ? "" : "s"}</span>}
                                <ThreadStateBadge state={chat.state} />
                                <span className="w-8 text-right text-[11.5px] text-[#616161]">{timeAgo(chat.summary.activityAt ?? chat.summary.startTime)}</span>
                            </a>
                        ))}
                    </section>

                    <section className="flex flex-col gap-2 rounded-xl border border-[#e0e0e0] p-4 dark:border-[#3c3c3c]" aria-labelledby="projects-attached-heading">
                        <div className="flex items-center justify-between">
                            <h2 id="projects-attached-heading" className="m-0 text-[14px] font-semibold">Attached repos and folders</h2>
                            {canEdit && <Button size="sm" variant="secondary" onClick={() => setAttachOpen(true)} data-testid="projects-attach-open">Attach</Button>}
                        </div>
                        {project.kind === 'repo' && (
                            <div className="flex flex-col rounded-lg bg-[#f7f7f7] px-3 py-2 text-[12.5px] dark:bg-[#252526]">
                                <span className="font-medium">{project.name}</span>
                                {project.rootPath && <span className="truncate text-[11.5px] text-[#616161]">{project.rootPath}</span>}
                            </div>
                        )}
                        {project.kind === 'group' && members === null && !error && <div className="text-[12.5px] text-[#616161]">Loading…</div>}
                        {project.kind === 'group' && members?.length === 0 && (
                            <div className="text-[12.5px] text-[#616161]">Nothing attached. Threads here run in the project's own folder until you attach repos or folders.</div>
                        )}
                        {members?.map(member => (
                            <div key={member.workspaceId} data-testid="projects-member" className="flex items-center gap-2 rounded-lg bg-[#f7f7f7] px-3 py-2 text-[12.5px] dark:bg-[#252526]">
                                <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="font-medium">{member.name ?? member.workspaceId}{member.stale && <span className="ml-1 text-[#c2410c]">(missing)</span>}</span>
                                    {member.rootPath && <span className="truncate text-[11.5px] text-[#616161]">{member.rootPath}</span>}
                                </span>
                                <a href={projectHash(member.workspaceId)} className="text-[12px] text-[#0078d4] no-underline hover:underline">Open</a>
                                {canEdit && (
                                    <button type="button" onClick={() => detach(member.workspaceId)} data-testid="projects-detach"
                                        className="text-[12px] text-[#616161] hover:text-[#dc2626]">Detach</button>
                                )}
                            </div>
                        ))}
                        {(error || actionError) && <div role="alert" className="text-[12px] text-[#dc2626]">{error ?? actionError}</div>}
                    </section>
                </div>
            </div>
            {canEdit && (
                <AttachDialog
                    open={attachOpen}
                    project={project}
                    members={members?.map(m => m.workspaceId) ?? []}
                    onClose={() => setAttachOpen(false)}
                    onAttached={selectionId => {
                        setAttachOpen(false);
                        if (selectionId === project.selectionId) reload();
                        else window.location.hash = projectHash(selectionId);
                    }}
                />
            )}
        </div>
    );
}
