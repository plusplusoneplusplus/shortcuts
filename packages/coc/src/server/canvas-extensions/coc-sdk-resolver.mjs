import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const requireFromCoc = createRequire(import.meta.url);
// Node 24 sends CoC's own require.resolve back through this hook; let that inner call through.
let resolvingFromCoc = false;

// Resolve from CoC, even when the extension has its own SDK or lives outside node_modules.
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@coc/canvas-extension-tools') {
            return { url: new URL('./tool-script-adapter.mjs', import.meta.url).href, shortCircuit: true };
        }
        if (specifier === '@github/copilot-sdk' || specifier.startsWith('@github/copilot-sdk/')) {
            // require() (extension.cjs, or extension.js without "type": "module") ignores a
            // replaced parentURL, so resolve the CommonJS build from CoC directly.
            if (context.conditions?.includes('require') && !resolvingFromCoc) {
                resolvingFromCoc = true;
                try {
                    return { url: pathToFileURL(requireFromCoc.resolve(specifier)).href, shortCircuit: true };
                } finally {
                    resolvingFromCoc = false;
                }
            }
            if (resolvingFromCoc) return nextResolve(specifier, context);
            return nextResolve(specifier, { ...context, parentURL: import.meta.url });
        }
        return nextResolve(specifier, context);
    },
});

// CoC keeps the input open for as long as it runs: when it was killed, an extension's own
// web server would otherwise keep this process alive for good.
process.stdin.once('end', () => process.exit());
