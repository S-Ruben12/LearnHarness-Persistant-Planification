import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { activate } = require('../dist/backend.cjs');

test('Persistant Planification links to graph cluster and auto-updates roadmap steps from mastery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-plan-test-'));
  const dataDirectory = path.join(root, 'plugins', 'learnharness-persistant-planification', 'data');
  const masteryDataDir = path.join(root, 'plugins', 'learnharness-persistant-mastery', 'data');
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.mkdirSync(masteryDataDir, { recursive: true });

  const snapshotPath = path.join(masteryDataDir, 'mastery-snapshot.json');
  fs.writeFileSync(
    snapshotPath,
    JSON.stringify({
      nodes: [
        { id: 'n_1', level: 2, label: 'Developing', lastStudiedAt: 1700000000000 },
      ],
      edges: [],
    })
  );

  const handlers = new Map();
  let registeredTools = [];
  let instructionCalls = [];
  let eventListener = null;
  const ac = new AbortController();

  const ctx = {
    dataDirectory,
    signal: ac.signal,
    events: {
      emit: () => {},
      on: (fn) => {
        eventListener = fn;
        return () => { eventListener = null; };
      },
    },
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

  // Save plan linked to "Mathematics" cluster
  // Note: n_1 (Derivatives) is at level 2 and n_2 (Integrals) is already in the graph cluster -> both auto-move to in_progress
  const saved = await handlers.get('plan-save')({
    clusterLabel: 'Mathematics',
    objective: 'Teach me everything about mathematics step by step.',
    steps: [
      { title: 'Derivatives', status: 'pending' },
      { title: 'Integrals', status: 'pending' },
      { title: 'Topology', status: 'pending' },
    ],
  });

  assert.equal(saved.clusterLabel, 'Mathematics');
  assert.equal(saved.steps[0].status, 'in_progress');
  assert.equal(saved.steps[1].status, 'in_progress');
  assert.equal(saved.steps[2].status, 'pending');

  // Now simulate n_1 reaching mastery level 4 and firing turn-settled
  fs.writeFileSync(
    snapshotPath,
    JSON.stringify({
      nodes: [
        { id: 'n_1', level: 4, label: 'Strong', lastStudiedAt: 1700000001000 },
        { id: 'n_2', level: 2, label: 'Developing', lastStudiedAt: 1700000001000 },
      ],
      edges: [],
    })
  );
  eventListener({ type: 'turn-settled' });

  const listed = await handlers.get('plan-list')();
  assert.equal(listed.plans[0].steps[0].status, 'done');
  assert.equal(listed.plans[0].steps[1].status, 'in_progress');
  assert.equal(listed.plans[0].steps[2].status, 'pending');

  const getCtxTool = registeredTools.find((t) => t.name === 'planification_get_context');
  const res = await getCtxTool.execute('call_1', { clusterLabel: 'Mathematics' });
  assert.equal(res.details.matchingPlans.length, 1);
  assert.equal(res.details.graphConcepts.length, 2);

  cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});
