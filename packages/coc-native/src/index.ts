/**
 * Native (Rust/N-API) capabilities for the CoC server.
 *
 * The addon is required, not optional: {@link loadNativeAddon} and every
 * capability accessor throw {@link NativeAddonLoadError} when a binary is
 * missing, will not load, or lacks the capability, so a packaging mistake
 * surfaces at startup instead of as a silently slower server.
 *
 * There is no opt-out. The `*Status` accessors never throw and report every one
 * of these states, which is what startup diagnostics and `/api/health` can
 * surface.
 *
 * Loading is capability-agnostic — a new capability adds a module beside
 * `repo-files` and nothing else.
 */

// One block per capability module, sorted by path, so parallel changes
// rarely touch the same lines. Prefer `export *`; list names only to
// rename or to resolve a clash.
export * from './account-rules';
export * from './config-file';
export * from './acp';
export * from './acp-freehand';
export * from './acp-remote-turn';
export * from './ado';
export * from './agent-rules';
export * from './agent-turn';
export * from './api-core';
export * from './attachments';
export * from './base';
export * from './branch-service';
export * from './canvas-extension-host';
export * from './canvas-extensions';
export * from './canvas-store';
export * from './chat-bindings';
export * from './chat-pads';
export * from './chat-layout';
export * from './chat-rules';
export * from './chat-tools';
export * from './claude-cli';
export * from './claude-options';
export * from './claude-remote-query';
export * from './claude-remote-run';
export * from './claude-session';
export * from './claude-turn';
export * from './coc-server';
export * from './coc-tool-bridge';
export * from './cli-sessions';
export * from './codex-client';
export * from './codex-items';
export * from './codex-remote-client';
export * from './codex-rollout';
export * from './codex-service';
export * from './comment-resolution';
export * from './comments';
export * from './connector';
export type { InboundMessage, SendOptions } from './connector-view';
export * from './copilot-cli';
export * from './copilot-http';
export * from './copilot-remote-cli';
export * from './copilot-remote-run';
export * from './copilot-request';
export * from './copilot-trust';
export * from './copilot-turn';
export * from './cron';
export * from './dangerous-command';
export * from './decisions';
export * from './delegation';
export * from './devtunnel';
export * from './dreams';
export * from './executor-decisions';
export * from './executor-policies';
export * from './executor-prompts';
export * from './file-category';
export * from './forge-ai';
export * from './forge-git';
export * from './forge-git-repo';
export * from './forge-git-services';
export * from './forge-queue';
export * from './forge-review';
export * from './forge-skills';
export * from './forge-tasks';
export * from './forge-utils';
export * from './generated-agent-contract';
export * from './generated-base';
export * from './git';
export * from './git-file-content';
export * from './git-file-history';
export * from './git-reads';
export * from './git-rules';
export * from './github';
export * from './github-rate-limit';
export * from './image-file';
export * from './js-yaml';
export { downloadInboundImage } from './inbound-image-download';
export * from './internal-channel';
export * from './language-server-host';
export * from './language-server-runtimes';
export * from './language-servers';
export * from './live-relays';
export * from './llm-tool-registry';
export * from './llm-tools';
export {
    loadNativeAddon,
    loadNativeSdksAddon,
    nativeAddonStatus,
    nativeSdksAddonStatus,
    NativeAddonLoadError,
    nativeBinaryCandidates,
    nativeBinaryName,
    nativeTriple,
    sdksBinaryCandidates,
    sdksBinaryName,
} from './loader';
export * from './mcp-config';
export * from './mcp-oauth';
export * from './messaging';
export * from './messaging-commands';
export * from './messaging-state';
export * from './my-work';
export * from './notes-files';
export * from './notes-fs';
export * from './notes-git';
export * from './notes-index';
export * from './notes-roots';
export * from './notes-sync';
export * from './observe';
export * from './peer-channel';
export * from './plugins';
export * from './preferences';
export * from './process-store';
export * from './process-tree';
export * from './processes';
export * from './project-access';
export * from './project-activity';
export * from './project-chat-context';
export * from './project-chat-feed';
export * from './project-context';
export * from './project-extensions';
export * from './project-files';
export * from './provider-rules';
export * from './providers';
export * from './pty';
export * from './pull-requests';
export * from './queue-ops';
export * from './queue-persistence';
export * from './queue-state';
export * from './queue-store';
export * from './queue-support';
export * from './ralph';
export * from './ralph-grilling';
export * from './ralph-run';
export * from './ralph-session-store';
export * from './remote-connectors';
export * from './remote-repo-refs';
export * from './remote-servers';
export * from './repo-files';
export * from './repo-groups';
export * from './repo-rules';
export * from './repos';
export * from './rules';
export * from './sandbox-cache';
export * from './sandbox-lifecycle';
export * from './sandbox-manager';
export * from './sandbox-names';
export * from './sandbox-plan';
export * from './sandbox-quota';
export * from './sandbox-repo-url';
export * from './sandboxes';
export * from './saved-environments';
export * from './schedule-requests';
export * from './schedule-rules';
export * from './schedule-store';
export * from './schedules';
export * from './sdks';
export * from './server-browser';
export * from './server-folders';
export * from './server-git';
export * from './shared-chat';
export * from './shared-config';
export * from './shared-editor';
export * from './shared-git';
export * from './shared-helpers';
export * from './shared-models';
export * from './shared-reference';
export * from './shared-runtime';
export * from './skills';
export * from './sqlite';
export * from './settings-files';
export * from './storage-snapshot';
export * from './storage-stores';
export * from './store-owner';
export * from './stored-comments';
export * from './symbols-lsp';
export * from './task-files';
export * from './task-group-store';
export * from './teams-action-policy';
export * from './teams-azure-cli';
export * from './teams-credentials';
export * from './teams-graph-policy';
export * from './teams-graph-request';
export * from './teams-ic3-policy';
export * from './teams-mcp-policy';
export * from './teams-notification-scheduler';
export * from './teams-relay';
export * from './teams-requests';
export * from './teams-trouter-rules';
export * from './teams/auth';
export * from './teams/azure-cli-credential';
export * from './teams/bot';
export * from './teams/channel-transport';
export * from './teams/graph/channel-reader';
export * from './teams/graph/graph-client';
export * from './teams/graph/graph-credential';
export * from './teams/graph/inbound-image';
export * from './teams/graph/operations-graph';
export * from './teams/graph/transport-graph';
export * from './teams/ic3/ic3-chat-client';
export * from './teams/ic3/ic3-credential';
export * from './teams/ic3/ic3-direct-message';
export * from './teams/ic3/ic3-direct-message-config';
export * from './teams/ic3/ic3-reaction';
export * from './teams/ic3/operations-ic3';
export * from './teams/mcp/mcp-client';
export * from './teams/mcp/transport-mcp';
export * from './teams/operations';
export * from './teams/seams';
export * from './teams/trouter';
export type { InboundTeamsMessage, TeamsChannel, TeamsTransport, TransportSendOptions } from './teams/types';
export type { McpToolCall, McpToolResult, McpToolsListResult } from './teams/types';
export type { TeamsBotOptions, BotStatus as TeamsBotStatus, TeamsAuthConfig, TeamsTransportMode } from './teams/types';
export * from './terminal-sessions';
export * from './transcripts';
export * from './trigger-fetch';
export * from './trigger-lifecycle';
export * from './trigger-store';
export * from './triggers';
export * from './turn-owner';
export * from './turn-writes';
export * from './types';
export * from './usage-cost';
export * from './voice';
export * from './warm-scopes';
export * from './watch';
export * from './webview2';
export { ImageDownloadError, WhatsAppBot, WhatsAppMediaError } from './whatsapp-bot';
export type {
    BotOptions, BotStatus, ImageDownloadErrorCode, InboundImage, InboundWAMessage, WhatsAppMediaErrorCode,
    WhatsAppOutboundMedia,
} from './whatsapp-bot';
export * from './wkwebview';
export * from './workspace-id';
export * from './workspace-mcp';
export * from './worktrees';
