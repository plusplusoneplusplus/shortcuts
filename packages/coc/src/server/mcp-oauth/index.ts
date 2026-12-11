// Token stores, cache maintenance and the pending-prompt registry live in
// @plusplusoneplusplus/coc-mcp-oauth; this folder holds the server wiring
// (routes, startup) and the Copilot SDK sign-in helper.
export * from '@plusplusoneplusplus/coc-mcp-oauth';
export { createMcpOauthInfrastructure } from './mcp-oauth-infrastructure';
export type { McpOauthInfrastructure } from './mcp-oauth-infrastructure';
export { registerMcpOauthRoutes } from './mcp-oauth-routes';
export type { McpOauthRouteContext } from './mcp-oauth-routes';
export { initiateMcpOAuth } from './mcp-oauth-initiator';
export type {
    InitiateMcpOAuthOptions,
    InitiateMcpOAuthResult,
} from './mcp-oauth-initiator';
