import { teamsValidateAction } from '@plusplusoneplusplus/coc-native';

/** Reader origins include MCP; outbound messaging uses only Graph or IC3. */
export type TeamsBackend = 'mcp' | 'ic3' | 'graph';
export type TeamsMessagingBackend = Exclude<TeamsBackend, 'mcp'>;

export type TeamsDestination =
    | { kind: 'self' }
    /** IC3 requires the intended recipient's object ID and current connection ID, plus fresh provider verification. */
    | { kind: 'chat'; chatId: string; recipientId?: string; connectionId?: string }
    | { kind: 'channel'; teamId: string; channelId: string };

export interface TeamsMessageRef {
    destination: TeamsDestination;
    messageId: string;
    rootMessageId?: string;
    backend: TeamsBackend;
    connectionId: string;
}

export interface TeamsMessageBody {
    content: string;
    contentType: 'text' | 'html';
    mentions?: ReadonlyArray<{ id: string; displayName: string }>;
}

export type TeamsAction =
    | { kind: 'send'; destination: TeamsDestination; body: TeamsMessageBody }
    | { kind: 'reply'; parent: TeamsMessageRef; body: TeamsMessageBody }
    | { kind: 'react'; message: TeamsMessageRef; reaction: 'like' };

export type OperationSupport =
    | { supported: true }
    | { supported: false; reason: 'unsupported' | 'disabled' | 'unavailable' };

export interface OperationContext {
    signal?: AbortSignal;
}

export interface SendReceipt {
    message: TeamsMessageRef;
    outcome: 'accepted';
}

export type TeamsFailureCode =
    | 'configuration'
    | 'unsupported' | 'invalid-target' | 'authentication' | 'rate-limited'
    | 'rejected' | 'timeout' | 'protocol' | 'network' | 'unavailable';

export class TeamsOperationError extends Error {
    constructor(
        message: string,
        readonly backend: TeamsBackend,
        readonly code: TeamsFailureCode,
        readonly outcome: 'not-attempted' | 'rejected' | 'unknown',
        readonly retryAfterMs?: number,
        /** Explicit safe-retry evidence; unknown delivery must never be replayed. */
        readonly retryable = false,
    ) {
        super(message);
        this.name = 'TeamsOperationError';
    }
}

export interface TeamsOperations {
    readonly backend: TeamsMessagingBackend;
    readonly connectionId: string;
    support(action: TeamsAction): OperationSupport;
    send(destination: TeamsDestination, body: TeamsMessageBody, context?: OperationContext): Promise<SendReceipt>;
    reply(parent: TeamsMessageRef, body: TeamsMessageBody, context?: OperationContext): Promise<SendReceipt>;
    react(message: TeamsMessageRef, reaction: 'like', context?: OperationContext): Promise<void>;
    dispose(): Promise<void>;
}

export interface TeamsOperationRoutes {
    selfSend: TeamsMessagingBackend;
    chatSend: TeamsMessagingBackend;
    channelSend: TeamsMessagingBackend;
    channelReply: TeamsMessagingBackend;
    channelLike: TeamsMessagingBackend;
}

export function actionDestination(action: TeamsAction): TeamsDestination {
    return action.kind === 'send' ? action.destination
        : action.kind === 'reply' ? action.parent.destination : action.message.destination;
}

/** Validate before acquiring credentials or dispatching any write. */
export function validateAction(action: TeamsAction, backend: TeamsBackend, connectionId: string): void {
    const failure = teamsValidateAction(action, connectionId);
    if (failure) throw new TeamsOperationError(failure.message, backend, failure.code, 'not-attempted');
}

export function requireSupport(operations: TeamsOperations, action: TeamsAction): void {
    validateAction(action, operations.backend, operations.connectionId);
    const support = operations.support(action);
    if (!support.supported) {
        throw new TeamsOperationError(`Teams operation ${support.reason}`, operations.backend,
            support.reason === 'unsupported' ? 'unsupported' : 'unavailable', 'not-attempted');
    }
}

export function messageReceipt(
    operations: Pick<TeamsOperations, 'backend' | 'connectionId'>,
    destination: TeamsDestination, messageId: unknown, rootMessageId?: string,
): SendReceipt {
    if (typeof messageId !== 'string' || !messageId.trim()) {
        throw new TeamsOperationError('Teams response did not contain a message ID',
            operations.backend, 'protocol', 'unknown');
    }
    return {
        outcome: 'accepted',
        message: { destination: { ...destination }, messageId, backend: operations.backend,
            connectionId: operations.connectionId, ...(rootMessageId ? { rootMessageId } : {}) },
    };
}

/** Routes are snapshotted per owner/workspace. Writes never fail over or replay here. */
export class RoutedTeamsOperations {
    private readonly routes: Readonly<TeamsOperationRoutes>;
    private readonly backends: ReadonlyMap<TeamsMessagingBackend, TeamsOperations>;

    constructor(routes: TeamsOperationRoutes, backends: readonly TeamsOperations[]) {
        if (Object.values(routes).some(backend => backend !== 'graph' && backend !== 'ic3')
            || backends.some(backend => backend.backend !== 'graph' && backend.backend !== 'ic3')) {
            throw new RangeError('Teams messaging backends must be graph or ic3');
        }
        this.routes = Object.freeze({ ...routes });
        this.backends = new Map(backends.map(backend => [backend.backend, backend]));
        if (this.backends.size !== backends.length || backends.some(backend => !backend.connectionId.trim())
            || new Set(backends.map(backend => backend.connectionId)).size > 1) {
            throw new Error('Teams operation backends must have unique kinds and a shared connection ID');
        }
    }

    private route(action: TeamsAction): TeamsMessagingBackend {
        if (action.kind === 'reply') return this.routes.channelReply;
        if (action.kind === 'react') return this.routes.channelLike;
        return action.destination.kind === 'self' ? this.routes.selfSend
            : action.destination.kind === 'chat' ? this.routes.chatSend : this.routes.channelSend;
    }

    support(action: TeamsAction): OperationSupport {
        return this.backends.get(this.route(action))?.support(action)
            ?? { supported: false, reason: 'unavailable' };
    }

    private select(action: TeamsAction): TeamsOperations {
        const backend = this.route(action);
        const operations = this.backends.get(backend);
        if (!operations) throw new TeamsOperationError('Teams backend unavailable', backend, 'unavailable', 'not-attempted');
        requireSupport(operations, action);
        return operations;
    }

    async send(destination: TeamsDestination, body: TeamsMessageBody, context?: OperationContext): Promise<SendReceipt> {
        return this.select({ kind: 'send', destination, body }).send(destination, body, context);
    }

    async reply(parent: TeamsMessageRef, body: TeamsMessageBody, context?: OperationContext): Promise<SendReceipt> {
        return this.select({ kind: 'reply', parent, body }).reply(parent, body, context);
    }

    async react(message: TeamsMessageRef, reaction: 'like', context?: OperationContext): Promise<void> {
        return this.select({ kind: 'react', message, reaction }).react(message, reaction, context);
    }

    async dispose(): Promise<void> {
        await Promise.all([...this.backends.values()].map(backend => backend.dispose()));
    }
}
