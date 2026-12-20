/**
 * Teams connector — MCP discovery/reads and explicitly routed Graph and IC3 messaging; writes never fail over.
 */

export { TeamsBot, createTransport } from './bot';
export { TrouterClient, trouterAccount } from './trouter';
export type { TeamsTrouterOptions, TrouterWake, TrouterMessageUpdate, TrouterStatus, TrouterNotificationError, TrouterFailure } from './trouter';
export { McpClient } from './mcp/mcp-client';
export { ChannelTransport } from './channel-transport';
export { McpTransport } from './mcp/transport-mcp';
export type { McpChannelRootPage } from './mcp/transport-mcp';
export { extractTenantId, TeamsOAuthCredential, type TeamsOAuthCredentialOptions } from './auth';
export type { TeamsBotOptions, BotStatus, TeamsChannel, McpToolResult, McpToolsListResult, TeamsAuthConfig, TeamsTransportMode, TeamsTransport } from './types';

