import type { MessagingInboundImage } from '../sdks';
import type { TeamsMessageRef } from './operations';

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
