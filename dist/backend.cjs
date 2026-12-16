'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done']);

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

function normalizeKeywords(raw, topic) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set();
  const out = [];
  for (const item of [...list, topic]) {
    const clean = String(item || '').trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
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
  const topic = String(input.topic ?? existing?.topic ?? '').trim();
  const objective = String(input.objective ?? existing?.objective ?? '').trim();
  if (!topic) throw new Error('Plan topic is required.');
  if (!objective) throw new Error('Plan learning objective is required.');

  const nowIso = new Date().toISOString();
  return {
    id: String(existing?.id || input.id || makeId('plan', topic)),
    topic,
    keywords: normalizeKeywords(input.keywords ?? existing?.keywords ?? [], topic),
    objective,
    steps: input.steps !== undefined ? normalizeSteps(input.steps) : normalizeSteps(existing?.steps ?? []),
    active: input.active !== undefined ? Boolean(input.active) : (existing?.active ?? true),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
}

function findMasterySnapshot(dataDirectory) {
  // Check sibling plugin directories under .../data/plugins/<pluginId>/data/mastery-snapshot.json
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

function matchScore(text, terms) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return 0;
  let score = 0;
  for (const term of terms) {
    if (!term) continue;
    if (lower === term) score += 10;
    else if (lower.includes(term)) score += 4;
  }
  return score;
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
    const plans = Array.isArray(raw.plans) ? raw.plans : [];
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

  function buildTopicSummaries() {
    const g = getGraphSafe();
    const mastery = getMasteryMap();
    const propById = new Map(g.propositions.map((p) => [p.id, p]));
    const topics = [];

    for (const cluster of g.clusters) {
      if (!cluster || !cluster.label) continue;
      const members = Array.isArray(cluster.members) ? cluster.members : [];
      let masteredCount = 0;
      let assessedCount = 0;
      for (const id of members) {
        const m = mastery.byId.get(id);
        if (m && m.level !== null && m.level !== undefined) {
          assessedCount += 1;
          if (m.level >= 4) masteredCount += 1;
        }
      }
      topics.push({
        label: cluster.label,
        nodeCount: members.length,
        assessedCount,
        masteredCount,
        sampleConcepts: members
          .slice(0, 5)
          .map((id) => propById.get(id)?.name || propById.get(id)?.statement)
          .filter(Boolean),
      });
    }
    return { topics, masteryAvailable: mastery.available, totalNodes: g.propositions.length };
  }

  function buildInstructionText() {
    const { plans } = readStore();
    const activePlans = plans.filter((p) => p.active);
    if (activePlans.length === 0) {
      return (
        'Persistant Planification plugin is active, but no learning plans are configured yet. ' +
        'If the user asks to set a persistent learning goal or plan for a topic, call planification_upsert_plan to save it.'
      );
    }

    const lines = [
      'PERSISTANT PLANIFICATION (Active Topic Learning Plans):',
      'Whenever the learner starts or continues a topic (for example: "continue math", "let\'s keep going", or asking about a subject below), treat the matching plan as the overarching instruction context for the entire session:',
      '',
    ];

    for (const plan of activePlans) {
      const doneCount = plan.steps.filter((s) => s.status === 'done').length;
      const nextStep = plan.steps.find((s) => s.status === 'in_progress') || plan.steps.find((s) => s.status === 'pending');
      lines.push(`- Topic: "${plan.topic}" (keywords: ${plan.keywords.join(', ')})`);
      lines.push(`  Main Plan / Objective: ${plan.objective}`);
      if (plan.steps.length > 0) {
        lines.push(`  Roadmap Progress: ${doneCount}/${plan.steps.length} steps done${nextStep ? ` | Current/Next step: "${nextStep.title}" (${nextStep.status})` : ' | All steps completed'}`);
      }
    }

    lines.push('');
    lines.push(
      'Required behavior when a session matches (or may match) one of these plans:',
      '1. Call `planification_get_context` with the topic or user query at the start of the session to inspect the full plan, existing knowledge graph concepts, and mastery levels (if Mastery is installed).',
      '2. If the Mastery plugin tools (`mastery_query_nodes`) are also available, you may inspect specific concept mastery levels as needed.',
      '3. Propose the best next step grounded in the plan, the graph, and mastery—for example asking whether the learner wants to: (a) continue or reinforce a partially mastered / in-progress concept, (b) go deeper into an existing notion, or (c) move on to a new notion in the plan.',
      '4. When a roadmap step is started or completed during the session, call `planification_update_step` so progress persists across all future sessions.'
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

  function getContextForQuery({ topic, query }) {
    const { plans } = readStore();
    const g = getGraphSafe();
    const mastery = getMasteryMap();
    const terms = String(`${topic || ''} ${query || ''}`)
      .toLowerCase()
      .split(/[\s,;:!?]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);

    const scoredPlans = plans
      .map((p) => {
        const hay = `${p.topic} ${p.keywords.join(' ')} ${p.objective}`;
        return { plan: p, score: terms.length ? matchScore(hay, terms) : (p.active ? 1 : 0) };
      })
      .filter((x) => x.score > 0 || (!terms.length && x.plan.active))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.plan);

    const matchedClusters = g.clusters
      .map((c) => ({ cluster: c, score: terms.length ? matchScore(c.label, terms) : 1 }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const clusterMemberIds = new Set();
    for (const { cluster } of matchedClusters) {
      for (const id of cluster.members || []) clusterMemberIds.add(id);
    }

    const matchedNodes = [];
    for (const prop of g.propositions) {
      const inCluster = clusterMemberIds.has(prop.id);
      const textScore = terms.length ? matchScore(`${prop.name || ''} ${prop.statement || ''}`, terms) : 0;
      if (inCluster || textScore > 0) {
        const m = mastery.byId.get(prop.id);
        matchedNodes.push({
          id: prop.id,
          name: prop.name || '',
          statement: prop.statement || '',
          inMatchedCluster: inCluster,
          masteryLevel: m ? m.level : null,
          masteryLabel: m ? m.label || null : null,
          lastStudiedAt: m ? m.lastStudiedAt || null : null,
        });
      }
    }

    return {
      matchingPlans: scoredPlans,
      allActivePlansCount: plans.filter((p) => p.active).length,
      masteryInstalled: mastery.available,
      matchingClusters: matchedClusters.map((x) => ({
        label: x.cluster.label,
        memberCount: Array.isArray(x.cluster.members) ? x.cluster.members.length : 0,
      })),
      graphConcepts: matchedNodes.slice(0, 60),
      totalGraphConceptsMatched: matchedNodes.length,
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
    refreshInstructions();
    ctx.events.emit('plans-updated');
    return nextPlan;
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
      description: 'List all saved topic learning plans and their current roadmap progress.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      execute: async () => toolResult({ plans: readStore().plans }),
    },
    {
      name: 'planification_get_context',
      label: 'Get persistent plan & graph context',
      description: 'Retrieve matching persistent learning plan(s), related knowledge graph concepts, and mastery levels (if Mastery is installed) for a topic or query.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          topic: { type: 'string', description: 'Topic or graph cluster name, e.g. "Mathematics"' },
          query: { type: 'string', description: 'Keywords from the learner prompt, e.g. "continue math"' },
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
      description: 'Create or update a persistent topic learning plan when the learner asks to define or modify their overarching learning objective.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['topic', 'objective'],
        properties: {
          id: { type: 'string', description: 'Existing plan ID when updating' },
          topic: { type: 'string' },
          objective: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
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
