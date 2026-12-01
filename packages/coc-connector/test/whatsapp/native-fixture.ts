import { vi } from 'vitest';
import type { WhatsAppConnectorOptions, MessagingRequestOptions } from '@plusplusoneplusplus/coc-native';

export function nativeStub(options: WhatsAppConnectorOptions) {
    return {
        options,
        start: vi.fn(async (_request?: MessagingRequestOptions) => { options.onStatusChange?.('connected'); }),
        stop: vi.fn(async () => { options.onStatusChange?.('disconnected'); }),
        dispose: vi.fn(),
        send: vi.fn().mockResolvedValue('text-id'),
        sendMedia: vi.fn().mockResolvedValue('media-id'),
        react: vi.fn().mockResolvedValue(undefined),
        listGroups: vi.fn().mockResolvedValue([{ jid: 'group@g.us', name: 'Group' }]),
        listTargets: vi.fn().mockResolvedValue([{ id: 'group@g.us', name: 'Group' }]),
        createGroup: vi.fn(async () => {
            options.onStatusChange?.('busy');
            options.onStatusChange?.('connected');
            return 'created@g.us';
        }),
        getMirrorAccountKey: vi.fn().mockReturnValue('opaque-account-pin'),
    };
}
export const instances: ReturnType<typeof nativeStub>[] = [];
