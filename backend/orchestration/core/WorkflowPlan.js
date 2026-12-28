/**
 * Provider-neutral workflow plan contract.
 *
 * The LLM may describe a workflow using `actions` or the legacy `tools`
 * property. This module turns both forms into one validated representation so
 * the executor does not need a new code path for every user request.
 */

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeDependencies(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map(item => String(item || '').trim())
    .filter(Boolean))];
}

function normalizeForEach(value, action = {}) {
  if (!value) return null;

  if (typeof value === 'string') {
    const [sourceTaskId, ...path] = value.split('.');
    return {
      sourceTaskId,
      sourcePath: path.join('.') || null,
      targetParam: action.targetParam || action.itemParam || null,
      itemField: action.itemField || null,
    };
  }

  const input = asObject(value);
  const source = String(input.source || input.from || input.path || '').trim();
  const [sourceTaskId, ...path] = source.split('.');
  return {
    sourceTaskId: input.sourceTaskId || sourceTaskId || null,
    sourcePath: input.sourcePath || path.join('.') || null,
    targetParam: input.targetParam || input.target || action.targetParam || action.itemParam || null,
    itemField: input.itemField || input.field || action.itemField || null,
    valueType: input.valueType || null,
    maxItems: input.maxItems || null,
    deduplicate: input.deduplicate !== false,
  };
}

function normalizeAction(action, index) {
  const input = asObject(action);
  const tool = String(input.tool || input.action || input.name || '').trim();
  const id = String(input.id || `action_${index + 1}`).trim();
  const schedule = asObject(input.schedule);
  const forEach = normalizeForEach(input.forEach || input.foreach || input.loop, input);

  return {
    id,
    tool,
    name: input.name || tool,
    params: asObject(input.params || input.parameters),
    dependsOn: normalizeDependencies(input.dependsOn || input.dependencies),
    mapping: asObject(input.mapping || input.bindings),
    injectFrom: asObject(input.injectFrom),
    forEach,
    fanOut: input.fanOut && typeof input.fanOut === 'object' ? { ...input.fanOut } : null,
    condition: input.condition || input.when || null,
    schedule: Object.keys(schedule).length > 0 ? schedule : null,
    retry: asObject(input.retry || input.retryConfig),
    optional: input.optional === true,
    approval: input.approval ?? input.requiresApproval ?? null,
    metadata: asObject(input.metadata),
  };
}

function normalizeWorkflowPlan(raw, options = {}) {
  const input = asObject(raw);
  const source = Array.isArray(input.actions)
    ? input.actions
    : Array.isArray(input.tools)
      ? input.tools
      : [];
  const maxActions = Number(options.maxActions || 200);
  const actions = source.slice(0, maxActions).map(normalizeAction);

  // Convert the generic loop/mapping vocabulary to the executor vocabulary,
  // while retaining the original fields for diagnostics and future providers.
  for (const action of actions) {
    // Models often express the loop target only in a mapping, for example:
    // { forEach: { source: "sheet.rows" }, mapping: { to: "{{item.email}}" } }.
    // Infer that target so the executor can fan out without a provider-specific
    // rule for every recipient-like parameter name.
    if (action.forEach && !action.forEach.targetParam) {
      const mappedTarget = Object.entries(action.mapping).find(([, value]) =>
        typeof value === 'string' && /\{\{\s*item(?:\.|\s*\})/.test(value)
      )?.[0];
      if (mappedTarget) action.forEach.targetParam = mappedTarget;
    }

    if (!action.fanOut && action.forEach?.sourceTaskId && action.forEach?.targetParam) {
      action.fanOut = {
        sourceTaskId: action.forEach.sourceTaskId,
        targetParam: action.forEach.targetParam,
        valueType: action.forEach.valueType || 'string',
        maxItems: action.forEach.maxItems || 100,
        deduplicate: action.forEach.deduplicate !== false,
      };
    }

    if (action.schedule) {
      const interval = action.schedule.intervalMinutes ?? action.schedule.slotIntervalMinutes;
      if (interval !== undefined && interval !== null && action.fanOut) {
        action.fanOut.intervalMinutes = Number(interval);
      }
    }

    if (Object.keys(action.mapping).length > 0) {
      action.injectFrom = { ...action.mapping, ...action.injectFrom };
    }
  }

  return {
    id: input.id || null,
    goal: input.goal || input.intent || null,
    actions,
    questions: Array.isArray(input.questions) ? input.questions : [],
    outputs: asObject(input.outputs),
    metadata: asObject(input.metadata),
  };
}

function validateWorkflowPlan(plan, options = {}) {
  const errors = [];
  const actions = Array.isArray(plan?.actions) ? plan.actions : [];
  const maxActions = Number(options.maxActions || 200);

  if (actions.length === 0) errors.push('Workflow plan must contain at least one action');
  if (actions.length > maxActions) errors.push(`Workflow plan exceeds maxActions=${maxActions}`);

  const ids = new Set();
  for (const action of actions) {
    if (!action.id) errors.push('Every workflow action requires an id');
    if (ids.has(action.id)) errors.push(`Duplicate workflow action id: ${action.id}`);
    ids.add(action.id);
    if (!action.tool) errors.push(`Workflow action ${action.id || '(unknown)'} requires a tool`);
  }

  for (const action of actions) {
    for (const dependency of action.dependsOn || []) {
      if (!ids.has(dependency)) errors.push(`Action ${action.id} depends on missing action ${dependency}`);
    }
    if (action.fanOut?.sourceTaskId && !ids.has(action.fanOut.sourceTaskId)) {
      errors.push(`Action ${action.id} fan-out references missing action ${action.fanOut.sourceTaskId}`);
    }
  }

  // Kahn cycle detection keeps malformed model plans out of the executor.
  const indegree = new Map(actions.map(action => [action.id, 0]));
  const edges = new Map(actions.map(action => [action.id, []]));
  for (const action of actions) {
    for (const dependency of action.dependsOn || []) {
      if (!indegree.has(dependency)) continue;
      indegree.set(action.id, indegree.get(action.id) + 1);
      edges.get(dependency).push(action.id);
    }
  }
  const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift();
    visited += 1;
    for (const next of edges.get(id) || []) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (visited !== actions.length) errors.push('Workflow plan contains a circular dependency');

  return { valid: errors.length === 0, errors };
}

function compileWorkflowPlan(raw, options = {}) {
  const plan = normalizeWorkflowPlan(raw, options);
  const validation = validateWorkflowPlan(plan, options);
  if (!validation.valid) {
    const error = new Error(`Invalid workflow plan: ${validation.errors.join('; ')}`);
    error.code = 'INVALID_WORKFLOW_PLAN';
    error.validation = validation;
    throw error;
  }
  return plan;
}

module.exports = {
  normalizeWorkflowPlan,
  validateWorkflowPlan,
  compileWorkflowPlan,
};
