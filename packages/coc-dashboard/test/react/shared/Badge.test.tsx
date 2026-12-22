import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Badge } from '../../../src/react/ui/Badge';

describe('Badge', () => {
    it('renders status text when no children', () => {
        render(<Badge status="running" />);
        expect(screen.getByText('running')).toBeTruthy();
    });

    it('renders children when provided', () => {
        render(<Badge status="completed">Done</Badge>);
        expect(screen.getByText('Done')).toBeTruthy();
    });
});
