import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ContextDocumentEngine } from '#core/context-document-engine'
import {
  addResearchAgreement,
  analyzeResearchSeries,
  closeMarketResearchApplications,
  loadResearchGoal,
  MarketResearchApplication,
  setResearchGoal,
  shapeResearchApplication,
} from '#core/market-research-loop'
import { writeResearchContextNote } from '#core/market-research-context'
import type { MarketDataProvider } from '#core/market-research-service'
import { initializeProjectDirectory } from '#core/project-initializer'
import { RuntimeLoop, type RuntimeLlm } from '#core/runtime-loop'
import { closeDefaultMarketResearchHosts, createDefaultMarketResearchService } from '#core/stock-market-research-factory'
import type { ClientCommand, RuntimeRequestBinding } from '#protocol/runtime-protocol'
import type { LlmChatRequest, LlmChatResponse } from '#util/llm'

const fallingBars: MarketDataProvider = {
  async fetchDailySeries(input) {
    return {
      status: 'succeeded',
      value: {
        ticker: input.ticker,
        exchange: input.exchange,
        currency: 'CNY',
        asOf: input.endDate,
        bars: [
          { date: input.startDate, open: 10, high: 11, low: 9, close: 12, volume: 100 },
          { date: input.endDate, open: 12, high: 12, low: 8, close: 9, volume: 180 },
        ],
      },
    }
  },
}

function temporaryProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-research-loop-'))
}

test('a natural-language research goal stays on disk and can be adjusted', () => {
  const project = temporaryProject()
  try {
    const created = setResearchGoal(project, { statement: '先看东方电子 000682 近一个月的量价', updatedBy: 'human', now: '2026-12-08T00:00:00.000Z' })
    assert.equal(created.ticker, '000682')
    assert.equal(created.revision, 1)
    assert.equal(loadResearchGoal(project)?.statement, created.statement)
    const adjusted = setResearchGoal(project, { statement: '改看 600000 的近一个月波动', updatedBy: 'human', now: '2026-12-08T01:00:00.000Z' })
    assert.equal(adjusted.goalId, created.goalId)
    assert.equal(adjusted.ticker, '600000')
    assert.equal(adjusted.revision, 2)
    assert.equal(loadResearchGoal(project)?.statement, adjusted.statement)
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('the agent shapes a new application version instead of reusing a frozen dashboard', async () => {
  const project = temporaryProject()
  const application = new MarketResearchApplication(project, { providers: { marketData: fallingBars }, now: () => '2026-12-08T00:00:00.000Z' })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价', updatedBy: 'human' })
    const first = shapeResearchApplication(project, { name: '行情研究' })
    assert.equal(first.shapedBy, 'agent')
    assert.equal(first.versionId, 'v1')
    assert.notEqual(first.appId, 'market-dashboard')
    const second = shapeResearchApplication(project, {
      name: '量价研究',
      pages: [{ pageId: 'volume', route: '/', title: '量价异动', sections: ['goal', 'volume', 'data'] }],
      rules: ['关注成交量变化'],
    })
    assert.equal(second.versionId, 'v2')
    assert.equal(second.versionNumber, 2)
    assert.equal(second.pages[0]?.title, '量价异动')
    const run = await application.runCycle('agent')
    const html = fs.readFileSync(run.pagePath, 'utf8')
    assert.match(html, /量价异动/)
    assert.match(html, /研究 000682 近一个月量价/)
    assert.match(html, /id="section-volume"/)
    assert.equal(html.includes('id="section-decline"'), false)
    const page = await fetch(run.pageUrl ?? '')
    assert.equal(page.status, 200)
    assert.match(await page.text(), /data-version="v2"/)
  } finally {
    await application.close()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('the application runs itself, writes the page, and a later agreement changes that page', async () => {
  const project = temporaryProject()
  const application = new MarketResearchApplication(project, { providers: { marketData: fallingBars }, now: () => '2026-12-08T00:00:00.000Z' })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价', updatedBy: 'human' })
    shapeResearchApplication(project, { intervalMs: 40 })
    const first = await application.runCycle('agent')
    assert.equal(first.trigger, 'agent')
    assert.equal(first.status, 'succeeded')
    assert.equal(fs.readFileSync(first.pagePath, 'utf8').includes('下跌标注'), false)
    addResearchAgreement(project, { text: '下跌时在页面标注下跌', source: 'agent' })
    application.startSchedule()
    const started = application.runs
    await new Promise((resolve) => setTimeout(resolve, 140))
    assert.ok(application.runs > started)
    const scheduledHtml = fs.readFileSync(first.pagePath, 'utf8')
    assert.match(scheduledHtml, /下跌标注/)
    assert.match(scheduledHtml, /下跌/)
    const again = await fetch(`${first.pageUrl}api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(again.status, 200)
    const body = await again.json() as { trigger?: string; status?: string }
    assert.equal(body.status, 'succeeded')
  } finally {
    await application.close()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('an application page starts an agent run instead of accepting a fixed acknowledgement', async () => {
  const project = temporaryProject()
  const calls: Array<{ kind: string; text: string }> = []
  const application = new MarketResearchApplication(project, {
    providers: { marketData: fallingBars },
    onAgentRequest: async (request) => {
      calls.push({ kind: request.kind, text: request.text })
      return { started: true, queued: false, commandId: 'agent-run-1', detail: `已启动 Agent 运行：${request.text}` }
    },
  })
  try {
    setResearchGoal(project, { statement: '研究 000682', updatedBy: 'human' })
    shapeResearchApplication(project)
    const run = await application.runCycle('startup')
    const response = await fetch(`${run.pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'missing_data', text: '缺少近三年研报' }),
    })
    assert.equal(response.status, 202)
    const payload = await response.json() as { started?: boolean; detail?: string }
    assert.equal(payload.started, true)
    assert.match(payload.detail ?? '', /已启动 Agent 运行/)
    assert.deepEqual(calls, [{ kind: 'missing_data', text: '缺少近三年研报' }])
    const refused = new MarketResearchApplication(project, { providers: { marketData: fallingBars } })
    const refusedRun = await refused.runCycle('application')
    const blocked = await fetch(`${refusedRun.pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'reanalyze', text: '再分析' }),
    })
    assert.equal(blocked.status, 503)
    await refused.close()
  } finally {
    await application.close()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('agreements are written into project context and survive a later read', () => {
  const engine = ContextDocumentEngine.create({ sessionId: 'project-context', projectId: 'research-project', constitutionRevision: 'test' })
  const first = writeResearchContextNote(engine, {
    body: '研究目标（修订 1）：研究 000682\n约定：\n- 下跌时在页面标注下跌',
    sourceId: 'research-goal:1',
    now: '2026-12-08T00:00:00.000Z',
  })
  assert.match(engine.serialize(), /下跌时在页面标注下跌/)
  writeResearchContextNote(engine, {
    body: '研究目标（修订 2）：研究 000682\n约定：\n- 下跌时在页面标注下跌\n- 只从应用页面看结果',
    sourceId: 'research-goal:2',
    previousEntryId: first.entryId,
    now: '2026-12-08T01:00:00.000Z',
  })
  const active = engine.snapshot().information.filter((entry) => entry.status === 'active')
  assert.equal(active.length, 1)
  assert.match(active[0]?.body ?? '', /只从应用页面看结果/)
  assert.match(engine.project({ id: 'later-turn', maxCharacters: 4000, includeTools: false }).markdown, /下跌时在页面标注下跌/)
})

test('missing managed analysis script does not block the sample pipeline', async () => {
  const project = temporaryProject()
  try {
    createDefaultMarketResearchService({ projectPath: project, projectId: 'research', runId: 'run:1' })
    const script = path.join(project, '.capybara', 'analysis', '000682_analysis.py')
    assert.equal(fs.existsSync(script), true)
    assert.match(fs.readFileSync(script, 'utf8'), /for_review/)
    const analysis = analyzeResearchSeries({ ticker: undefined, bars: [], rules: [], agreements: [] })
    assert.equal(analysis.recommendation.stance, 'insufficient_evidence')
  } finally {
    await closeDefaultMarketResearchHosts()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a later agent turn remembers the agreement and the application page follows it', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      if (requests.length === 1) {
        assert.ok(request.tools?.some((tool) => tool.name === 'update_research_application'))
        return {
          provider: 'custom',
          model: 'loop-test',
          text: '',
          finishReason: 'tool_calls',
          raw: {},
          toolCalls: [{
            id: 'shape-research-app',
            name: 'update_research_application',
            arguments: {
              goal: '研究 000682 近一个月量价',
              agreements: ['下跌时在页面标注下跌'],
              pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
            },
          }],
        }
      }
      const requestText = request.messages.map((message) => message.content).join('\n')
      assert.match(requestText, /下跌时在页面标注下跌/)
      return ask(request)
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    contextOrganization: { enabled: false },
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    const paused = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`research run did not pause: ${JSON.stringify(loop.exportState().snapshot.run)}`)), 15_000)
      const unsubscribe = loop.onEvent((event) => {
        if (event.type !== 'run.state.changed') return
        if (event.payload.status === 'failed') {
          clearTimeout(timer)
          unsubscribe()
          reject(new Error(event.payload.failure?.message ?? 'research run failed'))
        } else if (event.payload.status === 'paused') {
          clearTimeout(timer)
          unsubscribe()
          resolve()
        }
      })
    })
    const command = {
      version: 1,
      kind: 'command',
      id: 'research-goal-message',
      type: 'chat.message.send',
      sessionId: 'research-session',
      timestamp: '2026-12-08T00:00:00.000Z',
      payload: {
        clientMessageId: 'research-goal-client',
        content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }],
        autoStart: true,
      },
    } as ClientCommand
    loop.validate(command)
    loop.execute(command, 1)
    await paused
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /下跌时在页面标注下跌/)
    const page = fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html'), 'utf8')
    assert.match(page, /量价异动/)
    assert.match(page, /下跌标注/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '下跌时在页面标注下跌'), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

function researchBinding(request: LlmChatRequest): RuntimeRequestBinding {
  const match = [...request.messages.map(message => message.content).join('\n').matchAll(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/g)].at(-1)
  assert.ok(match)
  return JSON.parse(match[0]) as RuntimeRequestBinding
}

function organizeResearchHistory(request: LlmChatRequest): LlmChatResponse | undefined {
  if (request.messages[0]?.content.includes('# Project Context')) return undefined
  const input = JSON.parse(request.messages.at(-1)?.content ?? '{}') as {
    snapshotId?: string
    sources?: Array<{ id: string; origin?: string; text?: string }>
    canProposeCoverage?: boolean
  }
  const observations: Array<{ id: string; sourceRefs: string[]; normalizedContent: string }> = []
  const diffProposals: Array<Record<string, unknown>> = []
  const archiveProposals: Array<Record<string, unknown>> = []
  for (const [index, source] of (input.sources ?? []).entries()) {
    if (source.origin === 'tool') {
      observations.push({ id: `obs-${index}`, sourceRefs: [source.id], normalizedContent: String(source.text ?? '').slice(0, 1200) })
      diffProposals.push({ scope: 'session', sourceObservationId: `obs-${index}`, operation: 'add_entry', headingPath: ['工作信息'], idempotencyKey: `${input.snapshotId}:diff:${index}` })
    } else {
      archiveProposals.push({ id: `${input.snapshotId}:archive:${index}`, sourceRefs: [source.id], reason: '原始执行轨迹保持可召回' })
    }
  }
  return {
    provider: 'custom', model: 'loop-test', finishReason: 'stop', raw: {},
    text: JSON.stringify({
      organizationVersion: 1, snapshotId: input.snapshotId, mode: 'organize', observations, diffProposals, archiveProposals,
      recallProposals: [], uncertainties: [], coverageProposal: input.canProposeCoverage ? 'auto' : null,
    }),
  }
}

test('default budget research finishes after the page and agreement are written', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  let mainCount = 0
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      const organized = organizeResearchHistory(request)
      if (organized) return organized
      mainCount += 1
      if (mainCount === 1) {
        return {
          provider: 'custom', model: 'loop-test', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{
            id: 'shape-research-app',
            name: 'update_research_application',
            arguments: {
              goal: '研究 000682 近一个月量价',
              agreements: ['下跌时在页面标注下跌'],
              pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
            },
          }],
        }
      }
      if (mainCount <= 8 && request.tools?.some((tool) => tool.name === 'search_resources')) {
        return {
          provider: 'custom', model: 'loop-test', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{ id: `search-${mainCount}`, name: 'search_resources', arguments: { query: `research-${mainCount}`, kinds: ['tool'], limit: 2 } }],
        }
      }
      const current = researchBinding(request)
      const requestText = request.messages.map((message) => message.content).join('\n')
      assert.match(requestText, /下跌时在页面标注下跌/)
      return {
        provider: 'custom', model: 'loop-test', finishReason: 'stop', raw: {},
        text: JSON.stringify({
          envelopeVersion: 2, binding: current, decision: 'finish', userMessage: '页面已更新。',
          actions: [], candidateDiffs: [], evidenceRequests: [], uncertainties: [], planProposal: null, waitSpec: null,
          completionCheck: { taskId: current.taskId, requiredActions: ['call:shape-research-app'], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], summary: '完成' },
        }),
      }
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project, sessionId: 'research-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`research run did not finish: ${JSON.stringify(loop.exportState().snapshot.run)}`)), 25_000)
      const unsubscribe = loop.onEvent((event) => {
        if (event.type !== 'run.state.changed') return
        if (event.payload.status === 'failed') {
          clearTimeout(timer)
          unsubscribe()
          reject(new Error(event.payload.failure?.message ?? 'research run failed'))
        } else if (event.payload.status === 'completed') {
          clearTimeout(timer)
          unsubscribe()
          resolve()
        }
      })
    })
    const command = {
      version: 1, kind: 'command', id: 'research-default-budget', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:00:00.000Z',
      payload: { clientMessageId: 'research-default-budget-client', content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }], autoStart: true },
    } as ClientCommand
    loop.validate(command)
    loop.execute(command, 1)
    await finished
    const page = fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html'), 'utf8')
    assert.match(page, /量价异动/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '下跌时在页面标注下跌'), true)
    const exported = JSON.parse(fs.readFileSync(path.join(project, '.capybara/cache-measurement.json'), 'utf8')) as {
      details: unknown[]
      totals: Array<{ runStatus: string; requestCount: number }>
    }
    assert.ok(exported.details.length >= 2)
    assert.equal(exported.totals[0]?.runStatus, 'completed')
    const prefixes = requests
      .filter((request) => request.messages[0]?.content.includes('# Project Context'))
      .map((request) => request.messages[0]!.content.slice(0, request.messages[0]!.content.indexOf('# Project Context')))
    assert.ok(prefixes.length >= 2)
    assert.ok(prefixes.every((prefix) => prefix === prefixes[0]))
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('default budget research continues after a serialized request would exceed the window', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  let mainCount = 0
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      const organized = organizeResearchHistory(request)
      if (organized) return organized
      mainCount += 1
      if (mainCount === 1) {
        return {
          provider: 'custom', model: 'loop-test', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{
            id: 'shape-research-app',
            name: 'update_research_application',
            arguments: {
              goal: '研究 000682 近一个月量价',
              agreements: ['下跌时在页面标注下跌'],
              pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
            },
          }],
        }
      }
      const current = researchBinding(request)
      const requestText = request.messages.map((message) => message.content).join('\n')
      assert.match(requestText, /下跌时在页面标注下跌/)
      if (mainCount === 2) return ask(request)
      return {
        provider: 'custom', model: 'loop-test', finishReason: 'stop', raw: {},
        text: JSON.stringify({
          envelopeVersion: 2, binding: current, decision: 'finish', userMessage: '仍记得下跌时在页面标注下跌。',
          actions: [], candidateDiffs: [], evidenceRequests: [], uncertainties: [], planProposal: null, waitSpec: null,
          completionCheck: { taskId: current.taskId, requiredActions: [], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], summary: '记得约定' },
        }),
      }
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project, sessionId: 'research-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
    modelBudget: { countTokens: (input) => Math.ceil(input.serializedBody.length / 4) + 220 },
  })
  const waitForSettled = (label: string) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not settle: ${JSON.stringify(loop.exportState().snapshot.run)}`)), 20_000)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === 'failed') {
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(event.payload.failure?.message ?? `${label} failed`))
      } else if (event.payload.status === 'paused' || event.payload.status === 'completed') {
        clearTimeout(timer)
        unsubscribe()
        resolve(event.payload.status)
      }
    })
  })
  try {
    const firstSettled = waitForSettled('research write')
    const first = {
      version: 1, kind: 'command', id: 'research-window-write', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:00:00.000Z',
      payload: { clientMessageId: 'research-window-write-client', content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }], autoStart: true },
    } as ClientCommand
    loop.validate(first)
    loop.execute(first, 1)
    assert.equal(await firstSettled, 'paused')
    const page = fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html'), 'utf8')
    assert.match(page, /000682/)
    assert.match(page, /下跌/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '下跌时在页面标注下跌'), true)
    const followSettled = waitForSettled('remember agreement')
    const follow = {
      version: 1, kind: 'command', id: 'research-window-remember', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:01:00.000Z',
      payload: { clientMessageId: 'research-window-remember-client', content: [{ type: 'text', text: '请确认是否还记得下跌时在页面标注下跌。' }], autoStart: true },
    } as ClientCommand
    loop.validate(follow)
    loop.execute(follow, 2)
    assert.equal(await followSettled, 'completed')
    const mainRequests = requests.filter((request) => request.messages[0]?.content.includes('# Project Context'))
    assert.ok(mainRequests.length >= 3)
    const firstPrefix = mainRequests[0]!.messages[0]!.content.slice(0, mainRequests[0]!.messages[0]!.content.indexOf('# Project Context'))
    assert.equal(mainRequests[1]!.messages[0]!.content.slice(0, mainRequests[1]!.messages[0]!.content.indexOf('# Project Context')), firstPrefix)
    const measurement = loop.getCacheHitMeasurement()
    assert.ok(measurement.details.every((detail) => detail.status === 'returned'))
    assert.equal(measurement.totals.at(-1)?.runStatus, 'completed')
    assert.equal(fs.existsSync(path.join(project, '.capybara/cache-measurement.json')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('default budget research stays inside a provider-like token window and finishes the remember turn', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  let mainCount = 0
  const providerLike = (text: string) => {
    let ascii = 0
    let wide = 0
    for (const character of text) {
      if ((character.codePointAt(0) ?? 0) > 127) wide += 1
      else ascii += 1
    }
    return Math.ceil(wide + ascii / 3)
  }
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      const like = providerLike(JSON.stringify({ messages: request.messages, tools: request.tools }))
      assert.ok(like <= 14_000, `provider-like input ${like} exceeds the default window allowance`)
      if (request.messages[0]?.content.includes('# Project Context')) assert.equal(request.reasoningEffort, 'low')
      const organized = organizeResearchHistory(request)
      if (organized) return organized
      mainCount += 1
      if (mainCount === 1) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          usage: { inputTokens: like, outputTokens: 40, totalTokens: like + 40, cacheReadTokens: 0 },
          toolCalls: [{
            id: 'shape-research-app',
            name: 'update_research_application',
            arguments: {
              goal: '研究 000682 近一个月量价',
              agreements: ['下跌时在页面标注下跌'],
              pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
            },
          }],
        }
      }
      const current = researchBinding(request)
      const requestText = request.messages.map((message) => message.content).join('\n')
      assert.match(requestText, /下跌时在页面标注下跌/)
      if (mainCount === 2) return ask(request)
      return {
        provider: 'custom', model: 'glm-5.3-flash', finishReason: 'stop', raw: {},
        usage: { inputTokens: like, outputTokens: 30, totalTokens: like + 30, cacheReadTokens: 0 },
        text: JSON.stringify({
          envelopeVersion: 2, binding: current, decision: 'finish', userMessage: '仍记得下跌时在页面标注下跌。',
          actions: [], candidateDiffs: [], evidenceRequests: [], uncertainties: [], planProposal: null, waitSpec: null,
          completionCheck: { taskId: current.taskId, requiredActions: [], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], summary: '记得约定' },
        }),
      }
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project, sessionId: 'research-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
  })
  const waitForSettled = (label: string) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not settle: ${JSON.stringify(loop.exportState().snapshot.run)}`)), 20_000)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === 'failed') {
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(event.payload.failure?.message ?? `${label} failed`))
      } else if (event.payload.status === 'paused' || event.payload.status === 'completed') {
        clearTimeout(timer)
        unsubscribe()
        resolve(event.payload.status)
      }
    })
  })
  try {
    const firstSettled = waitForSettled('research write')
    const first = {
      version: 1, kind: 'command', id: 'research-provider-write', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:00:00.000Z',
      payload: { clientMessageId: 'research-provider-write-client', content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }], autoStart: true },
    } as ClientCommand
    loop.validate(first)
    loop.execute(first, 1)
    assert.equal(await firstSettled, 'paused')
    const page = fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html'), 'utf8')
    assert.match(page, /000682/)
    assert.match(page, /下跌/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '下跌时在页面标注下跌'), true)
    const followSettled = waitForSettled('remember agreement')
    const follow = {
      version: 1, kind: 'command', id: 'research-provider-remember', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:01:00.000Z',
      payload: { clientMessageId: 'research-provider-remember-client', content: [{ type: 'text', text: '请确认是否还记得下跌时在页面标注下跌。' }], autoStart: true },
    } as ClientCommand
    loop.validate(follow)
    loop.execute(follow, 2)
    assert.equal(await followSettled, 'completed')
    const mainRequests = requests.filter((request) => request.messages[0]?.content.includes('# Project Context'))
    assert.ok(mainRequests.length >= 3)
    const firstPrefix = mainRequests[0]!.messages[0]!.content.slice(0, mainRequests[0]!.messages[0]!.content.indexOf('# Project Context'))
    for (const request of mainRequests.slice(1)) {
      assert.equal(request.messages[0]!.content.slice(0, request.messages[0]!.content.indexOf('# Project Context')), firstPrefix)
    }
    const measurement = loop.getCacheHitMeasurement()
    assert.ok(measurement.details.length >= 3)
    assert.ok(measurement.details.every((detail) => detail.status === 'returned'))
    assert.equal(measurement.totals.at(-1)?.runStatus, 'completed')
    assert.equal(fs.existsSync(path.join(project, '.capybara/cache-measurement.json')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a research finish without status settles after the page and agreement are stored', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let mainCount = 0
  const incompleteFinish = (request: LlmChatRequest, userMessage: string, withBinding: boolean): LlmChatResponse => {
    const current = researchBinding(request)
    return {
      provider: 'custom', model: 'glm-5.3-flash', finishReason: 'stop', raw: {},
      usage: { inputTokens: 1200, outputTokens: 40, totalTokens: 1240, cacheReadTokens: mainCount > 2 ? 800 : 0 },
      text: JSON.stringify({
        ...(withBinding ? { binding: current } : {}),
        decision: 'finish',
        userMessage,
        completionCheck: {
          requiredActions: ['call:shape-research-app'],
          requiredEvidenceRefs: [],
          unresolvedUncertaintyIds: [],
          blocking: false,
        },
      }),
    }
  }
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const organized = organizeResearchHistory(request)
      if (organized) return organized
      mainCount += 1
      if (mainCount === 1) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{
            id: 'shape-research-app',
            name: 'update_research_application',
            arguments: {
              goal: '研究 000682 近一个月量价',
              agreements: ['下跌时在页面标注下跌'],
              pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
            },
          }],
        }
      }
      if (mainCount === 2) return ask(request)
      if (mainCount === 3) return incompleteFinish(request, '页面已更新，并记下下跌时在页面标注下跌。', false)
      return incompleteFinish(request, '仍记得下跌时在页面标注下跌。', true)
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project, sessionId: 'research-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
  })
  const waitForSettled = (label: string) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not settle: ${JSON.stringify(loop.exportState().snapshot.run)}`)), 20_000)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === 'failed') {
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(event.payload.failure?.message ?? `${label} failed`))
      } else if (event.payload.status === 'paused' || event.payload.status === 'completed') {
        clearTimeout(timer)
        unsubscribe()
        resolve(event.payload.status)
      }
    })
  })
  try {
    const firstSettled = waitForSettled('research write')
    const first = {
      version: 1, kind: 'command', id: 'research-statusless-write', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:00:00.000Z',
      payload: { clientMessageId: 'research-statusless-write-client', content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }], autoStart: true },
    } as ClientCommand
    loop.validate(first)
    loop.execute(first, 1)
    assert.equal(await firstSettled, 'paused')
    const page = fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html'), 'utf8')
    assert.match(page, /000682/)
    assert.match(page, /下跌/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '下跌时在页面标注下跌'), true)
    const finishSettled = waitForSettled('statusless finish')
    const finish = {
      version: 1, kind: 'command', id: 'research-statusless-finish', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:01:00.000Z',
      payload: { clientMessageId: 'research-statusless-finish-client', content: [{ type: 'text', text: '页面可以，结束这一轮。' }], autoStart: true },
    } as ClientCommand
    loop.validate(finish)
    loop.execute(finish, 2)
    assert.equal(await finishSettled, 'completed')
    const followSettled = waitForSettled('remember agreement')
    const follow = {
      version: 1, kind: 'command', id: 'research-statusless-remember', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:02:00.000Z',
      payload: { clientMessageId: 'research-statusless-remember-client', content: [{ type: 'text', text: '请确认是否还记得下跌时在页面标注下跌。' }], autoStart: true },
    } as ClientCommand
    loop.validate(follow)
    loop.execute(follow, 3)
    assert.equal(await followSettled, 'completed')
    const measurement = loop.getCacheHitMeasurement()
    assert.ok(measurement.details.length >= 1)
    assert.ok(measurement.details.every((detail) => detail.status === 'returned'))
    assert.equal(measurement.totals.at(-1)?.runStatus, 'completed')
    const exported = JSON.parse(fs.readFileSync(path.join(project, '.capybara/cache-measurement.json'), 'utf8')) as { details: unknown[]; totals: Array<{ runStatus: string }> }
    assert.ok(exported.details.length >= 1)
    assert.equal(exported.totals.at(-1)?.runStatus, 'completed')
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a remember-agreement turn accepts JSON-encoded agreements and stays within the history budget', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let mainCount = 0
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const organized = organizeResearchHistory(request)
      if (organized) return organized
      mainCount += 1
      if (mainCount === 1) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{
            id: 'shape-research-app',
            name: 'update_research_application',
            arguments: {
              goal: '研究 000682 近一个月量价',
              agreements: ['下跌时在页面标注下跌'],
              pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
            },
          }],
        }
      }
      if (mainCount === 2) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', finishReason: 'stop', raw: {},
          text: JSON.stringify({
            decision: 'finish', userMessage: '页面已更新。',
            completionCheck: { requiredActions: ['call:shape-research-app'], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], blocking: false },
          }),
        }
      }
      if (mainCount === 3) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{ id: 'agree-json', name: 'update_research_application', arguments: { agreements: '["下跌时在页面标注下跌"]' } }],
        }
      }
      if (mainCount === 4) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{ id: 'agree-json-en', name: 'update_research_application', arguments: { agreements: '["Mark decline on page when price falls"]' } }],
        }
      }
      if (mainCount === 5) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{ id: 'agree-invalid', name: 'update_research_application', arguments: { agreements: '下跌时在页面标注下跌' } }],
        }
      }
      if (mainCount < 14 && request.tools?.some((tool) => tool.name === 'search_resources')) {
        return {
          provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'tool_calls', raw: {},
          toolCalls: [{ id: `search-${mainCount}`, name: 'search_resources', arguments: { query: `research-${mainCount}`, kinds: ['tool'], limit: 2 } }],
        }
      }
      const requestText = request.messages.map((message) => message.content).join('\n')
      assert.match(requestText, /下跌时在页面标注下跌/)
      assert.match(requestText, /agreements must be non-empty strings/)
      return {
        provider: 'custom', model: 'glm-5.3-flash', finishReason: 'stop', raw: {},
        text: JSON.stringify({
          binding: researchBinding(request), decision: 'finish', userMessage: '仍记得下跌时在页面标注下跌。',
          completionCheck: { requiredActions: [], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], blocking: false },
        }),
      }
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project, sessionId: 'research-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
  })
  const waitForSettled = (label: string) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not settle: ${JSON.stringify(loop.exportState().snapshot.run)}`)), 20_000)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === 'failed') {
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(event.payload.failure?.message ?? `${label} failed`))
      } else if (event.payload.status === 'paused' || event.payload.status === 'completed') {
        clearTimeout(timer)
        unsubscribe()
        resolve(event.payload.status)
      }
    })
  })
  try {
    const firstSettled = waitForSettled('research write')
    loop.validate({
      version: 1, kind: 'command', id: 'research-json-write', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:00:00.000Z',
      payload: { clientMessageId: 'research-json-write-client', content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }], autoStart: true },
    } as ClientCommand)
    loop.execute({
      version: 1, kind: 'command', id: 'research-json-write', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:00:00.000Z',
      payload: { clientMessageId: 'research-json-write-client', content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }], autoStart: true },
    } as ClientCommand, 1)
    assert.equal(await firstSettled, 'completed')
    const followSettled = waitForSettled('remember agreement')
    const follow = {
      version: 1, kind: 'command', id: 'research-json-remember', type: 'chat.message.send',
      sessionId: 'research-session', timestamp: '2026-12-08T00:01:00.000Z',
      payload: { clientMessageId: 'research-json-remember-client', content: [{ type: 'text', text: '还记得上次约定吗？请继续按约定维护应用页面。' }], autoStart: true },
    } as ClientCommand
    loop.validate(follow)
    loop.execute(follow, 2)
    assert.equal(await followSettled, 'completed')
    const page = fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html'), 'utf8')
    assert.match(page, /000682/)
    assert.match(page, /下跌/)
    const agreements = loadResearchGoal(project)?.agreements.map((item) => item.text) ?? []
    assert.equal(agreements.includes('下跌时在页面标注下跌'), true)
    assert.equal(agreements.includes('Mark decline on page when price falls'), true)
    const measurement = loop.getCacheHitMeasurement()
    assert.ok(measurement.details.length >= 1)
    assert.equal(measurement.totals.at(-1)?.runStatus, 'completed')
    assert.equal(fs.existsSync(path.join(project, '.capybara/cache-measurement.json')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

function ask(request: LlmChatRequest): LlmChatResponse {
  const match = [...request.messages.map(message => message.content).join('\n').matchAll(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/g)].at(-1)
  assert.ok(match)
  const binding = JSON.parse(match[0]) as RuntimeRequestBinding
  return {
    provider: 'custom',
    model: 'loop-test',
    finishReason: 'stop',
    raw: {},
    text: JSON.stringify({
      envelopeVersion: 2,
      binding,
      decision: 'ask_user',
      userMessage: '请看应用页面。',
      actions: [{ kind: 'ask_user', question: '请看应用页面。', blockingTaskIds: [binding.taskId] }],
      planProposal: null,
      candidateDiffs: [],
      evidenceRequests: [],
      uncertainties: [],
      waitSpec: null,
      completionCheck: null,
    }),
  }
}
