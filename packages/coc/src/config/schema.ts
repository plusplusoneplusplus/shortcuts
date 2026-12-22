/**
 * Zod schema for CLI configuration file.
 *
 * Every leaf is GENERATED from CONFIG_SPEC (config-spec.ts) — adding a setting
 * there extends this schema automatically. Only `kind: 'custom'` leaves need a
 * hand-written zod schema, in CUSTOM_FILE_SCHEMAS below.
 */

import { z } from 'zod';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { AdminSettingValueSpec } from '@plusplusoneplusplus/coc-shared/coc';
import { CONFIG_SPEC } from '@plusplusoneplusplus/coc-native';
import { flattenSpec, validateCustomSetting } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Hand-written sub-schemas (non-admin-editable structures)
// ============================================================================

const concreteAgentProviderEnum = z.enum(['copilot', 'codex', 'claude', 'freehand']);
const percentSchema = z.number().int().min(0).max(100);
const kustoGuidSchema = z.string().length(36).regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'Expected a tenant/subscription UUID',
);

const loggingLevelEnum = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);

const loggingStoreSchema = z.object({
    level: loggingLevelEnum.optional(),
    file: z.boolean().optional(),
}).passthrough();

const loggingConfigSchema = z.object({
    level: loggingLevelEnum.optional(),
    dir: z.string().optional(),
    pretty: z.union([z.literal('auto'), z.boolean()]).optional(),
    stores: z.record(z.string(), loggingStoreSchema.optional()).optional(),
}).passthrough();

const autoProviderRoutingRuleSchema = z.object({
    provider: concreteAgentProviderEnum,
    enabled: z.boolean().optional(),
    minimumRemainingPercent: percentSchema.optional(),
    weeklyGuard: z.object({
        enabled: z.boolean().optional(),
        minimumRemainingPercent: percentSchema.optional(),
    }).passthrough().optional(),
}).passthrough();

const autoProviderRoutingSchema = z.object({
    rules: z.array(autoProviderRoutingRuleSchema).optional(),
    fallbackProvider: concreteAgentProviderEnum.optional(),
}).passthrough();

/**
 * File schemas for spec leaves with `kind: 'custom'` validation.
 * Every custom leaf must have an entry here (enforced at module load).
 */
const chatStylePromptsSchema = z.object({
    human: z.string().nullish(),
    direct: z.string().nullish(),
    terse: z.string().nullish(),
    structured: z.string().nullish(),
}).passthrough();

const stringArraySchema = z.array(z.string());

const CUSTOM_FILE_SCHEMAS: Record<string, z.ZodTypeAny> = {
    'models.enabled': stringArraySchema,
    // Historically unvalidated structures; their shape is checked where read.
    'models.reasoningEfforts': z.unknown(),
    'models.providers': z.unknown(),
    logging: loggingConfigSchema,
    'kusto.azureCli.account': z.string().max(2048).regex(/^(?!-)[A-Za-z0-9._:/@-]*$/, 'Invalid Kusto Azure CLI account format')
        .refine(value => value === value.trim(), 'Kusto Azure CLI account must not contain surrounding whitespace'),
    'kusto.azureCli.tenant': z.union([z.literal(''), kustoGuidSchema]),
    'kusto.azureCli.subscription': z.union([z.literal(''), kustoGuidSchema]),
    'skills.defaultSkills': stringArraySchema,
    'skills.globalExtraFolders': stringArraySchema,
    'agentProviderRouting.auto': autoProviderRoutingSchema,
    'claude.baseUrl': z.string().refine(value => !validateCustomSetting('claude.baseUrl', value), 'Expected an https:// URL, or http:// for this computer'),
    'features.chatStylePrompts': chatStylePromptsSchema,
    'teamsIc3OwnCommands.workspaceId': z.string().max(256).regex(/^[a-zA-Z0-9_-]*$/, 'Expected a local workspace ID'),
    'teamsRouting.workspaceId': z.string().max(256).regex(/^[a-zA-Z0-9_-]*$/, 'Expected a local workspace ID'),
    'teamsReactionDelegation.workspaceId': z.string().max(256).regex(/^[a-zA-Z0-9_-]*$/, 'Expected a local workspace ID'),
    'teamsReactionDelegation.dispatcherSkill': z.string().max(256).regex(
        /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/, 'Expected a dispatcher skill name, not a file path',
    ),
};

// ============================================================================
// Schema generation from CONFIG_SPEC
// ============================================================================

type SchemaTree = { [key: string]: z.ZodTypeAny | SchemaTree };

function isZodType(value: z.ZodTypeAny | SchemaTree): value is z.ZodTypeAny {
    return value instanceof z.ZodType;
}

/**
 * Map a registry value spec to its (loose) file-schema leaf. Admin-only
 * constraints that would reject historically valid files (e.g. string length
 * limits) are intentionally not applied here.
 */
function zodLeafForSpec(key: string, spec: AdminSettingValueSpec): z.ZodTypeAny {
    switch (spec.kind) {
        case 'boolean':
            return z.boolean();
        case 'string':
            return z.string();
        case 'enum':
            return spec.nullable
                ? z.enum(spec.values as [string, ...string[]]).nullish()
                : z.enum(spec.values as [string, ...string[]]);
        case 'number': {
            let leaf = z.number();
            if (spec.integer) leaf = leaf.int();
            if (spec.gt === 0) leaf = leaf.positive();
            else if (spec.gt !== undefined) leaf = leaf.gt(spec.gt);
            if (spec.min !== undefined) leaf = leaf.min(spec.min);
            if (spec.max !== undefined) leaf = leaf.max(spec.max);
            return leaf;
        }
        case 'custom': {
            const custom = CUSTOM_FILE_SCHEMAS[key];
            if (!custom) {
                throw new Error(`No file schema registered for custom admin setting '${key}' — add it to CUSTOM_FILE_SCHEMAS in config/schema.ts`);
            }
            return custom;
        }
    }
}

/** Insert a leaf schema into a nested tree at a dot-notation key. */
function insertLeaf(tree: SchemaTree, key: string, leaf: z.ZodTypeAny): void {
    const segments = key.split('.');
    let current = tree;
    for (const segment of segments.slice(0, -1)) {
        const next = current[segment];
        if (next === undefined) {
            const created: SchemaTree = {};
            current[segment] = created;
            current = created;
        } else if (isZodType(next)) {
            throw new Error(`Schema tree conflict at '${key}': '${segment}' is already a leaf`);
        } else {
            current = next;
        }
    }
    current[segments[segments.length - 1]] = leaf;
}

function buildSpecSchemaTree(): SchemaTree {
    const tree: SchemaTree = {};
    for (const { key, leaf } of flattenSpec(CONFIG_SPEC)) {
        insertLeaf(tree, key, zodLeafForSpec(key, leaf.value));
    }
    return tree;
}

/** Optional config leaves; Teams task namespaces reject credential/permission fields. */
function treeToZodObject(tree: SchemaTree, namespace = ''): z.ZodTypeAny {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, value] of Object.entries(tree)) {
        shape[key] = (isZodType(value) ? value : treeToZodObject(value, namespace ? `${namespace}.${key}` : key)).optional();
    }
    const object = z.object(shape);
    return namespace === 'teamsIc3OwnCommands' || namespace === 'teamsReactionDelegation' || namespace === 'teamsRouting'
        ? object.strict() : object.passthrough();
}

/**
 * Spec-generated shape plus cross-field rules.
 */
export const CLIConfigSchema = (treeToZodObject(buildSpecSchemaTree()) as unknown as z.ZodType<CLIConfig>).superRefine((config, ctx) => {
    if (config.features?.teamsOutboundCompliance === true && !config.teamsOutboundCompliance?.prompt?.trim()) {
        ctx.addIssue({
            code: 'custom',
            path: ['teamsOutboundCompliance', 'prompt'],
            message: 'A nonblank decision prompt is required when outbound compliance check is enabled',
        });
    }
    if (config.features?.teamsReactionDelegation !== true) return;
    const requiredFields: ReadonlyArray<'dispatcherSkill'> = ['dispatcherSkill'];
    for (const field of requiredFields) {
        if (!config.teamsReactionDelegation?.[field]) {
            ctx.addIssue({
                code: 'custom',
                path: ['teamsReactionDelegation', field],
                message: `Required when Teams reaction delegation is enabled: ${field}`,
            });
        }
    }
});

export type CLIConfigFromSchema = CLIConfig;

/**
 * Validate a config object using the Zod schema.
 * @throws {Error} if config is invalid with detailed error messages
 */
export function validateConfigWithSchema(config: unknown): CLIConfigFromSchema {
    try {
        return CLIConfigSchema.parse(config);
    } catch (error) {
        if (error instanceof z.ZodError) {
            const messages = error.issues.map(e =>
                `  - ${(e.path as (string | number)[]).join('.')}: ${e.message}`
            ).join('\n');
            throw new Error(`Invalid config file:\n${messages}`);
        }
        throw error;
    }
}
