/**
 * forge's skills and discovery code, now in Rust (`rust/core/src/forge_skills`):
 * the skill resolver, source detection (GitHub, ClawHub, local paths), scanning
 * and installing skills (local folders, GitHub through the REST API or `gh`),
 * the bundled and My Work skills with their auto-install and auto-update, the
 * `## Section:` extractor, repo instructions and prompt files.
 *
 * The bundled and My Work skill folders ship with forge, so the functions that
 * read them take the folder (forge's `getBundledSkillsPath()` /
 * `getMyWorkSkillsPath()`). Structured values cross the boundary as JSON text.
 * There is no TypeScript fallback.
 */

import * as os from 'os';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeSkillsExtractSection', 'forgeSkillsResolve', 'forgeSkillsResolveAsync', 'forgeSkillsDetectSource',
    'forgeSkillsResolveClawhub', 'forgeSkillsScan', 'forgeSkillsInstall', 'forgeSkillsBundledRegistry',
    'forgeSkillsBundled', 'forgeSkillsInstallBundled', 'forgeSkillsAutoInstallDefaults', 'forgeSkillsAutoUpdate',
    'forgeSkillsAutoInstallMyWork', 'forgeSkillsVersionFromFile', 'forgeSkillsLoadInstructions',
    'forgeSkillsFindPromptFiles',
] as const;

export type NativeForgeSkillsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeSkillsAddon(addon: unknown): addon is NativeForgeSkillsAddon {
    const candidate = addon as NativeForgeSkillsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeSkills(): NativeForgeSkillsAddon {
    const addon = loadNativeAddon();
    if (isForgeSkillsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge skills capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeSkillsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeSkillsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge skills capability' };
}

// ============================================================================
// Types
// ============================================================================

export type SkillSourceType = 'github' | 'local' | 'bundled' | 'clawhub';

export interface DiscoveredSkill {
    /** Skill name (directory name) */
    name: string;
    /** Description extracted from SKILL.md */
    description?: string;
    /** Full path to the skill directory (local) or relative path (GitHub) */
    path: string;
    /** Whether this skill already exists in the target location */
    alreadyExists?: boolean;
}

export interface ParsedSource {
    type: SkillSourceType;
    github?: { owner: string; repo: string; branch: string; path: string };
    /** For local: resolved absolute path */
    localPath?: string;
    clawhub?: { owner: string; slug: string };
}

export interface ScanResult {
    success: boolean;
    error?: string;
    skills: DiscoveredSkill[];
}

export interface InstallDetail {
    name: string;
    success: boolean;
    reason?: string;
    action: 'installed' | 'replaced' | 'skipped' | 'failed';
}

export interface InstallResult {
    installed: number;
    skipped: number;
    failed: number;
    details: InstallDetail[];
}

export interface SkillsSettings {
    /** Path to install skills (relative to workspace root) */
    installPath: string;
}

export const DEFAULT_SKILLS_SETTINGS: SkillsSettings = {
    installPath: '.github/skills',
};

export interface BundledSkill {
    name: string;
    description: string;
    /** Relative path within the bundled-skills directory */
    relativePath: string;
}

/** Skill metadata parsed from SKILL.md frontmatter */
export interface SkillMetadata {
    name?: string;
    description?: string;
    version?: string;
    variables?: string[];
    output?: string[];
    /** Raw SKILL.md content */
    raw?: string;
}

export interface SkillResolutionResult {
    /** The resolved prompt content (frontmatter stripped) */
    content: string;
    /** The absolute path to the skill's SKILL.md */
    resolvedPath: string;
    skillDirectory: string;
    hadFrontmatter: boolean;
    metadata?: SkillMetadata;
}

export interface AutoInstallResult {
    installed: string[];
    skipped: string[];
    errors: Array<{ name: string; error: string }>;
}

export interface SkillUpdateInfo {
    name: string;
    previousVersion: string;
    newVersion: string;
}

export interface SkillSkipInfo {
    name: string;
    reason: 'not-installed' | 'no-bundled-version' | 'up-to-date' | 'installed-newer';
    bundledVersion?: string;
    installedVersion?: string;
}

export interface AutoUpdateResult {
    updated: SkillUpdateInfo[];
    skipped: SkillSkipInfo[];
    errors: Array<{ name: string; error: string }>;
}

/** Discovered `.prompt.md` file. */
export interface PromptFileInfo {
    /** Absolute path to the .prompt.md file */
    absolutePath: string;
    /** Path relative to the rootDir passed to findPromptFiles() */
    relativePath: string;
    /** File name without .prompt.md suffix */
    name: string;
    /** The location string the file was found under, as passed in */
    sourceFolder: string;
}

export type InstructionMode = 'base' | 'ask' | 'plan' | 'autopilot';

/** Which half of the instruction set to load. */
export type InstructionScope = 'base' | 'mode' | 'both';

export interface LoadInstructionsOptions {
    /**
     * `'base'` loads only `instructions.md`, `'mode'` only the mode-specific
     * file, `'both'` (default) concatenates them. The split lets callers keep
     * the session-invariant half in the system prompt and carry the
     * mode-specific half on the user turn.
     */
    scope?: InstructionScope;
}

/** Directory within a repo that holds instruction files */
export const INSTRUCTION_DIR = '.github/coc';

// ============================================================================
// Skill sections
// ============================================================================

/** Error thrown when a requested skill section is not present. */
export class SkillSectionNotFoundError extends Error {
    readonly sectionName: string;

    constructor(sectionName: string) {
        super(`Skill section "${sectionName}" not found`);
        this.name = 'SkillSectionNotFoundError';
        this.sectionName = sectionName;
    }
}

/**
 * The trimmed body of a `## Section: <name>` block of SKILL.md content (the
 * text up to the next `## Section:` header).
 *
 * @throws SkillSectionNotFoundError when the section is absent.
 */
export function extractSkillSection(content: string, sectionName: string): string {
    const body = loadNativeForgeSkills().forgeSkillsExtractSection(content, sectionName);
    if (body === null) throw new SkillSectionNotFoundError(sectionName.trim());
    return body;
}

// ============================================================================
// Resolver
// ============================================================================

/** A skill that could not be resolved; `code` is `SKILL_RESOLUTION_FAILED`. */
export class SkillResolverError extends Error {
    readonly code = 'SKILL_RESOLUTION_FAILED';
    readonly skillName: string;
    readonly searchedPath?: string;
    readonly meta: { skillName: string; searchedPath?: string };

    constructor(message: string, skillName: string, searchedPath?: string) {
        super(message);
        this.name = 'SkillResolverError';
        this.skillName = skillName;
        this.searchedPath = searchedPath;
        this.meta = { skillName, ...(searchedPath && { searchedPath }) };
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

type ResolveAnswer =
    | { ok: SkillResolutionResult }
    | { error: { message: string; skillName: string; searchedPath?: string } };

function resolved(json: string): SkillResolutionResult {
    const answer = JSON.parse(json) as ResolveAnswer;
    if ('error' in answer) {
        const { message, skillName, searchedPath } = answer.error;
        throw new SkillResolverError(message, skillName, searchedPath);
    }
    return answer.ok;
}

/**
 * Resolve `<skills dir>/<skillName>/SKILL.md` (skills dir: `customSkillsPath`,
 * relative to the workspace root unless absolute, else `.github/skills`).
 *
 * @throws SkillResolverError when the skill is missing, empty or unreadable.
 */
export async function resolveSkillWithDetails(
    skillName: string, workspaceRoot: string, customSkillsPath?: string,
): Promise<SkillResolutionResult> {
    const addon = loadNativeForgeSkills();
    return resolved(await addon.forgeSkillsResolveAsync(process.cwd(), skillName, workspaceRoot, customSkillsPath || null));
}

/** {@link resolveSkillWithDetails}, synchronously. */
export function resolveSkillWithDetailsSync(
    skillName: string, workspaceRoot: string, customSkillsPath?: string,
): SkillResolutionResult {
    return resolved(loadNativeForgeSkills().forgeSkillsResolve(process.cwd(), skillName, workspaceRoot, customSkillsPath || null));
}

/** A skill's prompt (frontmatter stripped). @throws SkillResolverError */
export async function resolveSkill(skillName: string, workspaceRoot: string, customSkillsPath?: string): Promise<string> {
    return (await resolveSkillWithDetails(skillName, workspaceRoot, customSkillsPath)).content;
}

/** {@link resolveSkill}, synchronously. @throws SkillResolverError */
export function resolveSkillSync(skillName: string, workspaceRoot: string, customSkillsPath?: string): string {
    return resolveSkillWithDetailsSync(skillName, workspaceRoot, customSkillsPath).content;
}

// ============================================================================
// Sources, scanning and installing
// ============================================================================

export type DetectSourceResult = { success: true; source: ParsedSource } | { success: false; error: string };

/**
 * What a skills source names: a ClawHub URL, a GitHub URL, or an existing
 * local path (`~` expanded, relative to `workspaceRoot` or the working directory).
 */
export function detectSource(input: string, workspaceRoot?: string): DetectSourceResult {
    const addon = loadNativeForgeSkills();
    return JSON.parse(addon.forgeSkillsDetectSource(input, workspaceRoot ?? null, process.cwd(), os.homedir()));
}

/** The GitHub repository a ClawHub skill page links to (fetches the page). */
export async function resolveClawHubToGitHub(source: ParsedSource): Promise<DetectSourceResult> {
    return JSON.parse(await loadNativeForgeSkills().forgeSkillsResolveClawhub(JSON.stringify(source)));
}

/** The skills a GitHub location or local folder holds; `alreadyExists` checks `installPath`. */
export async function scanForSkills(source: ParsedSource, installPath: string): Promise<ScanResult> {
    return JSON.parse(await loadNativeForgeSkills().forgeSkillsScan(JSON.stringify(source), installPath));
}

/**
 * Copy scanned skills into `installPath` from their source. An installed
 * skill of the same name is replaced only when `replace`.
 */
export async function installSkills(
    skills: DiscoveredSkill[], source: ParsedSource, installPath: string, replace: boolean,
): Promise<InstallResult> {
    const addon = loadNativeForgeSkills();
    return JSON.parse(await addon.forgeSkillsInstall(JSON.stringify(skills), JSON.stringify(source), installPath, replace));
}

// ============================================================================
// Bundled and My Work skills
// ============================================================================

/** The bundled skills registry, in install and update order. */
export function getBundledSkillsRegistry(): readonly BundledSkill[] {
    return JSON.parse(loadNativeForgeSkills().forgeSkillsBundledRegistry());
}

/** Registry skills present under `bundledPath`; `alreadyExists` checks `installPath`. */
export function getBundledSkills(bundledPath: string, installPath: string): DiscoveredSkill[] {
    return JSON.parse(loadNativeForgeSkills().forgeSkillsBundled(bundledPath, installPath));
}

/** Copy bundled skills into `installPath`, replacing installed ones only when `replace`. */
export async function installBundledSkills(
    skills: DiscoveredSkill[], installPath: string, replace: boolean,
): Promise<InstallResult> {
    return JSON.parse(await loadNativeForgeSkills().forgeSkillsInstallBundled(JSON.stringify(skills), installPath, replace));
}

/**
 * Install the named registry skills from `bundledPath` into `installPath`,
 * replacing an installed one only when the bundled version is newer. Unknown
 * names and skills without a SKILL.md are skipped.
 */
export async function autoInstallDefaultSkills(
    bundledPath: string, installPath: string, skillNames: string[],
): Promise<AutoInstallResult> {
    return JSON.parse(await loadNativeForgeSkills().forgeSkillsAutoInstallDefaults(bundledPath, installPath, skillNames));
}

/**
 * Update registry skills installed in `globalSkillsDir` whose bundled version
 * (under `bundledPath`) is newer; an unversioned install counts as `0.0.0`.
 * Skills that are not installed are left alone.
 */
export async function autoUpdateBundledSkills(
    bundledPath: string, globalSkillsDir: string, options: { dryRun?: boolean } = {},
): Promise<AutoUpdateResult> {
    const addon = loadNativeForgeSkills();
    return JSON.parse(await addon.forgeSkillsAutoUpdate(bundledPath, globalSkillsDir, options.dryRun ?? false));
}

/** Copy each My Work skill under `myWorkPath` that `installPath` does not have yet. */
export async function autoInstallMyWorkSkills(myWorkPath: string, installPath: string): Promise<AutoInstallResult> {
    return JSON.parse(await loadNativeForgeSkills().forgeSkillsAutoInstallMyWork(myWorkPath, installPath));
}

/**
 * The `version:` (or `metadata:\n  version:`) of a SKILL.md file; undefined
 * when the file is missing, unreadable or unversioned.
 */
export function parseSkillVersionFromFile(skillMdPath: string): string | undefined {
    return loadNativeForgeSkills().forgeSkillsVersionFromFile(skillMdPath) ?? undefined;
}

// ============================================================================
// Discovery: repo instructions and prompt files
// ============================================================================

/**
 * `.github/coc/instructions.md` then `instructions-<mode>.md`, trimmed and
 * joined, wrapped in `<custom_instruction>` tags and capped at 50 KB;
 * undefined when nothing applies.
 */
export async function loadInstructions(
    rootDir: string, mode: InstructionMode, options?: LoadInstructionsOptions,
): Promise<string | undefined> {
    return (await loadNativeForgeSkills().forgeSkillsLoadInstructions(rootDir, mode, options?.scope ?? null)) ?? undefined;
}

/**
 * Every `.prompt.md` file under `locations` (relative to `rootDir` or
 * absolute; default `.github/prompts`).
 */
export async function findPromptFiles(rootDir: string, locations?: string[]): Promise<PromptFileInfo[]> {
    return JSON.parse(await loadNativeForgeSkills().forgeSkillsFindPromptFiles(process.cwd(), rootDir, locations ?? null));
}
