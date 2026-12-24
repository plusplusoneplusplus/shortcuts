/**
 * What `coc-server` asks this process for when it completes prompts itself
 * (`rust/server/src/prompt_completion.rs` in coc-native): which agent the
 * server runs on, and how its tool starts. No agent when this process has to
 * ask it (Freehand).
 */
import { ClaudeSDKService, CodexSDKService, CopilotSDKService, type ISDKService } from '../../agents';
import type { FrontRegistration } from '../front-events';

const AGENTS = [['copilot', CopilotSDKService], ['codex', CodexSDKService], ['claude', ClaudeSDKService]] as const;

export function promptCompletionFrontRegistration({ completionAi: ai }: { completionAi: ISDKService | undefined }): FrontRegistration {
    return {
        queries: {
            'prompt-completion': async ({ launch }) => {
                for (const [provider, Service] of AGENTS) {
                    if (!(ai instanceof Service)) {continue;}
                    if (launch !== true) {return { provider };}
                    return { provider, launch: await ai.catalogLaunch().catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })) };
                }
                return {};
            },
        },
    };
}
