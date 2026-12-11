/**
 * Chat List Range Selection — E2E (visual layer)
 *
 * Verifies the multi-select / shift-range selection in the per-repo Activity
 * chat list across all grouped-row kinds (Ralph sessions, spawned
 * sub-conversation trees) plus plain interleaved chats.
 *
 * Core visual invariant (from the goal spec): the set of rows rendered with the
 * selected style (`data-selected="true"` / a visible `selection-checkbox`)
 * exactly equals the selection set, and the `selection-count-pill` equals its
 * size. Group headers reflect their children's selection (fully selected →
 * `data-selected="true"`).
 *
 * DOM contract:
 *   Plain / child chat row:  [data-task-id="<id>"]  (data-selected, selection-checkbox)
 *   Ralph group header:      [data-testid="ralph-session-row"]  (data-selected, data-session-id)
 *   Spawned tree root:       [data-testid="spawned-tree-row"][data-root-id="<rootId>"]
 *   Count pill:              [data-testid="selection-count-pill"]
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect, safeRmSync } from './fixtures/server-fixture';
import { seedWorkspace } from './fixtures/seed';
import {
    enableGroupFeatures,
    seedPlainChat,
    seedRalphSession,
    seedSpawnedTree,
} from './fixtures/chat-groups-seed';
import type { Page } from '@playwright/test';

/** Provision a temporary workspace tied to a fresh temp directory. */
async function makeWorkspace(
    serverUrl: string,
    idPrefix: string,
): Promise<{ wsId: string; cleanup: () => void }> {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), `e2e-chatlist-${idPrefix}-`));
    const wsId = `${idPrefix}-${Date.now().toString(36)}`;
    await seedWorkspace(serverUrl, wsId, idPrefix, rootPath);
    return { wsId, cleanup: () => safeRmSync(rootPath) };
}

/** Navigate to the per-repo Activity sub-tab and wait for its split panel. */
async function gotoActivity(page: Page, serverUrl: string, wsId: string): Promise<void> {
    await page.goto(`${serverUrl}/#repos/${encodeURIComponent(wsId)}/activity`);
    await expect(page.locator('[data-testid="split-workspace-panel"]')).toBeVisible({ timeout: 10_000 });
}

/** Current selection-count-pill value (0 when the pill is absent, i.e. <2 selected). */
async function selectionPillCount(page: Page): Promise<number> {
    const pill = page.locator('[data-testid="selection-count-pill"]');
    if ((await pill.count()) === 0) return 0;
    const m = (await pill.innerText()).match(/(\d+)\s+selected/);
    return m ? Number(m[1]) : 0;
}

test.describe('Chat list range selection — group rendering (AC-02)', () => {
    // AC-02 — every group kind plus interleaved plain chats render together.
    test('AC-02 seeds render all group kinds and plain chats in the chat list', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac02');
        try {
            await enableGroupFeatures(serverUrl);

            // Interleave plain chats between each grouped run so the list mixes
            // kinds (offsets are minutes-from-base; higher = more recent = higher
            // in the list). Reserve wide offset bands per group to avoid overlap.
            await seedPlainChat(serverUrl, wsId, 'plain-1', 100);
            await seedRalphSession(serverUrl, wsId, 'rs-1', { iterations: 2, baseOffsetMinutes: 80 });
            await seedPlainChat(serverUrl, wsId, 'plain-2', 40);
            await seedPlainChat(serverUrl, wsId, 'plain-3', 20);
            await seedPlainChat(serverUrl, wsId, 'plain-4', 10);
            await seedSpawnedTree(serverUrl, wsId, 'spawn-root', { baseOffsetMinutes: 0 });

            await gotoActivity(page, serverUrl, wsId);

            // Plain chats.
            await expect(page.locator('[data-task-id="plain-1"]')).toBeVisible({ timeout: 10_000 });
            await expect(page.locator('[data-task-id="plain-2"]')).toBeVisible();
            await expect(page.locator('[data-task-id="plain-3"]')).toBeVisible();
            await expect(page.locator('[data-task-id="plain-4"]')).toBeVisible();

            // Every group kind.
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveCount(1);
            await expect(
                page.locator('[data-testid="spawned-tree-row"][data-root-id="spawn-root"]'),
            ).toBeVisible();

            // Group headers start unselected.
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'false');

            // No selection pill before any interaction.
            await expect(page.locator('[data-testid="selection-count-pill"]')).toHaveCount(0);
        } finally {
            cleanup();
        }
    });

    // Interaction smoke — ctrl-toggle two plain chats builds a selection whose
    // highlighted-row set (selection-checkbox) == selection == count pill, and
    // leaves untouched group headers unselected. Layout-order-independent; the
    // deterministic foundation the AC-03 shift-range scenarios build on.
    test('ctrl-toggle selection satisfies the core visual invariant', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ctrltoggle');
        try {
            await enableGroupFeatures(serverUrl);
            await seedPlainChat(serverUrl, wsId, 'p-a', 30);
            await seedRalphSession(serverUrl, wsId, 'rs-x', { iterations: 2, baseOffsetMinutes: 15 });
            await seedPlainChat(serverUrl, wsId, 'p-b', 5);

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator('[data-task-id="p-a"]')).toBeVisible({ timeout: 10_000 });

            const ctrl = { modifiers: ['ControlOrMeta' as const] };
            await page.locator('[data-task-id="p-a"]').click(ctrl);
            await page.locator('[data-task-id="p-b"]').click(ctrl);

            // Exactly the two toggled rows are highlighted (checkbox == selection).
            await expect(page.locator('[data-task-id="p-a"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-task-id="p-b"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(2);

            // Count pill mirrors the selection size.
            await expect(page.locator('[data-testid="selection-count-pill"]')).toContainText('2 selected');

            // The untouched Ralph group header stays unselected.
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'false');

            // Ctrl-toggling p-a off drops it from every facet of the selection.
            await page.locator('[data-task-id="p-a"]').click(ctrl);
            await expect(page.locator('[data-task-id="p-a"]')).not.toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(1);
            await expect(page.locator('[data-testid="selection-count-pill"]')).toHaveCount(0);
        } finally {
            cleanup();
        }
    });
});

/**
 * AC-03 / AC-05 — shift-range selection across group kinds.
 *
 * The invariant these pin: after a shift-range, the rows drawn selected exactly
 * equal `selectedHistoryIds`, and the count pill equals its size. A COLLAPSED
 * group/tree contributes one visible header/root row that stands in for every
 * hidden child — so its children are counted in the pill (and in
 * `selectedHistoryIds`) without a per-child checkbox. When a group is EXPANDED,
 * every selected child is a real chat row, so `selection-checkbox` count ==
 * pill == selection size.
 *
 * subId sizes (verified against the grouping engine): a Ralph session = grill +
 * N iterations.
 *
 * Anchor/target snap rule this suite documents: shift-range endpoints that land
 * on (or inside) a Ralph group snap out to the WHOLE group — the session is
 * atomic. Spawned-tree rows deliberately do NOT
 * snap: an expanded tree is independently sub-rangeable (AC-05).
 */
test.describe('Chat list shift-range selection (AC-03 / AC-05)', () => {
    // AC-03(a) collapsed — plain→plain spanning a collapsed Ralph group pulls in
    // the whole hidden group; the header stands in for its 3 children.
    test('AC-03a plain→plain over a collapsed Ralph group selects the hidden group', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac03a');
        try {
            await enableGroupFeatures(serverUrl);
            await seedPlainChat(serverUrl, wsId, 'top', 40);
            const ralph = await seedRalphSession(serverUrl, wsId, 'rs-a', { iterations: 2, baseOffsetMinutes: 20 });
            await seedPlainChat(serverUrl, wsId, 'bot', 5);

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator('[data-task-id="top"]')).toBeVisible({ timeout: 10_000 });
            // Collapsed by default: no child rows rendered.
            await expect(page.locator(`[data-task-id="${ralph.grillId}"]`)).toHaveCount(0);

            await page.locator('[data-task-id="top"]').click();
            await page.locator('[data-task-id="bot"]').click({ modifiers: ['Shift'] });

            await expect(page.locator('[data-task-id="top"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-task-id="bot"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'true');
            // Only the two visible plain rows carry a checkbox; the 3 group children stay hidden.
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(2);
            // Pill counts the FULL set: top + bot + grill + 2 iterations = 5.
            expect(await selectionPillCount(page)).toBe(5);
        } finally {
            cleanup();
        }
    });

    // AC-03(a) expanded — the same range with the Ralph group EXPANDED selects
    // each child as its own row: checkbox count == pill == selection size.
    test('AC-03a plain→plain over an expanded Ralph group selects each child row', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac03a-exp');
        try {
            await enableGroupFeatures(serverUrl);
            await seedPlainChat(serverUrl, wsId, 'top', 40);
            const ralph = await seedRalphSession(serverUrl, wsId, 'rs-a', { iterations: 2, baseOffsetMinutes: 20 });
            await seedPlainChat(serverUrl, wsId, 'bot', 5);

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator('[data-testid="ralph-session-row"]')).toBeVisible({ timeout: 10_000 });

            // Expand the group so its children render as individual rows.
            await page.locator('[data-testid="ralph-session-chevron"]').click();
            await expect(page.locator('[data-testid="ralph-session-children"]')).toBeVisible();
            await expect(page.locator(`[data-task-id="${ralph.grillId}"]`)).toBeVisible();

            await page.locator('[data-task-id="top"]').click();
            await page.locator('[data-task-id="bot"]').click({ modifiers: ['Shift'] });

            for (const id of ['top', ralph.grillId, ...ralph.iterationIds, 'bot']) {
                await expect(page.locator(`[data-task-id="${id}"]`)).toHaveAttribute('data-selected', 'true');
            }
            // Header still reads fully-selected; every selected id is its own visible row.
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(5);
            expect(await selectionPillCount(page)).toBe(5);
        } finally {
            cleanup();
        }
    });

    // AC-05 — a COLLAPSED spawned tree selects root + every descendant as a unit.
    test('AC-05 collapsed spawned tree selects root and descendants as one unit', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac05-collapsed');
        try {
            await enableGroupFeatures(serverUrl);
            await seedPlainChat(serverUrl, wsId, 'top', 20);
            const tree = await seedSpawnedTree(serverUrl, wsId, 'spawn-root', { baseOffsetMinutes: 0 });

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator(`[data-task-id="${tree.rootId}"]`)).toBeVisible({ timeout: 10_000 });
            // Default expanded → descendants visible; collapse the root.
            await expect(page.locator(`[data-task-id="${tree.child1Id}"]`)).toBeVisible();
            await page.locator('[data-testid="spawned-tree-row"] [data-testid="spawned-tree-chevron"]').first().click();
            await expect(page.locator(`[data-task-id="${tree.child1Id}"]`)).toHaveCount(0);

            await page.locator('[data-task-id="top"]').click();
            await page.locator(`[data-task-id="${tree.rootId}"]`).click({ modifiers: ['Shift'] });

            await expect(page.locator('[data-task-id="top"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator(`[data-task-id="${tree.rootId}"]`)).toHaveAttribute('data-selected', 'true');
            // Root stands in for its hidden subtree: only top + root have checkboxes.
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(2);
            // top + root + child1 + grandchild + child2 = 5.
            expect(await selectionPillCount(page)).toBe(5);
        } finally {
            cleanup();
        }
    });

    // AC-05 — an EXPANDED spawned tree is independently sub-rangeable: a range
    // between two inner nodes does NOT snap to the whole tree (the key divergence
    // from the atomic run kinds).
    test('AC-05 expanded spawned tree sub-range does not snap to the whole tree', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac05-subrange');
        try {
            await enableGroupFeatures(serverUrl);
            const tree = await seedSpawnedTree(serverUrl, wsId, 'spawn-root', { baseOffsetMinutes: 0 });

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator(`[data-task-id="${tree.rootId}"]`)).toBeVisible({ timeout: 10_000 });
            await expect(page.locator(`[data-task-id="${tree.grandchildId}"]`)).toBeVisible();

            // Range child1 → grandchild only.
            await page.locator(`[data-task-id="${tree.child1Id}"]`).click();
            await page.locator(`[data-task-id="${tree.grandchildId}"]`).click({ modifiers: ['Shift'] });

            await expect(page.locator(`[data-task-id="${tree.child1Id}"]`)).toHaveAttribute('data-selected', 'true');
            await expect(page.locator(`[data-task-id="${tree.grandchildId}"]`)).toHaveAttribute('data-selected', 'true');
            // Root and the sibling child are OUTSIDE the range — not snapped in.
            await expect(page.locator(`[data-task-id="${tree.rootId}"]`)).not.toHaveAttribute('data-selected', 'true');
            await expect(page.locator(`[data-task-id="${tree.child2Id}"]`)).not.toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(2);
            expect(await selectionPillCount(page)).toBe(2);
        } finally {
            cleanup();
        }
    });

    // AC-05 — a mixed range including a spawned tree: plain → collapsed group →
    // through an expanded spawned tree, ending on its last node.
    test('AC-05 mixed range spans a plain chat, a collapsed group and a spawned tree', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac05-mixed');
        try {
            await enableGroupFeatures(serverUrl);
            await seedPlainChat(serverUrl, wsId, 'top', 40);
            await seedRalphSession(serverUrl, wsId, 'rs-m', { iterations: 2, baseOffsetMinutes: 20 });
            const tree = await seedSpawnedTree(serverUrl, wsId, 'spawn-root', { baseOffsetMinutes: 0 });

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator('[data-task-id="top"]')).toBeVisible({ timeout: 10_000 });
            await expect(page.locator(`[data-task-id="${tree.child2Id}"]`)).toBeVisible();

            await page.locator('[data-task-id="top"]').click();
            await page.locator(`[data-task-id="${tree.child2Id}"]`).click({ modifiers: ['Shift'] });

            await expect(page.locator('[data-task-id="top"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'true');
            for (const id of tree.allIds) {
                await expect(page.locator(`[data-task-id="${id}"]`)).toHaveAttribute('data-selected', 'true');
            }
            // top + 4 spawned nodes carry checkboxes; the collapsed Ralph header does not.
            await expect(page.locator('[data-testid="selection-checkbox"]')).toHaveCount(5);
            // top + Ralph (grill + 2 iterations) + spawned tree (4) = 8.
            expect(await selectionPillCount(page)).toBe(8);
        } finally {
            cleanup();
        }
    });
});

/**
 * AC-06 — partial group-header selection indicator.
 *
 * When only some of an expanded group's children are selected, the header shows
 * a distinct partial state (`data-partial="true"` + a dimmed accent bar) rather
 * than the full-selection style. Ctrl-toggling children of an EXPANDED group is
 * the natural way to build a partial selection: unlike shift-range, ctrl-toggle
 * does NOT snap the whole run in, so a strict child subset stays selected.
 * Completing the subset flips the header to fully-selected (`data-partial` back
 * to `false`, `data-selected="true"`).
 */
test.describe('Chat list partial group-header selection (AC-06)', () => {
    test('AC-06 expanded group header shows data-partial when a child subset is selected', async ({ page, serverUrl }) => {
        const { wsId, cleanup } = await makeWorkspace(serverUrl, 'ac06');
        try {
            await enableGroupFeatures(serverUrl);
            // Ralph session = grill + 2 iterations (3 children). Ralph has no run
            // record, so it interleaves by seeded time — a plain chat above it
            // stays out of the selection to prove the header state is driven by
            // the group's own children, not the whole list.
            await seedPlainChat(serverUrl, wsId, 'plain-outside', 40);
            const ralph = await seedRalphSession(serverUrl, wsId, 'rs-06', { iterations: 2, baseOffsetMinutes: 20 });

            await gotoActivity(page, serverUrl, wsId);
            await expect(page.locator('[data-testid="ralph-session-row"]')).toBeVisible({ timeout: 10_000 });
            // Header starts neither selected nor partial.
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'false');
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-partial', 'false');

            // Expand so the children render as individual rows.
            await page.locator('[data-testid="ralph-session-chevron"]').click();
            await expect(page.locator('[data-testid="ralph-session-children"]')).toBeVisible();
            await expect(page.locator(`[data-task-id="${ralph.grillId}"]`)).toBeVisible();

            // Ctrl-toggle a STRICT subset: grill + first iteration (2 of 3). No snap.
            const ctrl = { modifiers: ['ControlOrMeta' as const] };
            await page.locator(`[data-task-id="${ralph.grillId}"]`).click(ctrl);
            await page.locator(`[data-task-id="${ralph.iterationIds[0]}"]`).click(ctrl);

            // Header now reads PARTIAL, not fully-selected.
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-partial', 'true');
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'false');
            // The unselected sibling stays unselected; the outside plain chat too.
            await expect(page.locator(`[data-task-id="${ralph.iterationIds[1]}"]`)).not.toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-task-id="plain-outside"]')).not.toHaveAttribute('data-selected', 'true');
            // Two children selected → pill reads 2.
            expect(await selectionPillCount(page)).toBe(2);

            // Completing the subset (select the last child) flips the header to FULL.
            await page.locator(`[data-task-id="${ralph.iterationIds[1]}"]`).click(ctrl);
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-selected', 'true');
            await expect(page.locator('[data-testid="ralph-session-row"]')).toHaveAttribute('data-partial', 'false');
            expect(await selectionPillCount(page)).toBe(3);
        } finally {
            cleanup();
        }
    });
});
