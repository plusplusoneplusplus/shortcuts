// AgentCanvas — a pannable / zoomable spatial map of a chat's recursive sub-agent runs.
//
// Ported from the coc-chat design (agent-canvas.jsx), with pan/zoom delegated to the repo's shared useZoomPan hook
// and the prototype's clock scrubber dropped (the real app is live-streaming, not replayable).

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useZoomPan } from '../../../hooks/ui/useZoomPan';
import { buildLayout, edgePath, spineVars, COLW, NODEW, PAD, type PositionedNode } from './layout';
import type { AgentRunNode } from './types';
import { AcIcons, roleIcon } from './icons';
import { formatRunDuration } from './format';
import './agent-canvas.css';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

export interface AgentCanvasProps {
    /** The orchestrator root whose subtree is the agent run tree. */
    root: AgentRunNode;
    /** Open a run in the shared read-only sub-agent detail view. */
    onOpenAgentDetail?: (node: AgentRunNode) => void;
}

// Preset zoom levels offered by the % menu (within useZoomPan's 25%–220% range).
const ZOOM_PRESETS = [25, 50, 75, 100, 150, 200];


function anyRunning(node: AgentRunNode): boolean {
    if (node.status === 'running') {
        return true;
    }
    return (node.children || []).some(anyRunning);
}

/** Short status/elapsed label shown under a node's name. */
function nodeTimeText(node: AgentRunNode, now: number): string {
    if (node.isRoot) {
        if (node.status === 'running') {
            return tr('chat.agentLive');
        }
        return node.status === 'failed' ? tr('chat.agentFailed') : tr('chat.agentDone');
    }
    switch (node.status) {
        case 'running':
            return node.startedAt !== undefined ? formatRunDuration((now || node.startedAt) - node.startedAt) : tr('chat.agentRunning');
        case 'done':
            return node.startedAt !== undefined && node.completedAt !== undefined ? formatRunDuration(node.completedAt - node.startedAt) : tr('chat.agentDone');
        case 'failed':
            return tr('chat.agentFailed');
        case 'queued':
            return tr('chat.agentQueued');
        default:
            return '';
    }
}

function CanvasNode({ entry, onSelect, now }: {
    entry: PositionedNode;
    onSelect?: (node: AgentRunNode) => void;
    now: number;
}) {
    const { node, depth } = entry;
    const isRoot = !!node.isRoot;
    const status = node.status;
    const RoleIcon = isRoot ? AcIcons.Orchestr : roleIcon(node.role);
    const kids = node.children || [];
    const pct = status === 'queued' ? 0 : 100;
    const styleVars = spineVars(depth) as CSSProperties;

    return (
        <button
            type="button"
            className={'cnode' + (isRoot ? ' root' : '')}
            data-status={status}
            data-testid={`agent-canvas-node-${node.id}`}
            style={{ left: entry.x + PAD, top: entry.y + PAD, ...styleVars }}
            onClick={(e) => { e.stopPropagation(); onSelect?.(node); }}
        >
            <span className="cn-badge"><RoleIcon size={15} /></span>
            <span className="cn-body">
                <span className="cn-name">{node.name}</span>
                <span className="cn-sub">
                    <span className="cn-role">{isRoot ? tr('chat.orchestrator') : node.role}</span>
                    <span className="cn-dot">·</span>
                    <span className="cn-t">{nodeTimeText(node, now)}</span>
                </span>
            </span>
            {kids.length > 0 && (
                <span className="cn-spawn" title={tr('chat.countSpawned', { count: kids.length })}>
                    <AcIcons.Spawn size={11} />{kids.length}
                </span>
            )}
            <span className="cn-state" data-status={status} />
            <span className="cn-bar"><i style={{ width: `${pct}%` }} /></span>
        </button>
    );
}

export function AgentCanvas({ root, onOpenAgentDetail }: AgentCanvasProps) {
    const layout = useMemo(() => buildLayout(root), [root]);

    const { containerRef, state, zoomIn, zoomOut, fitToView, centerContent, zoomTo, zoomLabel } = useZoomPan({
        contentWidth: layout.worldW,
        contentHeight: layout.worldH,
        minZoom: 0.25,
        maxZoom: 2.2,
    });

    const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
    const zoomRef = useRef<HTMLSpanElement>(null);
    useDismiss(zoomMenuOpen, [zoomRef], () => setZoomMenuOpen(false));
    const currentPct = Math.round(state.scale * 100);

    // Default view: 100% zoom, content centered in the viewport. Re-centers on mount, tree growth, and container
    // resize — until the user takes over (wheel/drag/zoom or the Fit button).
    const interactedRef = useRef(false);

    useLayoutEffect(() => {
        if (!interactedRef.current) {
            centerContent(1);
        }
    }, [layout.worldW, layout.worldH, centerContent]);

    useEffect(() => {
        const el = containerRef.current;
        if (!el) {
            return;
        }
        const markInteracted = () => { interactedRef.current = true; };
        el.addEventListener('wheel', markInteracted, { passive: true });
        el.addEventListener('pointerdown', markInteracted);
        const ro = new ResizeObserver(() => {
            if (!interactedRef.current) {
                centerContent(1);
            }
        });
        ro.observe(el);
        return () => {
            el.removeEventListener('wheel', markInteracted);
            el.removeEventListener('pointerdown', markInteracted);
            ro.disconnect();
        };
    }, [containerRef, centerContent]);

    // Live clock so running nodes' elapsed time ticks; idle when nothing runs.
    const hasRunning = useMemo(() => anyRunning(root), [root]);
    const [now, setNow] = useState(0);
    useEffect(() => {
        if (!hasRunning) {
            return;
        }
        setNow(Date.now());
        const id = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, [hasRunning]);

    const worldTransform = `translate(${state.translateX}px, ${state.translateY}px) scale(${state.scale})`;

    return (
        <div
            className="agent-canvas"
            ref={containerRef}
            data-testid="agent-canvas"
            style={{ cursor: state.isDragging ? 'grabbing' : 'grab' }}
        >
            <div className="world" style={{ transform: worldTransform }}>
                {layout.groups.map((g, i) => (
                    typeof g.turn === 'number' && (
                        <div
                            key={`turn-divider-${i}`}
                            className={'turn-divider' + (g.hasLine ? '' : ' no-line')}
                            data-testid="agent-canvas-turn-divider"
                            data-turn={g.turn}
                            data-has-line={g.hasLine}
                            style={{
                                left: COLW + PAD,
                                top: g.y + PAD,
                                width: Math.max(NODEW, layout.worldW - COLW - PAD * 2),
                            }}
                        >
                            <span className="turn-divider-label"><Tr k="chat.turnTurn" vars={{ turn: g.turn }} tags={{ b: <strong /> }} /></span>
                            {g.hasLine && <span className="turn-divider-rule" />}
                        </div>
                    )
                ))}
                <svg className="canvas-edges" width={layout.worldW} height={layout.worldH}>
                    {layout.edges.map((e) => {
                        const a = layout.pos[e.from];
                        const b = layout.pos[e.to];
                        const childStatus = b.node.status;
                        const active = childStatus === 'running';
                        const queued = childStatus === 'queued';
                        const spine = spineVars(e.depth)['--spine'];
                        return (
                            <path
                                key={e.to}
                                d={edgePath(a, b)}
                                fill="none"
                                stroke={queued ? 'var(--border-strong)' : spine}
                                strokeWidth={2}
                                strokeOpacity={queued ? 0.5 : 0.85}
                                strokeDasharray={active ? '6 5' : queued ? '3 4' : undefined}
                                className={active ? 'edge-active' : undefined}
                            />
                        );
                    })}
                </svg>
                {layout.order.map((id) => (
                    <CanvasNode
                        key={id}
                        entry={layout.pos[id]}
                        now={now}
                        onSelect={onOpenAgentDetail}
                    />
                ))}
            </div>

            {root.children.length === 0 && (
                <div className="canvas-empty">
                    <span className="ce-title">{tr('chat.noSubAgentRuns')}</span>
                    <span>{tr('chat.agentsThisChatSpawnsWillAppear')}</span>
                </div>
            )}

            <div className="canvas-toolbar" data-no-drag>
                <button type="button" onClick={zoomOut} title={tr('chat.zoomOut')}><AcIcons.Collapse size={14} /></button>
                <span ref={zoomRef} className="cz-wrap">
                    <button
                        type="button"
                        className="cz"
                        aria-haspopup="menu"
                        aria-expanded={zoomMenuOpen}
                        onClick={() => setZoomMenuOpen((o) => !o)}
                        title={tr('chat.setZoomLevel')}
                        data-testid="agent-canvas-zoom-label"
                    >
                        {zoomLabel}
                    </button>
                    {zoomMenuOpen && (
                        <div className="canvas-zoom-menu" role="menu" data-testid="agent-canvas-zoom-menu">
                            {ZOOM_PRESETS.map((p) => (
                                <button
                                    key={p}
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={currentPct === p}
                                    className={currentPct === p ? 'on' : ''}
                                    onClick={() => { interactedRef.current = true; zoomTo(p / 100); setZoomMenuOpen(false); }}
                                >
                                    {p}%
                                </button>
                            ))}
                            <span className="czm-sep" />
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => { interactedRef.current = true; fitToView(); setZoomMenuOpen(false); }}
                            >
                                {tr('chat.fitToScreen')}
                            </button>
                        </div>
                    )}
                </span>
                <button type="button" onClick={zoomIn} title={tr('chat.zoomIn')}><AcIcons.Expand size={14} /></button>
                <span className="cz-sep" />
                <button
                    type="button"
                    onClick={() => { interactedRef.current = true; fitToView(); }}
                    title={tr('chat.fitToScreen')}
                >
                    <AcIcons.Replay size={14} />{tr('chat.fit')}
                </button>
            </div>

            <div className="canvas-legend" data-no-drag>
                <span className="cl-item"><span className="cl-dot" data-status="running" />{tr('chat.running')}</span>
                <span className="cl-item"><span className="cl-dot" data-status="done" />{tr('chat.done')}</span>
                <span className="cl-item"><span className="cl-dot" data-status="queued" />{tr('chat.queued')}</span>
                <span className="cl-hint">{tr('chat.dragToPanScrollToZoom')}</span>
            </div>
        </div>
    );
}
