import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export interface TeamsActionFailure {
    message: string;
    code: 'invalid-target' | 'unsupported';
}

interface ActionAddon {
    teamsValidateAction(actionJson: string, connectionId: string): TeamsActionFailure | null;
}

/** The first rule a Teams action breaks, or `null`. Run before credentials or writes. */
export function teamsValidateAction(action: unknown, connectionId: string): TeamsActionFailure | null {
    const native = loadNativeSdksAddon() as Partial<ActionAddon>;
    if (typeof native.teamsValidateAction !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams action validation.\n' +
                'The binary predates it — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native.teamsValidateAction(JSON.stringify(action) ?? 'null', typeof connectionId === 'string' ? connectionId : '');
}
