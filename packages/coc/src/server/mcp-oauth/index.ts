// Token stores, cache maintenance and the pending-prompt registry live in
// @plusplusoneplusplus/coc-native; this folder holds the server wiring
// (routes, startup) and the Copilot SDK sign-in helper.
export * from '@plusplusoneplusplus/coc-native';
export type { PendingSignIns } from './pending-sign-ins';
export { createMcpOauthInfrastructure } from './mcp-oauth-infrastructure';
export type { McpOauthInfrastructure } from './mcp-oauth-infrastructure';
export { createMcpOauthOps, type McpOauthOps } from './mcp-oauth-ops';
export type { McpOauthOpsContext } from './mcp-oauth-ops';
export { initiateMcpOAuth } from './mcp-oauth-initiator';
export type {
    InitiateMcpOAuthOptions,
    InitiateMcpOAuthResult,
} from './mcp-oauth-initiator';
