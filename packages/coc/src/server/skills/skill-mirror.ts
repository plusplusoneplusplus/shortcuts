/**
 * Copies the bundled skills installed in CoC's global skills folder into the
 * folder a provider loads its own from. Only that folder is mirrored, never a
 * repo's or the user's extra folders, and the user's own files are left alone.
 */

import * as os from 'os';
import * as path from 'path';
import { mirrorBundledSkills } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

/** Where and how one provider receives mirrored skills. */
export interface SkillMirrorTarget {
    /** Provider name used in logs. */
    label: string;
    layout: Parameters<typeof mirrorBundledSkills>[0];
    /** Folder the skills go into (resolved on every call so env overrides apply). */
    dir(): string;
}

/** Claude Code: each SKILL.md as a slash command file. */
export const CLAUDE_SKILL_MIRROR: SkillMirrorTarget = {
    label: 'Claude',
    layout: 'commands',
    dir: () => path.join(process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude'), 'commands'),
};

/** Codex: whole skill folders. */
export const CODEX_SKILL_MIRROR: SkillMirrorTarget = {
    label: 'Codex',
    layout: 'folders',
    dir: () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'skills'),
};

/** Mirror every installed bundled skill to `target`. Run once at server startup for each enabled provider. */
export async function syncInstalledSkills(target: SkillMirrorTarget, cocSkillsDir: string): Promise<{
    synced: string[];
    errors: Array<{ name: string; error: string }>;
}> {
    const synced: string[] = [];
    const errors: Array<{ name: string; error: string }> = [];
    try {
        for (const { skillName, status, error } of await mirrorBundledSkills(target.layout, cocSkillsDir, target.dir())) {
            if (status === 'failed') errors.push({ name: skillName, error: error ?? 'unknown error' });
            else synced.push(skillName);
        }
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        getLogger().error(LogCategory.GENERAL, `Failed to sync skills to ${target.label}`, err);
    }
    return { synced, errors };
}
