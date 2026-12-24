/**
 * Project (repo group) member-chat links: `#repos/<group>/chats/member/<owner>/<pid>`. Kept free of heavy imports so
 * light modules (e.g. the quick switcher's recents) can parse them; dashboardRoutes re-exports these.
 */

import { decodeSegment, encodeSegment, repoHashBase, tokenizeHash } from './routePath';
import { isRepoGroupWorkspaceId } from '../repos/virtualWorkspaceIds';
import { buildRemoteCloneKey, parseRemoteCloneKey } from '../repos/cloneIdentity';
import { tr } from '../../i18n';

export interface RepoGroupChatDeepLink {
    groupSelectionId: string;
    ownerWorkspaceId: string;
    ownerSelectionId: string;
    processId: string;
}

/** The group is navigation scope; its owning server also owns the explicit member. */
export function buildRepoGroupChatHash(groupSelectionId: string, ownerWorkspaceId: string, processId: string): string {
    if (!isRepoGroupWorkspaceId(groupSelectionId) || !ownerWorkspaceId || !processId
        || parseRemoteCloneKey(ownerWorkspaceId)) {
        throw new Error(tr('layout.aProjectChatLinkRequiresA'));
    }
    return repoHashBase(groupSelectionId) + '/chats/member/'
        + encodeSegment(ownerWorkspaceId) + '/' + encodeSegment(processId);
}

export function parseRepoGroupChatDeepLink(hash: string): RepoGroupChatDeepLink | null {
    const parts = tokenizeHash(hash).segments;
    if (parts.length !== 6 || parts[0] !== 'repos' || parts[2] !== 'chats'
        || parts[3] !== 'member' || !parts[1] || !parts[4] || !parts[5]) return null;
    const groupSelectionId = decodeSegment(parts[1]);
    const ownerWorkspaceId = decodeSegment(parts[4]);
    const processId = decodeSegment(parts[5]);
    if (groupSelectionId === null || ownerWorkspaceId === null || processId === null) return null;
    if (!isRepoGroupWorkspaceId(groupSelectionId) || parseRemoteCloneKey(ownerWorkspaceId)) return null;
    const groupClone = parseRemoteCloneKey(groupSelectionId);
    return {
        groupSelectionId,
        ownerWorkspaceId,
        ownerSelectionId: groupClone
            ? buildRemoteCloneKey(groupClone.serverId, ownerWorkspaceId)
            : ownerWorkspaceId,
        processId,
    };
}
