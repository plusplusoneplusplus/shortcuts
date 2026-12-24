import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AppearanceCard, type AppearanceCardProps } from '../../src/react/admin/configSettingsCards';
import { getPromptAutocompleteStatus } from '../../src/react/api/settings';

const { client } = vi.hoisted(() => ({ client: { options: { baseUrl: 'https://owner.test' } } }));
vi.mock('../../src/react/admin/adminTarget', () => ({ useAdminServer: () => ({ client }) }));
vi.mock('../../src/react/api/settings', () => ({ getPromptAutocompleteStatus: vi.fn() }));

function props(): AppearanceCardProps {
    return {
        theme: 'dark', setTheme: vi.fn(), languageSetting: 'auto', setLanguageSetting: vi.fn(),
        promptAutocompleteEnabled: true, setPromptAutocompleteEnabled: vi.fn(),
        promptAutocompleteAiEnabled: true, setPromptAutocompleteAiEnabled: vi.fn(),
        toolCompactness: 1, setToolCompactness: vi.fn(), dirty: false, saving: false,
        onSave: vi.fn(), onCancel: vi.fn(), sources: {}, isDefaultValue: () => true,
    };
}

describe('typing suggestion settings', () => {
    it.each([
        'Model "retired-model" is not available.',
        'Model "retired-model" answered, but not with a usable suggestion.',
    ])('shows a model failure at the setting, without raising an alert: %s', async error => {
        vi.mocked(getPromptAutocompleteStatus).mockResolvedValue({
            model: 'retired-model', error,
        });
        const view = render(<AppearanceCard {...props()} />);
        expect((await screen.findByTestId('prompt-autocomplete-error')).textContent).toBe(error);
        expect(getPromptAutocompleteStatus).toHaveBeenCalledWith(client);
        expect(screen.queryByRole('alert')).toBeNull();
        view.rerender(<AppearanceCard {...props()} promptAutocompleteEnabled={false} />);
        await waitFor(() => expect(screen.queryByTestId('prompt-autocomplete-error')).toBeNull());
    });

    it('shows the chosen model and leaves the toggle usable', async () => {
        vi.mocked(getPromptAutocompleteStatus).mockResolvedValue({ model: 'current-small-model' });
        const input = props();
        render(<AppearanceCard {...input} />);
        expect((await screen.findByTestId('prompt-autocomplete-model')).textContent).toContain('current-small-model');
        fireEvent.click(screen.getByTestId('pref-prompt-autocomplete-ai-enabled'));
        expect(input.setPromptAutocompleteAiEnabled).toHaveBeenCalledWith(false);
    });
});
