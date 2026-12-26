import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import type { ISDKService } from '../../agents';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { createCLIAIInvoker } from '../../ai-invoker';
import { CANVAS_COMPLETE_TIMEOUT_MS, createExtensionCompleteFn } from './completion';
import { resolveChatTurnModel } from '../executors/chat-turn-policy-resolver';
import { resolveActiveProvider } from '../processes/active-provider-session';
import type { ChatProvider } from '../tasks/task-types';
import type { CanvasExtensionCallbackDeps, CanvasExtensionOwner } from './host-callbacks';

interface ConversationCallbackOptions {
    config: () => Pick<CLIConfig, 'canvasExtensions'>;
    store: ProcessStore;
    dataDir: string;
    resolveAiService: (provider: ChatProvider) => ISDKService;
    log: (message: string) => void;
}

/** Canvas one-shot completions, never provider sessions. */
export function createCanvasExtensionCallbacks(options: ConversationCallbackOptions):
    Required<Pick<CanvasExtensionCallbackDeps, 'ephemeralQuery'>> {
    function validateOwner(owner: CanvasExtensionOwner, process: AIProcess | undefined): asserts process is AIProcess {
        if (!options.config().canvasExtensions?.enabled) throw new Error('Canvas extensions are disabled');
        if (!process || process.archived || process.metadata?.workspaceId !== owner.workspaceId) {
            throw new Error('Canvas conversation is missing, archived or owned by another workspace');
        }
    }

    async function readOwner(owner: CanvasExtensionOwner) {
        if (!options.config().canvasExtensions?.enabled) throw new Error('Canvas extensions are disabled');
        const process = await options.store.getProcess(owner.processId, owner.workspaceId);
        validateOwner(owner, process);
        return process;
    }

    return {
        async ephemeralQuery(owner, extensionKey, question) {
            const process = await readOwner(owner);
            const provider = resolveActiveProvider(process);
            const complete = createExtensionCompleteFn(options.dataDir, {
                ...owner, extensionKey, operation: 'session.ui.ephemeralQuery',
            }, {
                log: options.log,
                defaultModel: () => resolveChatTurnModel({
                    provider,
                    requestedModel: typeof process.metadata?.model === 'string' ? process.metadata.model : undefined,
                    dataDir: options.dataDir, workspaceId: owner.workspaceId, defaultModelMode: 'followUp',
                    onCoerced: report => options.log(`[canvas-extension ${extensionKey}] Dropping unsupported `
                        + `${report.source} model '${report.requestedModel}' for provider '${provider}'`),
                }),
                invoke: async (prompt, model) => {
                    const invoke = createCLIAIInvoker({
                        aiService: options.resolveAiService(provider), model,
                        workingDirectory: process.workingDirectory,
                        approvePermissions: false, loadMcpConfig: false,
                    });
                    const result = await invoke(prompt, { timeoutMs: CANVAS_COMPLETE_TIMEOUT_MS });
                    return result.success
                        ? { success: true, response: result.response ?? '' }
                        : { success: false, error: result.error || 'AI request failed' };
                },
            });
            const result = await complete({ prompt: question });
            if (!result.ok) throw new Error(result.error);
            await readOwner(owner);
            return { answer: result.text };
        },
    };
}
