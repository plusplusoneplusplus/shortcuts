/**
 * Teams connector — MCP discovery/reads and explicitly routed Graph and IC3 messaging; writes never fail over.
 */

export { TeamsBot, createTransport } from './bot';
export { TrouterClient, trouterAccount } from './trouter';
export type { TeamsTrouterOptions, TrouterWake, TrouterMessageUpdate, TrouterStatus, TrouterNotificationError, TrouterFailure } from './trouter';
export { McpClient } from './mcp/mcp-client';
export { GraphClient, GraphHttpError, GraphProtocolError } from './graph/graph-client';
export type { GraphChannel, GraphMessage, GraphTeam } from './graph/graph-client';
export { GraphTransport } from './graph/transport-graph';
export { ChannelTransport } from './channel-transport';
export { McpTransport } from './mcp/transport-mcp';
export { GraphOperations } from './graph/operations-graph';
export type { GraphOperationsOptions } from './graph/operations-graph';
export type { McpChannelRootPage } from './mcp/transport-mcp';
export { extractTenantId, TeamsOAuthCredential, type TeamsOAuthCredentialOptions } from './auth';
export type { TeamsBotOptions, BotStatus, TeamsChannel, McpToolResult, McpToolsListResult, TeamsAuthConfig, TeamsTransportMode, TeamsTransport } from './types';
export type { GraphOutboundOptions } from './graph/graph-credential';
export { decodeGraphHtmlEntities } from './graph/inbound-image';

