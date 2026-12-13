import { expectTypeOf, it } from 'vitest';
import type * as Native from '@plusplusoneplusplus/coc-native';
import type * as Bindings from '../../../coc-native/sdks/messaging-sdk/node/src/native-bindings';
import type {
    ConnectorStatus, ImageDownloadOptions, InboundImage, InboundMessage,
    MessagingConnector, MessagingConnectorOptions, MessagingTarget, SendOptions,
} from '../../src/core';

it('uses the native contract types through the connector facade', () => {
    expectTypeOf<ConnectorStatus>().toEqualTypeOf<Native.ConnectorStatus>();
    expectTypeOf<SendOptions>().toEqualTypeOf<Bindings.MessagingSendOptions>();
    expectTypeOf<MessagingTarget>().toEqualTypeOf<Bindings.MessagingTarget>();
    expectTypeOf<MessagingConnectorOptions>().toEqualTypeOf<Native.MessagingConnectorOptions>();
    expectTypeOf<ImageDownloadOptions>().toEqualTypeOf<Native.ImageDownloadOptions>();
    expectTypeOf<InboundImage>().toEqualTypeOf<Native.MessagingInboundImage>();
    expectTypeOf<InboundMessage>().toEqualTypeOf<Native.MessagingInboundMessage>();
    expectTypeOf<Omit<InboundMessage, 'images' | 'raw'>>()
        .toEqualTypeOf<Omit<Bindings.NativeMessagingMessage, 'images' | 'rawJson'>>();
    expectTypeOf<MessagingConnector['send']>().toEqualTypeOf<Native.MessagingConnector['send']>();
    expectTypeOf<Native.WhatsAppConnector>().toExtend<MessagingConnector>();
});
