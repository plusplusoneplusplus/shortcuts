import type { MessagingInboundImage } from '../sdks';
import type { RoutedTeamsOperations, TeamsMessageRef } from './operations';
import type { TeamsReadHints } from '../teams-notification-scheduler';

export interface InboundTeamsMessage {
    /** Exact reader/backend identity for subsequent typed operations. */
    reference?: TeamsMessageRef;
    channelId: string;
    messageId: string;
    replyToMessageId?: string;
    text: string;
    /** Lazy authenticated images, available when receiveImages is enabled. */
    images?: MessagingInboundImage[];
    senderName?: string;
    senderAadId?: string;
    /** Teams identifies the sender as an application rather than a human user. */
    botAuthored?: boolean;
    createdDateTime?: string;
    /** This tracked reply was discovered while establishing the initial channel watermark. */
    initializationReplay?: boolean;
    /** Historic repo/topic control reply from paginated root backfill; restore selection without responding. */
    historicalSelectionReplay?: boolean;
}

export interface TransportSendOptions {
    replyToId?: string;
    mentions?: Array<{ aadId: string; displayName: string }>;
}

export interface TeamsChannel {
    id: string;
    displayName: string;
    teamId?: string;
    teamName?: string;
}

/** Abstraction over communication with Teams: Graph (here) and MCP (connector). */
export interface TeamsTransport {
    readonly connectionId: string;
    readonly operations: RoutedTeamsOperations;
    /** Connect/initialize the transport with a bearer token. */
    initialize(token: string, opts: { teamId?: string; channelId?: string; chatId?: string }): Promise<void>;
    /** Send a message to a target (channelId or chatId). Returns the message ID. */
    send(target: string, text: string, opts?: TransportSendOptions): Promise<string>;
    /** Like an original channel post or its thread reply. Unsupported modes reject. */
    reactToChannelMessage(target: InboundTeamsMessage): Promise<void>;
    /** Poll for new messages since a timestamp or watermark. */
    poll(target: string, since?: string, hints?: TeamsReadHints): Promise<{ messages: InboundTeamsMessage[]; nextSince: string }>;
    /** Commit notification read progress only after the caller completes admission. */
    commitNotificationRead?(target: string): void;
    /** List channels in the team. */
    listChannels(teamId: string): Promise<TeamsChannel[]>;
    /** Resolve team/channel names to IDs (create if missing). */
    resolveTeamAndChannel(teamName: string, channelName: string): Promise<{ teamId: string; channelId: string }>;
    /** Update the bearer token (e.g. after refresh). */
    setToken(token: string): void;
    /** Set the target channel for the transport. */
    setChannelId(channelId: string): void;
    /** Disconnect/cleanup. */
    stop(): void;
    /** Enable verbose debug logging (default: false). */
    debug?: boolean;
}

export interface McpToolCall {
    method: 'tools/call';
    params: {
        name: string;
        arguments?: Record<string, unknown>;
    };
}

export interface McpToolResult {
    content: Array<{ type: string; text?: string }>;
    isError?: boolean;
}

export interface McpToolsListResult {
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
}
