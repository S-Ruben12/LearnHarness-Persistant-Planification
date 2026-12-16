'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done']);
const STOP_WORDS = new Set(['and', 'the', 'for', 'with', 'into', 'from', 'that', 'this', 'about', 'les', 'des', 'une', 'pour', 'avec', 'dans']);

function safeReadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function makeId(prefix, label) {
  const slug = slugify(label) || prefix;
  return `${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function stepMatchesConcept(stepTitle, prop) {
  const stepLower = String(stepTitle || '').trim().toLowerCase();
  const nameLower = String(prop?.name || '').trim().toLowerCase();
  const stmtLower = String(prop?.statement || '').trim().toLowerCase();
  if (!stepLower) return false;
  if (nameLower && (nameLower === stepLower || nameLower.includes(stepLower) || stepLower.includes(nameLower))) {
    return true;
  }
  const stepTokens = tokenize(stepLower);
  if (stepTokens.length === 0) return false;
  const conceptTokens = new Set([...tokenize(nameLower), ...tokenize(stmtLower)]);
  if (conceptTokens.size === 0) return false;
  let hits = 0;
  for (const t of stepTokens) {
    if (conceptTokens.has(t)) hits += 1;
  }
  return hits === stepTokens.length || (stepTokens.length >= 2 && hits / stepTokens.length >= 0.6);
}

function normalizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps
    .map((step, idx) => {
      if (typeof step === 'string') {
        const title = step.trim();
        if (!title) return null;
        return { id: makeId('step', `${idx + 1}-${title}`), title, notes: '', status: 'pending' };
      }
      if (!step || typeof step !== 'object') return null;
      const title = String(step.title || '').trim();
      if (!title) return null;
      const status = VALID_STEP_STATUSES.has(step.status) ? step.status : 'pending';
      return {
        id: String(step.id || makeId('step', title)),
        title,
        notes: String(step.notes || '').trim(),
        status,
      };
    })
    .filter(Boolean);
}

function normalizePlan(input, existing) {
  const clusterLabel = String(input.clusterLabel ?? input.topic ?? existing?.clusterLabel ?? existing?.topic ?? '').trim();
  const objective = String(input.objective ?? existing?.objective ?? '').trim();
  if (!clusterLabel) throw new Error('Graph cluster is required.');
  if (!objective) throw new Error('Plan learning objective is required.');

  const nowIso = new Date().toISOString();
  return {
    id: String(existing?.id || input.id || makeId('plan', clusterLabel)),
    clusterLabel,
    topic: clusterLabel,
    objective,
    steps: input.steps !== undefined ? normalizeSteps(input.steps) : normalizeSteps(existing?.steps ?? []),
    active: input.active !== undefined ? Boolean(input.active) : (existing?.active ?? true),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
}

function findMasterySnapshot(dataDirectory) {
  try {
    const pluginsRoot = path.dirname(path.dirname(dataDirectory));
    if (!fs.existsSync(pluginsRoot)) return null;
    const entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(pluginsRoot, entry.name, 'data', 'mastery-snapshot.json');
      if (fs.existsSync(candidate)) {
        const parsed = safeReadJson(candidate, null);
        if (parsed && Array.isArray(parsed.nodes)) {
          return { pluginDir: entry.name, snapshot: parsed };
        }
      }
    }
  } catch {
    // Ignore filesystem errors when probing optional Mastery plugin
  }
  return null;
}

function toolResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function createPlanificationEngine(ctx) {
  const plansFile = path.join(ctx.dataDirectory, 'plans.json');
  let closed = false;
  let unregisterInstructions = null;
  const unregister = [];

  function readStore() {
    const raw = safeReadJson(plansFile, { schemaVersion: 1, plans: [] });
    const plans = Array.isArray(raw.plans)
      ? raw.plans.map((p) => ({
          ...p,
          clusterLabel: p.clusterLabel || p.topic || '',
          topic: p.clusterLabel || p.topic || '',
        }))
      : [];
    return { schemaVersion: 1, plans };
  }

  function writeStore(plans) {
    writeJsonAtomic(plansFile, { schemaVersion: 1, plans });
  }

  function getGraphSafe() {
    try {
      const g = ctx.learning.graph();
      return {
        propositions: Array.isArray(g?.propositions) ? g.propositions : [],
        clusters: Array.isArray(g?.clusters) ? g.clusters : [],
        chains: Array.isArray(g?.chains) ? g.chains : [],
        sessions: g?.sessions && typeof g.sessions === 'object' ? g.sessions : {},
      };
    } catch {
      return { propositions: [], clusters: [], chains: [], sessions: {} };
    }
  }

  function getMasteryMap() {
    const found = findMasterySnapshot(ctx.dataDirectory);
    if (!found) return { available: false, byId: new Map(), nodes: [] };
    const byId = new Map();
    for (const node of found.snapshot.nodes) {
      if (node && node.id) byId.set(node.id, node);
    }
    return { available: true, byId, nodes: found.snapshot.nodes };
  }

  function syncRoadmapStatuses(emitChanges = true) {
    if (closed || ctx.signal.aborted) return false;
    const { plans } = readStore();
    if (plans.length === 0) return false;

    const g = getGraphSafe();
    const mastery = getMasteryMap();
    const propById = new Map(g.propositions.map((p) => [p.id, p]));
    let changed = false;
    const nowIso = new Date().toISOString();

    const nextPlans = plans.map((plan) => {
      if (!Array.isArray(plan.steps) || plan.steps.length === 0) return plan;
      const cluster = g.clusters.find(
        (c) => c && c.label && c.label.toLowerCase() === plan.clusterLabel.toLowerCase()
      );
      const scopedProps = cluster && Array.isArray(cluster.members)
        ? cluster.members.map((id) => propById.get(id)).filter(Boolean)
        : [];
      if (scopedProps.length === 0) return plan;

      let planChanged = false;
      const nextSteps = plan.steps.map((step) => {
        const matched = scopedProps.filter((prop) => stepMatchesConcept(step.title, prop));
        if (matched.length === 0) return step;

        let maxLevel = null;
        let hasStudied = false;
        for (const prop of matched) {
          hasStudied = true; // Concept exists in this graph cluster (studied/captured in a session)
          const m = mastery.byId.get(prop.id);
          if (m && typeof m.level === 'number') {
            maxLevel = maxLevel === null ? m.level : Math.max(maxLevel, m.level);
          }
        }

        let targetStatus = step.status;
        if (maxLevel !== null && maxLevel >= 4) {
          targetStatus = 'done';
        } else if (step.status === 'pending' && ((maxLevel !== null && maxLevel >= 1 && maxLevel <= 3) || hasStudied)) {
          targetStatus = 'in_progress';
        }

        if (targetStatus !== step.status) {
          planChanged = true;
          changed = true;
          return { ...step, status: targetStatus };
        }
        return step;
      });

      return planChanged ? { ...plan, steps: nextSteps, updatedAt: nowIso } : plan;
    });

    if (changed) {
      writeStore(nextPlans);
      refreshInstructions();
      if (emitChanges) ctx.events.emit('plans-updated');
    }
    return changed;
  }

  function buildTopicSummaries() {
    const g = getGraphSafe();
    const mastery = getMasteryMap();
    const topics = [];
    for (const cluster of g.clusters) {
      if (!cluster || !cluster.label) continue;
      topics.push({
        label: cluster.label,
        nodeCount: Array.isArray(cluster.members) ? cluster.members.length : 0,
      });
    }
    return { topics, masteryAvailable: mastery.available, totalNodes: g.propositions.length };
  }

  function buildInstructionText() {
    const { plans } = readStore();
    const activePlans = plans.filter((p) => p.active);
    if (activePlans.length === 0) {
      return (
        'Persistant Planification plugin is active, but no graph-cluster learning plans are configured yet. ' +
        'If the user asks to set a persistent learning plan for a graph cluster, call planification_upsert_plan to save it.'
      );
    }

    const lines = [
      'PERSISTANT PLANIFICATION (Graph-Cluster Learning Plans):',
      'Every teaching session related to one of the graph clusters below MUST follow its persistent learning plan as the overarching instruction context:',
      '',
    ];

    for (const plan of activePlans) {
      const doneCount = plan.steps.filter((s) => s.status === 'done').length;
      const nextStep = plan.steps.find((s) => s.status === 'in_progress') || plan.steps.find((s) => s.status === 'pending');
      lines.push(`- Graph Cluster: "${plan.clusterLabel}"`);
      lines.push(`  Main Plan / Objective: ${plan.objective}`);
      if (plan.steps.length > 0) {
        lines.push(`  Roadmap Progress: ${doneCount}/${plan.steps.length} steps done${nextStep ? ` | Current/Next step: "${nextStep.title}" (${nextStep.status})` : ' | All steps completed'}`);
      }
    }

    lines.push('');
    lines.push(
      'Required behavior whenever a session relates to a linked graph cluster:',
      '1. Call `planification_get_context` with `clusterLabel` (or `query`) at the start of the session to inspect the full plan, the cluster\'s knowledge graph concepts, and mastery levels (if Mastery is installed).',
      '2. If Mastery plugin tools (`mastery_query_nodes`) are also available, use them as needed to check concept mastery.',
      '3. Propose the best next step grounded in the plan, the cluster\'s graph concepts, and mastery—for example asking whether the learner wants to: (a) continue or reinforce a partially mastered / in-progress concept, (b) go deeper into an existing notion, or (c) move on to a new notion in the plan.',
      '4. Roadmap steps automatically move to `in_progress` when studied/assessed (level 1-3) and `done` at Mastery >= 4; you can also call `planification_update_step` explicitly when needed.'
    );

    return lines.join('\n');
  }

  function refreshInstructions() {
    if (closed || ctx.signal.aborted) return;
    if (unregisterInstructions) {
      try {
        unregisterInstructions();
      } catch {
        // Ignore cleanup errors
      }
      unregisterInstructions = null;
    }
    unregisterInstructions = ctx.registerInstructions({
      agents: ['teacher', 'practice', 'prober'],
      text: buildInstructionText(),
    });
  }

  function getContextForQuery({ clusterLabel, topic, query }) {
    syncRoadmapStatuses(false);
    const { plans } = readStore();
    const g = getGraphSafe();
    const mastery = getMasteryMap();
    const targetLabel = String(clusterLabel || topic || '').trim().toLowerCase();
    const terms = String(`${targetLabel} ${query || ''}`)
      .toLowerCase()
      .split(/[\s,;:!?]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);

    const matchedPlans = plans.filter((p) => {
      if (!p.active) return false;
      const cl = p.clusterLabel.toLowerCase();
      if (targetLabel && (cl === targetLabel || cl.includes(targetLabel) || targetLabel.includes(cl))) return true;
      return terms.some((t) => cl.includes(t) || p.objective.toLowerCase().includes(t));
    });

    const clusterLabelsToInspect = new Set(matchedPlans.map((p) => p.clusterLabel.toLowerCase()));
    if (targetLabel) clusterLabelsToInspect.add(targetLabel);

    const matchedClusters = g.clusters.filter((c) => {
      if (!c || !c.label) return false;
      const cl = c.label.toLowerCase();
      if (clusterLabelsToInspect.has(cl)) return true;
      return terms.some((t) => cl.includes(t));
    });

    const propById = new Map(g.propositions.map((p) => [p.id, p]));
    const seenIds = new Set();
    const graphConcepts = [];
    for (const cluster of matchedClusters) {
      for (const id of cluster.members || []) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const prop = propById.get(id);
        if (!prop) continue;
        const m = mastery.byId.get(id);
        graphConcepts.push({
          id: prop.id,
          cluster: cluster.label,
          name: prop.name || '',
          statement: prop.statement || '',
          masteryLevel: m ? m.level : null,
          masteryLabel: m ? m.label || null : null,
          lastStudiedAt: m ? m.lastStudiedAt || null : null,
        });
      }
    }

    return {
      matchingPlans: matchedPlans,
      allActivePlansCount: plans.filter((p) => p.active).length,
      masteryInstalled: mastery.available,
      matchingClusters: matchedClusters.map((c) => ({
        label: c.label,
        memberCount: Array.isArray(c.members) ? c.members.length : 0,
      })),
      graphConcepts: graphConcepts.slice(0, 80),
      totalGraphConceptsMatched: graphConcepts.length,
    };
  }

  function savePlan(input) {
    const { plans } = readStore();
    const idx = input.id ? plans.findIndex((p) => p.id === input.id) : -1;
    const existing = idx >= 0 ? plans[idx] : null;
    const nextPlan = normalizePlan(input, existing);
    const nextPlans = [...plans];
    if (idx >= 0) nextPlans[idx] = nextPlan;
    else nextPlans.unshift(nextPlan);
    writeStore(nextPlans);
    syncRoadmapStatuses(false);
    refreshInstructions();
    ctx.events.emit('plans-updated');
    return readStore().plans.find((p) => p.id === nextPlan.id) || nextPlan;
  }

  function deletePlan(id) {
    const { plans } = readStore();
    const nextPlans = plans.filter((p) => p.id !== id);
    writeStore(nextPlans);
    refreshInstructions();
    ctx.events.emit('plans-updated');
    return { deleted: nextPlans.length !== plans.length };
  }

  function togglePlan(id) {
    const { plans } = readStore();
    const idx = plans.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('Plan not found.');
    const nextPlans = [...plans];
    nextPlans[idx] = { ...nextPlans[idx], active: !nextPlans[idx].active, updatedAt: new Date().toISOString() };
    writeStore(nextPlans);
    refreshInstructions();
    ctx.events.emit('plans-updated');
    return nextPlans[idx];
  }

  function updateStep({ planId, stepId, title, status, notes }) {
    const { plans } = readStore();
    const idx = plans.findIndex((p) => p.id === planId);
    if (idx < 0) throw new Error(`Plan "${planId}" not found.`);
    const plan = plans[idx];
    const nextStatus = VALID_STEP_STATUSES.has(status) ? status : 'pending';
    const nextSteps = [...plan.steps];
    const stepIdx = stepId ? nextSteps.findIndex((s) => s.id === stepId) : -1;
    if (stepIdx >= 0) {
      nextSteps[stepIdx] = {
        ...nextSteps[stepIdx],
        ...(title !== undefined ? { title: String(title).trim() } : {}),
        ...(notes !== undefined ? { notes: String(notes).trim() } : {}),
        ...(status !== undefined ? { status: nextStatus } : {}),
      };
    } else if (title && String(title).trim()) {
      nextSteps.push({
        id: makeId('step', title),
        title: String(title).trim(),
        notes: String(notes || '').trim(),
        status: nextStatus,
      });
    } else {
      throw new Error('Either an existing stepId or a new step title is required.');
    }
    const nextPlan = { ...plan, steps: nextSteps, updatedAt: new Date().toISOString() };
    const nextPlans = [...plans];
    nextPlans[idx] = nextPlan;
    writeStore(nextPlans);
    refreshInstructions();
    ctx.events.emit('plans-updated');
    return nextPlan;
  }

  // RPC handlers for UI
  unregister.push(ctx.handle('plan-list', () => {
    syncRoadmapStatuses(false);
    const { plans } = readStore();
    const summary = buildTopicSummaries();
    return {
      plans,
      topics: summary.topics,
      masteryAvailable: summary.masteryAvailable,
      totalGraphNodes: summary.totalNodes,
    };
  }));
  unregister.push(ctx.handle('plan-save', (input) => savePlan(input || {})));
  unregister.push(ctx.handle('plan-delete', (input) => deletePlan(input?.id)));
  unregister.push(ctx.handle('plan-toggle', (input) => togglePlan(input?.id)));
  unregister.push(ctx.handle('plan-update-step', (input) => updateStep(input || {})));

  // Tools for teacher / practice / prober agents
  unregister.push(ctx.registerTools({
    agents: ['teacher', 'practice', 'prober'],
    create() {
      return [
        {
          name: 'planification_list_plans',
          label: 'List persistent learning plans',
          description: 'List all graph-cluster learning plans and their current roadmap progress.',
          parameters: { type: 'object', additionalProperties: false, properties: {} },
          execute: async () => {
            syncRoadmapStatuses(false);
            return toolResult({ plans: readStore().plans });
          },
        },
        {
          name: 'planification_get_context',
          label: 'Get persistent plan & graph cluster context',
          description: 'Retrieve the persistent learning plan for a graph cluster, its knowledge graph concepts, and mastery levels (if Mastery is installed).',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              clusterLabel: { type: 'string', description: 'Graph cluster label, e.g. "Mathematics"' },
              topic: { type: 'string', description: 'Alias for clusterLabel' },
              query: { type: 'string', description: 'Learner prompt or concept keywords' },
            },
          },
          execute: async (_id, input) => toolResult(getContextForQuery(input || {})),
        },
        {
          name: 'planification_update_step',
          label: 'Update plan roadmap step',
          description: 'Update the status (pending, in_progress, done) of a roadmap step or add a new step to a persistent learning plan.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['planId'],
            properties: {
              planId: { type: 'string' },
              stepId: { type: 'string', description: 'Existing step ID to update' },
              title: { type: 'string', description: 'Step title (required when adding a new step)' },
              notes: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
          },
          execute: async (_id, input) => toolResult(updateStep(input || {})),
        },
        {
          name: 'planification_upsert_plan',
          label: 'Create or update persistent learning plan',
          description: 'Create or update a persistent graph-cluster learning plan when the learner asks to define or modify their overarching learning objective.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['clusterLabel', 'objective'],
            properties: {
              id: { type: 'string', description: 'Existing plan ID when updating' },
              clusterLabel: { type: 'string', description: 'Graph cluster label to link this plan to' },
              objective: { type: 'string' },
              steps: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    title: { type: 'string' },
                    notes: { type: 'string' },
                    status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
                  },
                },
              },
              active: { type: 'boolean' },
            },
          },
          execute: async (_id, input) => toolResult(savePlan(input || {})),
        },
      ];
    },
  }));

  unregister.push(ctx.events.on((event) => {
    if (!['turn-settled', 'record-changed', 'chats-changed', 'sources-changed', 'activity-changed'].includes(event.type)) return;
    syncRoadmapStatuses(true);
  }));

  syncRoadmapStatuses(false);
  refreshInstructions();

  return () => {
    if (closed) return;
    closed = true;
    if (unregisterInstructions) {
      try {
        unregisterInstructions();
      } catch {
        // Ignore cleanup errors
      }
    }
    unregister.reverse().forEach((fn) => {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    });
  };
}

exports.activate = function activate(ctx) {
  return createPlanificationEngine(ctx);
};
