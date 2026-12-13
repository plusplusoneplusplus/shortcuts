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
    acquireClaudeCredential, AuthError, ClaudeCredentialError, DEFAULT_MICROSOFT_CLIENT_ID,
    exchangeMicrosoftRefreshToken, loadNativeAuth, loadNativeClaudeAuth, loadNativeGitHubAuth,
    loadNativeMicrosoftOAuthRefresh, MicrosoftOAuthRefreshError, MicrosoftOAuthSignIn, MicrosoftTokenProvider,
    readGitHubCredential,
} from '../sdks/auth-sdk/node/src/index';
export type {
    AuthErrorCode, ClaudeCredentialOptions, ClaudeCredentialSnapshot, GitHubAccount, GitHubCredentialOptions,
    GitHubCredentialSnapshot, MicrosoftAccount, MicrosoftOAuthOptions, MicrosoftOAuthRefreshOptions,
    MicrosoftOAuthRefreshRejection, MicrosoftOAuthRefreshResponse, MicrosoftSignInInstructions,
    MicrosoftSignInResult, MicrosoftToken, MicrosoftTokenProviderOptions, MicrosoftTokenSource,
    OAuthRefreshRejection,
} from '../sdks/auth-sdk/node/src/index';

export {
    loadNativeMessaging, loadNativeTeams, MessagingError, NativeTeamsError, TeamsIc3Session, WhatsAppConnector,
} from '../sdks/messaging-sdk/node/src/index';
export type {
    ConnectorStatus, ImageDownloadOptions, MessagingConnector, MessagingConnectorOptions, MessagingDelivery,
    MessagingErrorCode, MessagingInboundImage, MessagingInboundMessage, MessagingMention, MessagingOutboundMedia,
    MessagingPairingChallenge, MessagingRequestOptions, MessagingSendOptions, MessagingTarget,
    MessagingWhatsAppMetadata, NativeTeamsDelivery, NativeTeamsErrorCode, TeamsIc3Account, TeamsIc3Chat,
    TeamsIc3Credential, TeamsIc3CredentialProvider, TeamsIc3Cursor, TeamsIc3Message, TeamsIc3Page,
    TeamsIc3Request, TeamsIc3Result, TeamsIc3SessionOptions, WhatsAppConnectorOptions,
} from '../sdks/messaging-sdk/node/src/index';
// The live-event watch types (messaging-sdk's index does not list them yet).
export type {
    TeamsIc3LiveEvent, TeamsIc3Notification, TeamsIc3NotifyPolicy, TeamsIc3WatchOptions,
} from '../sdks/messaging-sdk/node/src/teams';
