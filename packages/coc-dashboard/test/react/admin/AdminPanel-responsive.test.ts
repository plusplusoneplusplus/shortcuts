import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const adminRedesignCss = readFileSync(
    resolve(__dirname, '../../../src/react/admin/admin-redesign.css'),
    'utf-8'
);

/**
 * AC-04 — the shell now renders inside AdminDialog, which caps it at
 * ~1100px however wide the window is. Viewport media queries are therefore
 * the wrong axis: on a 1440px monitor the main pane is only ~830px, yet
 * `@media (max-width: 900px)` would never fire and the 4-up summary grid
 * would stay 4-up and clip. Everything responsive keys off a query
 * container instead.
 */
describe('AdminPanel responsive layout inside the admin dialog', () => {
    it('keys the page-content responsive blocks off the main pane, not the viewport', () => {
        // Provider rows drop their usage bars to a second line in a narrow pane.
        expect(adminRedesignCss).toMatch(
            /@container ar-main \(max-width: 660px\)[\s\S]*?\.aip-row-head\s*\{[^}]*flex-wrap:\s*wrap/
        );
        // The toolbar rule may list more selectors (the 5-column toolbar) before its block.
        expect(adminRedesignCss).toMatch(
            /@container ar-main \(max-width: 600px\)[\s\S]*?\.aip-toolbar\s*(?:,[^{]*)?\{[^}]*grid-template-columns:\s*1fr/
        );
    });

    it('has no viewport media queries left in the admin stylesheet', () => {
        // A stray @media would silently not fire at dialog width — the exact
        // bug this conversion fixes. Guard against one creeping back in.
        expect(adminRedesignCss).not.toMatch(/@media\b/);
    });
});
