/**
 * The schedule features AutomationService serves beyond the standard verbs:
 * AI refinement of a prompt routine's instructions (CreateAutomation refine_prompt)
 * and the repo-event source status and skip log (GetAutomation
 * include_events). Multi-repo safe: refinement runs in the workspace's folder.
 */

import type { ISDKService } from '@plusplusoneplusplus/coc-agent-sdk';
import { invokeOneShotAI } from '../core/one-shot-ai';
import type { RepoEventPoller } from './repo-events/repo-event-poller';

// ============================================================================
// AI instruction refinement
// ============================================================================

/** Pure text generation, no tool use — give it a generous 2 min budget. */
const INSTRUCTION_REFINE_TIMEOUT_MS = 120_000;

const INSTRUCTION_REFINE_SYSTEM_PROMPT = `You refine the instructions for a scheduled AI prompt routine. The user wrote rough notes; rewrite them into a single, clear, well-structured prompt the AI can follow each time the schedule runs.

Rules:
- Preserve the original intent and scope. Do NOT invent new tasks, tools, or requirements.
- Make the instructions specific, actionable, and unambiguous.
- Keep it concise. Use short sentences or bullet points where they help.
- Output ONLY the refined instructions. Do NOT wrap them in markdown code fences. Do NOT add any commentary before or after.`;

/** Strip a wrapping markdown code fence from an AI response, else return trimmed text. */
export function extractRefinedInstructions(response: string): string {
    const fenced = response.match(/```[a-zA-Z]*\s*\n([\s\S]*?)```/);
    if (fenced) return fenced[1].trim();
    return response.trim();
}

export class RefineError extends Error {
    constructor(readonly kind: 'invalid' | 'unavailable' | 'timeout' | 'failed', message: string) {
        super(message);
    }
}

export interface ScheduleExtras {
    /** Rewrites rough instructions into a clear prompt, in the workspace's folder. */
    refine(workspaceId: string, request: { instructions: string; hint?: string; model?: string }): Promise<{ refined: string; raw: string }>;
    /** Repo-event source status and the events that matched but started no run. */
    events?: Pick<RepoEventPoller, 'status' | 'skips'>;
}

export function createScheduleExtras(deps: {
    aiService?: ISDKService;
    getWorkspacePath?: (workspaceId: string) => Promise<string | undefined>;
    repoEvents?: Pick<RepoEventPoller, 'status' | 'skips'>;
}): ScheduleExtras {
    return {
        events: deps.repoEvents,
        async refine(workspaceId, request) {
            const instructions = request.instructions.trim();
            if (!instructions) throw new RefineError('invalid', 'Missing required field: instructions');
            if (!deps.aiService) throw new RefineError('unavailable', 'AI service not configured');
            const hint = request.hint?.trim() ?? '';
            const workingDirectory = deps.getWorkspacePath ? await deps.getWorkspacePath(workspaceId) : undefined;
            const userPrompt = `Current instructions:\n\n${instructions}\n\n${hint ? `Additional guidance from the user:\n\n${hint}\n\n` : ''}Return the improved instructions.`;
            let result: Awaited<ReturnType<typeof invokeOneShotAI>>;
            try {
                result = await invokeOneShotAI(INSTRUCTION_REFINE_SYSTEM_PROMPT + '\n\n' + userPrompt, {
                    aiService: deps.aiService,
                    model: request.model?.trim() || undefined,
                    workingDirectory,
                    timeoutMs: INSTRUCTION_REFINE_TIMEOUT_MS,
                });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (message.toLowerCase().includes('timeout')) throw new RefineError('timeout', 'Instruction refinement timed out');
                throw new RefineError('failed', 'Instruction refinement failed: ' + message);
            }
            if (!result.success) {
                if (result.unavailable) throw new RefineError('unavailable', 'AI service unavailable');
                if (result.error.toLowerCase().includes('timeout')) throw new RefineError('timeout', 'Instruction refinement timed out');
                throw new RefineError('failed', 'Instruction refinement failed: ' + result.error);
            }
            const refined = extractRefinedInstructions(result.response);
            if (!refined) throw new RefineError('failed', 'Instruction refinement returned an empty result');
            return { refined, raw: result.response };
        },
    };
}
