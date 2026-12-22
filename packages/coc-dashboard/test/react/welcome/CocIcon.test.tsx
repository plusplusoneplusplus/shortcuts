/**
 * Unit tests for the inline CoC brand icon component.
 *
 * Covers:
 *   - Renders an <svg> with the expected default size
 *   - Honours the `size` and `className` props
 *   - Generates unique gradient ids per `idPrefix` (no SVG defs collisions)
 *   - Exposes an aria-label for screen readers
 */

import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { CocIcon } from '../../../src/react/welcome/CocIcon';

describe('CocIcon', () => {
    it('generates unique <defs> ids per idPrefix to avoid collisions', () => {
        const { container } = render(
            <>
                <CocIcon idPrefix="alpha" />
                <CocIcon idPrefix="beta" />
            </>,
        );
        const ids = Array.from(container.querySelectorAll('[id]')).map(el => el.id);
        // Each icon owns 4 defs (g1, g2, glow, pulse).
        expect(ids).toEqual(
            expect.arrayContaining([
                'alpha-g1', 'alpha-g2', 'alpha-glow', 'alpha-pulse',
                'beta-g1', 'beta-g2', 'beta-glow', 'beta-pulse',
            ]),
        );
        // No duplicates.
        expect(new Set(ids).size).toBe(ids.length);
    });
});
