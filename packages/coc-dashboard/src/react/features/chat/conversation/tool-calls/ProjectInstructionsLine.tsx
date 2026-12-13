/**
 * ProjectInstructionsLine — a finished `update_project_instructions` call
 * (project orchestrator) renders as an inline event row instead of a tool
 * card, like the Claude app:
 *
 *   ~~~~~  Updated project instructions · New  Manage  ~~~~~
 *
 * "New" shows when the update arrived after the user last read the chat
 * (the turn is at or after the frozen unread point). "Manage" opens the
 * project's settings on the instructions; it only shows where a host (the
 * Projects look) supplies an opener. A running or failed call is not a
 * success, so it keeps the normal tool card.
 */
import { createContext, useContext } from 'react';
import { normalizeToolName } from './toolNormalization';
import { isRecord } from '../../../../utils/typeGuards';

export const UPDATE_PROJECT_INSTRUCTIONS_TOOL = 'update_project_instructions';

/** Opens a project's settings on its instructions. `workspaceId` is the chat's workspace (the project). */
export type OpenProjectInstructions = (workspaceId: string) => void;

const ProjectInstructionsOpenerContext = createContext<OpenProjectInstructions | null>(null);
export const ProjectInstructionsOpenerProvider = ProjectInstructionsOpenerContext.Provider;

/** The host's project instructions opener, or null outside the Projects look. */
export function useProjectInstructionsOpener(): OpenProjectInstructions | null {
    return useContext(ProjectInstructionsOpenerContext);
}

/** The open chat's first unread turn index (frozen when the chat opened), or null. */
const ChatUnreadTurnContext = createContext<number | null>(null);
export const ChatUnreadTurnProvider = ChatUnreadTurnContext.Provider;

function parseObject(value: unknown): Record<string, unknown> | null {
    if (isRecord(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const parsed = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** True for `update_project_instructions`, including MCP-qualified names from bridged providers. */
export function isProjectInstructionsToolName(rawName: string | undefined): boolean {
    const name = normalizeToolName(rawName);
    return name === UPDATE_PROJECT_INSTRUCTIONS_TOOL || name.endsWith(`__${UPDATE_PROJECT_INSTRUCTIONS_TOOL}`);
}

/** True for a successfully finished `update_project_instructions` call. */
export function isProjectInstructionsUpdate(tool: { toolName?: string; status?: string; error?: string; result?: unknown }): boolean {
    if (!isProjectInstructionsToolName(tool.toolName)) return false;
    if (tool.error || tool.status !== 'completed') return false;
    const result = parseObject(tool.result);
    if (!result) return true;
    return !('error' in result) && result.updated !== false;
}

export function ProjectInstructionsLine({ wsId, turnIndex, cleared }: { wsId?: string; turnIndex?: number; cleared?: boolean }) {
    const open = useContext(ProjectInstructionsOpenerContext);
    const unreadFrom = useContext(ChatUnreadTurnContext);
    const isNew = unreadFrom != null && turnIndex != null && turnIndex >= unreadFrom;
    const rule = <span aria-hidden className="h-1.5 flex-1" style={{ backgroundImage: WAVE, backgroundRepeat: 'repeat-x' }} />;
    return (
        <div role="separator" aria-label={cleared ? 'Cleared project instructions' : 'Updated project instructions'}
            data-testid="project-instructions-line"
            className="my-3 flex w-full items-center gap-3.5 text-[13px] text-[#737373] dark:text-[#9a9a9a]">
            {rule}
            <span className="flex items-center gap-1.5 whitespace-nowrap">
                <span>{cleared ? 'Cleared project instructions' : 'Updated project instructions'}</span>
                {isNew && (
                    <>
                        <span aria-hidden>·</span>
                        <span className="text-[#c2410c] dark:text-[#f0916a]" data-testid="project-instructions-line-new">New</span>
                    </>
                )}
                {open && wsId && (
                    <button type="button" onClick={() => open(wsId)} data-testid="project-instructions-manage"
                        className="ml-1.5 cursor-pointer border-0 bg-transparent p-0 text-[13px] text-[#404040] underline underline-offset-[3px] hover:text-[#1e1e1e] dark:text-[#c8c8c8] dark:hover:text-white">
                        Manage
                    </button>
                )}
            </span>
            {rule}
        </div>
    );
}

/** Whether the call cleared the instructions (empty text). */
export function projectInstructionsCleared(tool: { result?: unknown; args?: unknown }): boolean {
    const result = parseObject(tool.result);
    if (result && result.cleared === true) return true;
    const args = parseObject(tool.args);
    return typeof args?.instructions === 'string' && !args.instructions.trim();
}

const WAVE = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='6'%3E%3Cpath d='M0 3 Q3 0 6 3 T12 3' fill='none' stroke='%23d4d4d4' stroke-width='1.2'/%3E%3C/svg%3E\")";
