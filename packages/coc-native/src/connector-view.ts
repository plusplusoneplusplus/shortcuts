/** Shared types originate in coc-native and its generated Rust DTOs. */
import type { MessagingConnector as NativeMessagingConnector } from './sdks';

export type {
    ConnectorStatus,
    MessagingInboundMessage as InboundMessage,
    MessagingSendOptions as SendOptions,
    MessagingTarget,
    MessagingConnectorOptions,
} from './sdks';

/**
 * The common surface used by the application. Provider extensions remain on
 * concrete connectors. This view also admits providers during native migration.
 */
export type MessagingConnector = Pick<NativeMessagingConnector,
    'provider' | 'start' | 'stop' | 'send' | 'listTargets'
    | 'isConnected' | 'getStatus' | 'getLastError'
> & Partial<Pick<NativeMessagingConnector, 'resolveTarget'>>;
