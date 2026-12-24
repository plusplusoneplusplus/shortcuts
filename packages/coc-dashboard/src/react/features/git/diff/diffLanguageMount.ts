/**
 * diffLanguageMount — hover, go-to-definition and friends on the modified side of an unstaged diff.
 *
 * Callers must only hand this the model `resolveDiffLanguageTarget` accepted; the adapter enforces that by comparing
 * the model URI before mounting.
 */

import { explorerApi } from '../../repo-detail/explorer/explorerApi';
import { getMonacoLanguage } from '@plusplusoneplusplus/monaco-kit';
import type { LanguageDocumentView } from '../../language-servers/documentStore';
import {
    registerLanguageProviders,
    supportsFeature,
    type MonacoLike,
    type ProviderModel,
} from '../../language-servers/languageProviders';
import { installDefinitionLinkCue, type DefinitionLinkCueEditor } from '../../language-servers/definitionLinkCue';
import { applyShadowLanguage, type ShadowMonaco } from '../../language-servers/shadowLanguage';
import { registerDefinitionPreviewSource, type DefinitionPreviewMonaco } from '../../language-servers/definitionPreview';
import {
    isExternalNavigationTarget,
    registerEditorNavigator,
    type LanguageNavigationTarget,
} from '../../language-servers/editorNavigation';
import type { DiffLanguageMountContext } from './monacoDiffController';
import type { DiffEditorSide } from './diffCoords';
import { installNoDefinitionFeedback, type DiffNoDefinition } from './diffDefinitionFeedback';
import { installPeekDefinitionClick } from './diffDefinitionPeekClick';
import { toLocationLinks } from '../../language-servers/languageFeatures';
import { toLspPosition } from '../../language-servers/monacoBridge';
import { tr } from '../../../../i18n';

/**
 * Where a definition in another file of this workspace should open; `side` names the diff side the jump started from.
 */
export type DiffDefinitionNavigate = (target: LanguageNavigationTarget, side?: DiffEditorSide) => boolean | void;

export interface MountDiffLanguageOptions extends DiffLanguageMountContext {
    workspaceId: string;
    view: LanguageDocumentView;
    /** Monaco language id the model was created with. */
    languageId: string;
    /** Opens a cross-file target; absent means cross-file jumps are declined. */
    onNavigate?: DiffDefinitionNavigate;
    /** A Ctrl/Cmd+Click on a word the language server does not define. */
    onNoDefinition?: DiffNoDefinition;
    /** Reads another file's text for Peek; defaults to the explorer blob API. */
    loadSource?: (path: string, signal: AbortSignal) => Promise<string>;
}

function definitionEnabled(view: LanguageDocumentView): boolean {
    return supportsFeature(view.getSnapshot().state, 'definition')
        || view.getServerInfos().some(info => supportsFeature(info.state, 'definition'));
}

/** Registers everything on `model`; the returned cleanup undoes it in reverse. */
export function mountDiffLanguageModel(options: MountDiffLanguageOptions): () => void {
    const { editor, monaco, model, view, workspaceId, languageId, onNavigate } = options;
    const loadSource = options.loadSource ?? (async (path: string, signal: AbortSignal) => {
        const response = await explorerApi.readBlob(workspaceId, path, { signal });
        if (response.encoding !== 'utf-8') throw new Error(tr('git.definitionSourceIsNotReadableText'));
        return response.content;
    });

    // The structural slices each module declares; the real namespace satisfies them all.
    const previewSource = registerDefinitionPreviewSource({
        monaco: monaco as unknown as DefinitionPreviewMonaco,
        workspaceId,
        load: loadSource,
        readExternalSource: (resourceId, signal) => view.readExternalSource(resourceId, { signal }),
        readExternalSemanticTokens: (resourceId, signal) =>
            view.readExternalSemanticTokens(resourceId, { signal }),
        languageForFileName: getMonacoLanguage,
    });
    const shadow = applyShadowLanguage(monaco as unknown as ShadowMonaco, model);
    const registration = registerLanguageProviders({
        monaco: monaco as unknown as MonacoLike,
        model: model as unknown as ProviderModel,
        view,
        languageId: shadow?.languageId ?? languageId,
        resolveUri: async (uri, signal, target) => (
            await previewSource.prepare(uri, signal, target, target.waitForContent)
                ? (monaco as unknown as MonacoLike).Uri.parse(uri)
                : null
        ),
    });
    const linkCue = installDefinitionLinkCue({
        editor: editor as unknown as DefinitionLinkCueEditor,
        model,
        view,
        isEnabled: () => definitionEnabled(view),
    });
    const feedback = installNoDefinitionFeedback({
        editor,
        model,
        onNoDefinition: options.onNoDefinition,
        resolve: async (position, signal) => toLocationLinks(await view.sendRequest(
            'textDocument/definition',
            view.documentParams({ position: toLspPosition(position) }),
            { signal },
        )).length > 0,
    });
    const peekClick = installPeekDefinitionClick({ editor, model });
    // A diff has no tab strip for external sources; those jumps, and any into
    // another workspace, are declined so Monaco falls through.
    const navigation = registerEditorNavigator(model, (target) => {
        if (isExternalNavigationTarget(target) || target.workspaceId !== workspaceId || !onNavigate) return false;
        return onNavigate(target) !== false;
    });

    return () => {
        navigation.dispose();
        feedback.dispose();
        peekClick.dispose();
        linkCue.dispose();
        registration.dispose();
        previewSource.dispose();
        shadow?.revert();
    };
}
