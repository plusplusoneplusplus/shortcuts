import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export interface GraphHttpFailure {
    code: 'authentication' | 'rate-limited' | 'timeout' | 'unavailable' | 'rejected' | 'protocol';
    outcome: 'rejected' | 'unknown';
}

interface GraphAddon {
    graphActionSupported(actionJson: string, connectionId: string): boolean;
    graphHttpFailure(status: number): GraphHttpFailure;
    graphHtmlToText(html: string): string;
}

function addon(): GraphAddon {
    const native = loadNativeSdksAddon() as Partial<GraphAddon>;
    if (typeof native.graphActionSupported !== 'function' || typeof native.graphHtmlToText !== 'function'
        || typeof native.graphHttpFailure !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams Graph rules.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as GraphAddon;
}

/** Whether the Graph backend can run a (valid) Teams action. */
export const graphActionSupported = (action: unknown, connectionId: string): boolean =>
    addon().graphActionSupported(JSON.stringify(action) ?? 'null', typeof connectionId === 'string' ? connectionId : '');

/** Failure code and delivery outcome for a Graph HTTP status. */
export const graphHttpFailure = (status: number): GraphHttpFailure => addon().graphHttpFailure(status);

/** Channel message HTML as plain text: block ends become line breaks, other tags are dropped. */
export const graphHtmlToText = (html: string): string => addon().graphHtmlToText(html);
