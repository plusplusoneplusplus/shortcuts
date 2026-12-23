/**
 * Skill folder discovery: list the skill directories under one skills root,
 * read each `SKILL.md`, parse its frontmatter (`description` including `|`/`>`
 * block scalars, `version`, `variables`, `output`) and list its `references/`
 * and `scripts/` files.
 *
 * Output is pinned to the TypeScript reader this replaced
 * (`packages/coc/src/server/skills/skill-handler.ts`) by
 * `rust/core/tests/skills.rs`, and so are the merged lists and the copies into
 * providers' folders by `rust/core/tests/skill_lists.rs`. Folder reads resolve
 * on a libuv worker. Caching a list stays with the caller. There is no
 * JavaScript fallback.
 *
 * The functions alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/skills.rs`; skills cross the boundary as JSON text and are
 * parsed here.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** The `SKILL.md` fields; absent where the file does not set them. */
export interface NativeParsedSkillMd {
    description?: string;
    version?: string;
    variables?: string[];
    output?: string[];
    /** The text after the frontmatter, trimmed. */
    promptBody?: string;
}

/** One skill directory. */
export interface NativeSkillEntry extends NativeParsedSkillMd {
    name: string;
    readError?: string;
    /** File names in `references/` (links to files included), sorted by UTF-16 code units. */
    references: string[];
    /** File names in `scripts/`, sorted the same way. */
    scripts: string[];
}

/** The exact addon slice the skills capability requires. */
export interface NativeSkillsAddon {
    readSkillFolder: typeof Bindings.readSkillFolder;
    readSkillDirectory: typeof Bindings.readSkillDirectory;
    skillFileReadError: typeof Bindings.skillFileReadError;
    parseSkillMd: typeof Bindings.parseSkillMd;
    findEffectiveSkillsFolder: typeof Bindings.findEffectiveSkillsFolder;
    withoutShadowedPluginSkills: typeof Bindings.withoutShadowedPluginSkills;
    listWorkspaceSkills: typeof Bindings.listWorkspaceSkills;
    listGlobalSkills: typeof Bindings.listGlobalSkills;
    mirrorBundledSkills: typeof Bindings.mirrorBundledSkills;
}

const FUNCTIONS = [
    'readSkillFolder',
    'readSkillDirectory',
    'skillFileReadError',
    'parseSkillMd',
    'findEffectiveSkillsFolder',
    'withoutShadowedPluginSkills',
    'listWorkspaceSkills',
    'listGlobalSkills',
    'mirrorBundledSkills',
] as const;

function isSkillsAddon(addon: unknown): addon is NativeSkillsAddon {
    const candidate = addon as NativeSkillsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the skills capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeSkills(): NativeSkillsAddon {
    const addon = loadNativeAddon();
    if (isSkillsAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the skills capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeSkillsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isSkillsAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the skills capability`,
    };
}

/**
 * Every skill directory directly under `installPath`: a real directory (not a
 * link) holding a `SKILL.md`, in readdir order. A missing or unreadable folder
 * lists nothing; an unreadable `SKILL.md` lists the skill with `readError`.
 */
export async function readSkillFolder(installPath: string): Promise<NativeSkillEntry[]> {
    return JSON.parse(await loadNativeSkills().readSkillFolder(installPath)) as NativeSkillEntry[];
}

/**
 * One skill directory (links followed), reported under `name`; `null` when
 * `<skillDir>/SKILL.md` does not exist. The caller joins and validates the path.
 */
export async function readSkillDirectory(skillDir: string, name: string): Promise<NativeSkillEntry | null> {
    const json = await loadNativeSkills().readSkillDirectory(skillDir, name);
    return json === null ? null : (JSON.parse(json) as NativeSkillEntry);
}

/** Inspect placeholder flags without reading the file. */
export async function skillFileReadError(file: string): Promise<string | null> {
    return loadNativeSkills().skillFileReadError(file);
}

/** Parse `SKILL.md` text: frontmatter fields and the prompt body. */
export function parseSkillMd(content: string): NativeParsedSkillMd {
    return JSON.parse(loadNativeSkills().parseSkillMd(content)) as NativeParsedSkillMd;
}

/** Where a listed skill was read from. */
export type NativeSkillSource =
    | 'repo-group-member' | 'repo' | 'global' | 'global-extra-folder' | 'linked-repo' | 'extra-folder';

/** A skill in a workspace's merged list. */
export interface NativeListedSkill extends NativeSkillEntry {
    source: NativeSkillSource;
    /** The skills folder it was read from. */
    folderPath: string;
    /** The repo of a `linked-repo` or `repo-group-member` skill. */
    sourceRepoId?: string;
    /** The member repo's name. */
    folderLabel?: string;
}

export type WorkspaceSkillsRequest = Bindings.WorkspaceSkillsRequest;
export type MirroredSkill = Bindings.MirroredSkill;

/**
 * The skills a workspace's chats can use. The first folder with a name wins:
 * member repos, the repo, the global folder, global extra folders, the
 * workspace's extra folders, OneDrive. Most recently used first once any use
 * is recorded. OneDrive folders are waited for at most 300 ms, then count with
 * the skills they last had.
 */
export async function listWorkspaceSkills(request: WorkspaceSkillsRequest): Promise<NativeListedSkill[]> {
    return JSON.parse(await loadNativeSkills().listWorkspaceSkills(request)) as NativeListedSkill[];
}

/** The skills in `<dataDir>/skills`, most recently used first once any use is recorded. */
export async function listGlobalSkills(dataDir: string): Promise<NativeSkillEntry[]> {
    return JSON.parse(await loadNativeSkills().listGlobalSkills(dataDir)) as NativeSkillEntry[];
}

/**
 * Copy the bundled skills in `skillsDir` into a provider's folder: `commands`
 * as `<name>.md` files, `folders` as whole folders. A marker file tells CoC's
 * copies apart; only those are updated, and only to a newer version. Resolves
 * the skills that changed or failed.
 */
export async function mirrorBundledSkills(
    layout: 'commands' | 'folders',
    skillsDir: string,
    targetDir: string,
): Promise<MirroredSkill[]> {
    return loadNativeSkills().mirrorBundledSkills(layout, skillsDir, targetDir);
}

/** Marker file of a staged "effective skills" folder. */
export const EFFECTIVE_SKILLS_MARKER = '.coc-effective-skills.json';

/**
 * A staged "effective skills" folder: CoC stages the winning skill of each
 * name as one folder and passes it as the only `skillDirectories` entry.
 */
export interface EffectiveSkillsFolder {
    /** The staged folder: one subfolder per winning skill. */
    root: string;
    /** Claude plugin folder holding the project and Global winners, when there are any. */
    claudePlugin?: string;
    /** Skill folders of plugins that lost a name to a higher layer. */
    shadowedPluginSkills: string[];
}

/** The staged folder among `skillDirectories` (found by its marker), if there is one. */
export function findEffectiveSkillsFolder(skillDirectories: readonly string[] | undefined): EffectiveSkillsFolder | undefined {
    const found = loadNativeSkills().findEffectiveSkillsFolder(skillDirectories ? [...skillDirectories] : undefined);
    if (!found) return undefined;
    return {
        root: found.root,
        shadowedPluginSkills: found.shadowedPluginSkills,
        ...(found.claudePlugin ? { claudePlugin: found.claudePlugin } : {}),
    };
}

/**
 * Claude loads a plugin whole, so a plugin skill that lost its name to a
 * higher layer would still be listed: this swaps each such plugin for a copy
 * without those skills (under `<claudePlugin>-mirrors`, keyed by the plugin,
 * its content and the hidden skills, never rewritten). Throws when a plugin
 * can't be read or copied, since the original would show the hidden skills.
 */
export function withoutShadowedPluginSkills(
    pluginDirectories: readonly string[],
    folder: EffectiveSkillsFolder,
): string[] {
    return loadNativeSkills().withoutShadowedPluginSkills([...pluginDirectories], {
        root: folder.root,
        claudePlugin: folder.claudePlugin,
        shadowedPluginSkills: [...folder.shadowedPluginSkills],
    });
}
