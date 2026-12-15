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
export { Ic3DirectMessageClient, TeamsIc3SendError } from './ic3/ic3-direct-message';
export { Ic3ReactionClient } from './ic3/ic3-reaction';
export { Ic3ChatClient, type Ic3ChatContent } from './ic3/ic3-chat-client';
export * from './operations';
export { Ic3Operations } from './ic3/operations-ic3';
export { isIc3DirectMessageRegion } from './ic3/ic3-direct-message-config';
export type { Ic3OperationsOptions } from './ic3/operations-ic3';
export { GraphOperations } from './graph/operations-graph';
export type { GraphOperationsOptions } from './graph/operations-graph';
export type {
    Ic3DirectMessageOptions,
    Ic3DirectMessageRegion,
    Ic3TokenProvider,
    Ic3ChatVerifier,
} from './ic3/ic3-direct-message-config';
export type { McpChannelRootPage } from './mcp/transport-mcp';
export { extractTenantId, TeamsOAuthCredential, type TeamsOAuthCredentialOptions } from './auth';
export type { InboundTeamsMessage, TeamsBotOptions, BotStatus, TeamsChannel, McpToolResult, McpToolsListResult, TeamsAuthConfig, TeamsTransportMode, TeamsTransport, TransportSendOptions } from './types';
export type { GraphOutboundOptions } from './graph/graph-credential';
export { decodeGraphHtmlEntities } from './graph/inbound-image';

export { TeamsAzureCliCredential } from './azure-cli-credential';
