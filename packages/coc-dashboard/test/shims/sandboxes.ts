import { afterEach } from 'vitest';

// Sandbox thread listings are shared for a moment across callers; start each test fresh.
afterEach(async () => {
    // Tests that mock repoGroupService may leave this export out.
    try {
        const mod = await import('../../src/react/repos/repoGroupService') as { resetSandboxThreadReads?: () => void };
        mod.resetSandboxThreadReads?.();
    } catch { /* mocked without it */ }
});
