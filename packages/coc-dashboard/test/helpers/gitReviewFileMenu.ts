import { fireEvent, screen, within } from '@testing-library/react';

/** Opens the Git review toolbar's file dropdown (if closed) and returns its panel. */
export function openGitReviewFileMenu(): HTMLElement {
    const trigger = screen.getByTestId('git-review-file-menu-trigger');
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
    return screen.getByTestId('git-review-file-menu');
}

/** A control (Overview / Read diff, Previous / Next file, Mark viewed / Viewed) inside the file dropdown. */
export function gitReviewFileControl(name: string): HTMLElement {
    return within(openGitReviewFileMenu()).getByRole('button', { name });
}
