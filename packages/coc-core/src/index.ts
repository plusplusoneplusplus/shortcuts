/**
 * @plusplusoneplusplus/coc-core
 *
 * The bottom layer every CoC package may depend on: the logger, the base
 * error types and cancellation. Execution transport lives under `./platform`;
 * coc-native owns path and workspace helpers, and coc-shared/path-utils
 * provides browser path helpers.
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
