/** Opens the existing Admin overlay without unmounting the underlying composer. */
export function openConfiguration(hash: string): void {
    window.location.hash = hash;
}

/** The Models page, opened on one provider. */
export function modelsSettingsHash(provider: string): string {
    return `#admin/models?${new URLSearchParams({ provider })}`;
}

export function effortTierSettingsHash(provider?: string, baseUrl?: string): string {
    const params = new URLSearchParams({ section: 'effort-tiers' });
    if (provider && provider !== 'auto') params.set('provider', provider);
    if (baseUrl) params.set('owner', baseUrl);
    return `#admin/models?${params}`;
}

/** The provider a `#admin/models?provider=` link asks for. */
export function readModelsProvider(): string | undefined {
    const [route, query] = window.location.hash.split('?');
    return route === '#admin/models' ? new URLSearchParams(query).get('provider') || undefined : undefined;
}

export function readEffortTierSettingsTarget(): { baseUrl?: string; provider?: string } | null {
    const [route, query] = window.location.hash.split('?');
    const params = new URLSearchParams(query);
    if (route !== '#admin/models' || params.get('section') !== 'effort-tiers') return null;
    return { baseUrl: params.get('owner') || undefined, provider: params.get('provider') || undefined };
}
