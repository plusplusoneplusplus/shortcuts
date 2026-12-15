/**
 * A workspace with no stored config is seeded from the languages its own files
 * call for, so a spec gets whatever detection found rather than a known state.
 * Both helpers here write the config before the page loads, which also settles
 * the question of seeding: a workspace with a file on disk is never seeded.
 *
 * `enableLanguageServers` reads `effective` (presets layered with any stored
 * override) and writes it back with every definition enabled, which is exactly
 * what the settings panel does when a user ticks the TypeScript preset. Doing
 * it that way keeps the fixture free of a second copy of the preset literal.
 */

import * as fs from 'fs';
import * as path from 'path';
import { request } from './seed';

/** One entry of the config payload; the fields are opaque to this helper. */
type Definition = Record<string, unknown>;

const RPC = '/rpc/coc.v1.ExtensionService/';

/** The repo's language-server config (protobuf JSON of `LanguageServers`). */
export async function readLanguageServers(baseURL: string, workspaceId: string): Promise<{ effective: Definition[] }> {
    const read = await request(`${baseURL}${RPC}GetLanguageServers`, { method: 'POST', body: JSON.stringify({ repoId: workspaceId }) });
    if (read.status !== 200) {
        throw new Error(`Failed to read language-server config: ${read.status} ${read.body}`);
    }
    const { languageServers } = JSON.parse(read.body) as { languageServers?: { effective?: Definition[] } };
    return { effective: languageServers?.effective ?? [] };
}

/** Replace the repo's stored definitions; resolves to the raw RPC answer. */
export function replaceLanguageServers(
    baseURL: string,
    workspaceId: string,
    definitions: Definition[],
): Promise<{ status: number; body: string }> {
    return request(`${baseURL}${RPC}UpdateLanguageServers`, {
        method: 'POST',
        body: JSON.stringify({ repoId: workspaceId, languageServers: { definitions } }),
    });
}

/** Turn language support on for one workspace. Call before `page.goto`. */
export async function enableLanguageServers(
    baseURL: string,
    workspaceId: string,
    definitionId?: string,
): Promise<void> {
    const { effective } = await readLanguageServers(baseURL, workspaceId);
    const definitions = effective.map(definition => ({
        ...definition,
        enabled: definitionId ? definition.id === definitionId : true,
    }));

    const write = await replaceLanguageServers(baseURL, workspaceId, definitions);
    if (write.status !== 200) {
        throw new Error(`Failed to enable language servers: ${write.status} ${write.body}`);
    }
}

/**
 * Save an empty config for one workspace. Call before `page.goto`.
 *
 * Reads strip saved enable fields, so this no longer turns language support
 * off; specs use it to prove a stale saved config is ignored.
 */
export async function disableLanguageServers(
    baseURL: string,
    workspaceId: string,
): Promise<void> {
    const write = await replaceLanguageServers(baseURL, workspaceId, []);
    if (write.status !== 200) {
        throw new Error(`Failed to disable language servers: ${write.status} ${write.body}`);
    }
}

/**
 * A small Cargo workspace for browser coverage. The root package calls into a
 * member crate, giving rust-analyzer a cross-crate hover and definition target.
 */
export function createRustRepoFixture(tmpDir: string, dirName = 'rust-lsp-repo'): string {
    const repoDir = path.join(tmpDir, dirName);
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'core-fixture', 'src'), { recursive: true });

    fs.writeFileSync(
        path.join(repoDir, 'Cargo.toml'),
        [
            '[workspace]',
            'resolver = "2"',
            'members = ["core-fixture"]',
            '',
            '[package]',
            'name = "rust-lsp-app"',
            'version = "0.1.0"',
            'edition = "2024"',
            '',
            '[lib]',
            'path = "src/app.rs"',
            '',
            '[dependencies]',
            'core-fixture = { path = "core-fixture" }',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repoDir, 'core-fixture', 'Cargo.toml'),
        [
            '[package]',
            'name = "core-fixture"',
            'version = "0.1.0"',
            'edition = "2024"',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repoDir, 'core-fixture', 'src', 'lib.rs'),
        [
            '/// Formats a label for display.',
            'pub fn make_widget(label: &str) -> String {',
            '    format!("widget: {label}")',
            '}',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repoDir, 'src', 'app.rs'),
        [
            'use core_fixture::make_widget;',
            '',
            'pub fn render() -> String {',
            '    let label = make_widget("gadget");',
            '    label',
            '}',
            '',
        ].join('\n'),
    );

    return repoDir;
}

/**
 * A small Python project whose implementation is described by a stub. The app
 * gives Pyright a cross-file hover and definition target without relying on
 * packages installed in the host Python environment.
 */
export function createPythonRepoFixture(tmpDir: string, dirName = 'python-lsp-repo'): string {
    const repoDir = path.join(tmpDir, dirName);
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    fs.writeFileSync(
        path.join(repoDir, 'pyproject.toml'),
        [
            '[project]',
            'name = "python-lsp-fixture"',
            'version = "1.0.0"',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repoDir, 'src', 'helpers.pyi'),
        [
            'def format_widget(name: str, size: int) -> str: ...',
            '',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(repoDir, 'src', 'app.py'),
        [
            'from helpers import format_widget',
            '',
            'label = format_widget("gadget", 3)',
            '',
        ].join('\n'),
    );

    return repoDir;
}

/** How one checkout of the shared TypeScript fixture differs from another. */
export interface TypeScriptRepoFixtureOptions {
    /** Directory name under `tmpDir`. Defaults to `lsp-repo`. */
    dirName?: string;
    /**
     * A comment written into `src/format.ts` above `formatWidget`, naming the
     * checkout it came from. Two hosts can then hold the same relative path
     * with contents that are told apart by reading the open editor.
     */
    marker?: string;
}

/**
 * A small TypeScript project the language server can actually understand: a
 * `tsconfig.json` for the root marker, a module that exports a type and a
 * function, and an importer that uses both.
 *
 * `src/app.ts` is the file every case opens. It refers to `formatWidget` from
 * `src/format.ts`, so one buffer exercises hover, cross-file navigation and
 * project-wide type checking. It is free of errors and ends on an empty line,
 * which is where the diagnostics case types one.
 *
 * @returns Absolute path to the created repo directory.
 */
export function createTypeScriptRepoFixture(
    tmpDir: string,
    options: TypeScriptRepoFixtureOptions = {},
): string {
    const { dirName = 'lsp-repo', marker } = options;
    const repoDir = path.join(tmpDir, dirName);
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    fs.writeFileSync(
        path.join(repoDir, 'tsconfig.json'),
        JSON.stringify(
            {
                compilerOptions: {
                    target: 'ES2020',
                    module: 'CommonJS',
                    moduleResolution: 'node',
                    strict: true,
                },
                include: ['src'],
            },
            null,
            2,
        ) + '\n',
    );

    fs.writeFileSync(
        path.join(repoDir, 'src', 'format.ts'),
        [
            'export interface Widget {',
            '    name: string;',
            '    size: number;',
            '}',
            '',
            ...(marker ? [`// ${marker}`] : []),
            'export function formatWidget(widget: Widget): string {',
            '    return widget.name + String(widget.size);',
            '}',
            '',
        ].join('\n'),
    );

    fs.writeFileSync(
        path.join(repoDir, 'src', 'app.ts'),
        [
            "import { formatWidget } from './format';",
            '',
            "export const label = formatWidget({ name: 'gadget', size: 3 });",
            '',
        ].join('\n'),
    );

    return repoDir;
}

/**
 * A checkout that occupies the same relative paths as the real fixture and
 * cannot answer any question asked of it.
 *
 * `formatWidget` is absent, so a go-to-definition that leaked to this host
 * would find nothing; `src/format.ts` carries text the real one never has, so
 * a file read that leaked here is visible in the editor rather than silently
 * passing. There is no `tsconfig.json`: the host this sits on is meant to have
 * no language server at all.
 *
 * @returns Absolute path to the created repo directory.
 */
export function createDecoyRepoFixture(tmpDir: string, dirName = 'decoy-repo'): string {
    const repoDir = path.join(tmpDir, dirName);
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    fs.writeFileSync(
        path.join(repoDir, 'src', 'format.ts'),
        [
            '// decoy checkout on the dashboard host',
            'export function decoyOnlyHelper(name: string): string {',
            '    return name;',
            '}',
            '',
        ].join('\n'),
    );

    fs.writeFileSync(
        path.join(repoDir, 'src', 'app.ts'),
        [
            '// decoy checkout on the dashboard host',
            "export const label = 'decoy';",
            '',
        ].join('\n'),
    );

    return repoDir;
}
