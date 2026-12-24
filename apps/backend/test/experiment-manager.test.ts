import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'

import { buildApp } from '#app'
import { DatasetStore } from '#core/datasets/dataset-store'
import { ExperimentAdapterRunner } from '#core/experiments/experiment-adapter'
import { ExperimentManager } from '#core/experiments/experiment-manager'
import type { ExperimentRunDetail } from '#core/experiments/types'
import { RuntimeLoop, type RuntimeLlm } from '#core/runtime-loop'
import type { ClientCommand } from '#protocol/runtime-protocol'
import type { LlmChatRequest, LlmChatResponse, LlmToolCall } from '#util/llm'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function temporaryExperimentProject(): string {
  const source = path.resolve(process.env.CAPYBARA_TEST_PROJECT_DIR ?? 'test-project')
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-experiment-'))
  fs.cpSync(source, projectDir, {
    recursive: true,
    filter: (file) => {
      const relative = path.relative(source, file).replaceAll('\\', '/')
      return relative !== 'datasets'
        && !relative.startsWith('datasets/')
        && relative !== '.capybara/datasets.json'
        && relative !== '.capybara/secrets.json'
        && !relative.startsWith('.capybara/sessions.sqlite')
        && !relative.startsWith('.capybara/experiments.sqlite')
        && !relative.startsWith('.capybara/worktrees/')
    },
  })
  return projectDir
}

function response(text: string, toolCalls?: LlmToolCall[]): LlmChatResponse {
  return {
    provider: 'custom',
    model: 'experiment-test-model',
    text,
    ...(toolCalls ? { toolCalls, finishReason: 'tool_calls' } : { finishReason: 'stop' }),
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25, cacheReadTokens: 2 },
    raw: {},
  }
}

function experimentLlm(requests: LlmChatRequest[]): RuntimeLlm {
  return {
    async chat(request) {
      requests.push(structuredClone({ ...request, signal: undefined }))
      if (request.messages.length === 1 && request.messages.map(message => message.content).join('\n').includes('SCORER_REQUEST')) {
        return response(JSON.stringify({
          score: 0.9,
          passed: true,
          rationale: 'The answer is grounded in the file content and all expected tools were called.',
        }))
      }
      if (request.messages.some((message) => message.toolCallId === 'case-read-file')) {
        return response(JSON.stringify({
          status: 'completed',
          content: 'The project template defines the Capybara runtime prompt and resource-loading context.',
        }))
      }
      if (request.messages.some((message) => message.toolCallId === 'case-load-reader')) {
        assert.ok(request.tools?.some((tool) => tool.name === 'read_file'))
        return response('', [{
          id: 'case-read-file',
          name: 'read_file',
          arguments: { file_name: 'main.j2', start_line: 1, end_line: 8, include_line_numbers: false },
        }])
      }
      if (request.messages.some((message) => message.toolCallId === 'case-search-reader')) {
        return response('', [{
          id: 'case-load-reader',
          name: 'load_resources',
          arguments: { ids: ['project-files:read_file'] },
        }])
      }
      return response('', [{
        id: 'case-search-reader',
        name: 'search_resources',
        arguments: { query: 'read a project text file', kinds: ['tool'] },
      }])
    },
    getConfig: () => ({
      provider: 'custom',
      protocol: 'responses',
      model: 'experiment-test-model',
      baseUrl: 'http://127.0.0.1/unused',
      timeoutMs: 1_000,
      maxRetries: 0,
    }),
  }
}

test('read-only evaluation rejects actor variable mutation and persists the attempted write', async context => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({ name: 'Read-only boundary', storage: 'jsonl', path: 'datasets/readonly.jsonl', scoringPrompt: 'SCORER_REQUEST {{ actual_json }}' })
  datasets.createRecord(dataset.id, { question: 'Attempt a persistent variable update.', answer: 'blocked' })
  commitProject(projectDir, 'test: readonly boundary')
  const llm = experimentLlm([])
  let sawRaisedBudget = false
  llm.chat = async request => {
    if ((request.messages.map(message => message.content).join('\n') ?? '').includes('"remainingTokens":3000000')) sawRaisedBudget = true
    if (request.messages.map(message => message.content).join('\n').includes('SCORER_REQUEST')) return response('{"score":1,"passed":true,"rationale":"Mutation was blocked."}')
    if (request.messages.some(message => message.toolCallId === 'asset-write')) {
      assert.match(JSON.stringify(request.messages), /Read-only evaluation blocked asset mutation/)
      return response('{"status":"completed","content":"blocked"}')
    }
    return response('', [{ id: 'asset-write', name: 'apply_system_variable_changes', arguments: {
      base_revision: 'test-revision', changes: [{ op: 'upsert', key: 'experiment_memory', value: 'must not persist', expected_value_sha256: null, scope: 'project' }],
    } }])
  }
  app = await buildApp({ runtimeLoop: { projectDir, llm, streamDelayMs: 0, stepDelayMs: 0 } })
  const query = `projectPath=${encodeURIComponent(projectDir)}`
  const started = await app.inject({ method: 'POST', url: `/api/experiments?${query}`, payload: { datasetId: dataset.id, readonlyAssets: true, timeoutMs: 20000, maxTotalTokens: 3_000_000 } })
  assert.equal(started.statusCode, 202, started.body)
  const run = await waitForRun(app, query, started.json().id)
  assert.equal(run.status, 'completed', JSON.stringify(run.failure))
  assert.equal(run.config.maxTotalTokens, 3_000_000)
  assert.equal(sawRaisedBudget, true)
  const cases = await app.inject({ method: 'GET', url: `/api/experiments/${run.id}/cases?${query}` })
  const detail = await app.inject({ method: 'GET', url: `/api/experiments/${run.id}/cases/${cases.json().items[0].id}?${query}` })
  assert.ok(detail.json().trace.assetWrites.some((event: { status: string }) => event.status === 'blocked'))
})

function commitProject(projectDir: string, message: string): void {
  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    git(projectDir, 'init', '--initial-branch=main')
    git(projectDir, 'config', 'user.name', 'Capybara Test')
    git(projectDir, 'config', 'user.email', 'capybara@example.invalid')
  }
  git(projectDir, 'add', '.')
  git(projectDir, 'commit', '-m', message)
}

function writeExperimentAdapter(projectDir: string, evaluationStatus: 'passed' | 'unscored' = 'passed', evaluateOnRuntimeFailure = false): void {
  const manifestFile = path.join(projectDir, '.capybara', 'experiment-adapter.json')
  const entryFile = path.join(projectDir, 'experiments', 'deterministic-adapter.mjs')
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true })
  fs.mkdirSync(path.dirname(entryFile), { recursive: true })
  fs.writeFileSync(manifestFile, `${JSON.stringify({
    version: 1,
    runner: { type: 'stdio', entry: 'experiments/deterministic-adapter.mjs' },
    timeout_ms: 10_000,
    ...(evaluateOnRuntimeFailure ? { evaluate_on_runtime_failure: true } : {}),
    phases: ['prepare', 'evaluate', 'cleanup', 'aggregate'],
  }, null, 2)}\n`, 'utf8')
  fs.writeFileSync(entryFile, `import fs from 'node:fs'
import path from 'node:path'

let raw = ''
for await (const chunk of process.stdin) raw += chunk
const request = JSON.parse(raw)
const projectDir = process.env.CAPYBARA_PROJECT_DIR
fs.mkdirSync(path.join(projectDir, '.capybara'), { recursive: true })
fs.appendFileSync(path.join(projectDir, '.capybara', 'adapter-events.jsonl'), JSON.stringify({ phase: request.phase }) + '\\n')
let result
if (request.phase === 'prepare') {
  result = { endpoint: 'memory://case', taskId: request.payload.case.metadata.public.task_id }
} else if (request.phase === 'evaluate') {
  result = {
    score: ${evaluationStatus === 'passed' ? '0.75' : '0'},
    passed: ${evaluationStatus === 'passed' ? 'true' : 'false'},
    ${evaluationStatus === 'unscored' ? "unscored: true," : ''}
    rationale: ${evaluationStatus === 'passed' ? "'Project evaluator accepted the persisted environment state.'" : "'Reference is intentionally unavailable.'"},
    metrics: { passed_tests: 3, failed_tests: 1, difficulty: 2 },
    details: { task_id: request.payload.case.metadata.public.task_id },
    reference: {
      kind: 'text',
      status: 'available',
      source: { type: 'official_evaluator', benchmark: 'fixture', taskId: request.payload.case.metadata.public.task_id },
      displayValue: 'Official fixture answer',
      value: 'Official fixture answer',
      requirements: [{ ordinal: 0, status: 'passed', description: 'fixture requirement' }],
      actualStateChanges: [],
      failureTraces: [],
      resolvedAt: request.startedAt,
    },
  }
} else if (request.phase === 'aggregate') {
  result = {
    task_goal_completion: 100,
    scenario_goal_completion: 100,
    evaluated_cases: request.payload.cases.length,
  }
} else {
  result = { cleaned: true }
}

process.stdout.write(JSON.stringify({ id: request.id, ok: true, result }))
`, 'utf8')
}

test('experiment adapter revision includes declared helper files and reaches the adapter process', async (context) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-adapter-revision-'))
  context.after(() => fs.rmSync(projectDir, { recursive: true, force: true }))
  const manifestFile = path.join(projectDir, '.capybara', 'experiment-adapter.json')
  const entryFile = path.join(projectDir, 'experiments', 'adapter.mjs')
  const helperFile = path.join(projectDir, 'scripts', 'helper.txt')
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true })
  fs.mkdirSync(path.dirname(entryFile), { recursive: true })
  fs.mkdirSync(path.dirname(helperFile), { recursive: true })
  fs.writeFileSync(manifestFile, JSON.stringify({
    version: 1,
    runner: { type: 'stdio', entry: 'experiments/adapter.mjs', files: ['scripts/helper.txt'] },
    phases: ['evaluate'],
  }))
  fs.writeFileSync(entryFile, [
    "let input = '';",
    'for await (const chunk of process.stdin) input += chunk;',
    'const request = JSON.parse(input);',
    "const revision = process.env.CAPYBARA_EXPERIMENT_ADAPTER_REVISION;",
    "process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { score: 1, passed: true, rationale: 'passed', metrics: {}, reference: { kind: 'text', status: 'available', source: { type: 'official_evaluator', resolverRevision: revision }, displayValue: 'done', value: 'done', requirements: [], actualStateChanges: [], failureTraces: [], resolvedAt: request.startedAt } } }));",
  ].join('\n'))
  fs.writeFileSync(helperFile, 'first')
  const first = new ExperimentAdapterRunner(projectDir)
  const evaluation = await first.evaluate({})
  assert.equal(evaluation.reference?.source.resolverRevision, first.revision)
  fs.writeFileSync(helperFile, 'second')
  const second = new ExperimentAdapterRunner(projectDir)
  assert.notEqual(second.revision, first.revision)
})

test('experiment adapter accepts an explicit unscored result and rejects contradictory status', async (context) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-adapter-unscored-'))
  context.after(() => fs.rmSync(projectDir, { recursive: true, force: true }))
  const manifestFile = path.join(projectDir, '.capybara', 'experiment-adapter.json')
  const entryFile = path.join(projectDir, 'adapter.mjs')
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true })
  fs.writeFileSync(manifestFile, JSON.stringify({
    version: 1,
    runner: { type: 'stdio', entry: 'adapter.mjs' },
    phases: ['evaluate'],
  }))
  fs.writeFileSync(entryFile, [
    "let input = '';",
    'for await (const chunk of process.stdin) input += chunk;',
    'const request = JSON.parse(input);',
    "process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { score: 0, passed: false, unscored: true, rationale: 'private test reference', metrics: {} } }));",
  ].join('\n'))
  const evaluation = await new ExperimentAdapterRunner(projectDir).evaluate({})
  assert.equal(evaluation.unscored, true)
  assert.equal(evaluation.passed, false)

  fs.writeFileSync(entryFile, [
    "let input = '';",
    'for await (const chunk of process.stdin) input += chunk;',
    'const request = JSON.parse(input);',
    "process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { score: 1, passed: true, unscored: true, rationale: 'contradiction', metrics: {} } }));",
  ].join('\n'))
  await assert.rejects(
    new ExperimentAdapterRunner(projectDir).evaluate({}),
    /cannot be both passed and unscored/,
  )
})

async function waitForRun(
  app: Awaited<ReturnType<typeof buildApp>>,
  projectQuery: string,
  runId: string,
): Promise<ExperimentRunDetail> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await app.inject({ method: 'GET', url: `/api/experiments/${runId}?${projectQuery}` })
    assert.equal(response.statusCode, 200)
    const run = response.json() as ExperimentRunDetail
    if (['completed', 'failed', 'cancelled'].includes(run.status)) return run
    await delay(20)
  }
  throw new Error(`experiment did not finish: ${runId}`)
}

test('experiment API runs dataset cases through tools and scoring, then persists analysis data', async (context) => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({
    name: 'Runtime file analysis',
    storage: 'jsonl',
    path: 'datasets/runtime-file-analysis.jsonl',
    tags: ['experiment', 'tools'],
    scoringPrompt: [
      'SCORER_REQUEST',
      'Return exactly one JSON object with score, passed, and rationale.',
      'Question: {{ question_json }}',
      'Reference reasoning: {{ thinking_json }}',
      'Expected answer: {{ answer_json }}',
      'Actual answer: {{ actual_json }}',
      'Expected tools: {{ expected_tools_json }}',
      'Actual tools: {{ actual_tools_json }}',
    ].join('\n'),
  })
  const sampleIds: string[] = []
  for (const question of ['Summarize the project template.', 'Explain what the project template configures.']) {
    sampleIds.push(datasets.createRecord(dataset.id, {
      question,
      thinking: 'Load the file reader, inspect main.j2, and summarize only observable content.',
      answer: 'The template defines the runtime prompt and resource-loading context.',
      expectedTools: ['search_resources', 'load_resources', 'read_file'],
      metadata: { tags: ['smoke'] },
    }).id)
  }
  commitProject(projectDir, 'test: initialize experiment project')

  const requests: LlmChatRequest[] = []
  app = await buildApp({
    runtimeLoop: {
      projectDir,
      llm: experimentLlm(requests),
      streamDelayMs: 0,
      stepDelayMs: 0,
    },
  })
  const projectQuery = `projectPath=${encodeURIComponent(projectDir)}`

  const start = async (name: string, options: { repetitions?: number; sampleIds?: string[]; readonlyAssets?: boolean } = {}) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/experiments?${projectQuery}`,
      payload: { datasetId: dataset.id, name, concurrency: 1, repetitions: options.repetitions ?? 1, timeoutMs: 10_000, ...(options.sampleIds ? { sampleIds: options.sampleIds } : {}), ...(options.readonlyAssets === undefined ? {} : { readonlyAssets: options.readonlyAssets }) },
    })
    assert.equal(response.statusCode, 202, response.body)
    return waitForRun(app, projectQuery, (response.json() as ExperimentRunDetail).id)
  }

  const first = await start('baseline', { readonlyAssets: true })
  assert.equal(first.config.readonlyAssets, true)
  assert.equal(first.status, 'completed', JSON.stringify(first.failure))
  assert.deepEqual(first.progress, { total: 2, completed: 2 })
  assert.equal(first.metrics.averageScore, 0.9)
  assert.equal(first.metrics.passRate, 100)
  assert.equal(first.metrics.toolRecall, 100)
  assert.equal(first.metrics.toolPrecision, 100)
  assert.equal(first.metrics.scoreBins.reduce((sum, value) => sum + value, 0), 2)
  assert.equal(first.dataset.version, 3)
  assert.equal(first.model.model, 'experiment-test-model')
  assert.match(first.dataset.contentHash, /^[a-f0-9]{64}$/)
  assert.match(first.dataset.cohortHash, /^[a-f0-9]{64}$/)
  assert.match(first.dataset.scoringPromptHash, /^[a-f0-9]{64}$/)
  assert.deepEqual(first.config.sampleIds, sampleIds)

  const casesResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${first.id}/cases?${projectQuery}&limit=10`,
  })
  assert.equal(casesResponse.statusCode, 200)
  const cases = casesResponse.json() as { total: number; items: Array<{ id: string; status: string }> }
  assert.equal(cases.total, 2)
  assert.ok(cases.items.every((item) => item.status === 'passed'))

  const caseResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${first.id}/cases/${cases.items[0]?.id}?${projectQuery}`,
  })
  assert.equal(caseResponse.statusCode, 200)
  const caseDetail = caseResponse.json()
  assert.ok(Array.isArray(caseDetail.trace.assetWrites))
  assert.ok(caseDetail.trace.llmRequests.some((request: { role: string }) => request.role === 'actor'))
  assert.ok(caseDetail.trace.llmRequests.some((request: { role: string }) => request.role === 'scorer'))
  assert.ok(caseDetail.trace.llmRequests.every((request: { status: string; usage: unknown }) => request.status === 'completed' && request.usage !== null))
  assert.deepEqual(caseDetail.actualTools, ['search_resources', 'load_resources', 'read_file'])
  assert.equal(caseDetail.toolCalls.length, 3)
  assert.match(caseDetail.toolCalls[2].resultPreview, /main\.j2/)
  assert.ok(caseDetail.trace.timeline.length > 0)
  assert.ok(caseDetail.trace.actorMessages.some((message: { role: string }) => message.role === 'assistant'))
  assert.ok(!JSON.stringify(caseDetail.trace.actorMessages).includes('SCORER_REQUEST'))
  assert.equal(caseDetail.trace.observations.length, 3)
  assert.ok(caseDetail.trace.effectiveContexts.length > 0)
  assert.match(caseDetail.trace.scoring.prompt, /SCORER_REQUEST/)
  assert.match(caseDetail.trace.scoring.response, /"score":0\.9/)

  const toolsResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${first.id}/tools?${projectQuery}`,
  })
  assert.equal(toolsResponse.statusCode, 200)
  assert.deepEqual(
    toolsResponse.json().items.map((item: { name: string; expected: number; hit: number }) => [item.name, item.expected, item.hit]),
    [
      ['load_resources', 2, 2],
      ['read_file', 2, 2],
      ['search_resources', 2, 2],
    ],
  )

  const partial = await start('partial cohort', { sampleIds: [sampleIds[0] as string] })
  const repeated = await start('different repetitions', { repetitions: 2 })
  const second = await start('candidate')
  assert.equal(second.status, 'completed', JSON.stringify(second.failure))
  const trends = await app.inject({
    method: 'GET',
    url: `/api/experiments/trends?${projectQuery}&datasetId=${dataset.id}`,
  })
  assert.equal(trends.statusCode, 200)
  assert.deepEqual(trends.json().runs.map((run: { id: string }) => run.id), [first.id, second.id])
  assert.deepEqual(
    trends.json().excluded.map((item: { run: { id: string }; issues: string[] }) => [item.run.id, item.issues]),
    [
      [partial.id, ['sample_cohort']],
      [repeated.id, ['repetitions']],
    ],
  )

  const comparison = await app.inject({
    method: 'GET',
    url: `/api/experiments/compare?${projectQuery}&datasetId=${dataset.id}&leftId=${first.id}&rightId=${second.id}`,
  })
  assert.equal(comparison.statusCode, 200, comparison.body)
  assert.equal(comparison.json().dataset.id, dataset.id)
  assert.equal(comparison.json().samples.length, 2)
  assert.ok(comparison.json().samples.every((item: { delta: number }) => item.delta === 0))

  const partialComparison = await app.inject({
    method: 'GET',
    url: `/api/experiments/compare?${projectQuery}&datasetId=${dataset.id}&leftId=${first.id}&rightId=${partial.id}`,
  })
  assert.equal(partialComparison.statusCode, 400)
  assert.match(partialComparison.json().error, /sample_cohort/)
  const repeatedComparison = await app.inject({
    method: 'GET',
    url: `/api/experiments/compare?${projectQuery}&datasetId=${dataset.id}&leftId=${first.id}&rightId=${repeated.id}`,
  })
  assert.equal(repeatedComparison.statusCode, 400)
  assert.match(repeatedComparison.json().error, /repetitions/)

  datasets.update(dataset.id, { scoringPrompt: 'SCORER_REQUEST changed evaluator {{ actual_json }}' })
  commitProject(projectDir, 'test: change experiment evaluator')
  const rescored = await start('different evaluator')
  const evaluatorComparison = await app.inject({
    method: 'GET',
    url: `/api/experiments/compare?${projectQuery}&datasetId=${dataset.id}&leftId=${first.id}&rightId=${rescored.id}`,
  })
  assert.equal(evaluatorComparison.statusCode, 400)
  assert.match(evaluatorComparison.json().error, /evaluator/)

  const storage = await app.inject({ method: 'GET', url: `/api/experiments/storage?${projectQuery}` })
  assert.equal(storage.statusCode, 200)
  assert.equal(storage.json().runCount, 5)
  assert.ok(storage.json().bytes > 0)
  assert.equal(fs.existsSync(path.join(projectDir, '.capybara', 'experiments.sqlite')), true)
  assert.ok(requests.length >= 10)
})

test('experiment case timeout remains active through LLM scoring retries', async (context) => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({
    name: 'Scoring timeout',
    storage: 'jsonl',
    path: 'datasets/scoring-timeout.jsonl',
    scoringPrompt: 'SCORER_REQUEST {{ actual_json }}',
  })
  datasets.createRecord(dataset.id, {
    question: 'Return a completed answer.',
    thinking: 'The runtime should finish before scoring starts.',
    answer: 'Completed.',
    expectedTools: [],
  })
  commitProject(projectDir, 'test: add scoring timeout experiment')

  let scoringAborted = false
  const llm: RuntimeLlm = {
    async chat(request) {
      if (request.messages.length === 1 && request.messages.map(message => message.content).join('\n').includes('SCORER_REQUEST')) {
        return new Promise<LlmChatResponse>((_resolve, reject) => {
          const abort = () => {
            scoringAborted = true
            reject(request.signal?.reason ?? new Error('scoring aborted'))
          }
          if (request.signal?.aborted) abort()
          else request.signal?.addEventListener('abort', abort, { once: true })
        })
      }
      return response(JSON.stringify({ status: 'completed', content: 'Completed.' }))
    },
    getConfig: () => ({
      provider: 'custom',
      protocol: 'responses',
      model: 'scoring-timeout-model',
      baseUrl: 'http://127.0.0.1/unused',
      timeoutMs: 60_000,
      maxRetries: -1,
    }),
  }
  app = await buildApp({ runtimeLoop: { projectDir, llm, streamDelayMs: 0, stepDelayMs: 0 } })
  const projectQuery = `projectPath=${encodeURIComponent(projectDir)}`
  const startResponse = await app.inject({
    method: 'POST',
    url: `/api/experiments?${projectQuery}`,
    payload: { datasetId: dataset.id, concurrency: 1, repetitions: 1, timeoutMs: 1_000 },
  })
  assert.equal(startResponse.statusCode, 202, startResponse.body)
  const run = await waitForRun(app, projectQuery, (startResponse.json() as ExperimentRunDetail).id)
  assert.equal(run.status, 'completed')
  assert.equal(scoringAborted, true)

  const casesResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${run.id}/cases?${projectQuery}`,
  })
  const caseSummary = casesResponse.json().items[0] as { id: string; status: string }
  assert.equal(caseSummary.status, 'error')
  const detailResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${run.id}/cases/${caseSummary.id}?${projectQuery}`,
  })
  assert.match(detailResponse.json().failure.message, /experiment case exceeded 1000 ms/)
})

test('experiment cancellation settles the case if the runtime rejects its cancel command', { timeout: 20_000 }, async context => {
  const projectDir = temporaryExperimentProject()
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({ name: 'Cancellation', storage: 'jsonl', path: 'datasets/cancellation.jsonl', scoringPrompt: 'SCORER_REQUEST {{ actual_json }}' })
  datasets.createRecord(dataset.id, { question: 'Wait for the model.', answer: 'unused' })
  commitProject(projectDir, 'test: cancellation cleanup')
  let entered!: () => void
  const actorStarted = new Promise<void>(resolve => { entered = resolve })
  const llm = experimentLlm([])
  let actorAborted = false
  llm.chat = async request => {
    entered()
    try { await delay(60_000, undefined, { signal: request.signal }) }
    finally { actorAborted = request.signal?.aborted === true }
    return response('{"status":"completed","content":"unused"}')
  }
  const validate = RuntimeLoop.prototype.validate
  let rejected = 0
  context.mock.method(RuntimeLoop.prototype, 'validate', function (this: RuntimeLoop, command: ClientCommand) {
    if (command.type === 'run.cancel') {
      rejected += 1
      throw new Error('fixture: runtime cancellation rejected')
    }
    return validate.call(this, command)
  })
  const manager = new ExperimentManager(projectDir, { llm, runtimeLoop: { stepDelayMs: 0, streamDelayMs: 0 } })
  context.after(async () => {
    await manager.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const created = await manager.create({ datasetId: dataset.id, timeoutMs: 4_000 })
  await actorStarted
  manager.cancel(created.id)
  assert.equal((await manager.waitForCompletion(created.id)).status, 'cancelled')
  assert.deepEqual(manager.cases(created.id).items.map(item => item.status), ['cancelled'])
  assert.equal(actorAborted, true)
  assert.equal(rejected, 1)
  await delay(4_000)
  assert.equal(rejected, 1)
})

test('experiment start rejects incomplete datasets and dirty projects', async (context) => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({
    name: 'Incomplete',
    storage: 'jsonl',
    path: 'datasets/incomplete.jsonl',
    scoringPrompt: '',
  })
  datasets.createRecord(dataset.id, { question: 'Q', thinking: 'T', answer: 'A' })
  commitProject(projectDir, 'test: initialize invalid experiment')
  app = await buildApp({ runtimeLoop: { projectDir, llm: experimentLlm([]) } })
  const projectQuery = `projectPath=${encodeURIComponent(projectDir)}`

  const missingScorer = await app.inject({
    method: 'POST',
    url: `/api/experiments?${projectQuery}`,
    payload: { datasetId: dataset.id },
  })
  assert.equal(missingScorer.statusCode, 400)
  assert.match(missingScorer.json().error, /scoringPrompt is required/)

  datasets.update(dataset.id, { scoringPrompt: 'SCORER_REQUEST {{ actual_json }}' })
  const dirty = await app.inject({
    method: 'POST',
    url: `/api/experiments?${projectQuery}`,
    payload: { datasetId: dataset.id },
  })
  assert.equal(dirty.statusCode, 400)
  assert.match(dirty.json().error, /project must be clean/)
})

test('project experiment adapters own case lifecycle, deterministic evaluation, and aggregate metrics', async (context) => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  writeExperimentAdapter(projectDir)
  fs.mkdirSync(path.join(projectDir, '.venv'), { recursive: true })
  fs.writeFileSync(path.join(projectDir, '.venv', 'dependency-marker.txt'), 'must not be copied', 'utf8')
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({
    name: 'Deterministic environment benchmark',
    storage: 'jsonl',
    path: 'datasets/deterministic.jsonl',
    scoringPrompt: '',
  })
  datasets.createRecord(dataset.id, {
    question: 'Complete the task in the isolated environment.',
    thinking: 'Private reference reasoning that must not be exposed to the runtime.',
    answer: 'Private expected answer that must not be exposed to the runtime.',
    expectedTools: [],
    metadata: {
      tags: ['adapter'],
      public: { task_id: 'scenario_1', split: 'dev', difficulty: 2 },
      private: { evaluator_secret: 'must-not-leak' },
    },
  })
  commitProject(projectDir, 'test: add deterministic experiment adapter')

  const requests: LlmChatRequest[] = []
  const llm: RuntimeLlm = {
    async chat(request) {
      requests.push(structuredClone({ ...request, signal: undefined }))
      return response(JSON.stringify({ status: 'completed', content: 'Environment task completed.' }))
    },
    getConfig: () => ({
      provider: 'custom',
      protocol: 'responses',
      model: 'adapter-test-model',
      baseUrl: 'http://127.0.0.1/unused',
      timeoutMs: 1_000,
      maxRetries: 0,
    }),
  }
  app = await buildApp({ runtimeLoop: { projectDir, llm, streamDelayMs: 0, stepDelayMs: 0 } })
  const projectQuery = `projectPath=${encodeURIComponent(projectDir)}`
  const startResponse = await app.inject({
    method: 'POST',
    url: `/api/experiments?${projectQuery}`,
    payload: { datasetId: dataset.id, concurrency: 1, repetitions: 1, timeoutMs: 10_000, keepWorkspaces: true },
  })
  assert.equal(startResponse.statusCode, 202, startResponse.body)
  const run = await waitForRun(app, projectQuery, (startResponse.json() as ExperimentRunDetail).id)
  assert.equal(run.status, 'completed', JSON.stringify(run.failure))
  assert.equal(run.evaluator.type, 'project')
  assert.equal(run.metrics.averageScore, 0.75)
  assert.equal(run.metrics.scoringUsage.totalTokens, 0)
  assert.equal(run.metrics.toolPrecision, null)
  assert.equal(run.metrics.toolRecall, null)
  assert.deepEqual(run.metrics.custom, {
    task_goal_completion: 100,
    scenario_goal_completion: 100,
    evaluated_cases: 1,
  })

  const casesResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${run.id}/cases?${projectQuery}`,
  })
  const caseId = casesResponse.json().items[0].id as string
  const detailResponse = await app.inject({
    method: 'GET',
    url: `/api/experiments/${run.id}/cases/${caseId}?${projectQuery}`,
  })
  assert.equal(detailResponse.statusCode, 200)
  const detail = detailResponse.json()
  assert.equal(detail.metadata.private.evaluator_secret, 'must-not-leak')
  assert.equal(detail.evaluation.source, 'project')
  assert.equal(detail.evaluation.metrics.passed_tests, 3)
  assert.equal(detail.evaluation.reference.kind, 'text')
  assert.equal(detail.evaluation.reference.displayValue, 'Official fixture answer')
  assert.equal(detail.trace.adapter.prepare.taskId, 'scenario_1')
  assert.equal(detail.trace.adapter.evaluation.details.task_id, 'scenario_1')
  assert.ok(detail.trace.projectContext?.document)
  assert.equal(detail.trace.scoring, undefined)

  const caseFile = path.join(projectDir, '.capybara', 'worktrees', run.id, caseId, '.capybara', 'experiment-case.json')
  const caseContext = fs.readFileSync(caseFile, 'utf8')
  assert.match(caseContext, /scenario_1/)
  assert.doesNotMatch(caseContext, /must-not-leak|Private expected answer|Private reference reasoning/)
  assert.equal(fs.existsSync(path.join(path.dirname(path.dirname(caseFile)), '.venv')), false)
  const events = fs.readFileSync(path.join(path.dirname(caseFile), 'adapter-events.jsonl'), 'utf8')
  assert.match(events, /"phase":"prepare"/)
  assert.match(events, /"phase":"evaluate"/)
  assert.match(events, /"phase":"cleanup"/)
  assert.equal(requests.length, 1)
})

test('project adapters persist unscored as a terminal case without a false score', async (context) => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  writeExperimentAdapter(projectDir, 'unscored')
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({
    name: 'Private-reference test split',
    storage: 'jsonl',
    path: 'datasets/private-test.jsonl',
    scoringPrompt: '',
  })
  datasets.createRecord(dataset.id, {
    question: 'Return a submission answer.',
    answer: '',
    metadata: { public: { task_id: 'private-test-1', split: 'test' } },
  })
  commitProject(projectDir, 'test: add unscored experiment adapter')
  const llm: RuntimeLlm = {
    async chat() {
      return response(JSON.stringify({ status: 'completed', content: 'FINAL ANSWER: example' }))
    },
    getConfig: () => ({
      provider: 'custom', protocol: 'responses', model: 'adapter-test-model',
      baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1_000, maxRetries: 0,
    }),
  }
  app = await buildApp({ runtimeLoop: { projectDir, llm, streamDelayMs: 0, stepDelayMs: 0 } })
  const projectQuery = `projectPath=${encodeURIComponent(projectDir)}`
  const startResponse = await app.inject({
    method: 'POST',
    url: `/api/experiments?${projectQuery}`,
    payload: { datasetId: dataset.id, concurrency: 1, repetitions: 1, timeoutMs: 10_000 },
  })
  assert.equal(startResponse.statusCode, 202, startResponse.body)
  const run = await waitForRun(app, projectQuery, (startResponse.json() as ExperimentRunDetail).id)
  assert.equal(run.metrics.unscored, 1)
  assert.equal(run.metrics.passed, 0)
  assert.equal(run.metrics.failed, 0)
  assert.equal(run.metrics.averageScore, 0)
  assert.equal(run.metrics.passRate, 0)
  const casesResponse = await app.inject({ method: 'GET', url: `/api/experiments/${run.id}/cases?${projectQuery}` })
  const item = casesResponse.json().items[0]
  assert.equal(item.status, 'unscored')
  assert.equal(item.score, undefined)
  assert.equal(item.passed, undefined)
})

test('project adapters may evaluate completed environment state after runtime failure', async (context) => {
  const projectDir = temporaryExperimentProject()
  let app: Awaited<ReturnType<typeof buildApp>> | undefined
  context.after(async () => {
    await app?.close()
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  writeExperimentAdapter(projectDir, 'passed', true)
  const datasets = new DatasetStore(projectDir)
  const dataset = datasets.create({ name: 'Runtime failure evaluation', storage: 'jsonl', path: 'datasets/runtime-failure.jsonl', scoringPrompt: '' })
  datasets.createRecord(dataset.id, {
    question: 'Evaluate the environment even when the actor fails.',
    answer: '',
    metadata: { public: { task_id: 'runtime-failure-1' } },
  })
  commitProject(projectDir, 'test: adapter evaluates runtime failure')
  const llm: RuntimeLlm = {
    async chat() { throw new Error('actor model unavailable after environment mutation') },
    getConfig: () => ({
      provider: 'custom', protocol: 'responses', model: 'adapter-test-model',
      baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1_000, maxRetries: 0,
    }),
  }
  app = await buildApp({ runtimeLoop: { projectDir, llm, streamDelayMs: 0, stepDelayMs: 0 } })
  const projectQuery = `projectPath=${encodeURIComponent(projectDir)}`
  const started = await app.inject({
    method: 'POST',
    url: `/api/experiments?${projectQuery}`,
    payload: { datasetId: dataset.id, concurrency: 1, repetitions: 1, timeoutMs: 10_000, keepWorkspaces: true },
  })
  assert.equal(started.statusCode, 202, started.body)
  const run = await waitForRun(app, projectQuery, started.json().id)
  assert.equal(run.status, 'completed', JSON.stringify(run.failure))
  const cases = await app.inject({ method: 'GET', url: `/api/experiments/${run.id}/cases?${projectQuery}` })
  const item = cases.json().items[0]
  assert.equal(item.status, 'passed')
  const detail = await app.inject({ method: 'GET', url: `/api/experiments/${run.id}/cases/${item.id}?${projectQuery}` })
  const value = detail.json()
  assert.equal(value.evaluation.source, 'project')
  assert.equal(value.evaluation.details.task_id, 'runtime-failure-1')
  assert.equal(value.trace.adapter.evaluation.details.task_id, 'runtime-failure-1')
  assert.match(value.trace.failure.message, /actor model unavailable/u)
  const events = fs.readFileSync(path.join(projectDir, '.capybara', 'worktrees', run.id, item.id, '.capybara', 'adapter-events.jsonl'), 'utf8')
  assert.match(events, /"phase":"evaluate"/u)
})
