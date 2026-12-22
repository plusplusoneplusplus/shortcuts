import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Button } from '../../src/react/ui/Button';

describe('Button', () => {
    it('renders children for primary variant', () => {
        render(<Button variant="primary">Primary</Button>);
        expect(screen.getByText('Primary')).toBeDefined();
    });

    it('disabled prop sets disabled attribute', () => {
        render(<Button disabled>Disabled</Button>);
        expect(screen.getByText('Disabled').closest('button')!.disabled).toBe(true);
    });

    it('loading prop renders a Spinner', () => {
        render(<Button loading>Loading</Button>);
        expect(screen.getByLabelText('Loading')).toBeDefined();
    });

    it('loading prop disables the button', () => {
        render(<Button loading>Loading</Button>);
        expect(screen.getByText('Loading').closest('button')!.disabled).toBe(true);
    });

    it('onClick is called on click when not disabled', () => {
        const onClick = vi.fn();
        render(<Button onClick={onClick}>Click Me</Button>);
        fireEvent.click(screen.getByText('Click Me'));
        expect(onClick).toHaveBeenCalledOnce();
    });

    it('onClick is not called when disabled', () => {
        const onClick = vi.fn();
        render(<Button onClick={onClick} disabled>Click Me</Button>);
        fireEvent.click(screen.getByText('Click Me'));
        expect(onClick).not.toHaveBeenCalled();
    });

    it('onClick is not called when loading', () => {
        const onClick = vi.fn();
        render(<Button onClick={onClick} loading>Click Me</Button>);
        fireEvent.click(screen.getByText('Click Me'));
        expect(onClick).not.toHaveBeenCalled();
    });

    it('defaults to type="button"', () => {
        render(<Button>Default</Button>);
        expect(screen.getByText('Default').closest('button')!.type).toBe('button');
    });

    it('supports type="submit"', () => {
        render(<Button type="submit">Submit</Button>);
        expect(screen.getByText('Submit').closest('button')!.type).toBe('submit');
    });
});
