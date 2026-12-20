/**
 * Teams connector — MCP discovery/reads and explicitly routed Graph and IC3 messaging; writes never fail over.
 */

export { TeamsBot, createTransport } from './bot';
export { ChannelTransport } from './channel-transport';
export { McpTransport } from './mcp/transport-mcp';
export type { McpChannelRootPage } from './mcp/transport-mcp';
export type { TeamsBotOptions, BotStatus, TeamsChannel, TeamsAuthConfig, TeamsTransportMode, TeamsTransport } from './types';

