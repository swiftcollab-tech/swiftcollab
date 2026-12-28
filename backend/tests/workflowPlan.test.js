const assert = require('node:assert/strict');
const test = require('node:test');
const {
  normalizeWorkflowPlan,
  validateWorkflowPlan,
  compileWorkflowPlan,
} = require('../orchestration/core/WorkflowPlan');

test('normalizes generic forEach, mapping and interval metadata', () => {
  const plan = normalizeWorkflowPlan({
    goal: 'schedule contacts',
    actions: [
      { id: 'read', tool: 'GOOGLESHEETS_GET_VALUES' },
      {
        id: 'calendar',
        tool: 'GOOGLECALENDAR_CREATE_EVENT',
        dependsOn: ['read'],
        forEach: { source: 'read.rows', targetParam: 'attendees', valueType: 'email_object' },
        mapping: { summary: 'Meeting {{item.email}}' },
        schedule: { intervalMinutes: 30 },
      },
    ],
  });

  assert.equal(plan.actions[1].fanOut.sourceTaskId, 'read');
  assert.equal(plan.actions[1].fanOut.targetParam, 'attendees');
  assert.equal(plan.actions[1].fanOut.intervalMinutes, 30);
  assert.equal(plan.actions[1].injectFrom.summary, 'Meeting {{item.email}}');
  assert.equal(validateWorkflowPlan(plan).valid, true);

  const inferred = normalizeWorkflowPlan({
    actions: [
      { id: 'read', tool: 'GOOGLESHEETS_GET_VALUES' },
      {
        id: 'mail',
        tool: 'GMAIL_SEND_EMAIL',
        forEach: 'read.rows',
        mapping: { to: '{{item.email}}' },
      },
    ],
  });
  assert.equal(inferred.actions[1].fanOut.targetParam, 'to');
});

test('rejects unknown dependencies and cycles before execution', () => {
  const plan = normalizeWorkflowPlan({
    actions: [
      { id: 'a', tool: 'APP_A', dependsOn: ['missing'] },
      { id: 'b', tool: 'APP_B', dependsOn: ['c'] },
      { id: 'c', tool: 'APP_C', dependsOn: ['b'] },
    ],
  });
  const result = validateWorkflowPlan(plan);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(error => /missing action/i.test(error)));
  assert.ok(result.errors.some(error => /circular/i.test(error)));
  assert.throws(() => compileWorkflowPlan(plan), /Invalid workflow plan/);
});
