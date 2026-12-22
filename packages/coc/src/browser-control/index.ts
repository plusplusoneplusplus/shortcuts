// Page expressions are written as DOM functions, so this folder needs the DOM types the server otherwise omits.
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/// <reference lib="es2021.promise" />
/// <reference lib="es2022.error" />
/**
 * Page control shared by every CoC browser host: the desktop's native tabs and the
 * server's own headless Chromium. Nothing here imports Electron or the CoC server.
 */
export * from './browser-annotation-dom';
export * from './browser-annotation-snapshot';
export * from './browser-annotation-tab';
export * from './browser-control-clip';
export * from './browser-control-command-runner';
export * from './browser-control-cursor';
export * from './browser-control-dom';
export * from './browser-control-engine';
export * from './browser-control-page';
export * from './browser-control-paste';
export * from './browser-control-pins';
export * from './browser-control-queue';
export * from './browser-cdp-control';
export * from './browser-frame-registry';
