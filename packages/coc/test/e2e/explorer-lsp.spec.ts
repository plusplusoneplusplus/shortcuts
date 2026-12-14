/**
 * Language support in the Explorer, with every layer real: a browser running
 * the production SPA bundle, the Monaco that ships in it, the CoC server, and a
 * language-server child processes reading projects off disk.
 *
 * Every other suite in this feature stops short of one of those. The jsdom
 * tests drive the real store and the real providers against a fake socket; the
 * server integration suite drives a real language server with no browser at
 * all. Only here do a keystroke, a hover and a Ctrl-click travel the whole way and
 * back, which is why the pieces this file asserts on are the ones no unit test
 * can reach: Monaco's own hover widget, its squiggles, and its go-to-definition
 * command landing a file in the unified right-panel tab strip.
 *
 * Uses existing testids only:
 *   unified-right-panel, unified-panel-explorer-mode, tree-node-{path},
 *   unified-panel-tab-list, unified-panel-tab-{id}, unified-panel-view-{id},
 *   preview-pane, monaco-container, language-status, language-status-label,
 *   language-restart-btn
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { request, seedWorkspace } from './fixtures/seed';
import { enableExplorerEditorTabs } from './fixtures/explorer-tabs-seed';
import {
    createDecoyRepoFixture,
    createPythonRepoFixture,
    createRustRepoFixture,
    createTypeScriptRepoFixture,
    disableLanguageServers,
    enableLanguageServers,
} from './fixtures/language-server-seed';
import { registerRemoteServer, startSecondaryServer } from './fixtures/secondary-server';
import { gotoWorkspace, openExplorerPanel, selectRepoNamed } from './fixtures/remote-shell';
import { execFileSync, spawnSync } from 'child_process';
import { runMonacoMenuItem } from './helpers/monaco-menu';
import type { Locator, Page } from '@playwright/test';

const WORKSPACE_ID = 'ws-lsp';
const PANEL_WORKSPACE_ID = 'ws-lsp-panel';
const UNIFIED_PANEL = '[data-testid="unified-right-panel"]';
const UNIFIED_ACTIVE_FILE = `${UNIFIED_PANEL} [data-testid^="unified-panel-view-"]:not([style*="display: none"])`;
const APP_TAB = 'app.ts';
const FORMAT_TAB = 'format.ts';
const APP_PANEL = UNIFIED_ACTIVE_FILE;
const RUST_APP_TAB = 'app.rs';
const RUST_CORE_TAB = 'lib.rs';
const RUST_APP_PANEL = UNIFIED_ACTIVE_FILE;
const PYTHON_APP_TAB = 'app.py';
const PYTHON_STUB_TAB = 'helpers.pyi';
const PYTHON_APP_PANEL = UNIFIED_ACTIVE_FILE;
const CPP_APP_TAB = 'app.cpp';
const CPP_APP_PANEL = UNIFIED_ACTIVE_FILE;

/**
 * Starting a Node process, handshaking with it and letting it read a project is
 * seconds of work before the first assertion can pass, and the shared 30 s
 * budget does not cover that plus a page load on a loaded machine.
 */
test.describe.configure({ timeout: 120_000 });

/**
 * A temp directory whose real path is the one the language server will answer
 * with. On macOS `os.tmpdir()` is `/var/folders/...`, a symlink into
 * `/private/var`; the server resolves it, and a workspace root that still said
 * `/var` would leave every result pointing outside the workspace.
 */
function makeTmpDir(): string {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-lsp-')));
}

function addEnvironmentOnlyPythonPackage(repoDir: string): void {
    const candidates = process.platform === 'win32'
        ? [{ command: 'python', args: [] }, { command: 'py', args: ['-3'] }]
        : [{ command: 'python3', args: [] }, { command: 'python', args: [] }];
    const candidate = candidates.find(({ command, args }) => {
        const result = spawnSync(command, [...args, '-m', 'venv', '--without-pip', '.venv'], {
            cwd: repoDir,
            encoding: 'utf8',
            stdio: 'pipe',
            timeout: 60_000,
            windowsHide: true,
        });
        return result.status === 0;
    });
    if (!candidate) {
        throw new Error('Python E2E requires python3, python, or py -3 with the standard-library venv module');
    }

    const interpreter = path.join(
        repoDir,
        '.venv',
        ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']),
    );
    const sitePackages = execFileSync(
        interpreter,
        ['-c', 'import site; print(site.getsitepackages()[0])'],
        { cwd: repoDir, encoding: 'utf8', windowsHide: true },
    ).trim();
    const packageDir = path.join(sitePackages, 'remote_env_only');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, '__init__.py'), 'def remote_label(name):\n    return f"remote: {name}"\n');
    fs.writeFileSync(path.join(packageDir, '__init__.pyi'), 'def remote_label(name: str) -> str: ...\n');
    fs.writeFileSync(path.join(packageDir, 'py.typed'), '');
}

function createCppSymbolRepoFixture(tmpDir: string): string {
    const repoDir = path.join(tmpDir, 'cpp-symbol-repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
        path.join(repoDir, 'src', 'app.cpp'),
        'int main() { return target(); }\n',
    );
    fs.writeFileSync(path.join(repoDir, 'src', 'first.cpp'), 'int target() { return 11; }\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'second.cpp'), 'int target() { return 22; }\n');
    return repoDir;
}

/**
 * The visible, `UnifiedRightPanel`-hosted Explorer tree root. Scope tree
 * queries to it (rather than a bare `[data-testid="tree-node-..."]`) because
 * expanding a folder or opening a file makes `ExplorerPanel` write its own
 * `#repos/{id}/explorer/{path}` deep link (for bookmarkability); the Router
 * parses that hash back into `activeRepoSubTab`, and even though the
 * "redirect away from a hidden sub-tab" effect immediately reverts it, the
 * one tick where `activeRepoSubTab === 'explorer'` is enough to flip this
 * component's `wasVisited('explorer')` latch forever — permanently mounting
 * a second, `display:none` legacy `ExplorerPanel` (`mode="editor"`, desktop's
 * now-unreachable old single-pane Explorer sub-tab) that mirrors the same
 * tree. That second instance is invisible on screen but still matches
 * un-scoped Playwright locators, causing strict-mode "resolved to 2
 * elements" failures.
 */
const EXPLORER_PANEL_ROOT = '[data-testid="unified-panel-explorer-mode"]';

/** Navigate to the repo detail and reveal the Explorer tree in the always-on
 *  Workspace right panel. Explorer has no sub-tab button of its own on
 *  desktop (`computeVisibleSubTabs` excludes it — "the desktop right panel
 *  owns Terminal and Explorer"), so `openExplorerPanel` drives the panel's
 *  own dock-toggle + tree-toggle instead of a dead `button[data-subtab]`. */
async function gotoExplorer(page: Page, serverUrl: string): Promise<void> {
    await gotoWorkspace(page, serverUrl, WORKSPACE_ID);
    await openExplorerPanel(page);
    await expect(page.locator(`${EXPLORER_PANEL_ROOT} [data-testid="explorer-panel"]`)).toBeVisible({ timeout: 8_000 });
}

/** Expand `src` and open a file from it in its own (pinned) editor tab. */
async function openSourceFile(page: Page, name: string): Promise<void> {
    const tree = page.locator(EXPLORER_PANEL_ROOT);
    await expect(tree.locator('[data-testid="tree-node-src"]')).toBeVisible({ timeout: 8_000 });
    await tree.locator('[data-testid="tree-node-src"]').click();
    await expect(tree.locator(`[data-testid="tree-node-src/${name}"]`)).toBeVisible({ timeout: 5_000 });
    await tree.locator(`[data-testid="tree-node-src/${name}"]`).dblclick();
    await expect(page.locator('[data-testid="preview-pane"]').first()).toBeVisible({ timeout: 8_000 });
}

function editorTab(page: Page, label: string, index = 0): Locator {
    return page.locator(`${UNIFIED_PANEL} [data-testid="unified-panel-tab-list"] [role="tab"]`)
        .filter({ hasText: label })
        .nth(index);
}

async function openEditorTabLabels(page: Page): Promise<string[]> {
    return page.locator(`${UNIFIED_PANEL} [data-testid^="unified-panel-tab-label-"]`).evaluateAll(
        nodes => nodes.map(node => (node.textContent ?? '').trim()),
    );
}

async function expectEditorTabs(page: Page, labels: string[]): Promise<void> {
    await expect.poll(() => openEditorTabLabels(page), { timeout: 8_000 }).toEqual(labels);
}

/** The status badge inside one editor tab's pane. */
function statusBadge(page: Page, panel = APP_PANEL): Locator {
    return page.locator(`${panel} [data-testid="language-status"]`);
}

/**
 * Wait until the server behind this document is up and answering.
 *
 * The badge is the only surface that reports it, and it is the same signal a
 * user waits for, so the tests below queue behind it rather than behind a
 * fixed delay.
 */
async function waitForLanguageServer(page: Page, panel = APP_PANEL): Promise<void> {
    await expect(statusBadge(page, panel)).toHaveAttribute('data-tone', 'ready', { timeout: 90_000 });
}

/**
 * Where one word sits on screen, in the line that carries `lineText`.
 *
 * A CSS selector cannot address a word: Monaco merges neighbouring tokens that
 * share a colour into one span, so `formatWidget` is rendered inside a run like
 * `label = formatWidget(` and aiming at that span's centre would miss it. A DOM
 * range over the text node gives the word's own rectangle, which is what a user
 * points at. Rendered spaces are non-breaking, hence the normalization.
 */
async function wordCenter(
    page: Page,
    lineText: string,
    word: string,
    panel = APP_PANEL,
    fromEnd = false,
): Promise<{ x: number; y: number } | null> {
    return page.evaluate(
        ({ selector, lineText: line, word: needle, fromEnd: useLast }) => {
            const plain = (value: string | null): string => (value ?? '').replace(/\u00a0/g, ' ');
            const key = (value: string | null): string => plain(value).replace(/\s+/g, '');
            const root = document.querySelector(selector);
            const editor = root?.querySelector('.monaco-editor');
            if (!editor) {
                return null;
            }
            const viewLines = Array.from(editor.querySelectorAll('.view-lines .view-line'))
                .filter(node => node.closest('.monaco-editor') === editor) as HTMLElement[];
            const lineNumbers = Array.from(editor.querySelectorAll('.margin-view-overlays .line-numbers'))
                .filter(node => node.closest('.monaco-editor') === editor)
                .map(node => ({
                    line: Number.parseInt(node.textContent ?? '', 10),
                    top: (node as HTMLElement).getBoundingClientRect().top,
                }))
                .filter(entry => Number.isFinite(entry.line))
                .sort((a, b) => a.top - b.top);
            const logicalLines: Array<{ number: number; nodes: HTMLElement[]; text: string }> = [];
            for (let index = 0; index < viewLines.length; index += 1) {
                const node = viewLines[index]!;
                const top = node.getBoundingClientRect().top;
                const number = lineNumbers.filter(entry => entry.top <= top + 2).at(-1)?.line
                    ?? logicalLines.at(-1)?.number
                    ?? index + 1;
                const previous = logicalLines.at(-1);
                if (previous && previous.number === number) {
                    previous.nodes.push(node);
                    continue;
                }
                logicalLines.push({ number, nodes: [node], text: '' });
            }
            for (const logicalLine of logicalLines) {
                logicalLine.text = logicalLine.nodes.map(node => plain(node.textContent)).join('');
            }
            const target = (useLast
                ? logicalLines.filter(entry => key(entry.text).includes(key(line))).at(-1)
                : logicalLines.find(entry => key(entry.text).includes(key(line)))) ?? null;
            if (!target) {
                return null;
            }
            const lineNodes = useLast ? [...target.nodes].reverse() : target.nodes;
            for (const lineNode of lineNodes) {
                const textNodes: Node[] = [];
                const walker = document.createTreeWalker(lineNode, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                    textNodes.push(node);
                }
                const orderedTextNodes = useLast ? textNodes.reverse() : textNodes;
                for (const textNode of orderedTextNodes) {
                    const text = plain(textNode.textContent);
                    const index = useLast ? text.lastIndexOf(needle) : text.indexOf(needle);
                    if (index < 0) {
                        continue;
                    }
                    const range = document.createRange();
                    range.setStart(textNode, index);
                    range.setEnd(textNode, index + needle.length);
                    const rect = range.getBoundingClientRect();
                    if (rect.width === 0) {
                        continue;
                    }
                    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                }
            }
            return null;
        },
        { selector: `${panel} [data-testid="monaco-container"]`, lineText, word, fromEnd },
    );
}

/** Wait until a word is on screen, then return where to point at it. */
async function findWord(
    page: Page,
    lineText: string,
    word: string,
    panel = APP_PANEL,
    fromEnd = false,
): Promise<{ x: number; y: number }> {
    let spot: { x: number; y: number } | null = null;
    await expect
        .poll(async () => {
            spot = await wordCenter(page, lineText, word, panel, fromEnd);
            return spot !== null;
        }, { timeout: 15_000 })
        .toBe(true);
    return spot!;
}

/** Whether Monaco's inline definition decoration currently wraps a word. */
async function wordHasDefinitionLink(
    page: Page,
    lineText: string,
    word: string,
    panel = APP_PANEL,
): Promise<boolean> {
    return page.evaluate(({ selector, line, needle }) => {
        const plain = (value: string | null): string => (value ?? '').replace(/\u00a0/g, ' ');
        const key = (value: string | null): string => plain(value).replace(/\s+/g, '');
        const root = document.querySelector(selector);
        const editor = root?.querySelector('.monaco-editor');
        if (!editor) {
            return false;
        }
        const viewLines = Array.from(editor.querySelectorAll('.view-lines .view-line'))
            .filter(node => node.closest('.monaco-editor') === editor) as HTMLElement[];
        const lineNumbers = Array.from(editor.querySelectorAll('.margin-view-overlays .line-numbers'))
            .filter(node => node.closest('.monaco-editor') === editor)
            .map(node => ({
                line: Number.parseInt(node.textContent ?? '', 10),
                top: (node as HTMLElement).getBoundingClientRect().top,
            }))
            .filter(entry => Number.isFinite(entry.line))
            .sort((a, b) => a.top - b.top);
        const logicalLines: Array<{ number: number; nodes: HTMLElement[]; text: string }> = [];
        for (let index = 0; index < viewLines.length; index += 1) {
            const node = viewLines[index]!;
            const top = node.getBoundingClientRect().top;
            const number = lineNumbers.filter(entry => entry.top <= top + 2).at(-1)?.line
                ?? logicalLines.at(-1)?.number
                ?? index + 1;
            const previous = logicalLines.at(-1);
            if (previous && previous.number === number) {
                previous.nodes.push(node);
                continue;
            }
            logicalLines.push({ number, nodes: [node], text: '' });
        }
        for (const logicalLine of logicalLines) {
            logicalLine.text = logicalLine.nodes.map(node => plain(node.textContent)).join('');
        }
        const target = logicalLines.find(entry => key(entry.text).includes(key(line)));
        if (!target) {
            return false;
        }
        for (const lineNode of target.nodes) {
            const walker = document.createTreeWalker(lineNode, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                if (plain(node.textContent).includes(needle)) {
                    const owner = node.parentElement;
                    return owner !== null && owner.closest('.goto-definition-link') !== null;
                }
            }
        }
        return false;
    }, {
        selector: `${panel} [data-testid="monaco-container"]`,
        line: lineText,
        needle: word,
    });
}

/** Invoke Monaco's mouse-driven go-to-definition gesture on one rendered word. */
async function ctrlClickWord(
    page: Page,
    lineText: string,
    word: string,
    panel = APP_PANEL,
    fromEnd = false,
): Promise<void> {
    const spot = await findWord(page, lineText, word, panel, fromEnd);
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.mouse.click(spot.x, spot.y);
    await page.mouse.move(4, 4);
    await page.keyboard.down(modifier);
    try {
        await page.mouse.move(spot.x, spot.y);
        await page.mouse.click(spot.x, spot.y);
    } finally {
        await page.keyboard.up(modifier);
    }
}

/**
 * What Monaco's hover widget says about one word, or an empty string when it
 * says nothing.
 *
 * The pointer leaves the word before arriving at it, because a hover is shown
 * on the move onto a word: asking a second time means arriving a second time.
 * That makes this safe to poll, which is what a caller wants while a freshly
 * restarted server is still catching up.
 */
async function hoverTextFor(
    page: Page,
    lineText: string,
    word: string,
    panel = APP_PANEL,
): Promise<string> {
    const spot = await wordCenter(page, lineText, word, panel);
    if (!spot) {
        return '';
    }
    await page.mouse.move(4, 4);
    await page.mouse.move(spot.x, spot.y);
    const widget = page.locator('.monaco-hover').first();
    try {
        await widget.waitFor({ state: 'visible', timeout: 5_000 });
    } catch {
        return '';
    }
    return (await widget.textContent()) ?? '';
}

/**
 * Wait until the server has read the project, not merely started.
 *
 * `ready` means the process handshook. tsserver builds its program after that,
 * and until it has, it answers about the one file it was sent: the definition
 * of an imported name is the import line, and a cross-file type is unknown. A
 * test that asks in that window gets a truthful answer to the wrong question.
 *
 * `label` is annotated nowhere. Its type is the return type of a function
 * declared in src/format.ts, so `const label: string` is the first moment the
 * whole project is in play.
 */
async function waitForProjectLoaded(page: Page, panel = APP_PANEL): Promise<void> {
    await expect
        .poll(() => hoverTextFor(page, 'export const label', 'label', panel), { timeout: 60_000 })
        .toContain('const label: string');
}

/**
 * The lines that currently carry an error squiggle, by their text.
 *
 * Monaco draws a squiggle as an absolutely positioned overlay, so it is matched
 * back to its line by vertical position — by its middle, because its top sits
 * exactly on the boundary the previous line's bottom also occupies. Counting
 * squiggles alone would not say whether the error is the one the test caused.
 */
async function squigglyLines(page: Page, panel = APP_PANEL): Promise<string[]> {
    return page.evaluate((selector: string) => {
        const plain = (value: string | null): string => (value ?? '').replace(/\u00a0/g, ' ');
        const root = document.querySelector(selector);
        const editor = root?.querySelector('.monaco-editor');
        if (!editor) {
            return [];
        }
        const viewLines = Array.from(editor.querySelectorAll('.view-lines .view-line'))
            .filter(node => node.closest('.monaco-editor') === editor) as HTMLElement[];
        const lineNumbers = Array.from(editor.querySelectorAll('.margin-view-overlays .line-numbers'))
            .filter(node => node.closest('.monaco-editor') === editor)
            .map(node => ({
                line: Number.parseInt(node.textContent ?? '', 10),
                top: (node as HTMLElement).getBoundingClientRect().top,
            }))
            .filter(entry => Number.isFinite(entry.line))
            .sort((a, b) => a.top - b.top);
        const logicalLines: Array<{ number: number; nodes: HTMLElement[]; text: string }> = [];
        const lineToText = new Map<HTMLElement, string>();
        for (let index = 0; index < viewLines.length; index += 1) {
            const node = viewLines[index]!;
            const top = node.getBoundingClientRect().top;
            const number = lineNumbers.filter(entry => entry.top <= top + 2).at(-1)?.line
                ?? logicalLines.at(-1)?.number
                ?? index + 1;
            const previous = logicalLines.at(-1);
            if (previous && previous.number === number) {
                previous.nodes.push(node);
                continue;
            }
            logicalLines.push({ number, nodes: [node], text: '' });
        }
        for (const logicalLine of logicalLines) {
            logicalLine.text = logicalLine.nodes.map(node => plain(node.textContent)).join('');
            for (const node of logicalLine.nodes) {
                lineToText.set(node, logicalLine.text);
            }
        }
        return Array.from(root.querySelectorAll('.squiggly-error')).map(node => {
            const box = (node as HTMLElement).getBoundingClientRect();
            const middle = box.top + box.height / 2;
            const line = viewLines.find(candidate => {
                const lineBox = candidate.getBoundingClientRect();
                return middle >= lineBox.top && middle < lineBox.bottom;
            });
            return line ? lineToText.get(line) ?? plain(line.textContent) : '';
        });
    }, `${panel} [data-testid="monaco-container"]`);
}

/**
 * The model position and text of the logical line carrying the caret, or null
 * while there is no visible caret yet.
 *
 * Monaco keeps position out of the DOM, so this matches the caret to rendered
 * lines and gutter numbers. Wrapped visual lines are joined and counted toward
 * the model column, which keeps narrow editors exact too.
 */
interface CaretPosition {
    line: number;
    column: number;
    lineText: string;
}

async function caretPositionInEditorRoot(page: Page, selector: string): Promise<CaretPosition | null> {
    return page.evaluate((selector: string) => {
        const root = document.querySelector(selector);
        const editor = root?.querySelector('.monaco-editor');
        const cursor = Array.from(editor?.querySelectorAll('.cursors-layer .cursor') ?? [])
            .find(node => node.closest('.monaco-editor') === editor) as HTMLElement | undefined;
        if (!cursor) {
            return null;
        }
        const { top, height } = cursor.getBoundingClientRect();
        if (height === 0) {
            return null;
        }
        const viewLines = Array.from(editor!.querySelectorAll('.view-lines'))
            .find(node => node.closest('.monaco-editor') === editor);
        const lines = Array.from(
            viewLines?.querySelectorAll(':scope > .view-line') ?? [],
        ) as HTMLElement[];
        const line = lines.find(node => Math.abs(node.getBoundingClientRect().top - top) < 2);
        if (!line) {
            return null;
        }

        const lineNumbers = Array.from(
            editor!.querySelectorAll('.margin-view-overlays .line-numbers'),
        )
            .filter(node => node.closest('.monaco-editor') === editor)
            .map(node => ({
                line: Number.parseInt(node.textContent ?? '', 10),
                top: (node as HTMLElement).getBoundingClientRect().top,
            }))
            .filter(entry => Number.isFinite(entry.line))
            .sort((a, b) => a.top - b.top);
        const lineNumberEntry = lineNumbers.filter(entry => entry.top <= top + 2).at(-1);
        const lineNumber = lineNumberEntry?.line ?? lines.indexOf(line) + 1;
        if (lineNumber < 1) {
            return null;
        }
        const logicalLineTop = lineNumberEntry?.top ?? line.getBoundingClientRect().top;
        const nextLogicalLineTop = lineNumbers.find(entry => entry.top > logicalLineTop + 2)?.top
            ?? Number.POSITIVE_INFINITY;
        const logicalLines = lines.filter(node => {
            const lineTop = node.getBoundingClientRect().top;
            return lineTop >= logicalLineTop - 2 && lineTop < nextLogicalLineTop - 2;
        });

        const cursorLeft = cursor.getBoundingClientRect().left;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let visualColumn = 1;
        let closest = { column: visualColumn, distance: Number.POSITIVE_INFINITY };
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.textContent ?? '';
            for (let offset = 0; offset <= text.length; offset += 1) {
                const range = document.createRange();
                range.setStart(node, offset);
                range.collapse(true);
                const distance = Math.abs(range.getBoundingClientRect().left - cursorLeft);
                if (distance < closest.distance) {
                    closest = { column: visualColumn + offset, distance };
                }
            }
            visualColumn += text.length;
        }
        const wrappedPrefixLength = logicalLines
            .slice(0, logicalLines.indexOf(line))
            .reduce((length, node) => length + (node.textContent ?? '').length, 0);

        return {
            line: lineNumber,
            column: wrappedPrefixLength + closest.column,
            lineText: logicalLines
                .map(node => node.textContent ?? '')
                .join('')
                .replace(/\u00a0/g, ' '),
        };
    }, selector);
}

async function caretPosition(page: Page, panel: string): Promise<CaretPosition | null> {
    return caretPositionInEditorRoot(page, `${panel} [data-testid="monaco-container"]`);
}

async function caretLineText(page: Page, panel: string): Promise<string | null> {
    return (await caretPosition(page, panel))?.lineText ?? null;
}

/**
 * Put the caret in a Monaco buffer and wait until it really has the keystrokes.
 *
 * Monaco attaches its hidden input a beat after the view paints, so under load a
 * `keyboard.type` issued right after the click can land on nothing at all.
 */
async function focusMonacoBuffer(page: Page, panel = APP_PANEL): Promise<void> {
    const editor = page.locator(`${panel} [data-testid="monaco-container"] .monaco-editor`);
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.locator('.view-lines').click();
    await expect
        .poll(
            () =>
                page.evaluate(
                    (selector: string) =>
                        !!document.activeElement &&
                        !!document.querySelector(selector)?.contains(document.activeElement),
                    `${panel} [data-testid="monaco-container"]`,
                ),
            { timeout: 10_000 },
        )
        .toBe(true);
}

async function startPeekDefinition(
    page: Page,
    spot: { x: number; y: number },
): Promise<{ peek: Locator; completion: Promise<void> }> {
    await page.mouse.click(spot.x, spot.y, { button: 'right' });
    const peekMenu = page.getByRole('menuitem', { name: 'Peek', exact: true });
    await expect(peekMenu).toBeVisible();
    await peekMenu.hover();
    const peekDefinition = page.getByRole('menuitem', { name: /^Peek Definition\b/ });
    await expect(peekDefinition).toBeVisible();
    return {
        peek: page.locator('.reference-zone-widget'),
        completion: runMonacoMenuItem(peekDefinition),
    };
}

async function openPeekDefinition(page: Page, spot: { x: number; y: number }): Promise<Locator> {
    const { peek, completion } = await startPeekDefinition(page, spot);
    await completion;
    return peek;
}

/**
 * Peek at `spot`, retrying until the symbol index has something to answer with.
 *
 * The index is built on a worker thread once the symbols server is up, and a
 * definition asked for before that finishes comes back empty — Monaco then
 * opens no peek at all, so there is nothing to wait on after the gesture. The
 * HTTP lane this used to poll is gone, and the status badge reports the
 * highest-priority server for the document rather than this one, so the gesture
 * itself is the poll.
 */
async function peekIndexedDefinition(
    page: Page,
    spot: { x: number; y: number },
    referenceFiles: number,
): Promise<Locator> {
    const peek = page.locator('.reference-zone-widget');
    await expect(async () => {
        // A previous attempt that opened on a half-built index is still on
        // screen, and the right-click below would land inside it.
        if (await peek.isVisible()) {
            await page.keyboard.press('Escape');
            await expect(peek).toBeHidden();
        }
        await openPeekDefinition(page, spot);
        await expect(peek.locator('.reference-file')).toHaveCount(referenceFiles, { timeout: 5_000 });
    }).toPass({ timeout: 60_000, intervals: [500] });
    return peek;
}

test.describe('Explorer deterministic LSP completion', () => {
    async function openCompletionEditor(
        page: Page, serverUrl: string, tmpDir: string, extension: string, completionMode = 'items',
    ): Promise<void> {
        const repoDir = path.join(tmpDir, 'completion-repo');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', `app.${extension}`), 'documentFallbackWord srvDocumentWord\n\n');
        await seedWorkspace(serverUrl, WORKSPACE_ID, 'completion-repo', repoDir);
        await enableExplorerEditorTabs(serverUrl);
        const languages: Record<string, string> = {
            ts: 'typescript', js: 'javascript', py: 'python', rs: 'rust', c: 'c', cpp: 'cpp',
        };
        const configUrl = `${serverUrl}/api/workspaces/${WORKSPACE_ID}/language-servers`;
        const config = await request(configUrl);
        expect(config.status, config.body).toBe(200);
        const { effective } = JSON.parse(config.body) as { effective: Array<Record<string, unknown>> };
        const response = await request(configUrl, {
            method: 'PUT',
            body: JSON.stringify({
                enabled: true,
                definitions: [...effective.map(definition => ({ ...definition, enabled: false })), {
                    id: 'completion-fixture',
                    displayName: 'Completion fixture',
                    enabled: true,
                    languageIds: [languages[extension]],
                    filePatterns: [`**/*.${extension}`],
                    extensionLanguageIds: { [`.${extension}`]: languages[extension] },
                    command: process.execPath,
                    args: [path.join(__dirname, 'fixtures', 'completion-lsp.cjs')],
                    rootMarkers: [],
                    priority: 1000,
                    initializationOptions: { completionMode },
                    requestTimeoutMs: 2000,
                }],
            }),
        });
        expect(response.status, response.body).toBe(200);
        await gotoExplorer(page, serverUrl);
        await openSourceFile(page, `app.${extension}`);
        await waitForLanguageServer(page);
        await focusMonacoBuffer(page);
        await page.keyboard.press('ControlOrMeta+End');
    }

    for (const extension of ['ts', 'js', 'py', 'rs', 'c', 'cpp']) {
        test(`typing and trigger characters show server completions in ${extension}`, async ({ page, serverUrl }) => {
            const tmpDir = makeTmpDir();
            try {
                await openCompletionEditor(page, serverUrl, tmpDir, extension);
                const widget = page.locator(`${APP_PANEL} .suggest-widget`);
                await page.keyboard.type('srv');
                await expect(widget).toBeVisible();
                await expect(widget.getByText('srvWidget', { exact: true })).toBeVisible();
                await expect(widget.getByText('srvDocumentWord', { exact: true })).toHaveCount(0);
                await page.keyboard.press('Tab');
                await expect.poll(() => caretLineText(page, APP_PANEL)).toBe('srvWidget');
                await page.keyboard.type('.');
                await expect(widget).toBeVisible();
                await expect(widget.getByText('srvWidget', { exact: true })).toBeVisible();
                await page.keyboard.press('Tab');
                await expect.poll(() => caretLineText(page, APP_PANEL)).toBe('srvWidget.srvWidget');
            } finally {
                safeRmSync(tmpDir);
            }
        });
    }

    test('Ctrl/Cmd+Space invokes the server and acceptance replaces the prefix', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            await openCompletionEditor(page, serverUrl, tmpDir, 'ts');
            const widget = page.locator(`${APP_PANEL} .suggest-widget`);
            await page.keyboard.insertText('srv');
            // Quick suggest opens asynchronously; Escape before it opens is a
            // no-op and the late widget would leak into the Ctrl/Cmd+Space step.
            await expect(widget.getByText('srvWidget', { exact: true })).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(widget).toBeHidden();
            await page.keyboard.press('ControlOrMeta+Space');
            await expect(widget).toBeVisible();
            await expect(widget.getByText('srvWidget', { exact: true })).toBeVisible();
            await page.keyboard.press('Tab');
            await expect.poll(() => caretLineText(page, APP_PANEL)).toBe('srvWidget');
        } finally {
            safeRmSync(tmpDir);
        }
    });

    for (const mode of ['empty', 'unsupported', 'error', 'timeout']) {
        test(`${mode} server completion falls back to current-document words`, async ({ page, serverUrl }) => {
            const tmpDir = makeTmpDir();
            try {
                await openCompletionEditor(page, serverUrl, tmpDir, 'ts', mode);
                await page.keyboard.type('documentFall');
                const widget = page.locator(`${APP_PANEL} .suggest-widget`);
                await expect(widget).toBeVisible({ timeout: 10_000 });
                const fallbackWord = widget.getByText('documentFallbackWord', { exact: true });
                await expect(fallbackWord).toBeVisible();
                await expect(widget.getByText('srvWidget', { exact: true })).toHaveCount(0);
                // Slow requests can also suggest the evolving prefix; pick the asserted word.
                await fallbackWord.click();
                await expect.poll(() => caretLineText(page, APP_PANEL)).toBe('documentFallbackWord');
            } finally {
                safeRmSync(tmpDir);
            }
        });
    }
});

// ---------------------------------------------------------------------------
// 1. Status
// ---------------------------------------------------------------------------

test.describe('Explorer language support – status', () => {
    test('LSP.1 a stale saved "off" no longer stops language support', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            // Language support is always available: reads strip saved enable
            // fields, so a legacy explicit off still serves the open file.
            await disableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');

            await waitForLanguageServer(page);
            await expect(page.locator(`${APP_PANEL} [data-testid="language-status-label"]`))
                .toHaveText('TypeScript');
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.2 enabling the TypeScript preset brings a real server up for the open file', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');

            await waitForLanguageServer(page);
            await expect(page.locator(`${APP_PANEL} [data-testid="language-status-label"]`))
                .toHaveText('TypeScript');

            // Polled: `boundingBox` does not wait, and Monaco renders and
            // recycles its line nodes on its own schedule, so a single read can
            // land on a line that is not there yet or no longer attached.
            const firstLine = page.locator(
                `${APP_PANEL} [data-testid="monaco-container"] .view-lines .view-line`,
            ).first();
            await expect.poll(async () => {
                const badgeBox = await statusBadge(page).boundingBox();
                const firstLineBox = await firstLine.boundingBox();
                return badgeBox && firstLineBox ? badgeBox.y - (firstLineBox.y + firstLineBox.height) : null;
            }, { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Language features over the real editor
// ---------------------------------------------------------------------------

test.describe('Explorer language support – TypeScript and definition features', () => {
    test('LSP.3 hovering shows a type only the other file could explain', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');
            await waitForLanguageServer(page);

            // Monaco's own TypeScript worker, had it still been answering for
            // this model, sees one file with an unresolvable import and would
            // say `any`. The type below can only have come from the server.
            await waitForProjectLoaded(page);
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.4 go to definition opens the other file in this surface at the symbol', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');
            await waitForLanguageServer(page);
            await waitForProjectLoaded(page);

            await expectEditorTabs(page, [APP_TAB]);

            const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
            const linkSpot = await findWord(page, 'export const label', 'formatWidget');
            await page.mouse.move(4, 4);
            await page.keyboard.down(modifier);
            try {
                await page.mouse.move(linkSpot.x, linkSpot.y);
                await expect
                    .poll(
                        () => wordHasDefinitionLink(page, 'export const label', 'formatWidget'),
                        { timeout: 10_000 },
                    )
                    .toBe(true);
            } finally {
                await page.keyboard.up(modifier);
            }

            // Releasing the modifier has to retire the cue even though the
            // editor never held focus and so never saw the key release. The
            // click below depends on it: Monaco resolves a click against the
            // span the browser named as its target, and a decoration torn down
            // while the click is in flight detaches that span, which loses the
            // caret the assertions after it are about.
            await expect
                .poll(
                    () => wordHasDefinitionLink(page, 'export const label', 'formatWidget'),
                    { timeout: 10_000 },
                )
                .toBe(false);

            // Click the call, then Monaco's own go-to-definition keybinding —
            // the target is in another file, so it can only land through the
            // editor opener the Explorer installs.
            const spot = await findWord(page, 'export const label', 'formatWidget');
            await page.mouse.click(spot.x, spot.y);
            // The keystroke asks about wherever the caret is, and the caret
            // starts on line 1, so pressing before the click has landed asks
            // about the import instead.
            await expect
                .poll(() => caretLineText(page, APP_PANEL), { timeout: 10_000 })
                .toContain('export const label');
            await page.keyboard.press('F12');

            await expectEditorTabs(page, [APP_TAB, FORMAT_TAB]);
            await expect(page.locator(`${UNIFIED_ACTIVE_FILE} [data-testid="monaco-container"]`)).toBeVisible({ timeout: 10_000 });

            // The reveal has to land on the declaration itself, not merely open
            // the file: the position rides all the way from the server's range
            // through the tab model into Monaco.
            await expect
                .poll(() => caretLineText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('export function formatWidget');
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.4a peek definition previews the other file without opening its tab', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');
            await waitForLanguageServer(page);
            await waitForProjectLoaded(page);

            const spot = await findWord(page, 'export const label', 'formatWidget');
            await page.mouse.click(spot.x, spot.y);
            await expect
                .poll(() => caretLineText(page, APP_PANEL), { timeout: 10_000 })
                .toContain('export const label');

            let releasePreviewRead!: () => void;
            const previewReadBlocked = new Promise<void>((resolve) => {
                releasePreviewRead = resolve;
            });
            await page.route('**/rpc/coc.v1.FileService/GetFile', async route => {
                const read = route.request().postDataJSON() as { root?: { id?: string }; path?: string };
                if (read.root?.id === WORKSPACE_ID && read.path === 'src/format.ts') {
                    await previewReadBlocked;
                }
                await route.continue();
            });

            const { peek, completion } = await startPeekDefinition(page, spot);
            await expect(peek).toBeVisible({ timeout: 15_000 });
            try {
                await expect(
                    peek.getByRole('treeitem', { name: /Loading definition source\.\.\./ }),
                ).toBeVisible();
            } finally {
                releasePreviewRead();
            }
            await completion;
            await expect(peek.locator('.peekview-title .filename')).toHaveText('format.ts');
            await expect
                .poll(
                    () => caretPositionInEditorRoot(page, `${UNIFIED_ACTIVE_FILE} .reference-zone-widget .preview`),
                    { timeout: 15_000 },
                )
                .toEqual({
                    line: 6,
                    column: 17,
                    lineText: 'export function formatWidget(widget: Widget): string {',
                });
            await expectEditorTabs(page, [APP_TAB]);

            await page.keyboard.press('Escape');
            await expect(peek).toBeHidden();
            await expectEditorTabs(page, [APP_TAB]);

            await page.keyboard.press('F12');
            await expectEditorTabs(page, [APP_TAB, FORMAT_TAB]);
            await expect
                .poll(() => caretPosition(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toEqual({
                    line: 6,
                    column: 17,
                    lineText: 'export function formatWidget(widget: Widget): string {',
                });
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.4b symbol-index Peek switches cross-file previews without opening tabs', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createCppSymbolRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'cpp-symbol-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);
            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.cpp');

            const spot = await findWord(page, 'int main()', 'target', CPP_APP_PANEL);
            await page.mouse.click(spot.x, spot.y);
            await expect
                .poll(() => caretLineText(page, CPP_APP_PANEL), { timeout: 10_000 })
                .toContain('int main()');

            const peek = await peekIndexedDefinition(page, spot, 2);
            await expect(peek).toBeVisible();
            await expect(peek.locator('.reference-file')).toHaveCount(2);
            await expectEditorTabs(page, [CPP_APP_TAB]);

            const first = peek.getByRole('treeitem', { name: /return 11/ });
            await expect(first).toBeVisible();
            await first.click();

            await peek.getByRole('treeitem', { name: /^1 symbol in second\.cpp/ }).click();
            await page.keyboard.press('ArrowRight');
            const second = peek.getByRole('treeitem', { name: /return 22/ });
            await expect(second).toBeVisible();
            await second.click();
            await expect(peek.locator('.peekview-title .filename')).toHaveText('second.cpp');
            await expect
                .poll(
                    () => caretPositionInEditorRoot(page, `${CPP_APP_PANEL} .reference-zone-widget .preview`),
                    { timeout: 15_000 },
                )
                .toEqual({
                    line: 1,
                    column: 5,
                    lineText: 'int target() { return 22; }',
                });
            await expectEditorTabs(page, [CPP_APP_TAB]);

            await page.keyboard.press('Escape');
            await expect(peek).toBeHidden();
            await expectEditorTabs(page, [CPP_APP_TAB]);

            await page.waitForTimeout(1_100);
            await page.route('**/rpc/coc.v1.FileService/GetFile', async route => {
                const read = route.request().postDataJSON() as { root?: { id?: string }; path?: string };
                if (read.root?.id === WORKSPACE_ID && read.path === 'src/second.cpp') {
                    await route.fulfill({
                        status: 403, contentType: 'application/json',
                        body: JSON.stringify({ code: 'permission_denied', message: 'outside repository boundary' }),
                    });
                    return;
                }
                await route.continue();
            });
            const unavailableSpot = await findWord(page, 'int main()', 'target', CPP_APP_PANEL);
            const unavailablePeek = await openPeekDefinition(page, unavailableSpot);
            await expect(unavailablePeek).toBeVisible({ timeout: 15_000 });
            await unavailablePeek.getByRole('treeitem', { name: /^1 symbol in second\.cpp/ }).click();
            await page.keyboard.press('ArrowRight');
            await expect(unavailablePeek.getByRole('treeitem', {
                name: /Definition source unavailable\./,
            })).toBeVisible();
            await expectEditorTabs(page, [CPP_APP_TAB]);
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.5 an unsaved edit produces a diagnostic on that line and clears with it', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');
            await waitForLanguageServer(page);
            await waitForProjectLoaded(page);
            const baselineSquiggles = await squigglyLines(page);

            // The fixture ends on an empty line, so the error can be typed
            // without touching a bracket or a quote Monaco would auto-close.
            const broken = 'export const broken: number = label;';
            await focusMonacoBuffer(page);
            await page.keyboard.press('Control+End');
            await page.keyboard.insertText(broken);

            // `label` is a string, and the server only knows that from the
            // buffer it was sent — nothing has been written to disk.
            await expect.poll(() => squigglyLines(page), { timeout: 30_000 }).toContain(broken);

            // Restore the unsaved buffer in one deterministic editor input.
            await page.keyboard.press('Escape');
            await page.keyboard.press('Control+A');
            await page.keyboard.insertText([
                "import { formatWidget } from './format';",
                '',
                "export const label = formatWidget({ name: 'gadget', size: 3 });",
                '',
            ].join('\n'));
            await expect.poll(async () => (await squigglyLines(page)).length, { timeout: 30_000 })
                .toBe(baselineSquiggles.length);
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ---------------------------------------------------------------------------
// 3. Recovery
// ---------------------------------------------------------------------------

test.describe('Explorer language support – recovery', () => {
    test('LSP.6 a restarted server is handed the unsaved buffer, not the file on disk', async ({ page, serverUrl }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createTypeScriptRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID);

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.ts');
            await waitForLanguageServer(page);
            await waitForProjectLoaded(page);

            // Declare something that exists only in the buffer. Nothing is
            // saved, so `extra` is in no file on disk.
            await focusMonacoBuffer(page);
            await page.keyboard.press('Control+End');
            await page.keyboard.type('export const extra = label;');
            await expect(page.locator(`${APP_PANEL} [data-testid="dirty-indicator"]`)).toBeVisible({ timeout: 10_000 });

            await page.locator(`${APP_PANEL} [data-testid="language-restart-btn"]`).click();
            await waitForLanguageServer(page);

            // The edit is still in the editor, and the process that answers now
            // is not the one that was told about it — the only way it can type
            // `extra` is if the whole buffer was replayed into it.
            await expect(page.locator(`${APP_PANEL} [data-testid="dirty-indicator"]`)).toBeVisible();
            // The longest wait in the suite: a second Node process has to
            // start, handshake and read the project again.
            await expect
                .poll(() => hoverTextFor(page, 'export const extra', 'extra'), { timeout: 90_000 })
                .toContain('const extra: string');
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ---------------------------------------------------------------------------
// 4. Python language support
// ---------------------------------------------------------------------------

test.describe('Explorer language support – Python', () => {
    test.describe.configure({ mode: 'serial' });

    test('LSP.P1 packaged Pyright powers Explorer features and dirty-buffer replay', async ({
        page,
        serverUrl,
    }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createPythonRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'python-lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID, 'python');

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.py');
            await waitForLanguageServer(page, PYTHON_APP_PANEL);
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="language-status-label"]`))
                .toHaveText('Python');

            await expect
                .poll(
                    () => hoverTextFor(
                        page,
                        'label = format_widget',
                        'label',
                        PYTHON_APP_PANEL,
                    ),
                    { timeout: 90_000 },
                )
                .toContain('label: str');

            const broken = 'broken: int = label';
            await focusMonacoBuffer(page, PYTHON_APP_PANEL);
            await page.keyboard.press('Control+End');
            await page.keyboard.type(broken);
            await expect
                .poll(() => squigglyLines(page, PYTHON_APP_PANEL), { timeout: 30_000 })
                .toContain(broken);
            await page.keyboard.press('Escape');
            await page.keyboard.press('Shift+Home');
            await page.keyboard.press('Delete');
            await expect
                .poll(() => squigglyLines(page, PYTHON_APP_PANEL), { timeout: 30_000 })
                .toEqual([]);

            await ctrlClickWord(
                page,
                'label = format_widget',
                'format_widget',
                PYTHON_APP_PANEL,
            );
            await expectEditorTabs(page, [PYTHON_APP_TAB, PYTHON_STUB_TAB]);
            await expect
                .poll(() => caretLineText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('def format_widget');

            await editorTab(page, PYTHON_APP_TAB).click();
            const unsaved = 'unsaved_marker = label';
            await focusMonacoBuffer(page, PYTHON_APP_PANEL);
            await page.keyboard.press('Control+End');
            await page.keyboard.type(unsaved);
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="dirty-indicator"]`))
                .toBeVisible({ timeout: 10_000 });

            await page.locator(`${PYTHON_APP_PANEL} [data-testid="language-restart-btn"]`).click();
            await waitForLanguageServer(page, PYTHON_APP_PANEL);
            await expect
                .poll(
                    () => hoverTextFor(
                        page,
                        'unsaved_marker = label',
                        'unsaved_marker',
                        PYTHON_APP_PANEL,
                    ),
                    { timeout: 90_000 },
                )
                .toContain('unsaved_marker: str');
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="dirty-indicator"]`))
                .toBeVisible();
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.P2 Pyright definition navigation stays in unified right-panel tabs', async ({
        page,
        serverUrl,
    }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createPythonRepoFixture(tmpDir, 'python-panel-repo');
            await seedWorkspace(serverUrl, PANEL_WORKSPACE_ID, 'Python Panel Repo', repoDir);

            await enableLanguageServers(serverUrl, PANEL_WORKSPACE_ID, 'python');

            await gotoWorkspace(page, serverUrl, PANEL_WORKSPACE_ID);
            await openUnifiedSourceFile(page, 'app.py');

            await waitForLanguageServer(page, UNIFIED_ACTIVE_FILE);
            await expect(page.locator(`${UNIFIED_ACTIVE_FILE} [data-testid="language-status-label"]`))
                .toHaveText('Python');

            const tabLabels = page.locator(
                `${UNIFIED_PANEL} [data-testid^="unified-panel-tab-label-"]`,
            );
            await ctrlClickWord(
                page,
                'format_widget',
                'format_widget',
                UNIFIED_ACTIVE_FILE,
                true,
            );
            await expect(tabLabels.filter({ hasText: 'app.py' })).toHaveCount(1);
            await expect(tabLabels.filter({ hasText: 'helpers.pyi' })).toHaveCount(1, {
                timeout: 15_000,
            });
            await expect
                .poll(() => caretLineText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('def format_widget');
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ---------------------------------------------------------------------------
// 5. Rust language support
// ---------------------------------------------------------------------------

test.describe('Explorer language support – Rust', () => {
    test.describe.configure({ mode: 'serial', timeout: 180_000 });

    test('LSP.R1 rust-analyzer powers hover, definition, and dirty-buffer restart in Explorer', async ({
        page,
        serverUrl,
    }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createRustRepoFixture(tmpDir);
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'rust-lsp-repo', repoDir);
            await enableExplorerEditorTabs(serverUrl);
            await enableLanguageServers(serverUrl, WORKSPACE_ID, 'rust');

            await gotoExplorer(page, serverUrl);
            await openSourceFile(page, 'app.rs');
            await waitForLanguageServer(page, RUST_APP_PANEL);
            await expect(page.locator(`${RUST_APP_PANEL} [data-testid="language-status-label"]`))
                .toContainText('rust-analyzer');

            await expect
                .poll(
                    () => hoverTextFor(
                        page,
                        'let label = make_widget',
                        'make_widget',
                        RUST_APP_PANEL,
                    ),
                    { timeout: 90_000 },
                )
                .toContain('fn make_widget');

            const unsaved = 'pub const unsaved_marker: &str = "dirty";';
            await focusMonacoBuffer(page, RUST_APP_PANEL);
            await page.keyboard.press('Control+End');
            await page.keyboard.type(unsaved);
            await expect(page.locator(`${RUST_APP_PANEL} [data-testid="dirty-indicator"]`))
                .toBeVisible({ timeout: 10_000 });

            await ctrlClickWord(
                page,
                'let label = make_widget',
                'make_widget',
                RUST_APP_PANEL,
            );
            await expectEditorTabs(page, [RUST_APP_TAB, RUST_CORE_TAB]);
            await expect
                .poll(() => caretLineText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('pub fn make_widget');

            await editorTab(page, RUST_APP_TAB).click();
            await expect
                .poll(() => paneText(page, RUST_APP_PANEL), { timeout: 10_000 })
                .toContain(unsaved);
            await page.locator(`${RUST_APP_PANEL} [data-testid="language-restart-btn"]`).click();
            await waitForLanguageServer(page, RUST_APP_PANEL);
            await expect
                .poll(
                    () => hoverTextFor(
                        page,
                        'pub const unsaved_marker',
                        'unsaved_marker',
                        RUST_APP_PANEL,
                    ),
                    { timeout: 90_000 },
                )
                .toContain('const unsaved_marker');
            await expect(page.locator(`${RUST_APP_PANEL} [data-testid="dirty-indicator"]`))
                .toBeVisible();
        } finally {
            safeRmSync(tmpDir);
        }
    });

    test('LSP.R2 rust-analyzer definition navigation stays in unified right-panel tabs', async ({
        page,
        serverUrl,
    }) => {
        const tmpDir = makeTmpDir();
        try {
            const repoDir = createRustRepoFixture(tmpDir, 'rust-panel-repo');
            await seedWorkspace(serverUrl, PANEL_WORKSPACE_ID, 'Rust Panel Repo', repoDir);

            await enableLanguageServers(serverUrl, PANEL_WORKSPACE_ID, 'rust');

            await gotoWorkspace(page, serverUrl, PANEL_WORKSPACE_ID);
            await openUnifiedSourceFile(page, 'app.rs');

            await waitForLanguageServer(page, UNIFIED_ACTIVE_FILE);
            await expect(page.locator(`${UNIFIED_ACTIVE_FILE} [data-testid="language-status-label"]`))
                .toContainText('rust-analyzer');

            const tabLabels = page.locator(
                `${UNIFIED_PANEL} [data-testid^="unified-panel-tab-label-"]`,
            );
            // The initialize handshake can finish before Cargo indexing makes
            // cross-crate definitions available, so retry the user action.
            await expect(async () => {
                await ctrlClickWord(
                    page,
                    'make_widget',
                    'make_widget',
                    UNIFIED_ACTIVE_FILE,
                    true,
                );
                await expect(tabLabels.filter({ hasText: 'lib.rs' })).toHaveCount(1, {
                    timeout: 5_000,
                });
            }).toPass({ timeout: 90_000 });
            await expect(tabLabels.filter({ hasText: 'app.rs' })).toHaveCount(1);
            await expect
                .poll(() => caretLineText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('pub fn make_widget');
        } finally {
            safeRmSync(tmpDir);
        }
    });
});

// ---------------------------------------------------------------------------
// 6. A clone that lives on another CoC server
// ---------------------------------------------------------------------------

/**
 * Everything above runs against one server, where routing a language request to
 * "the workspace" and routing it to "this machine" are the same thing. A direct
 * remote clone splits them: the page is served by the dashboard host, and the
 * files, the config and the language server all belong to a different host the
 * browser reaches at its own origin.
 *
 * The trap the cases below are built to catch is that a mis-routed call still
 * looks valid. Both hosts here register the SAME workspace id over the SAME
 * relative paths, so a request that forgets which clone it belongs to reaches
 * the dashboard host and is answered — with the wrong file, or with "language
 * support off" — instead of failing outright. The dashboard host is given a
 * decoy checkout with no `formatWidget` and no language support at all, so
 * there is no way for it to satisfy a case by accident.
 */

/** Make `dir` a git checkout with a fixed `origin` (never fetched — it only feeds grouping). */
function initGitCheckout(dir: string, originUrl: string): void {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init');
    git('config', 'user.email', 'e2e@example.com');
    git('config', 'user.name', 'E2E');
    git('add', '.');
    git('commit', '-m', 'init');
    git('remote', 'add', 'origin', originUrl);
}

/**
 * The text of every line currently rendered in one editor pane.
 *
 * Read off `.view-line` rather than the container's `innerText`, which carries
 * only the line-number gutter — the same reason the caret and squiggle helpers
 * above walk the view lines themselves.
 */
async function paneText(page: Page, panel: string): Promise<string> {
    return page.evaluate((selector: string) => {
        const plain = (value: string | null): string => (value ?? '').replace(/\u00a0/g, ' ');
        const root = document.querySelector(selector);
        const editor = root?.querySelector('.monaco-editor');
        if (!editor) {
            return '';
        }
        const viewLines = Array.from(editor.querySelectorAll('.view-lines .view-line'))
            .filter(node => node.closest('.monaco-editor') === editor) as HTMLElement[];
        const lineNumbers = Array.from(editor.querySelectorAll('.margin-view-overlays .line-numbers'))
            .filter(node => node.closest('.monaco-editor') === editor)
            .map(node => ({
                line: Number.parseInt(node.textContent ?? '', 10),
                top: (node as HTMLElement).getBoundingClientRect().top,
            }))
            .filter(entry => Number.isFinite(entry.line))
            .sort((a, b) => a.top - b.top);
        const logicalLines: Array<{ number: number; nodes: HTMLElement[]; text: string }> = [];
        for (let index = 0; index < viewLines.length; index += 1) {
            const node = viewLines[index]!;
            const top = node.getBoundingClientRect().top;
            const number = lineNumbers.filter(entry => entry.top <= top + 2).at(-1)?.line
                ?? logicalLines.at(-1)?.number
                ?? index + 1;
            const previous = logicalLines.at(-1);
            if (previous && previous.number === number) {
                previous.nodes.push(node);
                continue;
            }
            logicalLines.push({ number, nodes: [node], text: '' });
        }
        for (const logicalLine of logicalLines) {
            logicalLine.text = logicalLine.nodes.map(node => plain(node.textContent)).join('');
        }
        return logicalLines.map(line => line.text).join('\n');
    }, `${panel} [data-testid="monaco-container"]`);
}

async function openUnifiedSourceFile(page: Page, name: string): Promise<void> {
    const panelToggle = page.locator('[data-testid="workspace-dock-toggle"]').first();
    await expect(panelToggle).toBeVisible({ timeout: 15_000 });
    if ((await page.locator(UNIFIED_PANEL).getAttribute('data-open')) !== 'true') {
        await panelToggle.click();
    }
    await expect(page.locator(UNIFIED_PANEL)).toHaveAttribute('data-open', 'true', { timeout: 10_000 });
    await page.keyboard.press('Control+p');
    const dialog = page.locator('[data-testid="quick-open-dialog"]');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.locator('[data-testid="quick-open-input"]').fill(name);
    await expect(dialog.locator('[data-testid="quick-open-item-0"]')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator(`${UNIFIED_ACTIVE_FILE} [data-testid="monaco-container"]`))
        .toBeVisible({ timeout: 15_000 });
}

test.describe('Explorer language support – direct remote clone', () => {
    test.describe.configure({ mode: 'serial' });

    test('LSP.P3 a remote Python clone keeps Pyright, its environment, and definitions on its owner', async ({
        page,
        serverUrl,
    }) => {
        const tmpDir = makeTmpDir();
        const secondary = await startSecondaryServer();
        let remoteServerId: string | null = null;
        try {
            // The real project, on the other host.
            const remoteDir = createPythonRepoFixture(tmpDir, 'remote-python-repo');
            fs.appendFileSync(
                path.join(remoteDir, 'src', 'app.py'),
                '\nfrom remote_env_only import remote_label\nenv_message = remote_label("CoC")\n',
            );
            fs.appendFileSync(
                path.join(remoteDir, 'src', 'helpers.pyi'),
                '# helper stub from the remote checkout\n',
            );
            addEnvironmentOnlyPythonPackage(remoteDir);
            initGitCheckout(remoteDir, 'https://github.com/acme/remote-lsp.git');
            await seedWorkspace(secondary.url, WORKSPACE_ID, 'Remote Python Repo', remoteDir);

            // The decoy, on the dashboard host, under the SAME workspace id and
            // the same relative paths.
            const decoyDir = createPythonRepoFixture(tmpDir, 'decoy-python-repo');
            fs.writeFileSync(
                path.join(decoyDir, 'src', 'app.py'),
                '# Python decoy on the dashboard host\nlocal_only = "decoy"\n',
            );
            fs.appendFileSync(
                path.join(decoyDir, 'src', 'helpers.pyi'),
                '# helper stub from the dashboard decoy\n',
            );
            initGitCheckout(decoyDir, 'https://github.com/acme/decoy-lsp.git');
            await seedWorkspace(serverUrl, WORKSPACE_ID, 'Decoy Python Repo', decoyDir);

            await enableExplorerEditorTabs(serverUrl);
            // Language support is turned on for the REMOTE workspace only. The
            // dashboard host keeps its shipped-off config, so a document that
            // read its configuration locally would report "Language support off"
            // and never start anything.
            await enableLanguageServers(secondary.url, WORKSPACE_ID, 'python');
            remoteServerId = (await registerRemoteServer(serverUrl, 'Remote Host', secondary.url)).id;

            await page.goto(serverUrl);
            await selectRepoNamed(page, 'Remote Python Repo');
            await openExplorerPanel(page);
            await openSourceFile(page, 'app.py');

            // AC-01: the badge can only reach `ready` through the remote host's
            // config and a server process started on that host.
            await waitForLanguageServer(page, PYTHON_APP_PANEL);
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="language-status-label"]`))
                .toHaveText('Python');

            // The buffer on screen is the remote checkout's, not the decoy that
            // shares its path on the page origin.
            expect(await paneText(page, PYTHON_APP_PANEL)).toContain('remote_env_only');
            expect(await paneText(page, PYTHON_APP_PANEL)).not.toContain('Python decoy');

            // `remote_env_only` exists only in this checkout's .venv. Inferring
            // `str` proves interpreter discovery happened on the owning host.
            await expect
                .poll(
                    () => hoverTextFor(
                        page,
                        'env_message = remote_label',
                        'env_message',
                        PYTHON_APP_PANEL,
                    ),
                    { timeout: 90_000 },
                )
                .toContain('env_message: str');

            await expectEditorTabs(page, [PYTHON_APP_TAB]);

            const unsavedMarker = 'unsaved_remote_buffer = label';
            await focusMonacoBuffer(page, PYTHON_APP_PANEL);
            await page.keyboard.press('Control+End');
            await page.keyboard.type(unsavedMarker);
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="dirty-indicator"]`))
                .toBeVisible({ timeout: 10_000 });

            // AC-02: go to definition across files. The answer comes from the
            // remote server, and the file it names has to be read back from the
            // remote host too.
            await ctrlClickWord(page, 'label = format_widget', 'format_widget', PYTHON_APP_PANEL);

            await expectEditorTabs(page, [PYTHON_APP_TAB, PYTHON_STUB_TAB]);
            await expect(page.locator(`${UNIFIED_ACTIVE_FILE} [data-testid="monaco-container"]`))
                .toBeVisible({ timeout: 15_000 });

            // The marker is written into the remote checkout only, so this is
            // the assertion that separates "the right path" from "the right
            // host's copy of that path".
            await expect
                .poll(() => paneText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('helper stub from the remote checkout');
            expect(await paneText(page, UNIFIED_ACTIVE_FILE)).not.toContain('dashboard decoy');

            await expect
                .poll(() => caretLineText(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toContain('def format_widget');

            await expect(page.locator('[data-testid="clone-pill"][data-active="true"]'))
                .toHaveAttribute('aria-label', /^Remote Python Repo \/ Remote Host/);
            await expect(editorTab(page, PYTHON_APP_TAB).locator('[data-testid^="unified-panel-tab-dirty-"]'))
                .toHaveCount(1);

            await editorTab(page, PYTHON_APP_TAB).click();
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="monaco-container"]`))
                .toBeVisible({ timeout: 10_000 });
            await expect
                .poll(() => paneText(page, PYTHON_APP_PANEL), { timeout: 10_000 })
                .toContain(unsavedMarker);
            await expect(page.locator(`${PYTHON_APP_PANEL} [data-testid="dirty-indicator"]`))
                .toBeVisible();
            await expect(page.locator('[data-testid="clone-pill"][data-active="true"]'))
                .toHaveAttribute('aria-label', /^Remote Python Repo \/ Remote Host/);
        } finally {
            if (remoteServerId) {
                await request(`${serverUrl}/api/servers/${encodeURIComponent(remoteServerId)}`, {
                    method: 'DELETE',
                });
            }
            await secondary.cleanup();
            safeRmSync(tmpDir);
        }
    });

    test('LSP.8 a direct remote definition stays in unified right-panel file tabs', async ({
        page,
        serverUrl,
    }) => {
        const tmpDir = makeTmpDir();
        const secondary = await startSecondaryServer();
        let remoteServerId: string | null = null;
        try {
            const remoteDir = createTypeScriptRepoFixture(tmpDir, {
                dirName: 'remote-panel-repo',
                marker: 'formatting for the remote panel checkout',
            });
            initGitCheckout(remoteDir, 'https://github.com/acme/remote-panel-lsp.git');
            await seedWorkspace(secondary.url, PANEL_WORKSPACE_ID, 'Remote Panel LSP Repo', remoteDir);

            const decoyDir = createDecoyRepoFixture(tmpDir);
            initGitCheckout(decoyDir, 'https://github.com/acme/decoy-panel-lsp.git');
            await seedWorkspace(serverUrl, PANEL_WORKSPACE_ID, 'Decoy Panel Repo', decoyDir);

            await enableLanguageServers(secondary.url, PANEL_WORKSPACE_ID);
            remoteServerId = (
                await registerRemoteServer(serverUrl, 'Remote Panel Host', secondary.url)
            ).id;

            await page.goto(serverUrl);
            await selectRepoNamed(page, 'Remote Panel LSP Repo');
            await openUnifiedSourceFile(page, 'app.ts');

            await waitForLanguageServer(page, UNIFIED_ACTIVE_FILE);
            await expect(page.locator(`${UNIFIED_ACTIVE_FILE} [data-testid="language-status-label"]`))
                .toHaveText('TypeScript');
            expect(await paneText(page, UNIFIED_ACTIVE_FILE)).toContain('formatWidget');
            await waitForProjectLoaded(page, UNIFIED_ACTIVE_FILE);

            const tabLabels = page.locator(
                `${UNIFIED_PANEL} [data-testid^="unified-panel-tab-label-"]`,
            );
            const formatTab = tabLabels.filter({ hasText: 'format.ts' });
            await ctrlClickWord(
                page,
                'formatWidget',
                'formatWidget',
                UNIFIED_ACTIVE_FILE,
                true,
            );

            await expect(tabLabels.filter({ hasText: 'app.ts' })).toHaveCount(1);
            await expect(formatTab).toHaveCount(1, { timeout: 15_000 });
            await expect
                .poll(
                    async () => (await paneText(page, UNIFIED_ACTIVE_FILE)).replace(/\s+/g, ' '),
                    { timeout: 15_000 },
                )
                .toContain('formatting for the remote panel checkout');
            expect(await paneText(page, UNIFIED_ACTIVE_FILE)).not.toContain('decoy checkout');
            await expect
                .poll(() => caretPosition(page, UNIFIED_ACTIVE_FILE), { timeout: 15_000 })
                .toEqual({
                    line: 7,
                    column: 17,
                    lineText: 'export function formatWidget(widget: Widget): string {',
                });
        } finally {
            if (remoteServerId) {
                await request(`${serverUrl}/api/servers/${encodeURIComponent(remoteServerId)}`, {
                    method: 'DELETE',
                });
            }
            await secondary.cleanup();
            safeRmSync(tmpDir);
        }
    });
});
