import type { ReactNode } from 'react';
import { CocIcon } from './CocIcon';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

/** A single tour step. `visual` is the right-pane illustration. */
export interface WelcomeTourStep {
    /** Stable identifier; used in keyboard navigation and tests. */
    id: string;
    /** Short label shown in the header step ladder ("Welcome", "Modes", …). */
    label: string;
    /** Eyebrow text above the headline ("Step 1 · Modes"). */
    eyebrow: string;
    /** Headline shown on the left pane. May contain a single <br/>. */
    headlineTop: string;
    headlineBottom?: string;
    /** Lead paragraph under the headline. */
    lede: string;
    /** Bullet list — each item is rich JSX. */
    bullets: ReactNode[];
    /** Footer note under the bullets. */
    footNote: ReactNode;
    visual: ReactNode;
}

const Check = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true">
        <polyline points="5,12 10,17 19,7" />
    </svg>
);

const checkBullet = (head: string, dim: string): ReactNode => (
    <>
        <span className="welcome-tour__bullet-icon">
            <Check />
        </span>
        <div>
            <b>{head}</b>
            <span className="welcome-tour__dim"> — {dim}</span>
        </div>
    </>
);

export const WELCOME_TOUR_STEPS: WelcomeTourStep[] = [
    {
        id: 'welcome',
        label: tr('tasks.welcome'),
        eyebrow: tr('tasks.welcome'),
        headlineTop: tr('tasks.aCodingCompanionThat'),
        headlineBottom: tr('tasks.runsYourQueueWhileYouSleep'),
        lede: tr('tasks.coCIsYourTeamOfBackground'),
        bullets: [
            checkBullet(tr('tasks.threeModes'), tr('tasks.askAutopilotRalph')),
            checkBullet(tr('tasks.aLiveQueue'), tr('tasks.tasksRunSequentiallyInParallelOr')),
            checkBullet(tr('tasks.manyRepositoriesAtOnce'), tr('tasks.switchContextWithoutLosingIt')),
            checkBullet(tr('tasks.runAnywhere'), tr('tasks.attachToARemoteDevMachine')),
        ],
        footNote: (
            <><Tr k="tasks.takesAbout60SecondsToStep" tags={{ kbd: <kbd className="welcome-tour__kbd" /> }} /></>
        ),
        visual: (
            <div className="welcome-tour__hero">
                <div className="welcome-tour__hero-logo">
                    <CocIcon size={72} idPrefix="welcome-tour-hero" aria-label={'CoC'} data-testid="welcome-tour-hero-icon" />
                </div>
                <div className="welcome-tour__hero-tag">
                    <span className="welcome-tour__hero-dot" aria-hidden="true" />
                    {tr('tasks.backgroundAgentsReady')}
                </div>
                <div className="welcome-tour__hero-meta">
                <span><Tr k="tasks.n3Modes" tags={{ b: <b /> }} /></span>
                    <span><Tr k="tasks.repos" tags={{ b: <b /> }} /></span>
                    <span><Tr k="tasks.n1Queue" tags={{ b: <b /> }} /></span>
                </div>
            </div>
        ),
    },
    {
        id: 'modes',
        label: tr('tasks.modes'),
        eyebrow: tr('tasks.step1Modes'),
        headlineTop: tr('tasks.pickHowMuchRope'),
        headlineBottom: tr('tasks.theAgentGets'),
        lede: tr('tasks.everyTaskRunsInAMode'),
        bullets: [
            <>
                <span className="welcome-tour__bullet-icon welcome-tour__bullet-icon--info">A</span>
                <div>
                    <b>{'Ask'}</b>
                    <span className="welcome-tour__dim">{' '}{tr('tasks.readOnlyQAReadsCode')}</span>
                </div>
            </>,
            <>
                <span className="welcome-tour__bullet-icon welcome-tour__bullet-icon--accent">⇡</span>
                <div>
                    <b>{'Autopilot'}</b>
                    <span className="welcome-tour__dim">{' '}{tr('tasks.writesFilesRunsTestsCommitsRuns')}</span>
                </div>
            </>,
            <>
                <span className="welcome-tour__bullet-icon welcome-tour__bullet-icon--warn">R</span>
                <div>
                    <b>{'Ralph'}</b>
                    <span className="welcome-tour__dim">{' '}{tr('tasks.iteratesFromAGoalSpecWith')}</span>
                </div>
            </>,
        ],
        footNote: (
            <>
                <Tr k="tasks.rReadOnlyParallelSafeW" tags={{ span: <span className="welcome-tour__legend welcome-tour__legend--info" />, span2: <span className="welcome-tour__legend welcome-tour__legend--accent" /> }} /></>
        ),
        visual: (
            <div className="welcome-tour__modes">
                <div className="welcome-tour__mode-card">
                    <span className="welcome-tour__mode-dot welcome-tour__mode-dot--info" aria-hidden="true" />
                    <div className="welcome-tour__mode-name">
                        {'Ask '}<span className="welcome-tour__mode-sub">{tr('tasks.readOnly')}</span>
                    </div>
                    <span className="welcome-tour__mode-tag welcome-tour__mode-tag--info">{tr('tasks.parallel')}</span>
                    <div className="welcome-tour__mode-body">{tr('tasks.whereIsSessionValidationDefined')}</div>
                </div>
                <div className="welcome-tour__mode-card">
                    <span className="welcome-tour__mode-dot welcome-tour__mode-dot--warn" aria-hidden="true" />
                    <div className="welcome-tour__mode-name">
                    {'Autopilot '}<span className="welcome-tour__mode-sub">{tr('tasks.readWrite')}</span>
                </div>
                    <span className="welcome-tour__mode-tag welcome-tour__mode-tag--warn">{tr('tasks.sequential')}</span>
                    <div className="welcome-tour__mode-body">{tr('tasks.migrateAuthMiddlewareLandTestsOpen')}</div>
                </div>
                <div className="welcome-tour__mode-card welcome-tour__mode-card--featured">
                    <span className="welcome-tour__mode-dot welcome-tour__mode-dot--accent" aria-hidden="true" />
                    <div className="welcome-tour__mode-name">
                        {'Ralph '}<span className="welcome-tour__mode-sub">{tr('tasks.iterative')}</span>
                    </div>
                    <span className="welcome-tour__mode-tag welcome-tour__mode-tag--accent">{tr('tasks.goalLoop')}</span>
                    <div className="welcome-tour__mode-body">{tr('tasks.turnThisGoalIntoCommitsAnd')}</div>
                </div>
            </div>
        ),
    },
    {
        id: 'queue',
        label: tr('tasks.queue'),
        eyebrow: tr('tasks.step2Queue'),
        headlineTop: tr('tasks.dropWorkInWalkAway'),
        headlineBottom: tr('tasks.comeBackToPRs'),
        lede: tr('tasks.theQueueIsTheCentreOf'),
        bullets: [
            checkBullet(tr('tasks.liveStatus'), tr('tasks.seeWhoIsEditingWhatRight')),
            checkBullet(tr('tasks.reorderPause'), tr('tasks.pickTheNextTaskBeforeThe')),
            checkBullet(tr('tasks.resumeAnywhere'), tr('tasks.queuePersistsAcrossMachinesAndRestarts')),
        ],
        footNote: (
            <>
                {tr('tasks.tipPauseAutopilotOrAllFrom')}
            </>
        ),
        visual: (
            <div className="welcome-tour__queue">
                <div className="welcome-tour__queue-now">
                    <div className="welcome-tour__queue-now-head">
                        <span className="welcome-tour__queue-pulse" aria-hidden="true" />
                        {tr('tasks.running0412')}
                    </div>
                    <div className="welcome-tour__queue-now-name">{tr('tasks.refactorAuthMiddlewareToOAuth2')}</div>
                    <div className="welcome-tour__queue-now-meta">
                        <span>{tr('tasks.autopilot')}</span>
                        <span>{tr('tasks.acmePlatform')}</span>
                        <span>· +318 / −201</span>
                    </div>
                </div>
                <div className="welcome-tour__queue-sep">{tr('tasks.queued3')}</div>
                <div className="welcome-tour__queue-pending">
                    <span className="welcome-tour__queue-num">2</span>
                    <span className="welcome-tour__queue-name">{tr('tasks.auditLoggingCoverage')}</span>
                    <span className="welcome-tour__queue-meta">{tr('tasks.ask4Repos')}</span>
                </div>
                <div className="welcome-tour__queue-pending">
                    <span className="welcome-tour__queue-num">3</span>
                    <span className="welcome-tour__queue-name">{tr('tasks.sketchCacheLayerForApiV2')}</span>
                    <span className="welcome-tour__queue-meta">{tr('tasks.ask')}</span>
                </div>
                <div className="welcome-tour__queue-pending">
                    <span className="welcome-tour__queue-num">4</span>
                    <span className="welcome-tour__queue-name">{tr('tasks.bumpDepsWeeklySweep')}</span>
                    <span className="welcome-tour__queue-meta">{tr('tasks.script2')}</span>
                </div>
            </div>
        ),
    },
    {
        id: 'multi-repo',
        label: tr('tasks.multiRepo'),
        eyebrow: tr('tasks.step3MultiRepo'),
        headlineTop: tr('tasks.oneWorkspace'),
        headlineBottom: tr('tasks.everyRepoYouWorkOn'),
        lede: tr('tasks.addReposOnceAndSwitchBetween'),
        bullets: [
            checkBullet(tr('tasks.crossRepoTasks'), tr('tasks.oneAskQueryFansOutAcross')),
            checkBullet(tr('tasks.perRepoRules'), tr('tasks.differentModesDifferentReviewersDifferentCi')),
            checkBullet(tr('tasks.projectViews'), tr('tasks.groupByServiceTeamOrRelease')),
        ],
        footNote: <>{tr('tasks.addReposAnyTimeFromThe')}</>,
        visual: (
            <div className="welcome-tour__repos">
                <div className="welcome-tour__repo welcome-tour__repo--current">
                    <div className="welcome-tour__repo-ico welcome-tour__repo-ico--a">A</div>
                    <div className="welcome-tour__repo-name"><Tr k="tasks.acmePlatform2" tags={{ span: <span className="welcome-tour__dim" /> }} /></div>
                    <span className="welcome-tour__repo-branch">{tr('tasks.main')}</span>
                </div>
                <div className="welcome-tour__repo">
                    <div className="welcome-tour__repo-ico welcome-tour__repo-ico--b">W</div>
                    <div className="welcome-tour__repo-name"><Tr k="tasks.acmeWeb" tags={{ span: <span className="welcome-tour__dim" /> }} /></div>
                    <span className="welcome-tour__repo-branch">{'feat/oauth'}</span>
                </div>
                <div className="welcome-tour__repo">
                    <div className="welcome-tour__repo-ico welcome-tour__repo-ico--c">I</div>
                    <div className="welcome-tour__repo-name"><Tr k="tasks.acmeInfra" tags={{ span: <span className="welcome-tour__dim" /> }} /></div>
                    <span className="welcome-tour__repo-branch">{tr('tasks.main')}</span>
                </div>
                <div className="welcome-tour__repo">
                    <div className="welcome-tour__repo-ico welcome-tour__repo-ico--d">M</div>
                    <div className="welcome-tour__repo-name"><Tr k="tasks.acmeMobile" tags={{ span: <span className="welcome-tour__dim" /> }} /></div>
                    <span className="welcome-tour__repo-branch">{'release/2.3'}</span>
                </div>
            </div>
        ),
    },
    {
        id: 'servers',
        label: tr('tasks.servers'),
        eyebrow: tr('tasks.step4Servers'),
        headlineTop: tr('tasks.localInterface'),
        headlineBottom: tr('tasks.remoteHorsepower'),
        lede: tr('tasks.attachARemoteDevServerOver'),
        bullets: [
            checkBullet(tr('tasks.devTunnels'), tr('tasks.mTLSScopedPerRepoNoInbound')),
            checkBullet(tr('tasks.bringYourOwnHost'), tr('tasks.sshTailscaleGitHubCodespacesOrOur')),
            checkBullet(tr('tasks.survivesDisconnect'), tr('tasks.tasksKeepRunningWhenYouClose')),
        ],
        footNote: <>{tr('tasks.addAServerInSettingsServers')}</>,
        visual: (
            <div className="welcome-tour__tunnel">
                <div className="welcome-tour__tunnel-row">
                    <div className="welcome-tour__tunnel-ico" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                            <rect x="3" y="4" width="18" height="12" rx="2" />
                            <path d="M8 20h8M12 16v4" />
                        </svg>
                    </div>
                    <div className="welcome-tour__tunnel-name"><Tr k="tasks.thisMacMacOSMSeries" tags={{ span: <span className="welcome-tour__tunnel-sub" /> }} />
                    </div>
                    <span className="welcome-tour__tunnel-pill">{tr('tasks.client')}</span>
                </div>
                <div className="welcome-tour__tunnel-pipe">
                    <div className="welcome-tour__tunnel-line" aria-hidden="true" />
                    <div className="welcome-tour__tunnel-label">{tr('tasks.mTLS443')}</div>
                    <div className="welcome-tour__tunnel-line" aria-hidden="true" />
                </div>
                <div className="welcome-tour__tunnel-row">
                    <div className="welcome-tour__tunnel-ico" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                            <rect x="3" y="3" width="18" height="7" rx="1.5" />
                            <rect x="3" y="14" width="18" height="7" rx="1.5" />
                            <circle cx="7" cy="6.5" r=".8" fill="currentColor" />
                            <circle cx="7" cy="17.5" r=".8" fill="currentColor" />
                        </svg>
                    </div>
                    <div className="welcome-tour__tunnel-name">
                        {'build-01.dev '}<span className="welcome-tour__tunnel-sub">{tr('tasks.usEast32VCPU')}</span>
                    </div>
                    <span className="welcome-tour__tunnel-pill">{tr('tasks.attached')}</span>
                </div>
                <div className="welcome-tour__tunnel-row welcome-tour__tunnel-row--warn">
                    <div className="welcome-tour__tunnel-ico" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                            <circle cx="12" cy="12" r="9" />
                            <path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18" />
                        </svg>
                    </div>
                    <div className="welcome-tour__tunnel-name">
                        {'gpu-eu-west '}<span className="welcome-tour__tunnel-sub">{tr('tasks.onDemand')}</span>
                    </div>
                    <span className="welcome-tour__tunnel-pill welcome-tour__tunnel-pill--warn">{tr('tasks.idleReady')}</span>
                </div>
            </div>
        ),
    },
];
