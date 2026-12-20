import { expectTypeOf, it } from 'vitest';
import type * as Native from '../src/index';
import type * as Bindings from '../sdks/messaging-sdk/node/src/native-bindings';
import type {
    ConnectorStatus, InboundMessage, MessagingConnector, MessagingConnectorOptions, MessagingTarget, SendOptions,
} from '../src/connector-view';

it('uses the native contract types through the connector facade', () => {
    expectTypeOf<ConnectorStatus>().toEqualTypeOf<Native.ConnectorStatus>();
    expectTypeOf<SendOptions>().toEqualTypeOf<Bindings.MessagingSendOptions>();
    expectTypeOf<MessagingTarget>().toEqualTypeOf<Bindings.MessagingTarget>();
    expectTypeOf<MessagingConnectorOptions>().toEqualTypeOf<Native.MessagingConnectorOptions>();
            expectTypeOf<InboundMessage>().toEqualTypeOf<Native.MessagingInboundMessage>();
    expectTypeOf<Omit<InboundMessage, 'images' | 'raw'>>()
        .toEqualTypeOf<Omit<Bindings.NativeMessagingMessage, 'images' | 'rawJson'>>();
    expectTypeOf<MessagingConnector['send']>().toEqualTypeOf<Native.MessagingConnector['send']>();
    expectTypeOf<Native.WhatsAppConnector>().toExtend<MessagingConnector>();
});
