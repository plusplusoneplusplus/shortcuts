/**
 * Mirrors globally-installed bundled CoC skills from ~/.coc/skills into a
 * provider's own folder so that provider can load them:
 * - Claude: each SKILL.md becomes ~/.claude/commands/<name>.md (or
 *   $CLAUDE_HOME/commands), a slash command, with a `.coc-<name>.json` sidecar marker.
 * - Codex: each skill folder is copied to ~/.codex/skills/<name> (or
 *   $CODEX_HOME/skills), with a `.coc-skill.json` marker inside it.
 *
 * Only bundled skills installed globally are mirrored (never workspace-local,
 * per-repo or user-provided skill folders). The marker tells CoC-managed
 * copies apart from user-authored ones: those are left alone unless `replace`
 * is set, and CoC-managed copies are only replaced by a newer version.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { compareVersions } from '@plusplusoneplusplus/forge';
import { parseSkillVersionFromFile } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

export type MirrorStatus =
    | 'copied'
    | 'updated'
    | 'skipped-existing-user-managed'
    | 'skipped-same-version'
    | 'skipped-newer-target'
    | 'failed';

export interface MirrorResult {
    skillName: string;
    status: MirrorStatus;
    error?: string;
}

interface CoCSkillMarker {
    source: 'coc-bundled';
    name: string;
    version?: string;
}

/** Where and how one provider receives mirrored skills. */
export interface SkillMirrorTarget {
    /** Provider name used in logs. */
    label: string;
    /** Folder the mirrored skills go into (resolved on every call so env overrides apply). */
    dir(): string;
    /** The mirrored copy of `skillName` inside `dir`. */
    targetPath(dir: string, skillName: string): string;
    /** The CoC marker for `skillName` inside `dir`. */
    markerPath(dir: string, skillName: string): string;
    /** The file whose SKILL.md front matter carries the mirrored copy's version. */
    versionFile(targetPath: string): string;
    /** Copy the source skill folder to `tempPath` (renamed onto the target afterwards). */
    copy(sourcePath: string, tempPath: string): void;
}

export function getClaudeHome(): string {
    return process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude');
}

export function getClaudeCommandsDir(): string {
    return path.join(getClaudeHome(), 'commands');
}

export function getCodexHome(): string {
    return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function getCodexSkillsDir(): string {
    return path.join(getCodexHome(), 'skills');
}

/** Claude Code: SKILL.md as a slash command file plus a sidecar marker. */
export const CLAUDE_SKILL_MIRROR: SkillMirrorTarget = {
    label: 'Claude',
    dir: getClaudeCommandsDir,
    targetPath: (dir, name) => path.join(dir, `${name}.md`),
    markerPath: (dir, name) => path.join(dir, `.coc-${name}.json`),
    versionFile: target => target,
    copy: (source, temp) => fs.copyFileSync(path.join(source, 'SKILL.md'), temp),
};

/** Codex: the whole skill folder with a marker inside it. */
export const CODEX_SKILL_MIRROR: SkillMirrorTarget = {
    label: 'Codex',
    dir: getCodexSkillsDir,
    targetPath: (dir, name) => path.join(dir, name),
    markerPath: (dir, name) => path.join(dir, name, '.coc-skill.json'),
    versionFile: target => path.join(target, 'SKILL.md'),
    copy: (source, temp) => fs.cpSync(source, temp, { recursive: true }),
};

function readMarker(markerPath: string): CoCSkillMarker | undefined {
    try {
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf-8'));
        return marker?.source === 'coc-bundled' && marker.name ? marker : undefined;
    } catch {
        return undefined;
    }
}

/** Copy to a temp path, swap it in with a rename, then write the marker. */
function installAtomic(target: SkillMirrorTarget, sourcePath: string, dir: string, skillName: string, version?: string): void {
    const targetPath = target.targetPath(dir, skillName);
    const tempPath = path.join(dir, `.${skillName}.tmp.${Date.now()}`);
    try {
        target.copy(sourcePath, tempPath);
        fs.rmSync(targetPath, { recursive: true, force: true });
        fs.renameSync(tempPath, targetPath);
        const marker: CoCSkillMarker = { source: 'coc-bundled', name: skillName, version };
        fs.writeFileSync(target.markerPath(dir, skillName), JSON.stringify(marker, null, 2), 'utf-8');
    } catch (error) {
        try { fs.rmSync(tempPath, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
        throw error;
    }
}

/**
 * Mirror one bundled skill from the CoC global skills folder to `target`.
 *
 * @param cocSkillsDir  CoC global skills directory (e.g. ~/.coc/skills)
 * @param replace       If true, replace an existing user-managed copy
 */
export async function mirrorBundledSkill(
    target: SkillMirrorTarget,
    cocSkillsDir: string,
    skillName: string,
    replace = false,
): Promise<MirrorResult> {
    const logger = getLogger();
    try {
        const sourcePath = path.join(cocSkillsDir, skillName);
        const sourceSkillMd = path.join(sourcePath, 'SKILL.md');
        if (!fs.existsSync(sourceSkillMd)) {
            return { skillName, status: 'failed', error: 'Source skill does not exist' };
        }
        if (skillName === '.system') {
            return { skillName, status: 'skipped-existing-user-managed', error: 'Cannot mirror .system skill' };
        }

        const dir = target.dir();
        fs.mkdirSync(dir, { recursive: true });
        const targetPath = target.targetPath(dir, skillName);
        const sourceVersion = parseSkillVersionFromFile(sourceSkillMd);

        if (!fs.existsSync(targetPath)) {
            installAtomic(target, sourcePath, dir, skillName, sourceVersion);
            logger.info(LogCategory.GENERAL, `Mirrored bundled skill to ${target.label}: ${skillName}`);
            return { skillName, status: 'copied' };
        }

        if (!readMarker(target.markerPath(dir, skillName))) {
            if (replace) {
                installAtomic(target, sourcePath, dir, skillName, sourceVersion);
                logger.info(LogCategory.GENERAL, `Replaced user-managed ${target.label} skill: ${skillName}`);
                return { skillName, status: 'copied' };
            }
            return { skillName, status: 'skipped-existing-user-managed', error: 'Target is user-managed (no CoC marker)' };
        }

        // CoC-managed copy: replace only with a strictly newer, comparable version.
        const targetVersion = parseSkillVersionFromFile(target.versionFile(targetPath));
        const comparison = sourceVersion && targetVersion ? compareVersions(sourceVersion, targetVersion) : undefined;
        if (comparison !== undefined && comparison > 0) {
            installAtomic(target, sourcePath, dir, skillName, sourceVersion);
            logger.info(LogCategory.GENERAL, `Updated ${target.label} skill to newer version: ${skillName}`);
            return { skillName, status: 'updated' };
        }
        if (sourceVersion && targetVersion && sourceVersion === targetVersion) {
            return { skillName, status: 'skipped-same-version', error: `Version ${targetVersion} already installed` };
        }
        return { skillName, status: 'skipped-newer-target', error: 'Target has newer or incomparable version' };
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        logger.error(LogCategory.GENERAL, `Failed to mirror skill to ${target.label}: ${skillName}`, err);
        return { skillName, status: 'failed', error: err.message };
    }
}

/** Mirror several bundled skills to `target`, in order. */
export async function mirrorBundledSkills(
    target: SkillMirrorTarget,
    cocSkillsDir: string,
    skillNames: string[],
    replace = false,
): Promise<MirrorResult[]> {
    const results: MirrorResult[] = [];
    for (const skillName of skillNames) {
        results.push(await mirrorBundledSkill(target, cocSkillsDir, skillName, replace));
    }
    return results;
}

/**
 * Mirror every installed bundled skill to `target`. Run once at server startup
 * for each enabled provider; user-managed and up-to-date copies are skipped silently.
 */
export async function syncInstalledSkills(target: SkillMirrorTarget, cocSkillsDir: string): Promise<{
    synced: string[];
    errors: Array<{ name: string; error: string }>;
}> {
    const result: { synced: string[]; errors: Array<{ name: string; error: string }> } = { synced: [], errors: [] };
    try {
        if (!fs.existsSync(cocSkillsDir)) return result;
        const skillNames = fs.readdirSync(cocSkillsDir, { withFileTypes: true })
            .filter(e => e.isDirectory() && e.name !== '.system')
            .map(e => e.name);
        for (const mr of await mirrorBundledSkills(target, cocSkillsDir, skillNames)) {
            if (mr.status === 'copied' || mr.status === 'updated') {
                result.synced.push(mr.skillName);
            } else if (mr.status === 'failed') {
                result.errors.push({ name: mr.skillName, error: mr.error ?? 'unknown error' });
            }
        }
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        getLogger().error(LogCategory.GENERAL, `Failed to sync skills to ${target.label}`, err);
    }
    return result;
}
