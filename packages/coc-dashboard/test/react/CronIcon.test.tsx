/**
 * Tests for CronIcon a11y attributes.
 */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { CronIcon } from '../../src/react/features/chat/icons/CronIcon';

describe('CronIcon', () => {
    it('is aria-hidden by default and has no role', () => {
        const { container } = render(<CronIcon />);
        const svg = container.querySelector('svg');
        expect(svg?.getAttribute('aria-hidden')).toBe('true');
        expect(svg?.getAttribute('role')).toBeNull();
    });

    it('exposes role=img and a <title> when title prop is provided', () => {
        const { container } = render(<CronIcon title="Has active crons" />);
        const svg = container.querySelector('svg');
        expect(svg?.getAttribute('role')).toBe('img');
        expect(svg?.getAttribute('aria-hidden')).toBeNull();
        expect(container.querySelector('svg > title')?.textContent).toBe('Has active crons');
    });
});
