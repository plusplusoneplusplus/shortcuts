/**
 * @plusplusoneplusplus/coc-core
 *
 * The bottom layer every CoC package may depend on: the logger, the base
 * error types and cancellation. Platform helpers (exec, WSL routing, path
 * security) are Node-only and live under `./platform`; the pure path string
 * helpers are browser-safe under `./platform/path-utils`.
 */

export {
    Logger,
    LogCategory,
    consoleLogger,
    nullLogger,
    setLogger,
    getLogger,
    resetLogger,
    formatTimestamp,
} from './logger';

export * from './errors';
