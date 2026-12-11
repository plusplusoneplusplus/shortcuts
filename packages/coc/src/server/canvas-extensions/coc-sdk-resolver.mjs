import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const requireFromCoc = createRequire(import.meta.url);

// Resolve from CoC, even when the extension has its own SDK or lives outside node_modules.
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@coc/canvas-extension-tools') {
            return { url: new URL('./tool-script-adapter.mjs', import.meta.url).href, shortCircuit: true };
        }
        if (specifier === '@github/copilot-sdk' || specifier.startsWith('@github/copilot-sdk/')) {
            // require() (extension.cjs, or extension.js without "type": "module") ignores a
            // replaced parentURL, so resolve the CommonJS build from CoC directly.
            if (context.conditions?.includes('require')) {
                return { url: pathToFileURL(requireFromCoc.resolve(specifier)).href, shortCircuit: true };
            }
            return nextResolve(specifier, { ...context, parentURL: import.meta.url });
        }
        return nextResolve(specifier, context);
    },
});
