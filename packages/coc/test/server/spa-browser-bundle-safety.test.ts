/**
 * Regression coverage: ensure browser bundle does not include Node-only dynamic
 * requires caused by importing server-side AI barrels into React components.
 */

import { describe, it, expect } from 'vitest';

import { getClientBundle } from './spa-test-helpers';

describe('SPA browser bundle safety', () => {
    it('does not contain Node built-in dynamic requires', () => {
        const bundle = getClientBundle();
        const disallowedRequires = [
            '__require("path")',
            '__require("fs")',
            '__require("os")',
            '__require("child_process")',
            '__require("http")',
            '__require("https")',
            '__require("net")',
            '__require("tls")',
        ];

        for (const disallowed of disallowedRequires) {
            expect(bundle).not.toContain(disallowed);
        }
    });
});
