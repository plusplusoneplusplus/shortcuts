/**
 * RequestRunner — executes SDK requests on behalf of CopilotSDKService.
 *
 * Contains the full sendMessage() and transform() logic, extracted from the
 * service facade so the facade can remain a thin wiring layer.
 *
 * Dependencies are injected at construction time so this class can be tested
 * independently of CopilotSDKService.
 */

import type {
    CopilotCliClient as CopilotClient,
    CopilotCliSession as CopilotSession,
    CopilotSessionConfig as SessionConfig,
} from './copilot-cli/client';
import type { AssistantMessageEvent, PermissionHandler, SessionEvent } from './copilot-cli/types';
import { ToolCall } from './tool-call';
import { getAIServiceLogger, createSessionLogger } from './logger';
import { loadEffectiveMcpConfig } from './mcp-config-loader';
import { McpAuthRouter } from './mcp-auth-router';
import {
    SendMessageOptions,
    TokenUsage,
    SDKInvocationResult,
    SDKAvailabilityResult,
    PermissionRequest,
    PermissionRequestResult,
    ExtendedSdkRequest,
    denyAllPermissions,
    isPermissionApproved,
    Attachment,
    ToolEvent,
} from './types';
import { DeliveryMode } from '@plusplusoneplusplus/coc-shared';
import { StreamingSession, StreamingResult } from './streaming-session';
import type { TurnEngine } from './turn-engine';
import { abortWithShells, listRunningCopilotShells, type CopilotTasksSession } from './copilot-background-shells';
import { createMidTurnUsageThrottle } from './mid-turn-usage';
import { captureCopilotToolInventory } from './copilot-tool-inventory';
import { attachAutopilotNoProgressGuard, resumeAutopilotContinuation, type AutopilotGuardSession } from './autopilot-no-progress-guard';
import { registerCopilotCocTools, isCocToolPermissionRequest, type CopilotCocTools } from './copilot-coc-tools';
import type { TransformOptions, TransformResult } from './sdk-service-interface';
import { SessionManager } from './session-manager';
import { isStreamDestroyedError } from './stream-error-guard';
import { isWithinDirectory, loadNativeCopilotRequest, createCopilotModelFallback, type CopilotSessionPlan, type NativeCopilotModelFallback } from '@plusplusoneplusplus/coc-native';
import { prepareWslImageOptions } from './wsl-image-attachments';
import { isSupportedCodexImagePath } from './image-converter';
import {
    screenDangerousCommand,
    extractPermissionRequestShellCommand,
    type DangerousCommandGuardOptions,
} from './dangerous-command-guard';
import { resolveWorkspaceExecutionContext, translatePathForExecution } from '@plusplusoneplusplus/coc-native';
import { DEFAULT_AI_TIMEOUT_MS, DEFAULT_AI_IDLE_TIMEOUT_MS } from './timeout-defaults';
import * as os from 'os';
import * as path from 'path';

/**
 * Wrap a Copilot permission handler with the dangerous-command guard (AC-07).
 *
 * Copilot already has a permission channel, so unlike the Claude path there is
 * no new interception layer to build: the SDK surfaces a `shell` permission
 * request carrying `fullCommandText`, and this screens that text with the same
 * shared guard the Claude gate uses before the host's own handler ever sees it.
 *
 * Returns `handler` unchanged when the guard is off, so a turn with the admin
 * flag off runs the exact handler it ran before the guard existed.
 *
 * Known gap, per the feature spec's fallback: the guard only sees commands the
 * Copilot runtime decides to ask about. A command the runtime auto-approves
 * without raising a permission request is not screened, and we deliberately do
 * not invent an interception layer to catch it.
 */
export function applyDangerousCommandGuardToPermissionHandler(
    handler: PermissionHandler,
    guard: DangerousCommandGuardOptions | undefined,
    signal?: AbortSignal,
): PermissionHandler {
    if (!guard?.enabled) return handler;
    return async (request, invocation) => {
        const command = extractPermissionRequestShellCommand(request as { kind?: unknown; fullCommandText?: unknown });
        if (command === null) return handler(request, invocation);
        const verdict = await screenDangerousCommand('Bash', { command }, guard, { signal });
        if (verdict.allowed) return handler(request, invocation);
        // Rule id and decision only — the command text can carry secrets.
        getAIServiceLogger().info(
            { ruleId: verdict.match?.ruleId, decision: verdict.decision },
            'Dangerous-command guard blocked a Copilot shell command',
        );
        return { kind: 'reject', feedback: verdict.denialMessage };
    };
}

function resolvePolicyDirectory(options: SendMessageOptions, directory: string): string {
    return path.resolve(options.workingDirectory ?? process.cwd(), directory);
}

/**
 * How the session is set up, decided in Rust (`copilot/request.rs`).
 * Writable and read-only external roots (e.g. repo-group members) are
 * resolved against the working directory here; Rust de-duplicates them into
 * the path permissions and the custom instruction search
 * (`AGENTS.md`, `.github/copilot-instructions.md`), since Copilot only
 * discovers those from the working directory by default.
 */
function planCopilotSession(options: SendMessageOptions): CopilotSessionPlan {
    const resolve = (directories: string[] | undefined) =>
        directories?.map(directory => resolvePolicyDirectory(options, directory));
    return loadNativeCopilotRequest().copilotPlanSession({
        hasModel: !!options.model,
        hasReasoningEffort: !!options.reasoningEffort,
        streaming: !!options.streaming,
        hasChunkCallback: !!options.onStreamingChunk,
        additionalDirectories: resolve(options.additionalDirectories),
        readOnlyDirectories: resolve(options.readOnlyDirectories),
        hasPluginDirectories: !!options.pluginDirectories,
        loadDefaultMcp: options.loadDefaultMcpConfig !== false,
        hasExplicitMcp: options.mcpServers !== undefined,
        cocHome: path.join(os.homedir(), '.coc'),
        tempDir: os.tmpdir(),
    });
}

/**
 * The read-only root a Copilot file write would land in. The CLI's sandbox
 * can let such a write through (its working directory is writable, and its
 * file tools only ask to bypass a policy it knows), so write requests are
 * checked against the roots here too. Writable roots are the sandbox's
 * read-write paths plus the working directory; one inside a read-only root
 * wins for writes inside it.
 */
function readOnlyWriteRoot(request: PermissionRequest, plan: CopilotSessionPlan, options: SendMessageOptions): string | undefined {
    if (request.kind !== 'write' || !plan.sandbox) return undefined;
    const write = request as PermissionRequest & {
        fileName?: unknown;
        resolvedPath?: unknown;
        fileEdits?: Array<{ before?: { path?: unknown }; after?: { path?: unknown } }>;
    };
    const targets = [
        write.fileName,
        write.resolvedPath,
        ...(Array.isArray(write.fileEdits) ? write.fileEdits.flatMap(edit => [edit?.before?.path, edit?.after?.path]) : []),
    ].filter((target): target is string => typeof target === 'string' && target.length > 0)
        .map(target => resolvePolicyDirectory(options, target));
    if (targets.length === 0) return undefined;
    const writable = [...plan.sandbox.readwritePaths];
    if (options.workingDirectory) writable.push(path.resolve(options.workingDirectory));
    return loadNativeCopilotRequest().copilotReadOnlyWriteRoot(targets, writable, plan.sandbox.readonlyPaths) ?? undefined;
}

// ============================================================================
// RequestRunner
// ============================================================================

/**
 * Executes Copilot SDK requests.  Receives all external dependencies at
 * construction time so it can be instantiated and tested in isolation.
 */
/** Copilot's own router; every account has it. */
const AUTO_MODEL = 'auto';

export class RequestRunner {
    /**
     * Default models (the CLI's own, or `options.modelIsDefault`) the CLI
     * reported unavailable to this account: later turns on them start on Auto
     * instead of failing first.
     */
    private modelFallbackState: NativeCopilotModelFallback | undefined;

    private get modelFallback(): NativeCopilotModelFallback {
        return (this.modelFallbackState ??= createCopilotModelFallback());
    }

    constructor(
        private readonly isAvailable: () => Promise<SDKAvailabilityResult>,
        private readonly createClient: (cwd?: string, env?: Record<string, string>) => Promise<CopilotClient>,
        private readonly sessionManager: SessionManager,
        private readonly defaultTimeoutMs: number = DEFAULT_AI_TIMEOUT_MS,
        private readonly defaultIdleTimeoutMs: number = DEFAULT_AI_IDLE_TIMEOUT_MS,
    ) {}

    private async configureDirectoryPolicy(
        session: CopilotSession,
        plan: CopilotSessionPlan,
    ): Promise<void> {
        for (const directory of plan.allowPaths) {
            const added = await session.rpc.permissions.paths.add({ path: directory });
            if (!added.success) {
                throw new Error(`Failed to apply directory access policy: could not allow "${directory}"`);
            }
        }

        if (!plan.sandbox) return;
        const updated = await session.rpc.options.update({
            sandboxConfig: {
                enabled: true,
                addCurrentWorkingDirectory: true,
                userPolicy: {
                    filesystem: {
                        readwritePaths: plan.sandbox.readwritePaths,
                        readonlyPaths: plan.sandbox.readonlyPaths,
                    },
                },
            },
        });
        if (!updated.success) {
            throw new Error('Failed to apply directory access policy: Copilot sandbox update was rejected');
        }
    }

    /**
     * With host-managed `pluginDirectories`, drop the plugins the Copilot CLI
     * installed natively (`installedPlugins`), so only CoC's plugins load. The
     * explicit `pluginDirectories` mounts are separate and stay.
     */
    private async configurePluginIsolation(
        session: CopilotSession,
        plan: CopilotSessionPlan,
    ): Promise<void> {
        if (!plan.isolatePlugins) return;
        const updated = await session.rpc.options.update({ installedPlugins: [] });
        if (!updated.success) {
            throw new Error('Failed to turn off natively installed Copilot plugins');
        }
    }

    /**
     * Send a message to Copilot via the SDK.
     * Creates a new session for each request (session-per-request pattern).
     */
    async send(options: SendMessageOptions): Promise<SDKInvocationResult> {
        const aiLog = getAIServiceLogger();
        const startTime = Date.now();
        const throwIfAborted = () => {
            if (options.signal?.aborted) {
                throw new Error('Request aborted');
            }
        };

        const availability = await this.isAvailable();
        if (!availability.available) {
            return { success: false, error: availability.error || 'Copilot SDK is not available' };
        }

        let session: CopilotSession | null = null;
        let client: CopilotClient | null = null;
        let result: SDKInvocationResult | null = null;
        let removeAbortListener: (() => void) | undefined;
        const authRouter = options.onMcpAuthRequest && options.managedMcpAuthServers
            ? new McpAuthRouter(
                options.managedMcpAuthServers, options.onMcpAuthRequest, options.onMcpOAuthRequired,
                options.signal, startTime + (options.timeoutMs ?? this.defaultTimeoutMs),
            )
            : undefined;

        // When the caller provides a pre-created client we reuse it and must
        // NOT stop it in the finally block — the caller owns its lifecycle.
        const clientOwned = !options.client;
        let cocTools: CopilotCocTools | undefined;
        let effectiveModel = options.model;

        try {
            throwIfAborted();
            if (options.managedMcpAuthServers && !options.onMcpAuthRequest) {
                throw new Error('managedMcpAuthServers requires onMcpAuthRequest');
            }
            options = await prepareWslImageOptions(options);
            throwIfAborted();
            client = options.client ?? await this.createClient(options.workingDirectory, options.environmentVariables);
            throwIfAborted();
            const preparedAttachments = this.prepareAttachments(options.attachments, options.workingDirectory);
            const plan = planCopilotSession(options);

            // Build session options — start with the required permission handler
            // so we can incrementally add optional fields.
            const effectiveHandler = applyDangerousCommandGuardToPermissionHandler(
                options.onPermissionRequest || denyAllPermissions,
                options.dangerousCommandGuard,
                options.signal,
            );
            const toolCallsMap = new Map<string, ToolCall>();

            const sessionOptions: SessionConfig = {
                onPermissionRequest: (request: PermissionRequest, invocation: { sessionId: string }) => {
                    const sessionLog = createSessionLogger(invocation.sessionId);
                    sessionLog.debug({ kind: request.kind, toolCallId: request.toolCallId || undefined, resource: (request as ExtendedSdkRequest).resource, operation: (request as ExtendedSdkRequest).operation }, 'Permission request');
                    const capturePermission = (permResult: PermissionRequestResult) => {
                        if (request.toolCallId) {
                            const tc = toolCallsMap.get(request.toolCallId);
                            if (tc) {
                                tc.permissionRequest = {
                                    kind: request.kind,
                                    timestamp: new Date(),
                                    resource: (request as ExtendedSdkRequest).resource,
                                    operation: (request as ExtendedSdkRequest).operation,
                                };
                                const approved = isPermissionApproved(permResult);
                                tc.permissionResult = {
                                    approved,
                                    timestamp: new Date(),
                                    reason: !approved ? permResult.kind : undefined,
                                };
                            }
                        }
                    };
                    // CoC's own bridged tools run without a prompt, as native tools did;
                    // a sandbox bypass under read-only roots is refused.
                    const route = loadNativeCopilotRequest().copilotPermissionRoute(
                        isCocToolPermissionRequest(request),
                        !!options.readOnlyDirectories?.length,
                        !!(request as PermissionRequest & { requestSandboxBypass?: boolean }).requestSandboxBypass,
                    );
                    const readOnlyRoot = route === 'handler' ? readOnlyWriteRoot(request, plan, options) : undefined;
                    if (readOnlyRoot) {
                        sessionLog.info({ toolCallId: request.toolCallId || undefined, readOnlyRoot }, 'Refused a file write inside a read-only folder');
                    }
                    const handlerResult = route === 'approve-once' ? { kind: 'approve-once' as const }
                        : readOnlyRoot ? { kind: 'reject' as const, feedback: `${readOnlyRoot} is read-only in this chat; do not write there.` }
                        : route === 'reject' ? { kind: 'reject' as const }
                        : effectiveHandler(request, invocation);
                    if (handlerResult && typeof (handlerResult as Promise<PermissionRequestResult>).then === 'function') {
                        return (handlerResult as Promise<PermissionRequestResult>).then(r => {
                            createSessionLogger(invocation.sessionId).debug({ kind: r.kind, requestKind: request.kind }, 'Permission result');
                            capturePermission(r);
                            return r;
                        });
                    }
                    const syncResult = handlerResult as PermissionRequestResult;
                    createSessionLogger(invocation.sessionId).debug({ kind: syncResult.kind, requestKind: request.kind }, 'Permission result');
                    capturePermission(syncResult);
                    return syncResult;
                },
            };
            const switchModelAfterSessionCreate = plan.setModelAfterCreate;

            if (options.workingDirectory) sessionOptions.workingDirectory = options.workingDirectory;
            if (options.model && !switchModelAfterSessionCreate) sessionOptions.model = options.model;
            // Token streaming: `assistant.message_delta` events only flow when the
            // session asks for them, so any caller with a chunk callback gets them.
            if (plan.streaming) sessionOptions.streaming = true;
            if (options.systemMessage) sessionOptions.systemMessage = options.systemMessage;
            if (options.reasoningEffort && !switchModelAfterSessionCreate) sessionOptions.reasoningEffort = options.reasoningEffort;
            if (options.contextTier && !switchModelAfterSessionCreate) sessionOptions.contextTier = options.contextTier;
            if (options.availableTools) sessionOptions.availableTools = options.availableTools;
            if (options.excludedTools) sessionOptions.excludedTools = options.excludedTools;
            if (options.skillDirectories) sessionOptions.skillDirectories = options.skillDirectories;
            if (options.disabledSkills?.length) sessionOptions.disabledSkills = options.disabledSkills;
            // CoC-managed plugins only: an explicit list (even []) also stops the
            // CLI's natively installed plugins (see configurePluginIsolation).
            if (options.pluginDirectories) sessionOptions.pluginDirectories = options.pluginDirectories;
            if (plan.instructionDirectories) sessionOptions.instructionDirectories = plan.instructionDirectories;
            if (options.infiniteSessions !== undefined) sessionOptions.infiniteSessions = options.infiniteSessions;
            if (options.onUserInputRequest) sessionOptions.onUserInputRequest = options.onUserInputRequest;
            if (options.onMcpAuthRequest) {
                sessionOptions.onMcpAuthRequest = authRouter?.onAuthRequest ?? options.onMcpAuthRequest;
            }

            // Load and merge MCP server configurations
            if (plan.loadMcp) {
                const effectiveMcpConfig = loadEffectiveMcpConfig({
                    workingDirectory: options.workingDirectory,
                    explicitMcpServers: options.mcpServers,
                    loadDefaultMcpConfig: options.loadDefaultMcpConfig,
                });
                const finalMcpServers = effectiveMcpConfig.mcpServers;
                aiLog.debug({
                    success: effectiveMcpConfig.success,
                    fileExists: effectiveMcpConfig.fileExists,
                    serverCount: Object.keys(finalMcpServers).length,
                }, 'Effective MCP config loaded');
                if (effectiveMcpConfig.error) aiLog.debug({ error: effectiveMcpConfig.error }, 'Effective MCP config error');

                const mcpChoice = loadNativeCopilotRequest().copilotMcpServersChoice(
                    Object.keys(finalMcpServers ?? {}).length,
                    options.mcpServers !== undefined && Object.keys(options.mcpServers).length === 0,
                );
                if (mcpChoice === 'use') {
                    // Forge's MCPLocalServerConfig allows optional `args`; the SDK requires `string[]`.
                    // The SDK treats missing args as [] at runtime, so the cast is safe.
                    sessionOptions.mcpServers = finalMcpServers as SessionConfig['mcpServers'];
                    aiLog.debug({ serverCount: Object.keys(finalMcpServers).length }, 'Using MCP servers');
                } else if (mcpChoice === 'disable') {
                    sessionOptions.mcpServers = {};
                    aiLog.debug('MCP servers explicitly disabled');
                }
            }

            // CoC's own LLM tools reach Copilot over MCP, like every other provider.
            if (options.tools?.length) {
                cocTools = await registerCopilotCocTools(options.tools, { sessionId: options.sessionId, excludedTools: options.excludedTools });
            }
            if (cocTools) {
                sessionOptions.mcpServers = { ...(sessionOptions.mcpServers ?? {}), ...cocTools.mcpServers };
                if (cocTools.excludedTools.length) {
                    sessionOptions.excludedTools = [...((sessionOptions.excludedTools as string[] | undefined) ?? []), ...cocTools.excludedTools];
                }
                throwIfAborted();
            }

            const sessionOptionsForLog = Object.fromEntries(
                Object.entries(sessionOptions).filter(([key]) => key !== 'onMcpAuthRequest').map(([key, value]) => [
                    key,
                    key === 'mcpServers' && value && typeof value === 'object'
                        ? { serverCount: Object.keys(value).length }
                        : value,
                ]),
            );
            const sessionOptionsStr = Object.keys(sessionOptions).length > 0
                ? JSON.stringify(sessionOptionsForLog)
                : '(default)';

            // Resume an existing SDK session or create a new one
            if (options.sessionId) {
                aiLog.debug({ cwd: options.workingDirectory, sessionId: options.sessionId, sessionOptionsStr }, 'Resuming session');
                try {
                    session = await client.resumeSession(options.sessionId, sessionOptions);
                    aiLog.debug({ sessionId: session.sessionId }, 'Session resumed');
                } catch (resumeError) {
                    const resumeMsg = resumeError instanceof Error ? resumeError.message : String(resumeError);
                    if (options.strictSessionResume) {
                        aiLog.error({ oldSessionId: options.sessionId, error: resumeMsg }, 'Session resume failed — strict resume forbids createSession fallback');
                        result = {
                            success: false,
                            error: `Session resume failed: ${resumeMsg}`,
                            sessionId: options.sessionId,
                            effectiveModel: options.model,
                        };
                        return result;
                    }
                    aiLog.error({ oldSessionId: options.sessionId, error: resumeMsg }, 'Session resume failed — falling back to createSession (conversation history lost)');
                    session = await client.createSession(sessionOptions);
                    aiLog.debug({ oldSessionId: options.sessionId, newSessionId: session.sessionId }, 'Fallback session created');
                }
            } else {
                aiLog.debug({ cwd: options.workingDirectory, sessionOptionsStr }, 'Creating session');
                session = await client.createSession(sessionOptions);
                aiLog.debug({ sessionId: session.sessionId }, 'Session created');
            }

            const sessionLog = createSessionLogger(session.sessionId);
            await this.configureDirectoryPolicy(session, plan);
            await this.configurePluginIsolation(session, plan);
            options.onSessionCreated?.(session.sessionId);
            authRouter?.ready(session);

            if (options.onMcpOAuthRequired && !authRouter && typeof session.on === 'function') {
                try {
                    session.on('mcp.oauth_required', (event: { id?: string; data: { requestId: string; serverName: string; serverUrl: string } }) => {
                        const evtData = event.data;
                        sessionLog.info(
                            { serverName: evtData.serverName, serverUrl: evtData.serverUrl, requestId: evtData.requestId },
                            '[MCP OAuth] oauth_required event received',
                        );
                        // Defensive: try the experimental RPC if the SDK exposes it.
                        // The method may not exist on the installed SDK build, so we
                        // probe it dynamically and never let a failure here disrupt
                        // the session.
                        const rpc = (session as unknown as { rpc?: { mcp?: { oauth?: { login?: (p: { serverName: string }) => Promise<{ authorizationUrl?: string }> } } } }).rpc;
                        const loginFn = rpc?.mcp?.oauth?.login;
                        sessionLog.debug(
                            { serverName: evtData.serverName, hasLoginRpc: typeof loginFn === 'function' },
                            '[MCP OAuth] RPC login function probe',
                        );
                        const dispatch = (authorizationUrl?: string) => {
                            sessionLog.debug(
                                { serverName: evtData.serverName, hasAuthorizationUrl: !!authorizationUrl },
                                '[MCP OAuth] Dispatching OAuth event to handler',
                            );
                            try {
                                options.onMcpOAuthRequired!({
                                    serverName: evtData.serverName,
                                    serverUrl: evtData.serverUrl,
                                    authorizationUrl,
                                    requestId: evtData.requestId,
                                    sessionId: session!.sessionId,
                                });
                            } catch (cbErr) {
                                sessionLog.warn({ err: cbErr instanceof Error ? cbErr.message : String(cbErr) }, 'onMcpOAuthRequired callback threw');
                            }
                        };
                        if (typeof loginFn === 'function') {
                            sessionLog.debug({ serverName: evtData.serverName }, '[MCP OAuth] Calling mcp.oauth.login RPC');
                            Promise.resolve()
                                .then(() => loginFn.call(rpc!.mcp!.oauth, { serverName: evtData.serverName }))
                                .then(loginResult => {
                                    sessionLog.debug(
                                        { serverName: evtData.serverName, hasAuthorizationUrl: !!loginResult?.authorizationUrl },
                                        '[MCP OAuth] mcp.oauth.login RPC succeeded',
                                    );
                                    dispatch(loginResult?.authorizationUrl);
                                })
                                .catch(loginErr => {
                                    sessionLog.warn({ serverName: evtData.serverName, err: loginErr instanceof Error ? loginErr.message : String(loginErr) }, 'mcp.oauth.login RPC failed; dispatching without URL');
                                    dispatch(undefined);
                                });
                        } else {
                            sessionLog.debug({ serverName: evtData.serverName }, '[MCP OAuth] No login RPC; dispatching without authorization URL');
                            dispatch(undefined);
                        }
                    });
                    sessionLog.debug('[MCP OAuth] Subscribed to mcp.oauth_required events');
                } catch (subErr) {
                    sessionLog.warn({ err: subErr instanceof Error ? subErr.message : String(subErr) }, 'Failed to subscribe to mcp.oauth_required');
                }
            } else if (options.onMcpOAuthRequired && !authRouter) {
                sessionLog.debug('[MCP OAuth] onMcpOAuthRequired provided but session.on is not available; OAuth events will not be captured');
            }

            // Proactive MCP OAuth probe: after session creation, attempt to call
            // mcp.oauth.login for each remote MCP server. The SDK may silently skip
            // servers that require OAuth during session initialization (never
            // connecting them), so the reactive `mcp.oauth_required` event never
            // fires. By probing login upfront we detect auth requirements early and
            // surface the authorization URL to the user via the existing handler.
            if (options.onMcpOAuthRequired && sessionOptions.mcpServers) {
                const rpc = (session as unknown as { rpc?: { mcp?: { oauth?: { login?: (p: { serverName: string }) => Promise<{ authorizationUrl?: string }> } } } }).rpc;
                const loginFn = rpc?.mcp?.oauth?.login;
                if (typeof loginFn === 'function') {
                    const configured = sessionOptions.mcpServers as Record<string, { type?: string; url?: string }>;
                    const remoteServers = loadNativeCopilotRequest().copilotOauthProbeServers(
                        Object.entries(configured).map(([name, cfg]) => ({
                            name,
                            kind: typeof cfg.type === 'string' ? cfg.type : undefined,
                            routed: !!authRouter?.owns(name, cfg.url ?? ''),
                        })),
                    ).map(name => [name, configured[name]] as const);
                    if (remoteServers.length > 0) {
                        sessionLog.debug({ remoteServerCount: remoteServers.length }, '[MCP OAuth] Proactively probing OAuth for remote MCP servers');
                        // Fire-and-forget: don't block the message send
                        for (const [serverName, cfg] of remoteServers) {
                            if (authRouter) {
                                authRouter.login(serverName, cfg.url ?? serverName);
                                continue;
                            }
                            Promise.resolve()
                                .then(() => loginFn.call(rpc!.mcp!.oauth, { serverName }))
                                .then(loginResult => {
                                    if (loginResult?.authorizationUrl) {
                                        sessionLog.info(
                                            { serverName, hasAuthorizationUrl: true },
                                            '[MCP OAuth] Proactive probe: server requires OAuth',
                                        );
                                        try {
                                            options.onMcpOAuthRequired!({
                                                serverName,
                                                serverUrl: (cfg as { url?: string }).url ?? serverName,
                                                authorizationUrl: loginResult.authorizationUrl,
                                                requestId: `proactive-${serverName}-${Date.now()}`,
                                                sessionId: session!.sessionId,
                                            });
                                        } catch (cbErr) {
                                            sessionLog.warn({ err: cbErr instanceof Error ? cbErr.message : String(cbErr) }, '[MCP OAuth] Proactive probe handler threw');
                                        }
                                    } else {
                                        sessionLog.debug({ serverName }, '[MCP OAuth] Proactive probe: no auth required or already authenticated');
                                    }
                                })
                                .catch(probeErr => {
                                    sessionLog.debug(
                                        { serverName, err: probeErr instanceof Error ? probeErr.message : String(probeErr) },
                                        '[MCP OAuth] Proactive probe failed (non-fatal)',
                                    );
                                });
                        }
                    }
                } else {
                    sessionLog.debug('[MCP OAuth] Proactive probe skipped: mcp.oauth.login RPC not available');
                }
            }

            if (switchModelAfterSessionCreate) {
                await session.setModel(options.model!, {
                    reasoningEffort: options.reasoningEffort,
                    ...(options.contextTier ? { contextTier: options.contextTier } : {}),
                });
                sessionLog.debug({ model: options.model, reasoningEffort: options.reasoningEffort, contextTier: options.contextTier }, 'Model set after session creation');
            }

            const abortSession = () => {
                sessionLog.debug('Abort signal received — disconnecting session');
                const disconnect = () => session?.disconnect().catch(() => {});
                const abort = typeof (session as { abort?: () => Promise<void> }).abort === 'function'
                    ? abortWithShells(session as CopilotTasksSession, () => (session as { abort: () => Promise<void> }).abort())
                        .catch(() => undefined).then(disconnect)
                    : disconnect();
                Promise.resolve(abort).catch(() => {});
            };
            options.signal?.addEventListener('abort', abortSession, { once: true });
            removeAbortListener = () => options.signal?.removeEventListener('abort', abortSession);
            if (options.signal?.aborted) {
                abortSession();
                throwIfAborted();
            }

            if (options.mode && session.rpc?.mode) {
                await session.rpc.mode.set({ mode: options.mode });
                sessionLog.debug({ mode: options.mode }, 'Mode set');
            }
            if (options.mode === 'autopilot') {
                await resumeAutopilotContinuation(session as AutopilotGuardSession, sessionLog);
            }

            this.sessionManager.track(session);

            if (options.onToolInventory) {
                const inventory = await captureCopilotToolInventory(session, options.signal);
                throwIfAborted();
                await options.onToolInventory(inventory);
                throwIfAborted();
            }

            const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
            let response = '';
            let tokenUsage: TokenUsage | undefined;
            let turnCount = 0;
            let capturedToolCalls: ToolCall[] | undefined;
            let userMessageEventId: string | undefined;

            const activeSession = session;
            const runTurn = async () => {
                const usesStreaming = loadNativeCopilotRequest().copilotUsesStreaming(!!options.streaming, !!options.onStreamingChunk, timeoutMs)
                    && typeof activeSession.on === 'function'
                    && typeof activeSession.send === 'function';
                const configureTurnEngine = usesStreaming && options.mode === 'autopilot'
                    ? (engine: TurnEngine) => {
                        engine.registerCleanup(attachAutopilotNoProgressGuard(activeSession as AutopilotGuardSession, sessionLog));
                    }
                    : undefined;
                const detachAutopilotGuard = !usesStreaming && options.mode === 'autopilot' && typeof activeSession.on === 'function'
                    ? attachAutopilotNoProgressGuard(activeSession as AutopilotGuardSession, sessionLog)
                    : undefined;
                try {
                    if (usesStreaming) {
                        const idleTimeoutMs = options.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
                        const streamingResult = await this.sendWithStreaming(activeSession, options.prompt, timeoutMs, options.onStreamingChunk, toolCallsMap, options.onToolEvent, idleTimeoutMs, preparedAttachments, options.deliveryMode, options.sessionId, options.onBackgroundTasksChanged, options.toolResultInterceptors, options.onTokenUsage, options.onCompaction, configureTurnEngine);
                        throwIfAborted();
                        response = streamingResult.response;
                        tokenUsage = streamingResult.tokenUsage;
                        turnCount = streamingResult.turnCount;
                        capturedToolCalls = streamingResult.toolCalls;
                        userMessageEventId = streamingResult.userMessageEventId;
                    } else {
                        const sendResult = await this.sendWithTimeout(activeSession, options.prompt, timeoutMs, preparedAttachments);
                        throwIfAborted();
                        response = sendResult?.data?.content || '';
                    }
                } finally {
                    detachAutopilotGuard?.();
                }
            };
            // A default model (the CLI's own, or a repo default the user never
            // picked for this chat) can be one the account no longer has.
            const chosenModel = options.model || undefined;
            const modelIsDefault = options.modelIsDefault === true;
            if (this.modelFallback.startOnAuto(chosenModel, modelIsDefault)) {
                await session.setModel(AUTO_MODEL);
                effectiveModel = AUTO_MODEL;
            }
            try {
                await runTurn();
            } catch (error) {
                // The turn never started on an unavailable default model, so
                // run it on Auto instead. A model the user picked still fails.
                const message = error instanceof Error ? error.message : String(error);
                if (!this.modelFallback.retryOnAuto(chosenModel, modelIsDefault, effectiveModel || undefined, message)) throw error;
                throwIfAborted();
                sessionLog.warn({ err: error, model: options.model }, 'Copilot default model is not available; using Auto');
                await session.setModel(AUTO_MODEL);
                effectiveModel = AUTO_MODEL;
                await runTurn();
            }

            const durationMs = Date.now() - startTime;
            sessionLog.debug({ durationMs }, 'Request completed');

            const outcome = loadNativeCopilotRequest().copilotAnswerOutcome(!response, turnCount);
            if (outcome !== 'reply') {
                if (outcome === 'tools-only') {
                    sessionLog.debug({ durationMs, turnCount }, 'Empty text response — treating as success (tool-based execution)');
                    result = { success: true, response: '', sessionId: session.sessionId, effectiveModel, tokenUsage, toolCalls: capturedToolCalls, userMessageEventId };
                    return result;
                }
                result = { success: false, error: 'No response received from Copilot SDK', sessionId: session.sessionId, effectiveModel, tokenUsage, toolCalls: capturedToolCalls, userMessageEventId };
                return result;
            }

            result = { success: true, response, sessionId: session.sessionId, effectiveModel, tokenUsage, toolCalls: capturedToolCalls, userMessageEventId };
            return result;

        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            const durationMs = Date.now() - startTime;

            if (session) {
                createSessionLogger(session.sessionId).error({ durationMs, err: error instanceof Error ? error : undefined }, 'Request failed');
            } else {
                aiLog.error({ durationMs, err: error instanceof Error ? error : undefined }, 'Request failed (no session)');
            }

            if (isStreamDestroyedError(errorMessage) && client && clientOwned) {
                aiLog.debug('Stream destroyed — invalidating client');
                client.stop().catch(() => {});
                client = null;
            }

            result = { success: false, error: `Copilot SDK error: ${errorMessage}`, sessionId: session?.sessionId, effectiveModel };
            return result;

        } finally {
            authRouter?.close();
            removeAbortListener?.();
            if (session) {
                this.sessionManager.untrack(session.sessionId);
                const finalSessionLog = createSessionLogger(session.sessionId);
                try {
                    await session.disconnect();
                    finalSessionLog.debug('Session disconnected');
                } catch (disconnectError) {
                    finalSessionLog.debug({ err: disconnectError }, 'Warning: Error disconnecting session');
                }
                if (client && clientOwned) {
                    try { await client.stop(); } catch { /* ignore */ }
                }
            } else if (client && clientOwned) {
                try { await client.stop(); } catch { /* ignore */ }
            }
            cocTools?.cleanup();
        }
    }

    private prepareAttachments(attachments: Attachment[] | undefined, workingDirectory?: string): Attachment[] | undefined {
        if (!attachments || attachments.length === 0) {
            return attachments;
        }

        const executionContext = resolveWorkspaceExecutionContext(workingDirectory);
        if (executionContext.kind !== 'wsl') {
            return attachments;
        }

        return attachments.map(attachment => {
            // Image paths are already prepared for the host-native runtime.
            if (attachment.type === 'file' && isSupportedCodexImagePath(attachment.path)) return attachment;
            const translatedPath = translatePathForExecution(attachment.path, executionContext);
            if (!isWithinDirectory(translatedPath, executionContext.linuxWorkingDirectory)) {
                throw new Error(`WSL mode currently only supports attachments inside the working directory: ${attachment.path}`);
            }
            return {
                ...attachment,
                path: translatedPath,
            };
        });
    }

    /**
     * Runs a single isolated transform request and returns a structured result.
     *
     * The request is fresh: it never resumes a session and never reuses a
     * caller-visible client. By default it runs with no MCP servers/tools
     * (`loadDefaultMcpConfig: false`) and denies every permission request, so it
     * cannot perform side effects unless the caller overrides those defaults.
     * The SDK owns no model default — when `options.model` is omitted the
     * provider default applies.
     *
     * @param sendFn - Optional send override (defaults to this.send). Pass
     *   `service.sendMessage.bind(service)` from the facade so tests can spy on sendMessage.
     */
    async transform(
        input: string,
        options?: TransformOptions,
        sendFn?: (opts: SendMessageOptions) => Promise<SDKInvocationResult>,
    ): Promise<TransformResult> {
        const doSend = sendFn ?? ((opts: SendMessageOptions) => this.send(opts));
        const aiLog = getAIServiceLogger();
        try {
            const result = await doSend({
                prompt: input,
                model: options?.model,
                timeoutMs: options?.timeoutMs ?? this.defaultTimeoutMs,
                workingDirectory: options?.cwd,
                signal: options?.signal,
                loadDefaultMcpConfig: options?.loadDefaultMcpConfig ?? false,
                onPermissionRequest: options?.onPermissionRequest ?? denyAllPermissions,
            });
            if (!result.success) {
                return {
                    success: false,
                    text: '',
                    error: result.error || 'AI transform failed',
                    effectiveModel: result.effectiveModel,
                    tokenUsage: result.tokenUsage,
                };
            }
            return {
                success: true,
                text: result.response ?? '',
                effectiveModel: result.effectiveModel,
                tokenUsage: result.tokenUsage,
            };
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            aiLog.error({ err: error instanceof Error ? error : undefined }, `transform: ${msg}`);
            return { success: false, text: '', error: msg };
        }
    }

    /**
     * Send a message using the streaming path.
     * Delegates to StreamingSession which encapsulates the full state machine.
     */
    sendWithStreaming(
        session: CopilotSession,
        prompt: string,
        timeoutMs: number,
        onStreamingChunk?: (chunk: string) => void,
        toolCallsMap?: Map<string, ToolCall>,
        onToolEvent?: ((event: ToolEvent) => void),
        idleTimeoutMs?: number,
        attachments?: Attachment[],
        deliveryMode?: DeliveryMode,
        callerSessionId?: string,
        onBackgroundTasksChanged?: SendMessageOptions['onBackgroundTasksChanged'],
        toolResultInterceptors?: SendMessageOptions['toolResultInterceptors'],
        onTokenUsage?: SendMessageOptions['onTokenUsage'],
        onCompaction?: SendMessageOptions['onCompaction'],
        onTurnEngine?: (engine: TurnEngine) => void,
    ): Promise<StreamingResult> {
        // Copilot emits session.usage_info far more often than the meter needs;
        // coalesce here so StreamingSession stays a plain event forwarder. The
        // throttle is created per turn and disposed with it, so no timer or
        // buffered value survives into the next turn.
        const usageThrottle = createMidTurnUsageThrottle(onTokenUsage);
        const streaming = new StreamingSession();
        const run = streaming.run(session as Parameters<StreamingSession['run']>[0], {
            prompt,
            timeoutMs,
            onStreamingChunk,
            toolCallsMap,
            onToolEvent: onToolEvent as Parameters<StreamingSession['run']>[1]['onToolEvent'],
            onBackgroundTasksChanged,
            onTokenUsage: onTokenUsage ? (usage) => usageThrottle.report(usage) : undefined,
            idleTimeoutMs,
            attachments,
            deliveryMode,
            callerSessionId,
            toolResultInterceptors,
            onCompaction,
            onTurnEngine,
        });
        const detachSteer = this.sessionManager.attachSteerTarget(session.sessionId, streaming);
        return run.finally(() => {
            detachSteer();
            usageThrottle.dispose();
        }).then(async result => {
            // A shell the agent left running (async/detached bash) outlives
            // the turn; tell the host so the chat still reads as busy.
            if (onBackgroundTasksChanged) {
                const shells = await listRunningCopilotShells(session as unknown as CopilotTasksSession);
                if (shells.length > 0) {
                    try {
                        onBackgroundTasksChanged({
                            backgroundAgents: [],
                            backgroundShells: shells,
                            backgroundTotalActive: shells.length,
                            backgroundWaitingForDrain: false,
                            afterTurn: true,
                        });
                    } catch {
                        // non-fatal
                    }
                }
            }
            return result;
        });
    }

    /**
     * Send a message without streaming (non-streaming path).
     *
     * Deliberately does NOT use the SDK's `sendAndWait()`: that helper rejects
     * its internal idle promise from a `session.error` handler, but only
     * attaches rejection handling after `await send()` resolves. When the
     * error event outraces the send acknowledgment (observed on slow CI hosts
     * with an unauthenticated CLI), the rejection has no handler attached and
     * surfaces as an unhandled rejection in the host process. This
     * re-implementation attaches all handlers before issuing `send()`.
     */
    private async sendWithTimeout(
        session: CopilotSession,
        prompt: string,
        timeoutMs: number,
        attachments?: Attachment[],
    ): Promise<AssistantMessageEvent | undefined> {
        let lastAssistantMessage: AssistantMessageEvent | undefined;
        let unsubscribe: (() => void) | undefined;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
            const settled = new Promise<AssistantMessageEvent | undefined>((resolve, reject) => {
                unsubscribe = session.on((event: SessionEvent) => {
                    if (event.type === 'assistant.message') {
                        lastAssistantMessage = event as AssistantMessageEvent;
                    } else if (event.type === 'session.idle') {
                        resolve(lastAssistantMessage);
                    } else if (event.type === 'session.error') {
                        const data = (event as { data?: { message?: string; stack?: string } }).data;
                        const error = new Error(data?.message ?? 'Unknown session error');
                        if (data?.stack) error.stack = data.stack;
                        reject(error);
                    }
                });
                timeoutId = setTimeout(
                    () => reject(new Error(`Timeout after ${timeoutMs}ms waiting for session.idle`)),
                    timeoutMs,
                );
            });
            // Mark `settled` handled before send() is issued so a session.error
            // arriving mid-send can never become an unhandled rejection; the
            // real consumer is the `await settled` below.
            settled.catch(() => { /* consumed below */ });
            await session.send({ prompt, attachments });
            return await settled;
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            unsubscribe?.();
        }
    }
}
