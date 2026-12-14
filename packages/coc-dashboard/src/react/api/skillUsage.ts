/**
 * Skill usage (for ranking skills by recency) is part of a workspace's
 * preferences: `skillUsageMap` (chats) and `commitSkillUsageMap` (Git tab
 * commit skills), skill name -> last used ISO time. Recording one merges a
 * single entry through SettingService; the server deep-merges both maps.
 */

import { patchRepoPreferences, type PreferencesOwner } from './repoPreferences';

export type SkillUsageKind = 'chat' | 'commit';

/** Records that `skillName` was just used in `workspaceId`; best-effort callers may ignore failures. */
export async function recordSkillUsage(client: PreferencesOwner, workspaceId: string, skillName: string, kind: SkillUsageKind = 'chat'): Promise<void> {
    const entry = { [skillName]: new Date().toISOString() };
    await patchRepoPreferences(client, workspaceId, kind === 'commit' ? { commitSkillUsageMap: entry } : { skillUsageMap: entry });
}
