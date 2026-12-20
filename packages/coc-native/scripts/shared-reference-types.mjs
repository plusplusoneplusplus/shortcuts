import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
const TYPES=['DashboardChatReference','CanvasReferenceOwner','CanvasReference','RalphContext','ThreadResultReport','ThreadResultBatch'];
export function renderReferenceTypes(constants,bindings) {
    const source=ts.createSourceFile('native-bindings.ts',bindings,ts.ScriptTarget.Latest,true);
    return '/** Generated from Rust reference helpers. Do not edit. */\n\n'+
        Object.entries(constants)
        .map(([name,value])=>`export const ${name} = ${JSON.stringify(value,null,4)} as const;`).join('\n\n')+'\n\n'+
        TYPES.map(name=>{const declaration=source.statements.find(s=>ts.isInterfaceDeclaration(s)&&s.name.text===name);
            if(!declaration)throw new Error(`Rust bindings omitted reference type ${name}`);return declaration.getText(source);}).join('\n\n')+'\n\n'+
        "export type ChatStyle = typeof CHAT_STYLES[number];\nexport type EditableChatStyle = typeof EDITABLE_CHAT_STYLES[number];\nexport type ChatStylePromptOverrides = Partial<Record<EditableChatStyle,string>>;\n";
}
export function writeReferenceTypes(root,binary) {
    const addon=createRequire(import.meta.url)(path.join(root,binary));const content=renderReferenceTypes(JSON.parse(addon.referenceHelperConstants()),fs.readFileSync(path.join(root,'src/native-bindings.ts'),'utf8'));
    for(const target of [path.join(root,'src/generated-reference-types.ts'),path.resolve(root,'../coc-shared/src/coc/generated-reference-types.ts')])fs.writeFileSync(target,content);
}
