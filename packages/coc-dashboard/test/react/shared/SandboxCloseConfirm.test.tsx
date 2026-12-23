import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { SandboxCloseCheckSchema } from '@plusplusoneplusplus/coc-api';
import { SandboxCloseConfirmDialog, closeCheckNeedsConfirm } from '../../../src/react/features/projects-shell/SandboxCloseConfirm';

describe('SandboxCloseConfirmDialog', () => {
    it('says plainly that Git cannot read a checkout, instead of calling it uncommitted changes', () => {
        const check = create(SandboxCloseCheckSchema, { repos: [{ name: 'app', uncommitted: true, unreadable: true }] });
        expect(closeCheckNeedsConfirm(check)).toBe(true);
        render(<SandboxCloseConfirmDialog check={check} onConfirm={vi.fn()} onCancel={vi.fn()} />);
        const unreadable = screen.getByTestId('sandbox-close-unreadable');
        expect(unreadable).toHaveTextContent("Git can't read these checkouts");
        expect(unreadable).toHaveTextContent('app');
        expect(screen.queryByTestId('sandbox-close-unsaved')).toBeNull();
    });
});
