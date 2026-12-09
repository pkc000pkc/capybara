import assert from 'node:assert/strict'
import test from 'node:test'
import type { RuntimeObservation } from '#protocol/runtime-protocol'
import fs from 'node:fs'
import {
  appworldLiteralWriteTargets,
  appworldUnknownLiteralWriteTargets,
  createDerivedSet,
  createRuntimeSemanticState,
  createSideEffectIntent,
  delegationRecommendation,
  replaceSemanticObservation,
  semanticPrewriteGateMessage,
  semanticPrewriteRepeatKey,
  semanticRuntimeProjection,
  semanticObservationWithSnapshots,
  updateSideEffectResult,
} from '#core/runtime-semantic-ledger'

function observation(overrides: Partial<RuntimeObservation> = {}): RuntimeObservation {
  return {
    id: 'observation-1',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    status: 'completed',
    arguments: { code: 'print(1)' },
    resultArtifactId: 'artifact-1',
    startedAt: '2026-11-29T00:00:00.000Z',
    completedAt: '2026-11-29T00:00:01.000Z',
    ...overrides,
  }
}

test('semantic observations retain source identity and stable entities', () => {
  const result = semanticObservationWithSnapshots(observation(), {
    ok: true,
    result: { records: [{ id: 'payment-1', amount: 20, email: 'a@example.com' }] },
  })
  assert.equal(result.status, 'normalized')
  assert.equal(result.artifactId, 'artifact-1')
  assert.equal(result.entitySnapshots[0]?.entityId, 'payment-1')
  assert.equal(result.entitySnapshots[0]?.sourceArtifactId, 'artifact-1')
  assert.ok(result.sourceHash.length === 64)
  const state = replaceSemanticObservation(createRuntimeSemanticState(), result, 'run-1')
  assert.equal(state.transactionPhase, 'derived')
  assert.equal(state.derivedSets[0]?.members[0]?.entityId, 'payment-1')
  assert.equal(state.operationBundle?.phase, 'derived')
  assert.deepEqual(state.operationBundle?.inputSnapshotRefs, ['artifact-1'])
  assert.deepEqual(state.operationBundle?.derivedSetRefs, ['derived:observation-1'])
})

test('derived sets preserve membership evidence and hash the normalized set', () => {
  const set = createDerivedSet({
    id: 'set-pending',
    name: '待请求收款人',
    predicate: '未付款且没有现存请求',
    sourceRefs: ['artifact-1', 'artifact-2'],
    members: [{ entityId: 'user-2', fields: { email: 'b@example.com' }, sourceRefs: ['artifact-1'] }],
    excludedMembers: [{ entityId: 'user-1', reason: '已付款', sourceRefs: ['artifact-2'] }],
  })
  assert.deepEqual(set.members.map(item => item.entityId), ['user-2'])
  assert.deepEqual(set.excludedMembers?.map(item => item.entityId), ['user-1'])
  assert.equal(set.hash.length, 64)
})

test('side effect intent creates a verification plan and AppWorld completion is explicit', () => {
  const created = createSideEffectIntent({
    id: 'intent-1',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    arguments: { code: 'apis.venmo.create_payment_request()' },
    sideEffects: 'external',
    sourceRefs: ['artifact-source'],
    createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.ok(created)
  assert.equal(created.intent.validation, 'sufficient')
  assert.equal(created.verification.status, 'pending')

  const pending = updateSideEffectResult({
    ...createRuntimeSemanticState(),
    sideEffectIntents: [created.intent],
    verificationPlans: [created.verification],
  }, { intentId: created.intent.id, resultArtifactId: 'artifact-result', result: { completed: false }, ok: true })
  assert.equal(pending.verificationPlans[0]?.status, 'pending')

  const passed = updateSideEffectResult(pending, {
    intentId: created.intent.id,
    resultArtifactId: 'artifact-complete',
    result: {
      completed: true,
      actionLedger: {
        taskId: 'task-1',
        codeHash: 'a'.repeat(64),
        readOperations: ['venmo.get_users'],
        mutationOperations: ['venmo.create_payment_request'],
        targetRefs: ['user-2'],
        mutationCount: 1,
        completionProbe: { completed: true, checkedAt: '2026-11-29T00:00:02.000Z' },
      },
    },
    ok: true,
  })
  assert.equal(passed.verificationPlans[0]?.status, 'passed')
  assert.equal(passed.transactionPhase, 'verified')
  assert.equal(passed.sideEffectIntents[0]?.appworldActionLedger?.targetRefs[0], 'user-2')
  assert.equal(passed.operationBundle?.phase, 'verified')
  assert.deepEqual(passed.operationBundle?.sideEffectIntentRefs, ['intent-1'])
  assert.deepEqual(passed.operationBundle?.verificationPlanRefs, ['verification:intent-1'])
  assert.deepEqual(passed.operationBundle?.receiptRefs, ['artifact-result', 'artifact-complete'])
})

test('AppWorld mutation without observed evidence is marked for the pre-write gate', () => {
  const intent = createSideEffectIntent({
    id: 'intent-unobserved',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    arguments: { code: 'apis.venmo.create_payment_request()' },
    sideEffects: 'external',
    sourceRefs: [],
    createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.equal(intent?.intent.validation, 'insufficient_evidence')
  assert.deepEqual(intent?.intent.mutationOperations, ['create_payment_request'])
})

test('a literal used only as a login username is not a write target', () => {
  const code = [
    "email = 'lindseysimpson@gmail.com'",
    'password = "secret"',
    'apis.venmo.login(username=email, password=password)',
    'apis.venmo.create_payment_request(amount=45.5)',
  ].join('\n')
  assert.deepEqual(appworldLiteralWriteTargets({ code }), [])
  const intent = createSideEffectIntent({
    id: 'intent-login-email',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    arguments: { code },
    sideEffects: 'external',
    sourceRefs: ['artifact-login'],
    knownEntityIds: ['user-2'],
    createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.equal(intent?.intent.validation, 'sufficient')
  assert.deepEqual(intent?.intent.targetEntityIds, [])
})

test('a literal passed into a mutation stays a write target after it was also used to log in', () => {
  const code = [
    "email = 'lindseysimpson@gmail.com'",
    'apis.venmo.login(username=email, password="secret")',
    'apis.venmo.create_payment_request(email=email, amount=45.5)',
  ].join('\n')
  assert.deepEqual(appworldLiteralWriteTargets({ code }), ['lindseysimpson@gmail.com'])
  const unknown = appworldUnknownLiteralWriteTargets({ code }, ['user-2'])
  assert.deepEqual(unknown, ['lindseysimpson@gmail.com'])
  assert.match(semanticPrewriteGateMessage(unknown), /lindseysimpson@gmail.com/)
  const intent = createSideEffectIntent({
    id: 'intent-login-and-write',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    arguments: { code },
    sideEffects: 'external',
    sourceRefs: ['artifact-login'],
    knownEntityIds: ['user-2'],
    createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.equal(intent?.intent.validation, 'insufficient_evidence')
  assert.deepEqual(intent?.intent.targetEntityIds, ['lindseysimpson@gmail.com'])
})

test('the same prewrite-blocked code keeps one repeat key across spacing and comments', () => {
  const literals = ['lindseysimpson@gmail.com']
  const left = semanticPrewriteRepeatKey("email = 'lindseysimpson@gmail.com'\napis.venmo.create_payment_request(email=email)", literals)
  const right = semanticPrewriteRepeatKey("email = 'lindseysimpson@gmail.com'  # login\n\napis.venmo.create_payment_request(email=email)", literals)
  assert.equal(left, right)
  assert.notEqual(left, semanticPrewriteRepeatKey('apis.venmo.create_payment_request(user_id="user-2")', ['user-2']))
})

test('a repeated semantic prewrite block stops before the next model call', () => {
  const source = fs.readFileSync(new URL('../src/core/runtime-loop.ts', import.meta.url), 'utf8')
  const modelStep = source.indexOf('private async executeModelStep(')
  const halt = source.indexOf('this.repeatedPrewriteHalt', modelStep)
  const modelCall = source.indexOf('this.meteredLlm(currentExecution.phase', modelStep)
  assert.ok(modelStep > 0)
  assert.ok(halt > modelStep)
  assert.ok(modelCall > halt)
  assert.match(source, /Blocked literal write targets/)
})

test('AppWorld literal targets must be present in observed entity IDs', () => {
  const intent = createSideEffectIntent({
    id: 'intent-unknown-target',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    arguments: { code: 'apis.venmo.create_payment_request(user_id="user-404")' },
    sideEffects: 'external',
    sourceRefs: ['artifact-source'],
    knownEntityIds: ['user-2'],
    createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.equal(intent?.intent.validation, 'insufficient_evidence')
  assert.deepEqual(intent?.intent.targetEntityIds, ['user-404'])
})

test('read-only AppWorld execution verifies without requiring the completion probe', () => {
  const created = createSideEffectIntent({
    id: 'intent-read-only',
    runId: 'run-1',
    stepId: 'step-1',
    callId: 'call-1',
    toolName: 'appworld_execute',
    arguments: { code: 'rows = apis.venmo.list_users()' },
    sideEffects: 'external',
    sourceRefs: [],
    createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.ok(created)
  const state = updateSideEffectResult({
    ...createRuntimeSemanticState(),
    sideEffectIntents: [created.intent],
    verificationPlans: [created.verification],
  }, {
    intentId: created.intent.id,
    resultArtifactId: 'artifact-read-only',
    result: {
      completed: false,
      actionLedger: {
        taskId: 'task-1', codeHash: 'a'.repeat(64), readOperations: ['venmo.list_users'], mutationOperations: [],
        targetRefs: [], mutationCount: 0, completionProbe: { completed: false, checkedAt: '2026-11-29T00:00:01.000Z' },
      },
    },
    ok: true,
  })
  assert.equal(state.verificationPlans[0]?.status, 'passed')
  assert.equal(state.transactionPhase, 'verified')
})

test('read-only AppWorld helper code does not look like a mutation', () => {
  const created = createSideEffectIntent({
    id: 'intent-read-only-helper', runId: 'run-1', stepId: 'step-1', callId: 'call-1', toolName: 'appworld_execute',
    arguments: { code: 'rows = []\nrows.extend(apis.spotify.show_song_library())\nids = set()\nids.update(item["song_id"] for item in rows)' },
    sideEffects: 'external', sourceRefs: [], createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.ok(created)
  assert.deepEqual(created.intent.mutationOperations, [])
})

test('AppWorld completion probe settles earlier successful mutation plans in the same run', () => {
  const mutation = createSideEffectIntent({
    id: 'intent-mutation', runId: 'run-complete', stepId: 'step-1', callId: 'call-1', toolName: 'appworld_execute',
    arguments: { code: 'apis.venmo.create_payment_request(user_id="user-2")' },
    sideEffects: 'external', sourceRefs: ['artifact-source'], createdAt: '2026-11-29T00:00:00.000Z',
  })
  const completion = createSideEffectIntent({
    id: 'intent-completion', runId: 'run-complete', stepId: 'step-2', callId: 'call-2', toolName: 'appworld_execute',
    arguments: { code: 'apis.supervisor.complete_task()' },
    sideEffects: 'external', sourceRefs: ['artifact-source'], createdAt: '2026-11-29T00:00:01.000Z',
  })
  assert.ok(mutation && completion)
  const afterMutation = updateSideEffectResult({
    ...createRuntimeSemanticState(), sideEffectIntents: [mutation.intent, completion.intent],
    verificationPlans: [mutation.verification, completion.verification],
  }, {
    intentId: mutation.intent.id, resultArtifactId: 'artifact-mutation', result: {
      completed: false,
      actionLedger: { taskId: 'task-1', codeHash: 'a'.repeat(64), readOperations: [], mutationOperations: ['venmo.create_payment_request'],
        targetRefs: ['user-2'], mutationCount: 1, completionProbe: { completed: false, checkedAt: '2026-11-29T00:00:02.000Z' } },
    }, ok: true,
  })
  assert.equal(afterMutation.verificationPlans.find(plan => plan.id === mutation.verification.id)?.status, 'pending')
  const completed = updateSideEffectResult(afterMutation, {
    intentId: completion.intent.id, resultArtifactId: 'artifact-completion', result: {
      completed: true,
      actionLedger: { taskId: 'task-1', codeHash: 'b'.repeat(64), readOperations: [], mutationOperations: [],
        targetRefs: [], mutationCount: 0, completionProbe: { completed: true, checkedAt: '2026-11-29T00:00:03.000Z' } },
    }, ok: true,
  })
  assert.equal(completed.verificationPlans.find(plan => plan.id === mutation.verification.id)?.status, 'passed')
  assert.equal(completed.verificationPlans.find(plan => plan.id === completion.verification.id)?.status, 'passed')
})

test('AppWorld completion probe settles a failed retry plan after authoritative task completion', () => {
  const failedMutation = createSideEffectIntent({
    id: 'intent-failed-appworld', runId: 'run-complete-failed-retry', stepId: 'step-1', callId: 'call-1', toolName: 'appworld_execute',
    arguments: { code: 'apis.venmo.create_payment_request(user_id="user-2")' },
    sideEffects: 'external', sourceRefs: ['artifact-source'], createdAt: '2026-11-29T00:00:00.000Z',
  })
  const completion = createSideEffectIntent({
    id: 'intent-completion-after-failure', runId: 'run-complete-failed-retry', stepId: 'step-2', callId: 'call-2', toolName: 'appworld_execute',
    arguments: { code: 'apis.supervisor.complete_task()' },
    sideEffects: 'external', sourceRefs: ['artifact-source'], createdAt: '2026-11-29T00:00:01.000Z',
  })
  assert.ok(failedMutation && completion)
  const afterFailure = updateSideEffectResult({
    ...createRuntimeSemanticState(),
    sideEffectIntents: [failedMutation.intent, completion.intent],
    verificationPlans: [failedMutation.verification, completion.verification],
  }, {
    intentId: failedMutation.intent.id, resultArtifactId: 'artifact-failed-appworld', result: { error: 'transient runner error' }, ok: false,
  })
  assert.equal(afterFailure.verificationPlans.find(plan => plan.id === failedMutation.verification.id)?.status, 'failed')
  const completed = updateSideEffectResult(afterFailure, {
    intentId: completion.intent.id, resultArtifactId: 'artifact-completion-after-failure', result: {
      completed: true,
      actionLedger: { taskId: 'task-1', codeHash: 'b'.repeat(64), readOperations: [], mutationOperations: [],
        targetRefs: [], mutationCount: 0, completionProbe: { completed: true, checkedAt: '2026-11-29T00:00:03.000Z' } },
    }, ok: true,
  })
  assert.equal(completed.verificationPlans.find(plan => plan.id === failedMutation.verification.id)?.status, 'passed')
  assert.equal(completed.verificationPlans.find(plan => plan.id === completion.verification.id)?.status, 'passed')
  assert.equal(completed.transactionPhase, 'verified')
})

test('failed side effects enter reconciliation instead of verified', () => {
  const created = createSideEffectIntent({
    id: 'intent-failed', runId: 'run-1', stepId: 'step-1', callId: 'call-1', toolName: 'send_message',
    arguments: { user_id: 'user-2' }, sideEffects: 'external', sourceRefs: ['artifact-source'], createdAt: '2026-11-29T00:00:00.000Z',
  })
  assert.ok(created)
  const state = updateSideEffectResult({ ...createRuntimeSemanticState(), sideEffectIntents: [created.intent], verificationPlans: [created.verification] }, {
    intentId: created.intent.id, resultArtifactId: 'artifact-failed', result: { error: 'rejected' }, ok: false,
  })
  assert.equal(state.verificationPlans[0]?.status, 'failed')
  assert.equal(state.transactionPhase, 'needs_reconcile')
  assert.equal(state.operationBundle?.phase, 'needs_reconcile')
})

test('delegation recommendation becomes required for independent cross-application branches', () => {
  const result = delegationRecommendation({
    taskCount: 2,
    activeTaskIds: ['read-venmo', 'read-spotify'],
    delegableTaskIds: ['read-venmo', 'read-spotify'],
    observations: [
      observation({ id: 'o1', toolName: 'appworld_execute' }),
      observation({ id: 'o2', toolName: 'search_resources' }),
    ],
    projectedTools: ['delegate_task'],
  })
  assert.equal(result.required, true)
  assert.deepEqual(result.candidateTaskIds, ['read-venmo', 'read-spotify'])
  assert.equal(result.allowedParallelism, 2)
})

test('model-facing semantic projection is bounded and keeps evidence links', () => {
  const observationValue = semanticObservationWithSnapshots(observation(), {
    ok: true,
    result: { records: Array.from({ length: 40 }, (_, index) => ({ id: `item-${index}`, value: index })) },
  })
  const state = replaceSemanticObservation(createRuntimeSemanticState(), observationValue)
  const projection = semanticRuntimeProjection(state)
  const projectedObservation = (projection.observations as unknown as Array<Record<string, unknown>>)[0]!
  const entities = projectedObservation.entities as unknown[]
  assert.equal(entities.length, 6)
  assert.equal((projection.derivedSets as unknown[]).length, 1)
  assert.equal(JSON.stringify(projection).includes('artifact-1'), true)
})
