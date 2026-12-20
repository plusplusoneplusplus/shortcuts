import { describe, expect, it } from 'vitest';
import * as native from '../src/shared-reference';
import * as chat from 'browser-reference/chat-reference';
import * as canvas from 'browser-reference/canvas-reference';
import * as remote from 'browser-reference/remote-proxy';
import * as ralph from 'browser-reference/ralph';
import * as styles from 'browser-reference/chat-style-prompts';
import * as results from 'browser-reference/thread-result-report';
import * as sentinel from 'browser-reference/sentinel-job-review-instructions';
import * as common from 'browser-reference/contracts/common';
import fs from 'node:fs';
import { createRequire } from 'node:module';

describe('required Rust reference and prompt policy', () => {
    it('has a required capability and generated contracts from canonical Rust data', () => {
        expect(native.nativeReferenceStatus().loaded).toBe(true);
        for(const source of [styles,results,sentinel])for(const [name,value] of Object.entries(source)) {
            if(typeof value!=='function')expect(native[name as keyof typeof native],name).toEqual(value);
        }
        for(const name of ['CHAT_STYLES','DEFAULT_CHAT_STYLE','CHAT_STYLE_LABELS'])expect(native[name as keyof typeof native]).toEqual(common[name]);
        const require=createRequire(import.meta.url);
        const {renderReferenceTypes}=require('../scripts/shared-reference-types.mjs');
        const output=renderReferenceTypes(JSON.parse(native.loadNativeReference().referenceHelperConstants()),fs.readFileSync(new URL('../src/native-bindings.ts',import.meta.url),'utf8'));
        expect(output).toBe(fs.readFileSync(new URL('../src/generated-reference-types.ts',import.meta.url),'utf8'));
        expect(output).toBe(fs.readFileSync(new URL('../../coc-shared/src/coc/generated-reference-types.ts',import.meta.url),'utf8'));
    });
    it('builds durable references without substituting transport endpoints for identities', () => {
        for(const path of ['/a b/notes.md','C:\\work\\file.txt','\\\\server\\share\\a.txt','/a/../b','relative','/a\u0000b','/a/'.repeat(700),'/😀','/\ud800']) {
            expect(native.isDashboardArtifactPath(path)).toBe(chat.isDashboardArtifactPath(path));
            const run=(fn:typeof chat.buildDashboardArtifactReference)=>{try{return fn('server/中文','workspace','chat?',path);}catch(error){return (error as Error).message;}};
            expect(run(native.buildDashboardArtifactReference)).toBe(run(chat.buildDashboardArtifactReference));
        }
        for(const server of ['server','a/'.repeat(256),'\ufeff','😀'.repeat(256)]) {
            const run=(fn:typeof chat.buildDashboardChatReference)=>{try{return fn(server,'workspace','chat');}catch(error){return (error as Error).message;}};
            expect(run(native.buildDashboardChatReference)).toBe(run(chat.buildDashboardChatReference));
        }
        const valid=chat.buildDashboardArtifactReference('server','workspace','chat','/a b/文.md');
        for(const href of [valid,'#chat-references/server/workspace/chat','#chat-references//workspace/chat','#chat-references/%GG/workspace/chat','#chat-references/%ED%A0%80/workspace/chat',valid+'?bad',valid.replace('a%20b','..'),'#chat-references/server/workspace/chat/artifacts/%2Fa%5C..%5Cb','#chat-references/\ud800/workspace/chat']) {
            expect(native.parseDashboardChatReference(href),href).toEqual(chat.parseDashboardChatReference(href));
        }
    });
    it('validates canvas markers, exact owner keys and strict one-hop relay paths', () => {
        for(const href of ['canvas://Abc-1','artifact://a?server=s&workspace=w&chat=c','ARTIFACT://a?chat=c&workspace=w&server=s','canvas://a?server=s&server=x&workspace=w&chat=c','canvas://a?server=s&workspace=w&chat=c&extra=x','canvas://a?server=s%ZZ&workspace=w&chat=c','canvas://a?','canvas://a\n','canvas://-a']) {
            expect(native.parseCanvasReference(href),href).toEqual(canvas.parseCanvasReference(href));
        }
        for(const ref of [{canvasId:'record',artifact:true,owner:{serverIdentity:'s',workspaceId:'w',processId:'c'}},{canvasId:'a',artifact:false}]) {
            expect(native.buildCanvasReference(ref)).toBe(canvas.buildCanvasReference(ref));
        }
        const extra:Record<string,unknown>={};extra.self=extra;
        const reference={canvasId:'a',artifact:false,extra};
        expect(native.buildCanvasReference(reference)).toBe(canvas.buildCanvasReference(reference));
        for(const endpoint of ['https://host:9000/','http://[::1]:8','https://user:pass@host','https://host?q','https://host#hash','ftp://host','https://host?','https://host#'])for(const path of ['/api/x','/ws','/rpc/coc.v1.ChatService/Call','/api/a/../b','/api/a/%2e%2e/b','/api/a%5Cb','/api/文','/api/a?x=%23','/remote/no/api/a','/api/\ud800','/api/a?x=\ud800']) {
            const href='/remote/'+encodeURIComponent(endpoint)+path;
            expect(native.parseRemoteProxyPath(href),href).toEqual(remote.parseRemoteProxyPath(href));
        }
        for(const origin of [undefined,'http://localhost:1','http://127.0.0.1','http://[::1]','https://viewer'])for(const base of ['https://owner///','https://viewer','https://viewer/remote/x']) {
            expect(native.dashboardRemoteBaseUrl(base,origin)).toEqual(remote.dashboardRemoteBaseUrl(base,origin));
        }
    });
    it('preserves live Ralph context object identity and grilling submissions', () => {
        const context={originalGoal:'goal',unknown:true};const array:unknown[]=[];
        for(const source of [null,undefined,{}, {payload:{context:{ralph:context}},metadata:{ralph:{originalGoal:'old'}}},{payload:{context:{ralph:array}}},{payload:{context:{ralph:false}},metadata:{ralph:context}}]) {
            expect(native.getRalphContext(source)).toBe(ralph.getRalphContext(source));
            expect(native.isRalphTask(source)).toBe(ralph.isRalphTask(source));
        }
        for(const skills of [undefined,[],['x','x','grill-me','y'],['\ud800','\ud800']]) {
            const input={prompt:'A goal\n\ud800',sessionId:'session\ud800',skills};
            expect(native.buildRalphGrillingSubmission(input)).toEqual(ralph.buildRalphGrillingSubmission(input));
        }
        const source={payload:{context:{ralph:context}},get metadata(){throw new Error('Fallback must not be read');}};
        expect(native.getRalphContext(source)).toBe(context);
    });
    it('preserves ordered override errors, JS trim and UTF-16 length caps', () => {
        for(const value of [null,undefined,[],false,0,'x',{}, {bad:'x',human:5},{human:5,bad:'x'},{human:undefined},{human:null},{human:'x'.repeat(4001)},{human:'😀'.repeat(2000)},{human:'😀'.repeat(2001)},{human:'\ufeffHi \ufeff',terse:'\u0085'}, {direct:' ',structured:'new'}]) {
            expect(native.validateChatStylePromptOverrides(value)).toEqual(styles.validateChatStylePromptOverrides(value));
            expect(native.normalizeChatStylePromptOverrides(value)).toEqual(styles.normalizeChatStylePromptOverrides(value));
            for(const style of ['default','human','direct','terse','structured','bad']) {
                expect(native.isChatStyle(style)).toBe(common.isChatStyle(style));
                expect(native.isEditableChatStyle(style)).toBe(styles.isEditableChatStyle(style));
                expect(native.resolveChatStylePrompt(style,value)).toBe(styles.resolveChatStylePrompt(style,value));
            }
            const cyclic: Record<string,unknown>={human:' \ud800\ufeff'};cyclic.direct=cyclic;
            for(const value of [cyclic,{'\ud800':null},{human:'\ud800'.repeat(4000)}]){
                expect(native.validateChatStylePromptOverrides(value)).toEqual(styles.validateChatStylePromptOverrides(value));
                expect(native.normalizeChatStylePromptOverrides(value)).toEqual(styles.normalizeChatStylePromptOverrides(value));
                expect(native.resolveChatStylePrompt('human',value)).toBe(styles.resolveChatStylePrompt('human',value));
            }
            expect(native.isChatStyle('\ud800')).toBe(false);
            expect(native.resolveChatStylePrompt('default',{get human(){throw new Error('Default has no override');}})).toBeUndefined();
        }
    });
    it('parses thread result JSON and search text without indexing instructions', () => {
        for(const content of [null,undefined,'text',results.THREAD_RESULT_PREFIX+'[]',results.THREAD_RESULT_PREFIX+'{bad}',results.THREAD_RESULT_PREFIX+'{"title":" a ","reason":"\\t","summary":"\\nbody\\n"}',results.THREAD_RESULT_INSTRUCTIONS+'\n'+results.THREAD_RESULT_PREFIX+'{"title":"a","summary":"b","results":[{},null,[],7]}']) {
            expect(native.parseThreadResultPayload(content)).toEqual(results.parseThreadResultPayload(content));
            expect(native.threadResultSearchText(content)).toBe(results.threadResultSearchText(content));
        }
        const original:Record<string,unknown>={title:'a',summary:'b',extra:undefined};original.self=original;
        for(const payload of [null,original,{results:[original,[],null,0,false,'x']}])expect(native.threadResultEntries(payload)).toEqual(results.threadResultEntries(payload));
        expect(native.threadResultEntries({results:[original]})[0]).toBe(original);
        for(const summary of ['\ud800','\udc00','😀']){
            const content=results.THREAD_RESULT_PREFIX+JSON.stringify({title:'\ud800',summary});
            expect(native.parseThreadResultPayload(content)).toEqual(results.parseThreadResultPayload(content));
            expect(native.threadResultSearchText(content)).toBe(results.threadResultSearchText(content));
        }
        for(const receipt of [null,undefined,'thread-report-'+'a'.repeat(64),'thread-report-'+'A'.repeat(64),'thread-report-'+'a'.repeat(63),'thread-report-'+'a'.repeat(64)+'\n'])expect(native.isThreadResultReceipt(receipt)).toBe(results.isThreadResultReceipt(receipt));
    });
    it('treats only closed and merged sandbox pull requests as settled',()=>{
        for(const state of [undefined,'open','closed','merged','unknown','MERGED','\ud800']){
            expect(native.isPullRequestSettled({state})).toBe(state==='merged'||state==='closed');
        }
    });
});
