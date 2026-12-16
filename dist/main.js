function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

const NEXT_STATUS = {
  pending: 'in_progress',
  in_progress: 'done',
  done: 'pending',
};

const STATUS_LABEL = {
  pending: 'Pending',
  in_progress: 'In progress',
  done: 'Done',
};

function mountPlanificationView(ctx, container, signal) {
  container.innerHTML = '';
  const root = el('div', 'pp-root');
  container.appendChild(root);

  let state = { plans: [], topics: [], masteryAvailable: false, totalGraphNodes: 0 };
  let editing = null;
  let errorMsg = '';

  async function load() {
    if (signal?.aborted) return;
    try {
      state = await ctx.call('plan-list');
      errorMsg = '';
    } catch (err) {
      errorMsg = err?.message || 'Failed to load learning plans.';
    }
    if (!signal?.aborted) render();
  }

  function startNewPlan(prefillCluster = '') {
    const defaultCluster = prefillCluster || state.topics[0]?.label || '';
    editing = {
      id: null,
      clusterLabel: defaultCluster,
      objective: '',
      stepsText: '',
      active: true,
    };
    render();
  }

  function startEditPlan(plan) {
    editing = {
      id: plan.id,
      clusterLabel: plan.clusterLabel || plan.topic || '',
      objective: plan.objective,
      stepsText: (plan.steps || []).map((s) => s.title).join('\n'),
      existingSteps: plan.steps || [],
      active: plan.active,
    };
    render();
  }

  function renderEditor() {
    const card = el('div', 'pp-card pp-editor');
    card.appendChild(el('h2', 'pp-section-title', editing.id ? 'Edit Learning Plan' : 'New Graph-Cluster Learning Plan'));

    const clusterLabelEl = el('label', 'pp-label', 'Linked Graph Cluster');
    if (state.topics.length > 0) {
      const select = el('select', 'pp-input');
      const labels = new Set(state.topics.map((t) => t.label));
      if (editing.clusterLabel && !labels.has(editing.clusterLabel)) {
        const customOpt = el('option', '', editing.clusterLabel);
        customOpt.value = editing.clusterLabel;
        select.appendChild(customOpt);
      }
      for (const t of state.topics) {
        const opt = el('option', '', t.label);
        opt.value = t.label;
        select.appendChild(opt);
      }
      select.value = editing.clusterLabel || state.topics[0].label;
      editing.clusterLabel = select.value;
      select.addEventListener('change', () => { editing.clusterLabel = select.value; });
      clusterLabelEl.appendChild(select);
    } else {
      const input = el('input', 'pp-input');
      input.type = 'text';
      input.placeholder = 'e.g. Mathematics (no graph clusters found yet)';
      input.value = editing.clusterLabel;
      input.addEventListener('input', () => { editing.clusterLabel = input.value; });
      clusterLabelEl.appendChild(input);
    }
    card.appendChild(clusterLabelEl);

    const objLabel = el('label', 'pp-label', 'Main Learning Objective / Instruction Context');
    const objInput = el('textarea', 'pp-textarea');
    objInput.rows = 4;
    objInput.placeholder = 'e.g. Teach me everything about mathematics step by step so I master every concept. Check my graph and mastery, then suggest continuing a concept, going deeper, or moving to the next notion.';
    objInput.value = editing.objective;
    objInput.addEventListener('input', () => { editing.objective = objInput.value; });
    objLabel.appendChild(objInput);
    card.appendChild(objLabel);

    const stepsLabel = el('label', 'pp-label', 'Roadmap Steps (optional, one per line — auto-updates from graph & mastery)');
    const stepsInput = el('textarea', 'pp-textarea');
    stepsInput.rows = 5;
    stepsInput.placeholder = 'Foundations & Number Theory\nLinear Algebra\nDifferential Calculus\nProbability & Statistics';
    stepsInput.value = editing.stepsText;
    stepsInput.addEventListener('input', () => { editing.stepsText = stepsInput.value; });
    stepsLabel.appendChild(stepsInput);
    card.appendChild(stepsLabel);

    const actions = el('div', 'pp-actions');
    const saveBtn = el('button', 'pp-btn pp-btn-primary', 'Save Plan');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', async () => {
      const existingByTitle = new Map((editing.existingSteps || []).map((s) => [s.title, s]));
      const steps = editing.stepsText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((title) => existingByTitle.get(title) || { title, status: 'pending' });
      try {
        await ctx.call('plan-save', {
          id: editing.id || undefined,
          clusterLabel: editing.clusterLabel,
          objective: editing.objective,
          steps,
          active: editing.active,
        });
        editing = null;
        await load();
      } catch (err) {
        errorMsg = err?.message || 'Failed to save plan.';
        render();
      }
    });

    const cancelBtn = el('button', 'pp-btn', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      editing = null;
      errorMsg = '';
      render();
    });

    actions.appendChild(saveBtn);
    actions.appendChild(cancelBtn);
    card.appendChild(actions);
    return card;
  }

  function render() {
    root.innerHTML = '';

    const header = el('div', 'pp-header');
    const titleWrap = el('div', 'pp-title-wrap');
    titleWrap.appendChild(el('h1', 'pp-title', 'Persistant Planification'));
    titleWrap.appendChild(
      el(
        'p',
        'pp-subtitle',
        'Link a persistent learning plan to a graph cluster so every related session shares the same instruction context.'
      )
    );
    header.appendChild(titleWrap);

    const headerRight = el('div', 'pp-header-right');
    const activeCount = state.plans.filter((p) => p.active).length;
    headerRight.appendChild(el('span', 'pp-badge', `${activeCount} active`));
    headerRight.appendChild(
      el('span', `pp-badge ${state.masteryAvailable ? 'pp-badge-ok' : ''}`, state.masteryAvailable ? 'Mastery linked' : 'Graph only')
    );
    const newBtn = el('button', 'pp-btn pp-btn-primary', '+ New Plan');
    newBtn.type = 'button';
    newBtn.addEventListener('click', () => startNewPlan(''));
    headerRight.appendChild(newBtn);
    header.appendChild(headerRight);
    root.appendChild(header);

    if (errorMsg) {
      root.appendChild(el('div', 'pp-error', errorMsg));
    }

    if (state.topics.length > 0 && !editing) {
      const topicsCard = el('div', 'pp-topics-bar');
      topicsCard.appendChild(el('span', 'pp-topics-label', 'Graph Clusters:'));
      for (const t of state.topics) {
        const hasPlan = state.plans.some((p) => (p.clusterLabel || p.topic || '').toLowerCase() === t.label.toLowerCase());
        const chip = el('button', `pp-chip ${hasPlan ? 'pp-chip-linked' : ''}`, t.label);
        chip.type = 'button';
        chip.title = hasPlan ? 'Edit plan for this cluster' : `Create a learning plan for ${t.label}`;
        chip.addEventListener('click', () => {
          const existing = state.plans.find((p) => (p.clusterLabel || p.topic || '').toLowerCase() === t.label.toLowerCase());
          if (existing) startEditPlan(existing);
          else startNewPlan(t.label);
        });
        topicsCard.appendChild(chip);
      }
      root.appendChild(topicsCard);
    }

    if (editing) {
      root.appendChild(renderEditor());
    }

    if (state.plans.length === 0 && !editing) {
      const empty = el('div', 'pp-card pp-empty');
      empty.appendChild(el('h3', '', 'No learning plans yet'));
      empty.appendChild(
        el(
          'p',
          '',
          'Link a persistent plan to a graph cluster so every related teaching session knows your overarching goal, checks your graph & mastery, and auto-updates roadmap progress.'
        )
      );
      const cta = el('button', 'pp-btn pp-btn-primary', 'Create First Plan');
      cta.type = 'button';
      cta.addEventListener('click', () => startNewPlan(''));
      empty.appendChild(cta);
      root.appendChild(empty);
      return;
    }

    const list = el('div', 'pp-list');
    for (const plan of state.plans) {
      const card = el('div', `pp-card pp-plan ${plan.active ? '' : 'pp-plan-paused'}`);

      const top = el('div', 'pp-plan-top');
      const left = el('div', 'pp-plan-meta');
      left.appendChild(el('h3', 'pp-plan-title', plan.clusterLabel || plan.topic));
      left.appendChild(el('span', `pp-badge ${plan.active ? 'pp-badge-ok' : ''}`, plan.active ? 'Active' : 'Paused'));
      top.appendChild(left);

      const controls = el('div', 'pp-plan-controls');
      const toggleBtn = el('button', 'pp-btn pp-btn-sm', plan.active ? 'Pause' : 'Activate');
      toggleBtn.type = 'button';
      toggleBtn.addEventListener('click', async () => {
        await ctx.call('plan-toggle', { id: plan.id });
        await load();
      });

      const editBtn = el('button', 'pp-btn pp-btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => startEditPlan(plan));

      const delBtn = el('button', 'pp-btn pp-btn-sm pp-btn-danger', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        await ctx.call('plan-delete', { id: plan.id });
        await load();
      });

      controls.appendChild(toggleBtn);
      controls.appendChild(editBtn);
      controls.appendChild(delBtn);
      top.appendChild(controls);
      card.appendChild(top);

      card.appendChild(el('div', 'pp-objective', plan.objective));

      if (plan.steps && plan.steps.length > 0) {
        const stepsWrap = el('div', 'pp-steps');
        const doneCount = plan.steps.filter((s) => s.status === 'done').length;
        stepsWrap.appendChild(el('div', 'pp-steps-header', `Roadmap (${doneCount}/${plan.steps.length} done)`));
        for (const step of plan.steps) {
          const row = el('div', 'pp-step-row');
          const statusBtn = el('button', `pp-step-status pp-status-${step.status}`, STATUS_LABEL[step.status] || 'Pending');
          statusBtn.type = 'button';
          statusBtn.title = 'Click to cycle status';
          statusBtn.addEventListener('click', async () => {
            const next = NEXT_STATUS[step.status] || 'pending';
            await ctx.call('plan-update-step', { planId: plan.id, stepId: step.id, status: next });
            await load();
          });
          row.appendChild(statusBtn);
          row.appendChild(el('span', `pp-step-title ${step.status === 'done' ? 'pp-step-done' : ''}`, step.title));
          stepsWrap.appendChild(row);
        }
        card.appendChild(stepsWrap);
      }

      list.appendChild(card);
    }
    root.appendChild(list);
  }

  load();
  const poll = setInterval(() => {
    if (!editing && !signal?.aborted) load();
  }, 15000);
  signal?.addEventListener('abort', () => clearInterval(poll));
}

export function activate(ctx) {
  ctx.registerView({
    id: 'planification',
    name: 'Planification',
    mount: (container, signal) => mountPlanificationView(ctx, container, signal),
  });
  ctx.registerAction({
    id: 'open',
    name: 'Open Planification',
    run: () => ctx.app.openView('planification'),
  });
  ctx.placeAction({ id: 'sidebar-open', actionId: 'open', location: 'sidebar' });
  ctx.placeAction({ id: 'graph-open', actionId: 'open', location: 'graph' });
}
