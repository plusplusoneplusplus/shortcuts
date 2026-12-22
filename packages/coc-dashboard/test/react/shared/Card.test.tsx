import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Card } from '../../../src/react/ui/Card';

describe('Card', () => {
    it('renders children', () => {
        render(<Card><span>Content</span></Card>);
        expect(screen.getByText('Content')).toBeTruthy();
    });

    it('has button role when onClick is provided', () => {
        render(<Card onClick={() => {}}>Clickable</Card>);
        expect(screen.getByRole('button')).toBeTruthy();
    });

    it('calls onClick when clicked', () => {
        const onClick = vi.fn();
        render(<Card onClick={onClick}>Click</Card>);
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('calls onClick on Enter key when onClick provided', () => {
        const onClick = vi.fn();
        render(<Card onClick={onClick}>Press</Card>);
        fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});
