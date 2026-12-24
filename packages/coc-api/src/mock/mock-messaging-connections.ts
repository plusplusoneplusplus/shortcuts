import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { ACCOUNT_NETWORKS, CHAT_NETWORKS, type AccountNetwork } from '../conversation-ids';
import { ChannelBindingSchema, MessagingGroupSchema, MessagingProvider, type ChannelBinding, type MessagingGroup, type MessagingService } from '../gen/coc/v1/messaging_pb';

export type MockMessagingConnectionRpcs = Pick<ServiceImpl<typeof MessagingService>,
    'getMessagingConnection' | 'updateMessagingConnection' | 'startMessagingSignIn' | 'listMessagingConnectionAttempts'
    | 'getMessagingConnectionAttempt' | 'listMessagingGroups' | 'createMessagingGroup' | 'getChannelBinding'
    | 'listChannelBindingChats' | 'updateChannelBinding'>;

const NO_ACCOUNT: JsonObject = { status: 'not-configured', workspaceName: null, displayName: null, error: null, question: null };

/**
 * The Teams and WhatsApp connections in memory: both start off; saving
 * config merges fields into the status, reconnecting an enabled one marks it
 * connected. No connection history is kept (NotFound, like a server with
 * Teams observability off). Slack connects with any two tokens, Telegram with
 * any phone number and code.
 */
export function createMockMessagingConnections(messages: { setConnected(network: AccountNetwork, connected: boolean): void }): MockMessagingConnectionRpcs {
    const status: Record<number, JsonObject> = {
        [MessagingProvider.TEAMS]: { enabled: false, status: 'disconnected', error: null, oauthAvailable: false, teamsOAuthAvailable: false },
        [MessagingProvider.WHATSAPP]: { enabled: false, status: 'disconnected', qr: null, error: null },
        [MessagingProvider.SLACK]: { ...NO_ACCOUNT },
        [MessagingProvider.TELEGRAM]: { ...NO_ACCOUNT },
    };
    const groups: MessagingGroup[] = [create(MessagingGroupSchema, { id: 'mock-group@g.us', name: 'CoC' })];
    let binding: ChannelBinding | undefined;
    const of = (provider: MessagingProvider) => {
        const s = status[provider];
        if (!s) {throw new ConnectError('provider is required', Code.InvalidArgument);}
        return s;
    };
    const whatsapp = (provider: MessagingProvider) => {
        if (provider !== MessagingProvider.WHATSAPP) {throw new ConnectError('only WhatsApp has groups', Code.InvalidArgument);}
        if (of(provider).enabled !== true) {throw new ConnectError('WhatsApp not enabled', Code.FailedPrecondition);}
    };
    const teamsOnly = (provider: MessagingProvider) => {
        if (provider !== MessagingProvider.TEAMS) {throw new ConnectError('only Teams has this', Code.InvalidArgument);}
    };
    return {
        getMessagingConnection: req => ({ status: { ...of(req.provider) } }),
        updateMessagingConnection(req) {
            const s = of(req.provider);
            const config = req.config ?? {};
            if (Object.keys(config).length === 0 && !req.reconnect) {throw new ConnectError('Provide config fields or reconnect', Code.InvalidArgument);}
            const network = ACCOUNT_NETWORKS.find(n => CHAT_NETWORKS[n].provider === req.provider);
            if (network) {
                const isCode = (s.question as JsonObject | null)?.ask === 'code' && Boolean(config.code);
                if (config.apiId && config.apiHash && config.phone && network === 'telegram') {
                    s.question = { ask: 'code', sentTo: 'app' };
                } else if (network === 'slack' ? config.token && config.appToken : isCode) {
                    Object.assign(s, { status: 'ready', workspaceName: network === 'slack' ? 'Acme' : '', displayName: 'Mock User', question: null });
                } else if (config.enabled === false) {
                    Object.assign(s, NO_ACCOUNT);
                } else if (config.cancel === true) {
                    s.question = null;
                } else {
                    throw new ConnectError('Not a sign-in answer', Code.InvalidArgument);
                }
                messages.setConnected(network, s.status === 'ready');
                return { status: { ...s } };
            }
            Object.assign(s, config);
            if (req.reconnect) {
                if (s.enabled !== true) {throw new ConnectError('not enabled', Code.FailedPrecondition);}
                s.status = 'connected';
            }
            if (s.enabled === false) {s.status = 'disconnected';}
            return { status: { ...s } };
        },
        startMessagingSignIn(req) {
            teamsOnly(req.provider);
            return { signIn: { requestId: 'mock-teams-sign-in', authorizationUrl: 'https://login.example.test/devicelogin', userCode: 'MOCK-CODE' } };
        },
        listMessagingConnectionAttempts(req) {
            teamsOnly(req.provider);
            throw new ConnectError('Teams connection history is unavailable', Code.NotFound);
        },
        getMessagingConnectionAttempt(req) {
            teamsOnly(req.provider);
            throw new ConnectError('Teams connection history is unavailable', Code.NotFound);
        },
        listMessagingGroups(req) {
            whatsapp(req.provider);
            return { groups };
        },
        createMessagingGroup(req) {
            whatsapp(req.provider);
            if (!req.name.trim() || req.name.length > 100) {throw new ConnectError('Provide a WhatsApp group name', Code.InvalidArgument);}
            const group = create(MessagingGroupSchema, { id: `mock-${groups.length + 1}@g.us`, name: req.name.trim() });
            groups.push(group);
            return { group };
        },
        getChannelBinding() {
            if (status[MessagingProvider.TEAMS].status !== 'connected') {throw new ConnectError('Connect Teams before configuring the channel binding', Code.FailedPrecondition);}
            return binding ? { binding, unavailable: false } : { unavailable: false };
        },
        listChannelBindingChats(req) {
            if (!req.repoId) {throw new ConnectError('Invalid chat pagination', Code.InvalidArgument);}
            return { chats: [], nextOffset: -1 };
        },
        updateChannelBinding(req) {
            if (!req.binding?.repoId || !req.binding.chatId) {throw new ConnectError('Provide a workspace and chat', Code.InvalidArgument);}
            if (status[MessagingProvider.TEAMS].status !== 'connected') {throw new ConnectError('Connect Teams before configuring the channel binding', Code.FailedPrecondition);}
            const expectedMatches = req.expectUnbound ? !binding
                : !req.expected || (binding?.repoId === req.expected.repoId && binding?.chatId === req.expected.chatId);
            if (!expectedMatches) {throw new ConnectError('The channel binding changed. Reload the page before saving.', Code.FailedPrecondition);}
            binding = create(ChannelBindingSchema, { repoId: req.binding.repoId, chatId: req.binding.chatId, title: req.binding.chatId });
            return { binding };
        },
    };
}
