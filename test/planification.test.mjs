import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { activate } = require('../dist/backend.cjs');

test('Persistant Planification saves plans, injects instructions, and reads graph + mastery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-plan-test-'));
  const dataDirectory = path.join(root, 'plugins', 'learnharness-persistant-planification', 'data');
  const masteryDataDir = path.join(root, 'plugins', 'learnharness-persistant-mastery', 'data');
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.mkdirSync(masteryDataDir, { recursive: true });

  fs.writeFileSync(
    path.join(masteryDataDir, 'mastery-snapshot.json'),
    JSON.stringify({
      nodes: [{ id: 'n_1', level: 4, label: 'Strong', lastStudiedAt: 1700000000000 }],
      edges: [],
    })
  );

  const handlers = new Map();
  let registeredTools = [];
  let instructionCalls = [];
  const ac = new AbortController();

  const ctx = {
    dataDirectory,
    signal: ac.signal,
    events: { emit: () => {}, on: () => () => {} },
    handle: (name, fn) => {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    registerTools: (spec) => {
      assert.ok(Array.isArray(spec.agents) && spec.agents.length > 0);
      registeredTools = spec.create({ chatId: 'chat_1' });
      return () => { registeredTools = []; };
    },
    registerInstructions: (cfg) => {
      instructionCalls.push(cfg);
      return () => {};
    },
    learning: {
      graph: () => ({
        propositions: [
          { id: 'n_1', name: 'Derivatives', statement: 'Rate of change of a function' },
          { id: 'n_2', name: 'Integrals', statement: 'Area under a curve' },
        ],
        clusters: [{ label: 'Mathematics', members: ['n_1', 'n_2'] }],
        chains: [],
        sessions: {},
      }),
    },
  };

  const cleanup = activate(ctx);
  assert.equal(instructionCalls.length, 1);

  const saved = await handlers.get('plan-save')({
    topic: 'Mathematics',
    keywords: 'math, calculus',
    objective: 'Teach me everything about mathematics step by step.',
    steps: [{ title: 'Derivatives', status: 'in_progress' }, { title: 'Integrals', status: 'pending' }],
  });

  assert.equal(saved.topic, 'Mathematics');
  assert.equal(instructionCalls.length, 2);
  assert.match(instructionCalls[1].text, /Teach me everything about mathematics step by step/);

  const getCtxTool = registeredTools.find((t) => t.name === 'planification_get_context');
  const res = await getCtxTool.execute('call_1', { query: 'continue math' });
  assert.equal(res.details.matchingPlans.length, 1);
  assert.equal(res.details.masteryInstalled, true);
  assert.equal(res.details.graphConcepts.length, 2);
  assert.equal(res.details.graphConcepts[0].masteryLevel, 4);

  const updateStepTool = registeredTools.find((t) => t.name === 'planification_update_step');
  await updateStepTool.execute('call_2', {
    planId: saved.id,
    stepId: saved.steps[0].id,
    status: 'done',
  });

  const listed = await handlers.get('plan-list')();
  assert.equal(listed.plans[0].steps[0].status, 'done');

  cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});
