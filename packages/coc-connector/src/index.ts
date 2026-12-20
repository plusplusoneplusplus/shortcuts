/**
 * @plusplusoneplusplus/coc-connector
 *
 * Consolidated messaging connectors. The root entry exports the core
 * connector contract and the shared command grammar; Teams lives behind a subpath
 *   - @plusplusoneplusplus/coc-connector/teams (WhatsApp is `WhatsAppBot` in coc-native)
 */

export * from './core';
export * from './shared/commands';
