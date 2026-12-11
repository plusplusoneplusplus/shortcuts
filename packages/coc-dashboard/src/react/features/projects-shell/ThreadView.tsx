/**
 * ThreadView — one thread (a session) in the Projects shell: the existing
 * ChatDetail conversation, plus a side panel listing the threads it started.
 * Opening a sub-thread keeps the panel and shows a path back to its parent.
 */

import { ChatDetail } from '../chat/ChatDetail';
import { NewChatArea } from '../chat/NewChatArea';
import { ChatPreferencesProvider } from '../../contexts/ChatPreferencesContext';
import { cn } from '../../ui';
import { ThreadStateBadge } from './ThreadStateDot';
import { chatHash, findChatForTask, projectHash, type ShellChat, type ShellProject } from './projectsModel';

export function NewThreadView({ project }: { project: ShellProject }) {
    return (
        <ChatPreferencesProvider workspaceId={project.workspaceId}>
            <div className="flex h-full min-w-0 flex-1 flex-col" data-testid="projects-new-thread-view">
                <div className="border-b border-[#e0e0e0] px-5 py-3 dark:border-[#2b2b2b]">
                    <div className="text-[12px] text-[#616161] dark:text-[#a0a0a0]"><a href={projectHash(project.selectionId)} className="text-[#0078d4] no-underline hover:underline">{project.name}</a></div>
                    <h1 className="m-0 text-[17px] font-semibold">New thread</h1>
                </div>
                <div className="flex min-h-0 flex-1 flex-col">
                    <NewChatArea workspaceId={project.workspaceId} sourceSelectionId={project.selectionId} />
                </div>
            </div>
        </ChatPreferencesProvider>
    );
}

export function ThreadView({ project, chats, taskId }: { project: ShellProject; chats: ShellChat[]; taskId: string }) {
    const found = findChatForTask(chats, taskId);
    const root = found?.chat ?? null;
    const sub = found?.thread ?? null;
    return (
        <ChatPreferencesProvider workspaceId={project.workspaceId}>
            <div className="flex h-full min-w-0 flex-1" data-testid="projects-thread-view">
                <div className="flex min-w-0 flex-1 flex-col">
                    {sub && root && (
                        <div className="flex flex-wrap items-center gap-1.5 border-b border-[#e0e0e0] px-5 py-1.5 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:text-[#a0a0a0]" data-testid="projects-thread-path">
                            <a href={projectHash(project.selectionId)} className="text-[#0078d4] no-underline hover:underline">{project.name}</a>
                            <span aria-hidden="true">›</span>
                            <a href={chatHash(project.selectionId, root.summary.id)} className="text-[#0078d4] no-underline hover:underline">{root.title}</a>
                            <span aria-hidden="true">›</span>
                            <span>{sub.title}</span>
                        </div>
                    )}
                    <div className="flex min-h-0 flex-1 flex-col">
                        <ChatDetail
                            key={`${project.selectionId}|${taskId}`}
                            taskId={taskId}
                            workspaceId={project.workspaceId}
                            sourceBaseUrl={project.baseUrl}
                            sourceSelectionId={project.selectionId}
                        />
                    </div>
                </div>
                {root && root.threads.length > 0 && (
                    <aside aria-label="Threads started here" data-testid="projects-subthread-panel"
                        className="hidden w-[300px] flex-none flex-col gap-2 overflow-y-auto border-l border-[#e0e0e0] bg-[#fafafa] p-3 lg:flex dark:border-[#2b2b2b] dark:bg-[#1b1b1b]">
                        <h2 className="m-0 text-[13px] font-semibold">Threads started by {root.title}</h2>
                        <a href={chatHash(project.selectionId, root.summary.id)}
                            className={cn('rounded-lg border px-3 py-2 text-[12.5px] no-underline text-[#1e1e1e] dark:text-[#cccccc]',
                                root.summary.id === taskId ? 'border-[#0078d4]' : 'border-[#e0e0e0] dark:border-[#3c3c3c]')}>
                            <span className="font-medium">Parent thread</span>
                        </a>
                        {root.threads.map(thread => (
                            <a key={thread.summary.id} href={chatHash(project.selectionId, thread.summary.id)} data-testid="projects-subthread-card"
                                style={{ marginLeft: thread.depth * 12 }}
                                className={cn('flex flex-col gap-1 rounded-lg border bg-white px-3 py-2 text-[12.5px] no-underline text-[#1e1e1e] dark:bg-[#1e1e1e] dark:text-[#cccccc]',
                                    thread.summary.id === taskId ? 'border-[#0078d4]' : 'border-[#e0e0e0] hover:border-[#a0a0a0] dark:border-[#3c3c3c]')}>
                                <span className="truncate font-medium">{thread.title}</span>
                                <ThreadStateBadge state={thread.state} />
                            </a>
                        ))}
                    </aside>
                )}
            </div>
        </ChatPreferencesProvider>
    );
}
