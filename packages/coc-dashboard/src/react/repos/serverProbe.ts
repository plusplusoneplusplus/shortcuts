/** One small request to a server's health route; true once it answers. */
export async function probeHealth(healthUrl: string): Promise<boolean> {
    try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000), cache: 'no-store' });
        return response.ok;
    } catch {
        return false;
    }
}
