/**
 * Agents view navigation for a chat: the sub-agent run tree built from its
 * turns, and which view is showing (thread, map, or one agent's detail).
 *
 * In the main inline chat the view is deep-linked through the legacy
 * `?view=agents` / `?agent=<id>` hash params (`hashViewSync`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClientConversationTurn } from '../../../types/dashboard';
import { buildAgentRunTreeFromTurns, buildSubAgentTurns, findAgentNode, pathToAgent, readAgentNavFromHash, applyAgentNavToHash } from '../agent-canvas';
import type { AgentNav, AgentRunNode } from '../agent-canvas';

export interface UseAgentNavigationOptions {
    turns: ClientConversationTurn[];
    /** Label for the root (orchestrator) node. */
    rootTitle: string | undefined;
    /** Conversation status; drives the root node's status. */
    status: string | undefined;
    taskId: string;
    /** Read and mirror the view in the location hash. */
    hashViewSync: boolean;
}

export function useAgentNavigation({ turns, rootTitle, status, taskId, hashViewSync }: UseAgentNavigationOptions) {
    const [nav, setNav] = useState<AgentNav>(() => (hashViewSync ? readAgentNavFromHash(window.location.hash) : { kind: 'thread' }));
    const agentRoot = useMemo<AgentRunNode>(() => buildAgentRunTreeFromTurns(turns, {
        id: 'root',
        title: rootTitle,
        status,
    }), [turns, rootTitle, status]);

    // Agent navigation only makes sense once this chat has spawned sub-agents.
    // With none, hide the header control and pin rendering to the thread, so a
    // stale `?view=agents` deep-link cannot strand the user on an empty map.
    const hasSubAgents = agentRoot.children.length > 0;
    const rawSelectedAgentId = nav.kind === 'agent' ? nav.id : null;
    const selectedAgentNode = useMemo(
        () => (rawSelectedAgentId ? findAgentNode(agentRoot, rawSelectedAgentId) : null),
        [agentRoot, rawSelectedAgentId],
    );
    const effectiveNav: AgentNav = !hasSubAgents || (nav.kind === 'agent' && !selectedAgentNode)
        ? { kind: 'thread' }
        : nav;
    const selectedAgentId = effectiveNav.kind === 'agent' ? effectiveNav.id : null;
    const showAgentDetail = effectiveNav.kind === 'agent' && selectedAgentNode != null;
    const subAgentTurns = useMemo(
        () => (showAgentDetail && selectedAgentId ? buildSubAgentTurns(turns, selectedAgentId) : null),
        [showAgentDetail, turns, selectedAgentId],
    );
    const subAgentPath = useMemo(
        () => (selectedAgentNode && selectedAgentId ? pathToAgent(agentRoot, selectedAgentId) : []),
        [agentRoot, selectedAgentNode, selectedAgentId],
    );

    const handleSelectAgent = useCallback((agentId: string | null) => {
        setNav(agentId ? { kind: 'agent', id: agentId } : { kind: 'thread' });
    }, []);

    const handleOpenMap = useCallback(() => {
        setNav({ kind: 'map' });
    }, []);

    const openAgentDetail = useCallback((node: AgentRunNode) => {
        handleSelectAgent(node.isRoot ? null : node.id);
    }, [handleSelectAgent]);

    // Reset agent navigation when switching chats, but honor a deep-linked nav
    // on first mount (the useState initializer already read it from the hash).
    const viewResetMountRef = useRef(true);
    useEffect(() => {
        if (viewResetMountRef.current) {
            viewResetMountRef.current = false;
            return;
        }
        setNav(hashViewSync ? readAgentNavFromHash(window.location.hash) : { kind: 'thread' });
    }, [taskId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Mirror the active agent navigation into the chat hash so it can be
    // shared/bookmarked. replaceState avoids history spam and doesn't refire
    // the router's hashchange handler.
    useEffect(() => {
        if (!hashViewSync || !window.location.hash) return;
        const next = applyAgentNavToHash(window.location.hash, nav);
        if (next !== window.location.hash) {
            window.history.replaceState(null, '', next);
        }
    }, [nav, hashViewSync]);

    // A stale `?agent=<id>` (or a sub-agent that vanished after a refresh)
    // resolves to no node — clear it so the user lands on the thread rather
    // than an empty detail pane.
    useEffect(() => {
        if (nav.kind === 'agent' && !selectedAgentNode) {
            setNav({ kind: 'thread' });
        }
    }, [nav, selectedAgentNode]);

    return {
        agentRoot, hasSubAgents, selectedAgentNode, effectiveNav, selectedAgentId,
        showAgentDetail, subAgentTurns, subAgentPath, handleSelectAgent, handleOpenMap, openAgentDetail,
    };
}
