import { vi } from 'vitest';

// The Teams/WhatsApp Settings cards go over MessagingService through
// `messagingFetch(target)` (api/messagingConnections), which keeps the old
// `/api/messaging/*` fetch shape. Component tests fake those REST URLs on
// the target's fetch (or the global one), so route `messagingFetch` straight
// to that fetch. Tests of api/messagingConnections itself call `vi.unmock`.
vi.mock('../../src/react/api/messagingConnections', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/messagingConnections')>();
    return {
        ...actual,
        messagingFetch: ((target: { fetch?: (url: string, init?: RequestInit) => Promise<Response> }) =>
            (url: string, init?: RequestInit) => (target.fetch ?? fetch)(url, init)) as typeof actual.messagingFetch,
    };
});
