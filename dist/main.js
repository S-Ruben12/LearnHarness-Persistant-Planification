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
  let editing = null; // null | { id?, topic, keywordsText, objective, stepsText, active }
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

  function startNewPlan(prefillTopic = '') {
    editing = {
      id: null,
      topic: prefillTopic,
      keywordsText: prefillTopic ? prefillTopic.toLowerCase() : '',
      objective: '',
      stepsText: '',
      active: true,
    };
    render();
  }

  function startEditPlan(plan) {
    editing = {
      id: plan.id,
      topic: plan.topic,
      keywordsText: (plan.keywords || []).join(', '),
      objective: plan.objective,
      stepsText: (plan.steps || []).map((s) => s.title).join('\n'),
      existingSteps: plan.steps || [],
      active: plan.active,
    };
    render();
  }

  function renderEditor() {
    const card = el('div', 'pp-card pp-editor');
    card.appendChild(el('h2', 'pp-section-title', editing.id ? 'Edit Learning Plan' : 'New Persistent Learning Plan'));

    const topicLabel = el('label', 'pp-label', 'Topic / Graph Name');
    const topicInput = el('input', 'pp-input');
    topicInput.type = 'text';
    topicInput.placeholder = 'e.g. Mathematics';
    topicInput.value = editing.topic;
    topicInput.addEventListener('input', () => { editing.topic = topicInput.value; });
    topicLabel.appendChild(topicInput);
    card.appendChild(topicLabel);

    const kwLabel = el('label', 'pp-label', 'Trigger Keywords (comma-separated)');
    const kwInput = el('input', 'pp-input');
    kwInput.type = 'text';
    kwInput.placeholder = 'e.g. math, mathematics, algebra, calculus';
    kwInput.value = editing.keywordsText;
    kwInput.addEventListener('input', () => { editing.keywordsText = kwInput.value; });
    kwLabel.appendChild(kwInput);
    card.appendChild(kwLabel);

    const objLabel = el('label', 'pp-label', 'Main Learning Objective / Instruction Context');
    const objInput = el('textarea', 'pp-textarea');
    objInput.rows = 4;
    objInput.placeholder = 'e.g. Teach me everything about mathematics step by step so I master every concept. When I say "continue math", check my graph and mastery, then suggest continuing a concept, going deeper, or moving to the next notion.';
    objInput.value = editing.objective;
    objInput.addEventListener('input', () => { editing.objective = objInput.value; });
    objLabel.appendChild(objInput);
    card.appendChild(objLabel);

    const stepsLabel = el('label', 'pp-label', 'Roadmap Steps (optional, one per line)');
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
          topic: editing.topic,
          keywords: editing.keywordsText,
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
        'Define overarching learning plans per topic/graph. Active plans are automatically injected into every teaching session.'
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
      topicsCard.appendChild(el('span', 'pp-topics-label', 'Graph Topics:'));
      for (const t of state.topics) {
        const hasPlan = state.plans.some((p) => p.topic.toLowerCase() === t.label.toLowerCase());
        const chip = el(
          'button',
          `pp-chip ${hasPlan ? 'pp-chip-linked' : ''}`,
          `${t.label} (${t.nodeCount}${state.masteryAvailable ? ` · ${t.masteredCount} mastered` : ''})`
        );
        chip.type = 'button';
        chip.title = hasPlan ? 'Plan already exists for this topic' : `Create a learning plan for ${t.label}`;
        chip.addEventListener('click', () => {
          const existing = state.plans.find((p) => p.topic.toLowerCase() === t.label.toLowerCase());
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
          'Create a persistent plan (for example "Mathematics") so every future session like "continue math" knows your overarching goal, checks your graph & mastery, and guides your next step.'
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
      left.appendChild(el('h3', 'pp-plan-title', plan.topic));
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

      if (plan.keywords && plan.keywords.length > 0) {
        card.appendChild(el('div', 'pp-keywords', `Keywords: ${plan.keywords.join(', ')}`));
      }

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
