import type { TeamsIc3SessionOptions, TeamsIc3Request } from '@plusplusoneplusplus/coc-native';

/** Fake the session boundary while keeping assertions on concrete protocol commands. */
export function mockIc3Session(writes: { sendMessage?: (...args: any[]) => any; setReaction?: (...args: any[]) => any }) {
    return class {
        constructor(private readonly options: TeamsIc3SessionOptions) {}
        async connect(signal = new AbortController().signal) {
            const credential = await this.options.credentials.getCredential({ purpose: 'read', forceRefresh: false, signal });
            return { tenantId: credential.tenantId, userId: credential.userId };
        }
        async request(request: TeamsIc3Request, { signal = new AbortController().signal } = {}) {
            const credential = await this.options.credentials.getCredential({ purpose: 'write', forceRefresh: false, signal });
            const options = { ...credential, region: this.options.region, signal };
            if (request.kind === 'sendMessage') {
                const { kind, ...message } = request;
                return { kind: 'sent', messageId: await writes.sendMessage!(options, message) };
            }
            if (request.kind === 'setReaction') {
                const { kind, ...target } = request;
                await writes.setReaction!(options, target);
                return { kind: 'reactionSet' };
            }
            throw new Error('Unexpected read in a write test.');
        }
        dispose() {}
    };
}
