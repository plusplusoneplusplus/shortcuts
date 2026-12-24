/**
 * The auth, Teams and WhatsApp capabilities, from the SDK repos.
 *
 * Their N-API bindings and TypeScript wrappers live in auth-sdk and
 * messaging-sdk (submodules under `sdks/`, each tested in its own repo). CoC
 * links both sets of bindings into one binary, `coc-native-sdks`, built and
 * cached apart from the main addon, and points each wrapper at it here.
 */

import { configureNativeAddon as useForAuth } from '../sdks/auth-sdk/node/src/loader';
import { configureNativeAddon as useForMessaging } from '../sdks/messaging-sdk/node/src/loader';
import { loadNativeSdksAddon, resetNativeAddonCache as resetLoaderCache } from './loader';

function configure(): void {
    useForAuth(loadNativeSdksAddon);
    useForMessaging(loadNativeSdksAddon);
}
configure();

/**
 * Drop every cached resolution, the SDK wrappers' included — for tests that
 * flip the environment. The package exports this one, not the loader's.
 */
export function resetNativeAddonCache(): void {
    resetLoaderCache();
    configure();
}

export {
    acquireClaudeCredential, AppSecretStore, AuthError, ClaudeCredentialError, DEFAULT_MICROSOFT_CLIENT_ID,
    exchangeMicrosoftRefreshToken, GitHubDeviceSignIn, GitHubTokenError, GitHubTokenStore, loadNativeAuth, loadNativeClaudeAuth, loadNativeGitHubAuth,
    loadNativeMicrosoftOAuthRefresh, MicrosoftOAuthRefreshError, MicrosoftOAuthSignIn, MicrosoftTokenProvider,
    readGitHubCredential,
} from '../sdks/auth-sdk/node/src/index';
export type {
    AppSecretStoreOptions, AuthErrorCode, ClaudeCredentialOptions, ClaudeCredentialSnapshot, GitHubAccount, GitHubCredentialOptions,
    GitHubCredentialSnapshot, GitHubDeviceCode, GitHubDeviceSignInOptions, GitHubGrant, MicrosoftAccount, MicrosoftOAuthOptions, MicrosoftOAuthRefreshOptions,
    MicrosoftOAuthRefreshRejection, MicrosoftOAuthRefreshResponse, MicrosoftSignInInstructions,
    MicrosoftSignInResult, MicrosoftToken, MicrosoftTokenProviderOptions, MicrosoftTokenSource,
    OAuthRefreshRejection,
} from '../sdks/auth-sdk/node/src/index';

// Phone pairing (QR windows, paired devices, SSH keys, Dev Tunnel tokens) lives in auth-sdk.
export {
    createDeviceCheck, createPhoneGate, hasPairedDevices, isTailnetAddress, loadNativePairing, mintPhoneTunnelAccess, mintTunnelAccess,
    PairingError,
    Pairings,
} from '../sdks/auth-sdk/node/src/index';
export type {
    ClaimedPairedDevice, OpenedPairingWindow, PairedDevice, PairingErrorKind, PairingMode, PairingOptions, PhoneDoor,
    PhoneGateVerdict, PhoneTunnelAccess, TunnelAccess,
} from '../sdks/auth-sdk/node/src/index';

export {
    loadNativeMessaging, loadNativeStore, loadNativeTeams, MessageStore, MessagingError, MessagingSession, MockTeamsServer, NativeTeamsError,
    startMockSlackServer, startMockTelegramServer, TeamsIc3Session, TelegramSignIn, WhatsAppConnector,
} from '../sdks/messaging-sdk/node/src/index';
export type {
    ConnectorStatus, ImageDownloadOptions, MessagingConnector, MessagingConnectorOptions, MessagingDelivery,
    MessagingErrorCode, MessagingInboundImage, MockTeamsMessage, MockTeamsRequest, MessagingInboundMessage, MessagingMention, MessagingOutboundMedia,
    MessagingPairingChallenge, MessagingRequestOptions, MessagingSendOptions, MessagingTarget,
    MessagingSessionEvent, MessagingWhatsAppMetadata, MockSlackServer, MockTelegramServer, SessionNotifyPolicy, TelegramSignInStep, NativeTeamsDelivery, NativeTeamsErrorCode, TeamsIc3Account, TeamsIc3Chat,
    TeamsIc3Credential, TeamsIc3CredentialProvider, TeamsIc3Cursor, TeamsIc3LiveEvent, TeamsIc3Message,
    TeamsIc3Notification, TeamsIc3NotifyPolicy, TeamsIc3Page, TeamsIc3Request, TeamsIc3Result,
    TeamsIc3SessionOptions, TeamsIc3WatchOptions, WhatsAppConnectorOptions,
    MessageStoreOptions, StoreAccount, StoredConversation, StoredMessage, StoredMessagesQuery, StoredOutboxItem,
    StoredSearchHit, TeamsIc3FlushReport, TeamsIc3SyncOptions, TeamsIc3SyncReport,
} from '../sdks/messaging-sdk/node/src/index';
