import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as browserConfig from 'browser-helpers/config';
import * as browser from 'browser-helpers/browser-control';
import * as approvals from 'browser-helpers/browser-approval-site';
import * as annotations from 'browser-helpers/browser-annotation-payload';
import * as routing from 'browser-helpers/auto-provider-router';
import * as quota from 'browser-helpers/quota';
import * as usage from 'browser-helpers/usage-limit';
import * as scrub from 'browser-helpers/scrub-cron';
import * as events from 'browser-helpers/repo-events';
import * as repair from 'browser-helpers/ci-fix-prompt';
import * as images from 'browser-helpers/image-data-url';
import * as previews from 'browser-helpers/file-preview-formats';
import * as native from '../src/shared-helpers';
import * as config from '../src/shared-config';
import { resolveChatStylePrompt, validateChatStylePromptOverrides, normalizeChatStylePromptOverrides } from '../src/shared-reference';
import { renderConfigSpec, renderConfigTypes, renderHelperTypes } from '../scripts/shared-helper-types.mjs';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const pool = (remainingPercentage: number, type = 'weekly', unlimited = false): native.ProviderQuotaType => ({
    type, remainingPercentage, isUnlimitedEntitlement: unlimited, usedRequests: 0, entitlementRequests: 100,
    usageAllowedWithExhaustedQuota: false, overage: 0,
});

describe('Rust shared helper boundary', () => {
    it('uses reference style rules for validation and normalization at the config boundary', () => {
        const def = config.getAdminSettingDefinition('features.chatStylePrompts')!;
        for (const value of [
            undefined, null, false, [], {}, { default: 'invalid' },
            { human: undefined, direct: null }, { human: 1 }, { z: 'first', a: 'second' },
            { structured: 'x'.repeat(4000) }, { structured: 'x'.repeat(4001) },
            { direct: 'x'.repeat(3999) + '\ud800' }, { direct: 'x'.repeat(4000) + '\ud800' },
            { human: '\ufeff  Keep \ud800 exact \u00a0', direct: '😀'.repeat(2000), terse: ' \n ', other: 'ignored' },
        ]) {
            expect(config.validateAdminSettingValue(def, value)).toBe(validateChatStylePromptOverrides(value));
            const actual: config.CLIConfig = {};
            config.applyAdminSettingValue(actual, def, value);
            expect(actual.features?.chatStylePrompts).toEqual(normalizeChatStylePromptOverrides(value));
        }
    });

    it('shares applied config style overrides with the reference prompt capability', () => {
        const def = config.getAdminSettingDefinition('features.chatStylePrompts')!;
        const value = { direct: '  Keep this \ud800 exact.  ', human: null };
        expect(config.validateAdminSettingValue(def,value)).toBeUndefined();
        const actual: config.CLIConfig = {};
        config.applyAdminSettingValue(actual,def,value);
        expect(resolveChatStylePrompt('direct',actual.features?.chatStylePrompts)).toBe('Keep this \ud800 exact.');
        expect(resolveChatStylePrompt('human',actual.features?.chatStylePrompts)).toBe(resolveChatStylePrompt('human',{}));
    });

    it('preserves every config default, leaf and admin validation/apply contract', () => {
        expect(config.buildSpecDefaults(config.CONFIG_SPEC)).toEqual(browserConfig.buildSpecDefaults(browserConfig.CONFIG_SPEC));
        expect(config.flattenSpec(config.CONFIG_SPEC).map(({key}) => key)).toEqual(browserConfig.flattenSpec(browserConfig.CONFIG_SPEC).map(({key}) => key));
        expect(config.ADMIN_SETTING_KEYS).toEqual(browserConfig.ADMIN_SETTING_KEYS);
        const values = [undefined, null, false, true, '', 'x', 'x'.repeat(257), '😀'.repeat(2001), 0, 1, 33, 100, 101,
            -1, 1.5, NaN, Infinity, [], {}, new Date(0), { human: '  Custom\ud800  ', direct: null }, { default: 'Bad' },
            { human: { $utf16: [65] } }, { human: { '\0coc-wire': { kind: 'utf16', value: [65] } } },
            { z: 'First', a: 'Second' },
            'https://proxy.example', 'https://proxy.example:8443/claude', 'https://user:pw@proxy.example', 'https://proxy.example?a=1',
            'http://127.0.0.1:8080', 'http://localhost:8080/', 'http://[::1]:8080', 'http://localhost.example', 'http://192.168.1.2:8080',
            'https://proxy.example\n', 'ftp://proxy.example',
            { rules: [{ provider: 'copilot', weeklyGuard: { minimumRemainingPercent: 101 } }] }];
        for (const def of browserConfig.ADMIN_SETTING_DEFINITIONS) {
            const nativeDef = config.getAdminSettingDefinition(def.key)!;
            for (const value of [...values, def.default]) {
                expect(config.validateAdminSettingValue(nativeDef,value),`${def.key}: ${JSON.stringify(value)}`)
                    .toBe(browserConfig.validateAdminSettingValue(def,value));
                const actual = {}, expected = {};
                config.applyAdminSettingValue(actual,nativeDef,value);
                browserConfig.applyAdminSettingValue(expected,def,value);
                expect(actual,def.key).toEqual(expected);
                expect(config.readAdminSettingValue(nativeDef,actual),def.key).toEqual(browserConfig.readAdminSettingValue(def,expected));
            }
        }
        for (const value of [undefined, {}, { features: { chatStyleSelector: true, explorerDelete: false, chatStylePrompts: { human: 'Custom' } } }]) {
            expect(config.buildRuntimeFeatureFlags(value)).toEqual(browserConfig.buildRuntimeFeatureFlags(value));
        }
        const leaf = config.setting({ value: { kind: 'boolean' }, default: undefined });
        const tree = { nested: { absent: leaf, present: config.setting({ value: { kind: 'string' }, default: 'x' }) } };
        expect(config.buildSpecDefaults(tree)).toEqual({ nested: { absent: undefined, present: 'x' } });
        expect(config.flattenSpec(tree,'prefix').map(({key}) => key)).toEqual(['prefix.nested.absent','prefix.nested.present']);
    });

    it('preserves path mutations and original values', () => {
        const value = { object: true };
        for (const initial of [{}, { a: null }, { a: [] }, { a: { b: value } }]) {
            const actual = { ...initial }, expected = { ...initial };
            config.setConfigValueAtPath(actual,'a.b',value);
            browserConfig.setConfigValueAtPath(expected,'a.b',value);
            expect(actual).toEqual(expected);
            expect(config.getConfigValueAtPath(actual,'a.b')).toBe(value);
            config.deleteConfigValueAtPath(actual,'a.b');
            browserConfig.deleteConfigValueAtPath(expected,'a.b');
            expect(actual).toEqual(expected);
        }
    });

    it('matches browser action validation and its error order', () => {
        const inputs: unknown[] = [
            undefined, null, [], '', {}, { action:'tabs' }, { action:'invalid' },
            { action:'click',ref:'e1' }, { action:'click',text:'x' }, { action:'wait',ms:60000 },
            { action:'wait',ms:60001 }, { action:'wait',ms:NaN }, { action:'wait',ms:Infinity },
            { action:'wait',text:'x',frame:'f1' }, { action:'wait',text:'x',ms:1 },
            { action:'wait',ms:1,frame:'f1' }, { action:'read',frame:'a b' },
            { action:'read',ref:'e1',frame:'f1' }, { action:'scroll' },
            { action:'scroll',direction:'up' }, { action:'navigate',direction:'reload' },
            { action:'request_human',text:' ' }, { action:'request_human',text:'😀'.repeat(1001) },
            { action:'paste_html',ref:'e1',html:'x'.repeat(128000),text:'x' },
            { action:'type',ref:'e1',text:'\ud800',submit:true },
            { action:'read',offset:9007199254740992 }, { action:'read',offset:undefined },
        ];
        const outcome = (validate: (value: unknown) => void, value: unknown) => {
            try { validate(value); return null; } catch (error) { return (error as Error).message; }
        };
        for (const value of inputs) expect(outcome(native.assertBrowserCommand,value),JSON.stringify(value)).toBe(outcome(browser.assertBrowserCommand,value));
        const command = { action: 'tabs' };
        expect(native.parseBrowserCommand(command)).toBe(command);
    });

    it('matches private suffix, IP, loopback and manual trust policies', () => {
        for (const value of [
            'https://sub.example.co.uk/path','https://x.github.io','https://y.blogspot.com',
            'http://127.1','http://0x7f000001','http://[::1]','http://[::ffff:127.0.0.2]',
            'http://[2001:db8::1]','http://10.0.0.1:8080/','http://192.168.1.20/','https://example.com.','http://server','http://localhost','http://x.localhost',
            'data:text/html,hi','about:blank','not a URL','https://co.uk','https://github.io',
            'https://user:secret@example.com',' https://example.com ','https://*.example.com','https://example.com\\x',
        ]) {
            expect(native.browserApprovalSite(value),value).toBe(approvals.browserApprovalSite(value));
            expect(native.validateBrowserApprovalUrl(value),value).toEqual(approvals.validateBrowserApprovalUrl(value));
        }
    });

    it('keeps annotation JSON byte-identical with UTF-16 and UTF-8 bounds', () => {
        const selection: native.BrowserAnnotationPayloadSelection = {
            type:'selection',kind:'element',immediate:false,
            rect:{x:1,y:2,width:3,height:4},
            page:{url:'https://example.com',title:'😀'.repeat(251),viewport:{width:100,height:100,devicePixelRatio:2}},
            element:{selector:'x'.repeat(2049),shadowHosts:[null,'host'],tag:'div',id:'x'.repeat(499)+'😀',
                classes:['a','😀'.repeat(65)],text:' \ud800\ntext ',outerHTML:'  '+'😀'.repeat(600)+' '},
        };
        const comments = [{ number:1,comment:'User\n"\ud800',selection }];
        expect(native.serializeBrowserAnnotations(comments)).toBe(annotations.serializeBrowserAnnotations(comments));
        expect(native.serializeBrowserAnnotations([])).toBe('');
        expect(() => native.serializeBrowserAnnotations([...comments,...comments])).toThrow('Annotation pin numbers must be unique positive integers.');
    });

    it('matches quota selection, nonfinite numbers and reference identity', () => {
        for (const value of [undefined,-1,0,0.005,0.105,0.995,1,2,NaN,Infinity,-Infinity]) {
            expect(native.getQuotaPercent(value)).toBe(quota.getQuotaPercent(value));
            expect(native.getQuotaUsedPercent(value)).toBe(quota.getQuotaUsedPercent(value));
        }
        for (const types of [undefined,[],[pool(0.2),pool(0.1),pool(0,'unlimited',true)],
            [pool(NaN),pool(0.1)],[pool(0.101),pool(0.104)]]) {
            expect(native.getFiniteQuotaTypes(types)).toEqual(quota.getFiniteQuotaTypes(types));
            expect(native.getUnlimitedQuotaTypes(types)).toEqual(quota.getUnlimitedQuotaTypes(types));
            expect(native.getTightestFiniteQuotaType(types)).toBe(quota.getTightestFiniteQuotaType(types));
            const data: native.AgentProvidersQuotaResponse = { lastUpdated:null,providers:[
                {id:'copilot',quotaTypes:types??[]},{id:'codex',quotaTypes:[pool(0.4)]},
            ] };
            for (const enabled of [undefined,[],['codex'] as const]) {
                const actual = native.getMostConstrainedProviderQuota(data,enabled);
                const expected = quota.getMostConstrainedProviderQuota(data,enabled);
                expect(actual).toEqual(expected);
                if (actual && expected) expect(actual.provider).toBe(expected.provider);
            }
        }
    });

    it('matches ordered routing, exact thresholds, weekly guard and fallback evidence', () => {
        const base = config.buildSpecDefaults(config.CONFIG_SPEC) as config.ResolvedCLIConfig;
        for (const remaining of [0,0.3299,0.33,0.8,NaN,Infinity]) for (const enabled of [false,true]) {
            const options: native.ResolveAutoProviderOptions = {
                providerAvailability:{claude:{enabled,available:true},codex:{enabled:true,available:false,error:'Unavailable'}},
                quotaData:{lastUpdated:'now',providers:[{id:'claude',quotaTypes:[pool(remaining),pool(1,'chat',true)]}]},
                quotaStale:true,
            };
            expect(native.resolveAutoAgentProvider(base.agentProviderRouting.auto,options)).toEqual(routing.resolveAutoAgentProvider(base.agentProviderRouting.auto,options));
            expect(native.resolveDefaultAgentProvider(base,options)).toEqual(routing.resolveDefaultAgentProvider(base,options));
        }
        for (const options of [{providerAvailability:{}}, {providerAvailability:{copilot:{enabled:false,available:false}}}]) {
            expect(native.resolveAutoAgentProvider(base.agentProviderRouting.auto,options)).toEqual(routing.resolveAutoAgentProvider(base.agentProviderRouting.auto,options));
        }
    });

    it('matches usage reset precedence and retry metadata identity', () => {
        for (const error of [
            undefined,null,'',"You've hit your usage limit. Try again in 2 days 3 hours.",
            'rate_limited Retry-After: 30','limit reached|1790000000','limit reached|1790000000000',
            'resets at 2026-12-11T15:30:00Z','Try again at Oct 1st, 2026 9:00 AM',
            'Try again in 1.5 hours','weekly limit reached','too many requests','context window limit',
        ]) {
            expect(native.isUsageLimitError(error)).toBe(usage.isUsageLimitError(error));
            expect(native.parseUsageLimitResetAt(error,NOW)).toBe(usage.parseUsageLimitResetAt(error,NOW));
        }
        const retry = {wakeupId:'w',firesAt:'2026-12-11T14:00:00Z',resetsAt:'known',extra:'kept'};
        expect(native.readUsageLimitRetryState({usageLimitRetry:retry})).toBe(retry);
        for (const status of [undefined,'failed','running']) {
            expect(native.usageLimitWaitAt(status,retry)).toBe(usage.usageLimitWaitAt(status,retry));
        }
        const provider = {id:'copilot' as const,quotaTypes:[{...pool(0),resetDate:'2026-12-12T00:00:00Z'},{...pool(0),resetDate:'2026-12-13T00:00:00Z'}]};
        expect(native.getExhaustedQuotaResetAt(provider,NOW)).toBe(usage.getExhaustedQuotaResetAt(provider,NOW));
    });

    it('matches scrub schedule frequency', () => {
        for (const expression of ['0 9 * * *','0 */6 * * *','*/30 * * * *','*/0 * * * *','61 * * * *','0 9 31 2 *','0 9 * * 7','0 9 * *','0 9 1-999999999 * *']) {
            expect(native.validateScrubCron(expression,new Date(NOW)),expression).toBe(scrub.validateScrubCron(expression,new Date(NOW)));
        }
    });

    it('matches repo-event validation, bounded Unicode regex matching and event text', () => {
        const event: native.RepoEvent = {event:'pull_request',action:'opened',repo:'owner/repo',number:12,url:'https://example.com',
            occurredAt:'now',dedupeKey:'event',author:'Author',title:'Title \ud800',labels:['bug','rust'],draft:false};
        const triggers: unknown[] = [null,undefined,[],{},[{}],[{event:'pull_request',actions:['opened','opened']}],
            [{event:'issues',actions:['invalid']}],[{event:'pull_request',filters:[{field:'draft',op:'contains',value:'true'}]}],
            [{event:'pull_request',filters:[{field:'title',op:'matches',value:'['}]}]];
        for (const input of triggers) expect(native.parseRepoEventTriggers(input)).toEqual(events.parseRepoEventTriggers(input));
        for (const filter of [
            {field:'labels',op:'not_one_of',value:['other']},{field:'labels',op:'one_of',value:['bug']},
            {field:'title',op:'matches',value:'Title .*'},{field:'draft',op:'equals',value:'false'},
            {field:'title',op:'contains',value:'Title'},{field:'title',op:'starts_with',value:'Title'},
        ] as native.RepoEventFilter[]) {
            expect(native.matchesRepoEventFilter(event,filter)).toBe(events.matchesRepoEventFilter(event,filter));
            const trigger: native.RepoEventTrigger = {event:'pull_request',filters:[filter]};
            expect(native.matchesRepoEventTrigger(trigger,event)).toBe(events.matchesRepoEventTrigger(trigger,event));
            expect(native.describeRepoEventTrigger(trigger)).toBe(events.describeRepoEventTrigger(trigger));
        }
        for (const kind of ['pull_request','issues','release','workflow_run'] as const) {
            const value = {...event,event:kind};
            expect(native.repoEventItemKey(value)).toBe(events.repoEventItemKey(value));
            expect(native.summarizeRepoEvent(value)).toBe(events.summarizeRepoEvent(value));
        }
        const bounded = {...event,title:'x'.repeat(4095)+'😀'};
        const filter: native.RepoEventFilter = {field:'title',op:'matches',value:'x+\\uD83D'};
        expect(native.matchesRepoEventFilter(bounded,filter)).toBe(events.matchesRepoEventFilter(bounded,filter));
    });

    it('keeps repair prompts byte-identical including log fences and lone surrogates', () => {
        expect(native.buildPushThenStopRules()).toEqual(repair.buildPushThenStopRules());
        expect(native.buildFailureScopeRules()).toEqual(repair.buildFailureScopeRules());
        for (const branch of [undefined,'','  branch  ','branch\ud800']) {
            expect(native.buildBranchDeliveryContract(branch)).toEqual(repair.buildBranchDeliveryContract(branch));
            for (const excerpt of [undefined,'','  ','Line\n````\n\ud800 \r\n']) {
                expect(native.buildLogExcerptBlock(excerpt)).toEqual(repair.buildLogExcerptBlock(excerpt));
                const checks = [{name:'Build',detailsUrl:'https://example.com'},{name:'  '}];
                const others = {cancelledChecks:[{name:'Cancelled'}],pendingChecks:[{name:'Pending'}]};
                expect(native.buildCiFixPrompt(12,checks,branch,excerpt,others)).toBe(repair.buildCiFixPrompt(12,checks,branch,excerpt,others));
            }
        }
        const conflict = {prNumber:12,prKey:'github:owner/repo#12',headRef:'branch"\ud800',headSha:'head',baseSha:'base'};
        expect(native.buildConflictRepairPrompt(conflict)).toBe(repair.buildConflictRepairPrompt(conflict));
    });

    it('matches attachment recognition and workspace preview policy', () => {
        for (const value of ['data:image/png;base64,','data:image/png;base64,a','data:image/图片;base64,a',' DATA:IMAGE/SVG+XML;BASE64,a ',
            'data:image/png;base64,\ud800','image.png','path\\file.PDF','.pdf','folder/.hidden','file.tar.gz']) {
            expect(native.isImageDataUrl(value)).toBe(images.isImageDataUrl(value));
            expect(native.isDisplayImageDataUrl(value)).toBe(images.isDisplayImageDataUrl(value));
            expect(native.isUnsupportedWorkspacePreviewFile(value)).toBe(previews.isUnsupportedWorkspacePreviewFile(value));
        }
    });

    it('regenerates all browser and native contracts from Rust', () => {
        const data = JSON.parse(native.loadNativeSharedHelpers().sharedHelperData());
        const bindings = fs.readFileSync(path.join(__dirname,'../src/native-bindings.ts'),'utf8');
        expect(fs.readFileSync(path.join(__dirname,'../src/generated-helper-types.ts'),'utf8')).toBe(renderHelperTypes(data,bindings));
        expect(fs.readFileSync(path.join(__dirname,'../../coc-shared/src/coc/generated-helper-types.ts'),'utf8')).toBe(renderHelperTypes(data,bindings));
        expect(fs.readFileSync(path.join(__dirname,'../src/generated-config-spec.ts'),'utf8')).toBe(renderConfigSpec(data,true));
        expect(fs.readFileSync(path.join(__dirname,'../../coc-shared/src/coc/config/config-types.ts'),'utf8')).toBe(renderConfigTypes(data));
    });
});
