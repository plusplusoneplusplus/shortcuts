import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Card } from '../../src/react/ui/Card';

describe('Card', () => {
    it('renders children', () => {
        render(<Card>Card Content</Card>);
        expect(screen.getByText('Card Content')).toBeDefined();
    });

    it('with onClick: fires handler on click', () => {
        const onClick = vi.fn();
        render(<Card onClick={onClick}>Clickable</Card>);
        fireEvent.click(screen.getByText('Clickable'));
        expect(onClick).toHaveBeenCalledOnce();
    });
});
