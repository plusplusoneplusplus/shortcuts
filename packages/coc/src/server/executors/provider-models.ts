/**
 * The catalog entry of the model a chat turn runs on, for its reasoning
 * effort, its context window and whether it takes images.
 */
import type { ModelInfo } from '@plusplusoneplusplus/coc-native';
import { findClaudeCatalogModel, modelMetadataStore, type ISDKService } from '../../agents';
import type { ChatProvider } from '../tasks/task-types';

type ModelCatalog = Pick<ISDKService, 'listModels'>;

export class ProviderModels {
    /**
     * The shared `modelMetadataStore` is warmed from the default provider only,
     * so the others resolve from their own `listModels()` result, kept here to
     * avoid spawning a CLI on every turn.
     */
    private readonly lists = new Map<ChatProvider, ModelInfo[]>();

    /** `defaultService` fills the shared store when nothing has yet. */
    constructor(private readonly defaultService: ModelCatalog) {}

    /** The entry a turn's reasoning effort and context window go by. */
    async forTurn(provider: ChatProvider, service: ModelCatalog | undefined, modelId: string | undefined): Promise<ModelInfo | undefined> {
        if (provider !== 'copilot') {
            return service ? this.inCatalog(provider, service, modelId) : undefined;
        }
        if (!modelId) {return undefined;}
        const model = modelMetadataStore.getModel(modelId);
        if (model || modelMetadataStore.isInitialized()) {return model;}
        await modelMetadataStore.initialize(this.defaultService as unknown as { listModels(): Promise<ModelInfo[]> });
        return modelMetadataStore.getModel(modelId);
    }

    /** The entry in the provider's own list, never one of another provider with the same model id. */
    async inCatalog(provider: ChatProvider, service: ModelCatalog, modelId: string | undefined): Promise<ModelInfo | undefined> {
        let models = this.lists.get(provider);
        if (!models) {
            if (typeof service.listModels !== 'function') {return undefined;}
            try {
                models = await service.listModels() as unknown as ModelInfo[];
                this.lists.set(provider, models);
            } catch {
                // Leave the cache unset so a later turn can retry discovery.
                return undefined;
            }
        }
        // Claude catalogs use CLI alias ids ('default'/'opus'/'haiku') while
        // configs and effort tiers may carry family aliases ('sonnet') or
        // legacy dashed/dotted ids — bridge those shapes. Other providers
        // match by exact id only.
        if (provider === 'claude') {return findClaudeCatalogModel(models, modelId);}
        return modelId ? models.find(m => m.id === modelId) : undefined;
    }
}
