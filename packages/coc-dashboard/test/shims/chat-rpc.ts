import { vi } from 'vitest';

// ChatService calls go through chatRpc(client). Component tests fake them as
// proto methods on the client they hand in (`client.chatRpc.updateMessage`);
// without a fake, calls go to the real client (over fetch). Tests of
// api/chatRpc itself call `vi.unmock` on it.
vi.mock('../../src/react/api/chatRpc', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatRpc')>();
    return {
        ...actual,
        chatRpc: ((client: { chatRpc?: Record<string, unknown> }) => {
            const fake = client.chatRpc;
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') {return undefined;}
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') {return faked.bind(fake);}
                    return (actual.chatRpc(client as never) as unknown as Record<string, unknown>)[prop as string];
                },
            });
        }) as unknown as typeof actual.chatRpc,
    };
});
