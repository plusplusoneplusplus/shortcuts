/**
 * What the host starts for a definition, from the native adapters with a fake
 * machine behind them.
 */

import {
    prepareLanguageServerRuntime,
    type LanguageServerDefinition,
    type LanguageServerRuntimeDeps,
} from '@plusplusoneplusplus/coc-native';

export function prepareDefinitionForRoot(
    definition: LanguageServerDefinition,
    rootPath: string,
    deps: LanguageServerRuntimeDeps = {},
): { definition: LanguageServerDefinition; runtimeLabel?: string; commandLabel?: string; notes?: string[]; recoveryCommand?: string } {
    const runtime = prepareLanguageServerRuntime(definition, rootPath, deps);
    if (!runtime) return { definition };
    const { command, args, initializationOptions, settings, runtimeLabel, commandLabel, notes, recoveryCommand } = runtime;
    return {
        definition: {
            ...definition,
            command,
            args,
            ...(initializationOptions === undefined ? {} : { initializationOptions }),
            ...(settings === undefined ? {} : { settings }),
        },
        runtimeLabel,
        commandLabel,
        notes,
        recoveryCommand,
    };
}
