/** The Models page: which provider it opens on, and what it says about one that isn't usable. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';

vi.mock('../../../src/react/features/models/ProviderModelsSection', () => ({
    ProviderModelsSection: ({ provider, available, unavailableMessage, allProviders, onProviderChange }: {
        provider: string; available: boolean; unavailableMessage?: string; allProviders: string[]; onProviderChange: (p: string) => void;
    }) => (
        <div data-testid="models" data-provider={provider} data-available={String(available)}>
            {unavailableMessage}
            {allProviders.map(p => <button key={p} data-testid={`tab-${p}`} onClick={() => onProviderChange(p)} />)}
        </div>
    ),
}));
vi.mock('../../../src/react/features/models/ProviderEffortTiersSection', () => ({
    ProviderEffortTiersSection: ({ provider }: { provider: string }) => <div data-testid="tiers" data-provider={provider} />,
}));

const { ModelsPage } = await import('../../../src/react/admin/ModelsPage');

const providers = {
    settings: { defaultProvider: 'claude', enabled: { claude: true, codex: true, freehand: false } },
    availability: { claude: { available: true }, codex: { available: false, error: 'Run codex login' } },
} as unknown as ComponentProps<typeof ModelsPage>['providers'];

describe('ModelsPage', () => {
    beforeEach(() => { window.location.hash = '#admin/models'; });

    it('opens on the default provider and shows its models and effort levels', () => {
        render(<ModelsPage providers={providers} />);
        expect(screen.getByTestId('models').dataset).toMatchObject({ provider: 'claude', available: 'true' });
        expect(screen.getByTestId('tiers').dataset.provider).toBe('claude');
    });

    it.each(['#admin/models?provider=codex', '#admin/models?section=effort-tiers&provider=codex'])('opens on the provider in %s', hash => {
        window.location.hash = hash;
        render(<ModelsPage providers={providers} />);
        expect(screen.getByTestId('tiers').dataset.provider).toBe('codex');
        expect(screen.getByTestId('models')).toHaveTextContent('Run codex login');
    });

    it('says to turn on a provider that is off', () => {
        render(<ModelsPage providers={providers} />);
        fireEvent.click(screen.getByTestId('tab-freehand'));
        expect(screen.getByTestId('models').dataset.available).toBe('false');
        expect(screen.getByTestId('models')).toHaveTextContent('Turn on Freehand in AI providers to see its models.');
    });
});
