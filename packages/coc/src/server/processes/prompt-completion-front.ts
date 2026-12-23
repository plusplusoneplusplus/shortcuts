/**
 * What `coc-server` asks this process for when it completes prompts itself
 * (`rust/server/src/prompt_completion.rs` in coc-native): whether the server
 * runs on Copilot, and how Copilot's tool starts.
 */
import { CopilotSDKService, type ISDKService } from '../../agents';
import type { FrontRegistration } from '../front-events';

export function promptCompletionFrontRegistration({ completionAi: ai }: { completionAi: ISDKService | undefined }): FrontRegistration {
    return {
        queries: {
            'prompt-completion': async ({ launch }) => {
                const copilot = ai instanceof CopilotSDKService;
                if (!copilot || launch !== true) {return { copilot };}
                return { copilot, launch: await ai.catalogLaunch().catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })) };
            },
        },
    };
}
