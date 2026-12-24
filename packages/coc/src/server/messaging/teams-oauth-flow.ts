import { randomUUID } from 'node:crypto';
import { getServerLogger } from '../logging/server-logger';
import { AuthError } from '@plusplusoneplusplus/coc-native';
import type { TeamsOAuthCredential } from '@plusplusoneplusplus/coc-native';
import type { PendingSignIns } from '../mcp-oauth/pending-sign-ins';

export type SignInCredential = Pick<TeamsOAuthCredential, 'beginBrowser' | 'wait' | 'cancelSignIn'>;

export class TeamsOAuthFlow {
    private active: { credential: SignInCredential; requestId: string } | null = null;
    private generation = 0;

    constructor(
        private readonly pending: PendingSignIns,
        private readonly credential: (serverUrl: string) => SignInCredential,
    ) {}

    async start(serverUrl: string, context?: { workspaceId?: string; processId?: string }, serverName = 'Microsoft Teams'): Promise<{
        requestId: string; authorizationUrl: string;
    }> {
        if (this.active) throw new Error('Microsoft Teams authorization is already in progress');
        const credential = this.credential(serverUrl);
        const requestId = randomUUID();
        const generation = this.generation;
        const active = { credential, requestId };
        this.active = active;
        try {
            const instructions = await credential.beginBrowser();
            if (generation !== this.generation) throw new Error('Microsoft Teams authorization was interrupted');
            await this.pending.addPending({
                requestId, serverName, serverUrl,
                authorizationUrl: instructions.authorizationUrl, ...context,
            });
            void credential.wait().then(async () => {
                if (this.active !== active) return;
                if ((await this.pending.getPending(requestId))?.status === 'pending') {
                    await this.pending.resolve(requestId, 'completed');
                }
            }).catch(async error => {
                if (this.active !== active) return;
                const reason = error instanceof AuthError ? error.code : 'Teams authentication failed';
                await this.pending.resolve(requestId, 'failed', reason);
            }).catch(error => {
                getServerLogger().warn({ err: error }, 'The end of a Teams sign-in was not noted');
            }).finally(() => {
                if (this.active === active) this.active = null;
            });
            return { requestId, authorizationUrl: instructions.authorizationUrl };
        } catch (error) {
            if (this.active === active) {
                this.active = null;
                credential.cancelSignIn();
            }
            throw error;
        }
    }

    cancel(requestId?: string): void {
        if (requestId && this.active?.requestId !== requestId) return;
        this.generation++;
        const active = this.active;
        this.active = null;
        if (!active) return;
        active.credential.cancelSignIn();
        void (async () => this.pending.resolve(active.requestId, 'failed', 'Microsoft sign-in was interrupted'))().catch(error => {
            getServerLogger().warn({ err: error }, 'The end of a Teams sign-in was not noted');
        });
    }

    isPending(requestId: string): boolean { return this.active?.requestId === requestId; }
}
