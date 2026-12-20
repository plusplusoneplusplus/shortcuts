import { MicrosoftTokenProvider, TeamsIc3Session } from '../sdks';
import { azureCliSignedInUserId } from '../teams-azure-cli';

/** Native classes the Teams glue constructs; tests swap them through {@link overrideTeamsNatives}. */
export const teamsNatives = {
    Ic3Session: TeamsIc3Session,
    TokenProvider: MicrosoftTokenProvider,
    signedInUserId: azureCliSignedInUserId,
    /** Unset in production; tests inject a credential class for stores that build their own. */
    AzureCliCredential: undefined as undefined | (new (resource: string) => any),
};

/** Test seam: replaces native pieces until the returned function restores them. */
export function overrideTeamsNatives(overrides: Partial<Record<keyof typeof teamsNatives, unknown>>): () => void {
    const previous = { ...teamsNatives };
    Object.assign(teamsNatives, overrides);
    return () => { Object.assign(teamsNatives, previous); };
}
