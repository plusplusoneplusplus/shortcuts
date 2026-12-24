/**
 * What a chat turn that `coc-server` runs asks this process for
 * (`rust/server/src/turn_settings.rs`): the chat's workspace made ready, the
 * live config, and a provider's models. The front works out the rest itself.
 */
import * as os from 'os';
import type { ModelInfo } from '@plusplusoneplusplus/coc-native';
import type { ResolvedCLIConfig, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { ClaudeSDKService, getCodexBaseUrl, type Attachment, type ISDKService } from '../../agents';
import { runsInWsl } from '../../agents/wsl/wsl-agent';
import { wslCliVersion, type WslAgentProvider } from '../../agents/wsl/wsl-agent-cli';
import { loadConfigFile } from '../../config';
import type { FrontRegistration } from '../front-events';
import { readNativeCompactionSettings, readOrchestratorAutoCompactTokens } from '../processes/auto-compact';
import { createQueueRuntimeConfig } from '../queue/queue-runtime-config';
import { assertSandboxFolderExists, sandboxExecutionPath, sandboxPrepareFailure } from '../sandboxes/sandbox-execution-path';
import { enabledSandboxPlugins } from '../sandboxes/sandbox-plugins';
import type { ChatProvider } from '../tasks/task-types';
import { ensureProjectClones } from '../workspaces/repo-group-chat-context';
import { assertChatImageTransport, assertIncomingImageFiles } from './chat-image-policy';
import { ProviderModels } from './provider-models';

export interface FrontTurnDeps {
    dataDir: string;
    store: ProcessStore;
    /** The live config. */
    config: () => ResolvedCLIConfig;
    /** The default provider and its service. */
    defaultProvider: ChatProvider;
    aiService: ISDKService;
    /** A provider's service; throws when the provider is off. */
    resolveAiService: (provider: ChatProvider) => ISDKService;
    /** Has a sandbox chat's checkout ready; undefined for any other chat. */
    prepareWorkspace: (workspaceId: string) => Promise<SandboxInfo | undefined>;
}

/** The body of `turn-context`. */
interface TurnContextRequest {
    repoId: string;
    chatId: string;
    /** Empty for the server's default. */
    provider: ChatProvider | '';
    /** Where the chat ran last, or was asked to run. */
    folder: string;
    attachments: Attachment[];
    attachmentsDir?: string | null;
    /** The message's images, when a messaging app sent them. */
    images?: unknown;
    /** The provider an orchestrator chat leaves with this turn. */
    left?: ChatProvider | null;
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Why the turn can't run goes to the user as it is, so it is part of the answer. */
const orError = <T>(answer: Promise<T>): Promise<T | { error: string }> => answer.catch(error => ({ error: messageOf(error) }));

export function turnFrontRegistration(deps: FrontTurnDeps): FrontRegistration {
    const { dataDir, store } = deps;
    const queueConfig = createQueueRuntimeConfig({ get config() { return deps.config(); } });
    const models = new ProviderModels(deps.aiService);

    /** The chat's folder, there and ready to work in. */
    const prepare = async (repoId: string, folder: string) => {
        try {
            const sandbox = await deps.prepareWorkspace(repoId);
            if (sandbox) {return sandboxExecutionPath(sandbox, folder);}
            assertSandboxFolderExists(repoId, folder);
            return folder;
        } catch (error) {
            throw new Error(sandboxPrepareFailure("Could not prepare this chat's sandbox: ", error));
        }
    };
    const context = async ({ repoId, chatId, attachments, attachmentsDir, images, left, ...asked }: TurnContextRequest) => {
        const folder = await prepare(repoId, asked.folder);
        const provider = asked.provider || deps.defaultProvider;
        deps.resolveAiService(provider);
        if (left) {
            // Its pinned client would stay up for good. A provider that is off has none.
            try {
                void deps.resolveAiService(left).evictWarm?.({ warmKey: chatId })?.catch(() => undefined);
            } catch { /* off */ }
        }
        await assertIncomingImageFiles(attachments, images, attachmentsDir ?? undefined, dataDir, repoId);
        assertChatImageTransport(provider, attachments, folder);
        const plugins = await enabledSandboxPlugins(dataDir, repoId, chatId);
        return {
            dataDir, home: os.homedir(), provider, folder,
            timeoutMs: queueConfig.getDefaultTimeoutMs(),
            idleTimeoutMs: queueConfig.getDefaultIdleTimeoutMs(),
            guardCommands: queueConfig.getDangerousCommandGuard().enabled,
            pluginsEnabled: queueConfig.getPlugins().enabled,
            sandboxPlugins: plugins?.plugins.map(({ dir, manifest }) => ({ dir, providers: manifest.providers })),
            cloneFailures: await ensureProjectClones(store, dataDir, repoId),
            models: loadConfigFile()?.models,
            codexBackgroundCompaction: readNativeCompactionSettings(dataDir).codexBackgroundCompaction === true,
            codexBaseUrl: getCodexBaseUrl(),
            orchestratorAutoCompactTokens: readOrchestratorAutoCompactTokens(dataDir),
        };
    };
    const model = async (provider: ChatProvider, id: string | undefined, own: boolean): Promise<{ model?: ModelInfo }> => {
        const service = deps.resolveAiService(provider);
        return { model: await (own ? models.inCatalog(provider, service, id) : models.forTurn(provider, service, id)) };
    };
    const claudeCli = async () => {
        const service = deps.resolveAiService('claude');
        if (!(service instanceof ClaudeSDKService)) throw new Error('Claude is not available.');
        return service.cliForServer();
    };
    return {
        queries: {
            /** What the turn's settings are worked out from, or the `error` that stops it. */
            'turn-context': async body => typeof body.repoId === 'string' && typeof body.folder === 'string'
                ? orError(context(body as unknown as TurnContextRequest)) : undefined,
            /**
             * The catalog entry of `model`, missing for an unknown one; with
             * `own`, only from the provider's own list.
             */
            'turn-model': async ({ provider, model: id, own }) => typeof provider === 'string'
                ? orError(model(provider as ChatProvider, typeof id === 'string' ? id : undefined, own === true)) : undefined,
            /** The Claude Code CLI to run, or the `error` that stops the turn (`rust/server/src/claude_run/prepare.rs`). */
            'claude-cli': () => orError(claudeCli()),
            /**
             * The version of `provider`'s CLI to run in WSL for a chat in
             * `folder`, missing when it runs on this computer (`rust/server/src/wsl_agent.rs`).
             */
            'wsl-agent': async ({ provider, folder }) => typeof provider === 'string' && typeof folder === 'string'
                ? orError((async () => runsInWsl(folder) ? { version: wslCliVersion(provider as WslAgentProvider) } : {})()) : undefined,
        },
    };
}
