/**
 * Relay rows ("Sent to ‹thread› · summary", "Result from ‹thread› · summary")
 * in a narrow chat column. The thread name is what the row is about, so it
 * keeps its room and the trailing summary gives way first.
 *
 * Renders the real RelayRow with the built stylesheet and measures geometry in
 * Chromium (like composer-pr-chip-layout.spec.ts). Source:
 * packages/coc-dashboard/src/react/features/chat/conversation/RelayRow.tsx
 */
import { test, expect, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const LONG_NAME = 'Keep relay thread names visible in narrow project orchestration chats';
const OTHER_NAME = 'Add a regression test for collapsed multi-thread relay rows at narrow widths';
const LONG_SUMMARY = 'Fix removed (duplicate) relay summary rows and keep thread names readable when the Threads panel is open';

const CASES = 9;
const MULTI = { pair: [LONG_NAME, OTHER_NAME], several: [LONG_NAME, 'Fix Safari export', OTHER_NAME, 'Bump deps'], shortPair: ['Fix Safari export', 'Bump deps'] };

let script: string;
let css: string;
test.beforeAll(async () => {
    css = await readFile(path.resolve('../coc-dashboard/dist/bundle.css'), 'utf8');
    const result = await build({
        stdin: {
            resolveDir: process.cwd(), loader: 'tsx', contents: `
                import React from 'react';
                import { createRoot } from 'react-dom/client';
                import { RelayRow } from '../coc-dashboard/src/react/features/chat/conversation/RelayRow';
                const thread = title => ({ orchestrator: false, title, href: '#repos/ws/chats/' + encodeURIComponent(title) });
                const rows = {
                    sent: [{ key: 's', kind: 'sent', target: thread(${JSON.stringify(LONG_NAME)}), content: ${JSON.stringify(LONG_SUMMARY)} }],
                    result: [{ key: 'r', kind: 'result', target: thread(${JSON.stringify(LONG_NAME)}), content: ${JSON.stringify(LONG_SUMMARY)} }],
                    short: [{ key: 'h', kind: 'sent', target: thread('Fix Safari export'), content: ${JSON.stringify(LONG_SUMMARY)} }],
                    brief: [{ key: 'b', kind: 'result', target: thread('Fix Safari export'), content: 'Merged.' }],
                    orchestrator: [{ key: 'o', kind: 'from', target: { orchestrator: true }, content: ${JSON.stringify(LONG_SUMMARY)} }],
                    folded: [
                        { key: 'f1', kind: 'sent', target: { orchestrator: true }, content: 'PR merged.' },
                        { key: 'f2', kind: 'sent', target: thread(${JSON.stringify(LONG_NAME)}), content: 'Rebase on main.' },
                    ],
                    // One turn that sends to two threads.
                    pair: [
                        { key: 'p1', kind: 'sent', target: thread(${JSON.stringify(LONG_NAME)}), content: 'Go.' },
                        { key: 'p2', kind: 'sent', target: thread(${JSON.stringify(OTHER_NAME)}), content: 'Go.' },
                    ],
                    several: [
                        { key: 'v1', kind: 'sent', target: thread(${JSON.stringify(LONG_NAME)}), content: 'Go.' },
                        { key: 'v2', kind: 'sent', target: thread('Fix Safari export'), content: 'Go.' },
                        { key: 'v3', kind: 'sent', target: { orchestrator: true }, content: 'Done.' },
                        { key: 'v4', kind: 'sent', target: thread(${JSON.stringify(OTHER_NAME)}), content: 'Go.' },
                        { key: 'v5', kind: 'result', target: thread('Bump deps'), content: 'Merged.' },
                    ],
                    shortPair: [
                        { key: 'q1', kind: 'sent', target: thread('Fix Safari export'), content: 'Go.' },
                        { key: 'q2', kind: 'sent', target: thread('Bump deps'), content: 'Go.' },
                    ],
                };
                createRoot(document.getElementById('fixture')).render(<>{Object.entries(rows).map(([id, items]) =>
                    <div key={id} data-case={id}><RelayRow items={items} wsId="ws" /></div>)}</>);
            `,
        },
        bundle: true, write: false, format: 'iife', platform: 'browser',
        loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
});

async function mount(page: Page, width: number) {
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.setContent(`<div id="fixture" style="width:${width}px"></div>`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    await expect(page.locator('[data-case]')).toHaveCount(CASES);
}

/** Widths of the parts of one row, and whether anything spills past the row. */
function measure(page: Page, id: string) {
    return page.locator(`[data-case="${id}"]`).evaluate(root => {
        const row = root.querySelector<HTMLElement>('[data-testid="relay-row"]')!;
        const button = root.querySelector<HTMLElement>('[data-testid="relay-row-summary"]')!;
        const chip = root.querySelector<HTMLElement>('[data-testid="relay-thread-chip"]');
        const name = chip?.querySelector<HTMLElement>('[data-testid="relay-thread-name"]') ?? null;
        const preview = root.querySelector<HTMLElement>('[data-testid="relay-row-preview"]');
        const chevron = button.querySelector<SVGElement>(':scope > svg')!;
        const rowBox = row.getBoundingClientRect();
        const spills = [...button.querySelectorAll<HTMLElement>('*')].some(el => {
            const box = el.getBoundingClientRect();
            return box.width > 0 && (box.left < rowBox.left - 0.5 || box.right > rowBox.right + 0.5);
        });
        // Visible width: the element's box clipped by every ancestor that hides overflow.
        const visible = (el: HTMLElement | null) => {
            if (!el) return 0;
            let { left, right } = el.getBoundingClientRect();
            for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
                if (getComputedStyle(p).overflowX === 'visible') continue;
                const box = p.getBoundingClientRect();
                left = Math.max(left, box.left);
                right = Math.min(right, box.right);
            }
            return Math.max(0, right - left);
        };
        // An ellipsis on an ancestor hides a clipped inline box whole, so the
        // chip itself must sit fully inside every clipping ancestor; only the
        // name inside it may truncate.
        const chipClipped = !!chip && (() => {
            const box = chip.getBoundingClientRect();
            for (let p = chip.parentElement; p && p !== root; p = p.parentElement) {
                if (getComputedStyle(p).overflowX === 'visible') continue;
                const outer = p.getBoundingClientRect();
                if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) return true;
            }
            return false;
        })();
        const buttonBox = button.getBoundingClientRect();
        return {
            rowWidth: rowBox.width,
            rowOverflow: row.scrollWidth - row.clientWidth,
            spills,
            chipClipped,
            name: visible(name),
            // scrollWidth rounds, so compare the text's own width with the box.
            nameTruncated: name ? (() => {
                const range = document.createRange();
                range.selectNodeContents(name);
                return range.getBoundingClientRect().width > name.getBoundingClientRect().width + 0.01;
            })() : false,
            chipTitle: chip?.getAttribute('title') ?? null,
            preview: visible(preview),
            previewTruncated: preview ? preview.scrollWidth > preview.clientWidth : false,
            chevronGap: chevron.getBoundingClientRect().left - (preview ?? chip ?? button).getBoundingClientRect().right,
            lines: Math.round(buttonBox.height / parseFloat(getComputedStyle(button).lineHeight || '18')),
        };
    });
}

test('thread name keeps its room at a ~270px chat column; the summary gives way', async ({ page }) => {
    await mount(page, 270);
    for (const id of ['sent', 'result']) {
        const m = await measure(page, id);
        expect(m.rowOverflow, id).toBeLessThanOrEqual(0);
        expect(m.spills, id).toBe(false);
        // The name gets most of the row (verb, icon and chevron take ~100px).
        expect(m.chipClipped, id).toBe(false);
        expect(m.name, id).toBeGreaterThan(120);
        expect(m.name, id).toBeGreaterThan(m.preview);
        expect(m.nameTruncated, id).toBe(true);
        expect(m.chipTitle, id).toBe(LONG_NAME);
    }
    // A short name shows in full and the summary uses what is left.
    const short = await measure(page, 'short');
    expect(short.chipClipped).toBe(false);
    expect(short.nameTruncated).toBe(false);
    expect(short.name).toBeGreaterThan(60);
    expect(short.preview).toBeGreaterThan(30);
    expect(short.spills).toBe(false);
    // "orchestrator" is a plain word; its summary still fits inside the row.
    const orchestrator = await measure(page, 'orchestrator');
    expect(orchestrator.preview).toBeGreaterThan(60);
    expect(orchestrator.rowOverflow).toBeLessThanOrEqual(0);
    // Folded rows list every target and may wrap, never overflow.
    const folded = await measure(page, 'folded');
    expect(folded.rowOverflow).toBeLessThanOrEqual(0);
    expect(folded.spills).toBe(false);
    expect(folded.chipClipped).toBe(false);
    expect(folded.name).toBeGreaterThan(120);

    // The row still opens, and the thread is still one click away.
    const sent = page.locator('[data-case="sent"]');
    await sent.getByTestId('relay-row-summary').click();
    await expect(sent.getByTestId('relay-row-summary')).toHaveAttribute('aria-expanded', 'true');
    await expect(sent.getByTestId('relay-view-link')).toHaveAttribute('href', `#repos/ws/chats/${encodeURIComponent(LONG_NAME)}`);
    // The chevron rotates with a CSS transition; mid-turn its box is up to ~2.5px
    // wider, so measure once every transition has finished.
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)));
    const open = await measure(page, 'sent');
    // The open chevron is rotated; Chrome rounds its box out by up to 1px.
    expect(open.rowOverflow).toBeLessThanOrEqual(1);
    expect(open.chipClipped).toBe(false);
    expect(open.name).toBeGreaterThan(120);
});

test('a wide chat column shows the thread name and the summary side by side', async ({ page }) => {
    await mount(page, 760);
    for (const id of ['sent', 'result']) {
        const m = await measure(page, id);
        expect(m.rowOverflow, id).toBeLessThanOrEqual(0);
        expect(m.spills, id).toBe(false);
        expect(m.chipClipped, id).toBe(false);
        expect(m.nameTruncated, id).toBe(false);
        expect(m.preview, id).toBeGreaterThan(150);
        expect(m.lines, id).toBe(1);
    }
    // A short summary shows whole, with the chevron right after it.
    const brief = await measure(page, 'brief');
    expect(brief.nameTruncated).toBe(false);
    expect(brief.previewTruncated).toBe(false);
    expect(brief.chevronGap).toBeLessThan(8);
});

/**
 * Lines of a folded row, read from where each character actually lands, plus
 * each thread chip's visible name width and whether a chip is clipped whole.
 */
function measureFolded(page: Page, id: string) {
    return page.locator(`[data-case="${id}"]`).evaluate(root => {
        const row = root.querySelector<HTMLElement>('[data-testid="relay-row"]')!;
        const button = root.querySelector<HTMLElement>('[data-testid="relay-row-summary"]')!;
        const lines = new Map<number, string>();
        const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node.textContent ?? '';
            for (let i = 0; i < text.length; i++) {
                const range = document.createRange();
                range.setStart(node, i);
                range.setEnd(node, i + 1);
                const box = range.getBoundingClientRect();
                if (box.height === 0) continue;
                const mid = Math.round((box.top + box.bottom) / 2);
                const key = [...lines.keys()].find(k => Math.abs(k - mid) < 4) ?? mid;
                lines.set(key, (lines.get(key) ?? '') + text[i]);
            }
        }
        const rowBox = row.getBoundingClientRect();
        const chips = [...button.querySelectorAll<HTMLElement>('[data-testid="relay-thread-chip"]')].map(chip => {
            const name = chip.querySelector<HTMLElement>('[data-testid="relay-thread-name"]')!;
            const box = chip.getBoundingClientRect();
            let clipped = box.left < rowBox.left - 0.5 || box.right > rowBox.right + 0.5;
            for (let p = chip.parentElement; p && p !== root; p = p.parentElement) {
                if (getComputedStyle(p).overflowX === 'visible') continue;
                const outer = p.getBoundingClientRect();
                if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) clipped = true;
            }
            return { title: chip.getAttribute('title'), name: name.getBoundingClientRect().width, clipped };
        });
        const spills = [...button.querySelectorAll<HTMLElement>('*')].some(el => {
            const box = el.getBoundingClientRect();
            return box.width > 0 && (box.left < rowBox.left - 0.5 || box.right > rowBox.right + 0.5);
        });
        return {
            lines: [...lines.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text.trim()),
            chips,
            spills,
            rowOverflow: row.scrollWidth - row.clientWidth,
        };
    });
}

for (const width of [270, 760]) {
    test(`folded multi-thread rows never leave a separator alone on a line at ${width}px`, async ({ page }) => {
        await mount(page, width);
        for (const [id, names] of Object.entries(MULTI)) {
            const m = await measureFolded(page, id);
            expect(m.rowOverflow, id).toBeLessThanOrEqual(0);
            expect(m.spills, id).toBe(false);
            // Every line carries words; a ", " never wraps on its own.
            for (const line of m.lines) expect(line, `${id}: ${JSON.stringify(m.lines)}`).toMatch(/[A-Za-z]/);
            // No line starts with the separator that belongs to the line before it.
            for (const line of m.lines) expect(line.startsWith(','), `${id}: ${JSON.stringify(m.lines)}`).toBe(false);
            // Every thread is still there, whole as a chip, with enough of its name to tell which.
            expect(m.chips.map(c => c.title), id).toEqual(names);
            for (const chip of m.chips) {
                expect(chip.clipped, `${id} ${chip.title}`).toBe(false);
                expect(chip.name, `${id} ${chip.title}`).toBeGreaterThan(Math.min(60, chip.title!.length * 5));
            }
        }
        if (width === 760) {
            // Short names fit on one line when there is room.
            expect((await measureFolded(page, 'shortPair')).lines).toHaveLength(1);
        } else {
            // At a narrow column each long name gets nearly the whole line.
            const pair = await measureFolded(page, 'pair');
            for (const chip of pair.chips) expect(chip.name).toBeGreaterThan(120);
        }
        // Opening still lists each message with its own link.
        const several = page.locator('[data-case="several"]');
        await several.getByTestId('relay-row-summary').click();
        await expect(several.getByTestId('relay-item')).toHaveCount(5);
        await expect(several.getByTestId('relay-view-link')).toHaveCount(4);
        await expect(several.getByTestId('relay-view-link').first()).toHaveAttribute('href', `#repos/ws/chats/${encodeURIComponent(LONG_NAME)}`);
    });
}
