import { ScalarType, type DescField, type DescMessage } from '@bufbuild/protobuf';
import { expect, it } from 'vitest';
import { ProjectConfigSchema } from '../src';

type JsonSchema = Record<string, unknown>;

/** A message as JSON Schema, as ProtoJSON writes it. Nested messages go to `defs`. */
function messageSchema(message: DescMessage, defs: Record<string, JsonSchema>): JsonSchema {
    const oneofs = message.oneofs.map(oneof => ({ oneOf: oneof.fields.map(field => ({ required: [field.jsonName] })) }));
    return {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(message.fields.map(field => [field.jsonName, fieldSchema(field, defs)])),
        ...(oneofs.length ? { allOf: oneofs } : {}),
    };
}

function scalarSchema(type: ScalarType): JsonSchema {
    switch (type) {
        case ScalarType.BOOL: return { type: 'boolean' };
        case ScalarType.STRING: return { type: 'string' };
        case ScalarType.INT32: return { type: 'integer' };
        default: throw new Error(`add ${ScalarType[type]} to the schema`);
    }
}

function fieldSchema(field: DescField, defs: Record<string, JsonSchema>): JsonSchema {
    const value = (): JsonSchema => {
        if (field.message) {
            const { name } = field.message;
            if (!(name in defs)) {
                defs[name] = {};
                defs[name] = messageSchema(field.message, defs);
            }
            return { $ref: `#/$defs/${name}` };
        }
        if (field.scalar) return scalarSchema(field.scalar);
        throw new Error(`add ${field.fieldKind} fields to the schema (${field.name})`);
    };
    if (field.fieldKind === 'map') return { type: 'object', additionalProperties: value() };
    return field.fieldKind === 'list' ? { type: 'array', items: value() } : value();
}

it('schema/project-config.v1.json is ProjectConfig', async () => {
    const $defs: Record<string, JsonSchema> = {};
    const config = messageSchema(ProjectConfigSchema, $defs);
    Object.assign(config.properties as object, { version: { const: 1 } });
    const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: 'CoC project settings',
        ...config,
        required: ['version', 'name'],
        $defs,
    };
    await expect(`${JSON.stringify(schema, null, 2)}\n`).toMatchFileSnapshot('../schema/project-config.v1.json');
});
