import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Badge } from '../../src/react/ui/Badge';

describe('Badge', () => {
    it('renders status string as text when children omitted', () => {
        render(<Badge status="running" />);
        expect(screen.getByText('running')).toBeDefined();
    });

    it('renders children when provided', () => {
        render(<Badge status="running">Custom Text</Badge>);
        expect(screen.getByText('Custom Text')).toBeDefined();
    });

    it('running variant has animate-pulse class', () => {
        render(<Badge status="running" />);
        expect(screen.getByText('running').className).toContain('animate-pulse');
    });

    it('unknown status falls back to neutral gray classes', () => {
        render(<Badge status="unknown" />);
        const el = screen.getByText('unknown');
        expect(el.className).toContain('bg-gray-100');
    });
});
