/**
 * @vitest-environment jsdom
 *
 * Tests for the shared provider brand visuals (`providerVisuals.tsx`) used by
 * the AI Provider admin page and the Dreams provider-activity section.
 *
 * The provider label and icon registries stay in sync with supported providers.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import {
    PROVIDER_LABELS,
    PROVIDER_ICONS,
    ProviderAvatar,
} from '../../../../src/react/shared/providerVisuals';

afterEach(() => cleanup());

const ALL_PROVIDERS = ['copilot', 'codex', 'claude', 'freehand'] as const;

describe('providerVisuals registry', () => {
    it('exposes a label, icon, and avatar for every provider', () => {
        for (const provider of ALL_PROVIDERS) {
            expect(PROVIDER_LABELS[provider]).toBeTruthy();
            expect(typeof PROVIDER_ICONS[provider]).toBe('function');
        }
    });

});

describe('ProviderAvatar', () => {
    it('applies the provider-specific avatar class for each provider', () => {
        for (const provider of ALL_PROVIDERS) {
            const { container } = render(<ProviderAvatar provider={provider} />);
            const avatar = container.querySelector('span.aip-avatar');
            expect(avatar).toBeTruthy();
            expect(avatar!.classList.contains(`aip-avatar-${provider}`)).toBe(true);
            // Each avatar renders exactly one inline SVG icon.
            expect(container.querySelectorAll('svg').length).toBe(1);
            cleanup();
        }
    });

});
