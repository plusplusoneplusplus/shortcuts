/**
 * Dynamic ESM loader for the vendor SDKs that ship ESM only (Codex, Claude).
 *
 * TypeScript's CJS emit transforms `await import(...)` into `require(...)`,
 * so an indirect dynamic import preserves native module loading.
 */

// Preserve native import() — TypeScript CJS emit would rewrite a bare `import()` to `require()`.
// eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<any>;

/** Dynamically import an arbitrary ESM module without TypeScript rewriting it to require(). */
export async function dynamicImportModule<T = any>(specifier: string): Promise<T> {
    return dynamicImport(specifier) as Promise<T>;
}
