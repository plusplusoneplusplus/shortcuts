export type EffectiveSkillLayer = 'project' | 'plugin' | 'global';

/** A skill candidate with its precedence layer and human-readable source. */
export interface EffectiveSkillCandidate {
    name: string;
    skillFilePath: string;
    layer: EffectiveSkillLayer;
    source: string;
}

export interface ShadowedSkillCandidate extends EffectiveSkillCandidate {
    shadowedBy: EffectiveSkillCandidate;
}

export interface EffectiveSkillsResolution {
    effective: EffectiveSkillCandidate[];
    shadowed: ShadowedSkillCandidate[];
}

const LAYER_PRIORITY: Record<EffectiveSkillLayer, number> = {
    project: 0,
    plugin: 1,
    global: 2,
};

/**
 * Keep the first skill of each name, applying project > plugin > global
 * precedence while preserving the caller's order within each layer.
 */
export function resolveEffectiveSkills(
    candidates: readonly EffectiveSkillCandidate[],
): EffectiveSkillsResolution {
    const ordered = candidates
        .map((candidate, index) => ({ candidate, index }))
        .sort((a, b) => LAYER_PRIORITY[a.candidate.layer] - LAYER_PRIORITY[b.candidate.layer] || a.index - b.index);
    const winners = new Map<string, EffectiveSkillCandidate>();
    const effective: EffectiveSkillCandidate[] = [];
    const shadowed: ShadowedSkillCandidate[] = [];

    for (const { candidate } of ordered) {
        const winner = winners.get(candidate.name);
        if (winner) {
            shadowed.push({ ...candidate, shadowedBy: winner });
        } else {
            winners.set(candidate.name, candidate);
            effective.push(candidate);
        }
    }

    return { effective, shadowed };
}
