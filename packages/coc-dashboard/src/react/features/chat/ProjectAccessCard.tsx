/**
 * ProjectAccessCard — asks the user to let the AI add a repo or folder to the
 * project. It shows what will be added, where it is and what chats may do
 * with it, then Allow or Don't Allow: one click answers.
 */

import { Button } from '../../ui';
import type { ProjectAccessApproval } from './hooks/useChatSSE';
import { tr } from '../../../i18n';

export interface ProjectAccessCardProps {
    approval: ProjectAccessApproval;
    options: Array<{ value: string; label: string }>;
    disabled: boolean;
    onAnswer: (value: string) => void;
}

const FOLDER_PATH = 'M1.5 3.5h4.4l1.6 1.8h7v7.7h-13z';
const BRANCH_PATH = 'M4 2a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM4 11a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM12 3a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM4 5v6M12 6c0 3-8 1.5-8 5';

export function ProjectAccessCard({ approval, options, disabled, onAnswer }: ProjectAccessCardProps) {
    const folder = approval.item === 'folder';
    const [allow, deny] = options;
    return (
        <div
            className="mx-2 my-3 rounded-lg border border-[#d4d4d4] bg-white p-3 text-[13px] text-ink shadow-sm dark:border-[#3e3e3e] dark:bg-panel-dark dark:text-[#e0e0e0]"
            data-testid="project-access-card"
        >
            <p className="font-semibold">{folder ? tr('chat.addThisFolderToProjectName', { projectName: approval.projectName }) : tr('chat.addThisRepositoryToProjectName', { projectName: approval.projectName })}</p>
            <div className="mt-2 flex items-center gap-2.5 rounded-md border border-[#d4d4d4]/70 px-2.5 py-2 dark:border-[#3e3e3e]">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true" className="h-4 w-4 shrink-0 text-accent dark:text-accent-dark">
                    <path d={folder ? FOLDER_PATH : BRANCH_PATH} />
                </svg>
                <div className="min-w-0 [overflow-wrap:anywhere]">
                    <p className="font-medium">{approval.name}</p>
                    <p className="text-xs text-[#717171] dark:text-ink-dark-muted" data-testid="project-access-location">{approval.location}</p>
                    {(approval.machine || approval.branch) && (
                        <p className="text-xs text-[#717171] dark:text-ink-dark-muted">
                            {approval.machine ? tr('chat.onMachine', { machine: approval.machine }) : tr('chat.branchBranch', { branch: approval.branch })}
                        </p>
                    )}
                </div>
            </div>
            <p className="mt-2 text-xs text-[#717171] dark:text-ink-dark-muted" data-testid="project-access-scope">
                {approval.readOnly
                    ? tr('chat.readOnlyChatsInThisProject')
                    : tr('chat.everyChatInThisProjectWill')}
            </p>
            <div className="mt-3 flex justify-end gap-2">
                <Button variant="secondary" size="sm" disabled={disabled} onClick={() => onAnswer(deny.value)} data-testid="project-access-deny">{deny.label}</Button>
                <Button size="sm" disabled={disabled} onClick={() => onAnswer(allow.value)} data-testid="project-access-allow">{allow.label}</Button>
            </div>
        </div>
    );
}
