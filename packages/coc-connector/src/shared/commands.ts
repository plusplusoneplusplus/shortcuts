/**
 * Command grammar shared by the Teams and WhatsApp connectors.
 *
 * The parser, the spec table and the help layout live in Rust
 * (`@plusplusoneplusplus/coc-native`'s connector capability); this module
 * keeps the connector package's names for them. One spec table drives both
 * the parser and the help text, so they cannot drift.
 */

import * as native from '@plusplusoneplusplus/coc-native';

export type MessagingChatMode = native.MessagingChatMode;
export type MessagingPlatform = native.MessagingPlatform;
export type MessagingCommand = native.MessagingCommand;
export type MessagingControlCommand = native.MessagingControlCommand;
export type MessagingHelpCommandSpec = native.MessagingHelpCommandSpec;
export type MessagingCommandSpec = native.MessagingCommandSpec;
export type MessagingModeSpec = native.MessagingModeSpec;
export type MessagingHelpFormat = native.MessagingHelpFormat;

export function parseMessagingCommand(
    text: string, platform?: MessagingPlatform, options?: { fixedTeamsChannel?: boolean },
): MessagingCommand {
    return native.parseMessagingCommand(text, platform, options);
}

export function isMessagingControlCommand(command: MessagingCommand): command is MessagingControlCommand {
    return native.isMessagingControlCommand(command);
}

/** Reusable grouped layout for consumers with their own command grammar. */
export function formatMessagingHelpCommands(
    specs: readonly MessagingHelpCommandSpec[], format: MessagingHelpFormat = {},
): string {
    return native.formatMessagingHelpCommands(specs, format);
}

/** Grouped help; Teams supplies Markdown styling, WhatsApp native bold headings. */
export function formatMessagingHelp(format: MessagingHelpFormat = {}): string {
    return native.formatMessagingHelp(format);
}

/** Every control command's help entry, in parse and help order. */
export const MESSAGING_COMMAND_SPECS: readonly MessagingCommandSpec[] = native.messagingCommandSpecs();

/** Mode names drive both parsing and help. */
export const MESSAGING_MODE_SPECS: readonly MessagingModeSpec[] = native.messagingModeSpecs();

/** Plain-text fallback for consumers without platform styling. */
export const MESSAGING_HELP_TEXT = formatMessagingHelp();
