import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ContextDocumentEngine } from '#core/context-document-engine'
import {
  addResearchAgreement,
  analyzeResearchSeries,
  declineDays,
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
import { createLlmService, LlmRequestError, type LlmChatRequest, type LlmChatResponse } from '#util/llm'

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

test('a truncated GLM-style response is repaired and the research loop still settles', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let calls = 0
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      calls += 1
      if (calls === 1) {
        assert.equal(request.maxTokens, 2_000)
        assert.equal(request.reasoningEffort, 'low')
        assert.deepEqual(request.thinking, { type: 'enabled' })
        return { provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'length', raw: {} }
      }
      const last = request.messages.at(-1)
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
      }, 'shape-after-truncation')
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
    const settled = waitForRun(loop, 15_000, 'truncated research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-truncated-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-truncated-message'), 1)
    await settled
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /研究 000682 近一个月量价/)
    assert.ok(calls >= 2)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a GLM-style finish can settle after citing tool receipts as evidence', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      if (last?.role === 'tool') {
        const match = request.messages.map(message => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
        assert.ok(match)
        const binding = JSON.parse(match[0]) as RuntimeRequestBinding
        return {
          provider: 'custom',
          model: 'glm-5.3-flash',
          finishReason: 'stop',
          raw: {},
          text: JSON.stringify({
            binding,
            decision: 'finish',
            userMessage: '已按约定更新行情应用页面。',
            completionCheck: {
              taskId: binding.taskId,
              requiredEvidenceRefs: ['call:shape-research-finish'],
              requiredActions: [],
              unresolvedUncertaintyIds: [],
              summary: '应用已写出页面',
            },
          }),
        }
      }
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
      }, 'shape-research-finish')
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
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 15_000, 'GLM-style finish did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-finish-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-finish-message'), 1)
    await settled
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /下跌/)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('bounded research tool rounds keep a user message for GLM', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      assert.equal(request.messages.some((message) => message.role === 'user' && message.content.trim()), true)
      if (requests.length <= 4) {
        return toolCall('update_research_application', {
          goal: '研究 000682 近一个月量价',
          agreements: ['下跌时在页面标注下跌'],
        }, `shape-keep-user-${requests.length}`)
      }
      const match = request.messages.map(message => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
      assert.ok(match)
      const binding = JSON.parse(match[0]) as RuntimeRequestBinding
      return {
        provider: 'custom',
        model: 'glm-5.3-flash',
        finishReason: 'stop',
        raw: {},
        text: JSON.stringify({
          envelopeVersion: 2,
          binding,
          decision: 'finish',
          userMessage: '已按约定更新行情应用页面。',
          actions: [],
          planProposal: null,
          candidateDiffs: [],
          evidenceRequests: [],
          uncertainties: [],
          waitSpec: null,
          completionCheck: { taskId: binding.taskId, requiredEvidenceRefs: [], requiredActions: [], unresolvedUncertaintyIds: [], summary: '应用已写出页面' },
        }),
      }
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
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 15_000, 'bounded research run dropped the user turn')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-keep-user-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-keep-user-message'), 1)
    await settled
    assert.ok(requests.length >= 5)
    assert.equal(requests.every((request) => request.messages.some((message) => message.role === 'user')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('restored user turns still fit the default input budget after a large latest tool round', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  let activeLoop: RuntimeLoop | undefined
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const mainRequest = (request.tools?.length ?? 0) > 0
        && request.messages.some((message) => message.role === 'user' && message.content.includes('请按我的研究目标更新行情应用'))
      if (!mainRequest) {
        return { provider: 'custom', model: 'glm-5.3-flash', text: '', finishReason: 'stop', raw: {} }
      }
      requests.push(request)
      assert.equal(request.messages.some((message) => message.role === 'user' && message.content.trim()), true)
      const body = JSON.stringify({
        messages: request.messages, tools: request.tools, responseFormat: request.responseFormat,
        reasoningEffort: request.reasoningEffort, thinking: request.thinking, maxTokens: request.maxTokens,
      })
      const inputTokens = Math.ceil(body.length / 4)
      assert.equal(inputTokens + 2_000 <= 16_000, true, `request exceeded the default window: ${inputTokens}`)
      const lastTool = [...request.messages].reverse().find((message) => message.role === 'tool')
      if (requests.length === 1) {
        return {
          ...toolCall('update_research_application', {
            goal: '研究 000682 近一个月量价',
            agreements: ['下跌时在页面标注下跌'],
          }, 'shape-budget-fit'),
          reasoningContent: '先写出应用，再读取大块观察记录。'.repeat(200),
        }
      }
      if (requests.length <= 6) {
        const artifacts = activeLoop?.exportState().snapshot.artifacts
        const items = Array.isArray(artifacts) ? artifacts : artifacts?.items
        const requestArtifact = [...(items ?? [])].reverse().find((item: { meta?: { kind?: string }; kind?: string }) => (item.meta?.kind ?? item.kind) === 'model-request')
        const artifactId = requestArtifact?.meta?.id ?? requestArtifact?.id
        assert.equal(typeof artifactId, 'string')
        return {
          ...toolCall('read_runtime_artifact', { artifact_id: artifactId, offset: 0, limit: 8000 }, `read-budget-fit-${requests.length}`),
          reasoningContent: '继续读取完整观察记录。'.repeat(200),
        }
      }
      const match = request.messages.map((message) => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
      assert.ok(match)
      const binding = JSON.parse(match[0]) as RuntimeRequestBinding
      return {
        provider: 'custom',
        model: 'glm-5.3-flash',
        finishReason: 'stop',
        raw: {},
        text: JSON.stringify({
          envelopeVersion: 2,
          binding,
          decision: 'finish',
          userMessage: '已按约定更新行情应用页面。',
          actions: [],
          planProposal: null,
          candidateDiffs: [],
          evidenceRequests: [],
          uncertainties: [],
          waitSpec: null,
          completionCheck: { taskId: binding.taskId, requiredEvidenceRefs: [], requiredActions: [], unresolvedUncertaintyIds: [], summary: '应用已写出页面' },
        }),
      }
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
  activeLoop = loop
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 15_000, 'bounded research run exceeded the default input budget')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-budget-fit-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-budget-fit-message'), 1)
    await settled
    assert.ok(requests.length >= 6)
    const later = requests.at(-1)!
    assert.equal(later.messages.some((message) => message.role === 'user'), true)
    assert.equal(requests.some((request) => request.messages.some((message) => message.role === 'tool')), true)
    assert.equal(later.messages.some((message) => message.role === 'tool'), true)
    assert.equal(requests.some((request) => request.messages.some((message) => message.role === 'user')
      && request.messages.some((message) => message.role === 'tool')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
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

function chatCommand(sessionId: string, text: string, id: string): ClientCommand {
  return {
    version: 1,
    kind: 'command',
    id,
    type: 'chat.message.send',
    sessionId,
    timestamp: '2026-12-08T00:00:00.000Z',
    payload: {
      clientMessageId: `${id}-client`,
      content: [{ type: 'text', text }],
      autoStart: true,
    },
  } as ClientCommand
}

function waitForRun(loop: RuntimeLoop, timeoutMs: number, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: ${JSON.stringify(loop.exportState().snapshot.run)}`)), timeoutMs)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === 'failed') {
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(event.payload.failure?.message ?? `${label} failed`))
      } else if (event.payload.status === 'paused' || event.payload.status === 'completed') {
        clearTimeout(timer)
        unsubscribe()
        resolve()
      }
    })
  })
}

async function waitFor<T>(label: string, timeoutMs: number, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(label)
}

function researchPagePath(project: string): string {
  return path.join(project, '.capybara', 'applications', 'market-research', 'pages', 'index.html')
}

function toolCall(name: string, args: Record<string, unknown>, id: string): LlmChatResponse {
  return {
    provider: 'custom',
    model: 'loop-test',
    text: '',
    finishReason: 'tool_calls',
    raw: {},
    toolCalls: [{ id, name, arguments: args }],
  }
}

test('an application callback writes the result back to the page and to context, and a later turn remembers it', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const laterSystems: string[] = []
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user' && !message.name)?.content ?? ''
      if (last?.role === 'tool') return ask(request)
      if (/应用回叫|回叫类型/.test(userText)) {
        return toolCall('update_research_application', {
          agreements: ['回调后在页面写明已处理'],
          rules: ['回调后重新分析'],
          pages: [{ page_id: 'home', title: '回调后的研究页', sections: ['goal', 'agreements', 'summary', 'data'] }],
        }, 'callback-shape')
      }
      if (/还记得上次约定/.test(userText)) {
        const rendered = request.messages.map((message) => message.content).join('\n')
        laterSystems.push(rendered)
        assert.match(rendered, /下跌时在页面标注下跌/)
        assert.match(rendered, /回调后在页面写明已处理/)
        return ask(request)
      }
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-research-app')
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
    const first = waitForRun(loop, 15_000, 'initial research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'), 1)
    await first
    const pageUrl = await waitFor('application page was not served', 5_000, async () => {
      const htmlPath = researchPagePath(project)
      if (!fs.existsSync(htmlPath)) return undefined
      const stateFile = path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json')
      const latest = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { pageUrl?: string }
      return latest.pageUrl
    })
    const before = fs.readFileSync(researchPagePath(project), 'utf8')
    assert.match(before, /下跌时在页面标注下跌/)
    assert.equal(before.includes('回调后在页面写明已处理'), false)
    const callbackSettled = waitForRun(loop, 15_000, 'callback run did not settle')
    const response = await fetch(`${pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    const payload = await response.json() as { started?: boolean; detail?: string }
    assert.equal(payload.started, true)
    assert.equal((payload.detail ?? '').includes('已收到来自'), false)
    await callbackSettled
    const after = fs.readFileSync(researchPagePath(project), 'utf8')
    assert.match(after, /回调后的研究页/)
    assert.match(after, /回调后在页面写明已处理/)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /回调后在页面写明已处理/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '回调后在页面写明已处理'), true)
    const later = waitForRun(loop, 15_000, 'later turn did not settle')
    loop.validate(chatCommand('research-session', '还记得上次约定吗？请继续按约定维护应用。', 'research-later-message'))
    loop.execute(chatCommand('research-session', '还记得上次约定吗？请继续按约定维护应用。', 'research-later-message'), 2)
    await later
    assert.equal(laterSystems.length > 0, true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('default context organization continues after the research tool result', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      const last = request.messages.at(-1)
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-with-default-organization')
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
    applicationHost: async () => ({ ok: true, action: 'status' }),
    browserHost: async () => ({ ok: true }),
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 20_000, 'default organization research run did not settle')
    const instruction = `研究目标已写入项目（修订 1）：研究 000682 近一个月量价，下跌时在页面标注下跌\n请调用 update_research_application，根据这个目标创建或更新行情应用：调整页面和规则，让应用自己拉数、分析并写出可读页面。不要只重复运行固定模板。约定要写入项目上下文。我从应用页面看结果。\n${'请继续按这个研究目标维护应用页面。'.repeat(150)}`
    loop.validate(chatCommand('research-session', instruction, 'research-default-organization'))
    loop.execute(chatCommand('research-session', instruction, 'research-default-organization'), 1)
    await settled
    assert.equal(loop.exportState().snapshot.run.status === 'failed', false, loop.exportState().snapshot.run.failure?.message ?? 'research run failed')
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /000682/)
    assert.equal(requests.length >= 2, true)
    const firstEstimate = Math.ceil(JSON.stringify({ messages: requests[0]!.messages, tools: requests[0]!.tools ?? [] }).length / 4)
    assert.equal(firstEstimate <= 13_872, true, `first request used ${firstEstimate} tokens`)
    const followUp = requests[1]!
    const estimated = Math.ceil(JSON.stringify({ messages: followUp.messages, tools: followUp.tools ?? [] }).length / 4)
    assert.equal(estimated <= 14_000, true, `follow-up request used ${estimated} tokens`)
    assert.equal(followUp.messages.some((message) => message.role === 'user' && message.content.includes('研究目标已写入项目')), true)
    assert.equal(followUp.messages.some((message) => message.role === 'tool'), true)
    assert.match(followUp.messages[0]?.content ?? '', /context projection truncated|下跌时在页面标注下跌|研究目标/)
    const storedTool = loop.exportState().contextHistory?.messages.find((entry) => entry.message.role === 'tool')
    assert.match(storedTool?.message.content ?? '', /下跌时在页面标注下跌/)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a research follow-up under the organization estimate still fits the serialized window', { timeout: 30_000 }, async () => {
  const bodies: number[] = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    bodies.push(Math.ceil(raw.length / 4))
    const payload = JSON.parse(raw) as { stream?: boolean; messages?: Array<{ role?: string }> }
    const toolRound = payload.messages?.at(-1)?.role === 'tool'
    const decoded = raw.replace(/\\"/g, '"')
    const bindingMatch = decoded.match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
    assert.ok(bindingMatch)
    const binding = JSON.parse(bindingMatch[0]) as RuntimeRequestBinding
    const message = toolRound
      ? { role: 'assistant', content: JSON.stringify({ envelopeVersion: 2, binding, decision: 'ask_user', userMessage: '请看应用页面。', actions: [{ kind: 'ask_user', question: '请看应用页面。', blockingTaskIds: [binding.taskId] }], planProposal: null, candidateDiffs: [], evidenceRequests: [], uncertainties: [], waitSpec: null, completionCheck: null }) }
      : { role: 'assistant', content: '', tool_calls: [{ id: 'shape', type: 'function', function: { name: 'update_research_application', arguments: JSON.stringify({ goal: '研究 000682 近一个月量价', agreements: ['下跌时在页面标注下跌'], pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }] }) } }] }
    const response = { id: 'probe', model: 'glm-5.3-flash', choices: [{ index: 0, finish_reason: toolRound ? 'stop' : 'tool_calls', message, delta: message }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }
    if (payload.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`)
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(response))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm = createLlmService({ provider: 'custom', protocol: 'chat-completions', model: 'glm-5.3-flash', baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 5_000, maxRetries: 0 })
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    applicationHost: async () => ({ ok: true }),
    browserHost: async () => ({ ok: true }),
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 20_000, 'serialized research follow-up did not settle')
    const instruction = `研究目标已写入项目（修订 1）：研究 000682 近一个月量价，下跌时在页面标注下跌\n请调用 update_research_application。\n${'请继续按这个研究目标维护应用页面。'.repeat(67)}`
    loop.validate(chatCommand('research-session', instruction, 'research-serialized-window'))
    loop.execute(chatCommand('research-session', instruction, 'research-serialized-window'), 1)
    await settled
    assert.equal(loop.exportState().snapshot.run.failure?.code === 'RUNTIME_MODEL_CONTEXT_WINDOW', false, loop.exportState().snapshot.run.failure?.message ?? '')
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    assert.equal(bodies.length >= 2, true)
    assert.equal(bodies.every((tokens) => tokens + 2_000 <= 16_000), true, `serialized bodies ${bodies.join(',')}`)
    const followUpArtifact = [...loop.exportState().artifacts].reverse().find((artifact) => artifact.meta.label.startsWith('Model request · step'))
    assert.ok(followUpArtifact)
    const followUpContent = followUpArtifact.value as { messages: Array<{ role: string; content: string }>; tools?: unknown[] }
    const lifecycle = Math.ceil(JSON.stringify({ messages: followUpContent.messages, tools: followUpContent.tools ?? [] }).length / 4)
    assert.equal(lifecycle <= 13_872, true, `follow-up lifecycle estimate ${lifecycle}`)
    assert.equal(bodies[1]! > lifecycle, true, `serialized ${bodies[1]} lifecycle ${lifecycle}`)
    const storedTool = loop.exportState().contextHistory?.messages.find((entry) => entry.message.role === 'tool')
    assert.match(storedTool?.message.content ?? '', /下跌时在页面标注下跌/)
  } finally {
    loop.close()
    server.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('research continues after organization commits entries that do not fit the projection', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const requests: LlmChatRequest[] = []
  let organized = 0
  const organizer: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'organizer-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      organized += 1
      const input = JSON.parse(request.messages[1]!.content) as {
        snapshotId: string
        sources: Array<{ id: string; origin?: string; text?: string; hostMetadata?: boolean }>
        canProposeCoverage?: boolean
        coverageGroups?: Array<{ id: string }>
        retainedMessageIds?: string[]
        previousProposalKeys?: string[]
      }
      const observations: Array<Record<string, unknown>> = []
      const diffProposals: Array<Record<string, unknown>> = []
      const archiveProposals: Array<Record<string, unknown>> = []
      for (const [index, source] of input.sources.entries()) {
        if (source.origin === 'tool' && source.text) {
          observations.push({ id: `obs-${index}`, sourceRefs: [source.id], normalizedContent: `${'组织后的研究记录。'.repeat(1800)}${source.text.slice(0, 80)}` })
          diffProposals.push({ scope: 'session', sourceObservationId: `obs-${index}`, operation: 'add_entry', headingPath: ['研究记录'], idempotencyKey: `${input.snapshotId}:diff:${index}` })
        } else if (source.origin !== 'user') {
          archiveProposals.push({ id: `${input.snapshotId}:archive:${index}`, sourceRefs: [source.id], reason: '原始执行轨迹保持可召回' })
        }
      }
      return {
        provider: 'custom', model: 'organizer-test', raw: {}, finishReason: 'stop',
        text: JSON.stringify({
          organizationVersion: 1, snapshotId: input.snapshotId, mode: 'organize', observations, diffProposals, archiveProposals,
          recallProposals: [], uncertainties: [],
          coverageProposal: input.canProposeCoverage ? {
            groupIds: (input.coverageGroups ?? []).map((group) => group.id),
            retainedMessageIds: input.retainedMessageIds ?? [],
            proposalKeys: [...(input.previousProposalKeys ?? []), ...diffProposals.map((proposal) => proposal.idempotencyKey), ...archiveProposals.map((proposal) => proposal.id)],
          } : null,
        }),
      }
    },
  }
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(request)
      const last = request.messages.at(-1)
      if (requests.length === 1) {
        return toolCall('update_research_application', {
          goal: '研究 000682 近一个月量价',
          agreements: ['下跌时在页面标注下跌'],
          pages: [{ page_id: 'home', title: '000682 量价研究应用', sections: ['goal', 'decline', 'data'] }],
        }, 'shape-before-organization')
      }
      if (last?.role === 'tool' && requests.length <= 4) {
        const artifactId = [...(request.messages)].reverse().find((message) => message.role === 'tool')?.content.match(/"artifact_id":"([^"]+)"/)?.[1]
          ?? [...(request.messages)].reverse().find((message) => message.role === 'tool')?.content.match(/artifact-[a-z0-9-]+/)?.[0]
        if (artifactId) return toolCall('read_runtime_artifact', { artifact_id: artifactId, offset: 0, limit: 40 }, `read-page-${requests.length}`)
      }
      return ask(request)
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    contextOrganization: { enabled: true, minGroups: 2, llm: organizer },
    marketResearchProviders: { marketData: fallingBars },
    applicationHost: async () => ({ ok: true }),
    browserHost: async () => ({ ok: true }),
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 20_000, 'organized research follow-up did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-organization-projection'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-organization-projection'), 1)
    await settled
    assert.equal(organized > 0, true)
    assert.equal((loop.exportState().contextHistory?.coverage.coveredThrough ?? 0) > 0, true)
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /000682/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '下跌时在页面标注下跌'), true)
    assert.equal(loop.exportState().snapshot.run.failure?.code === 'CONTEXT_REQUIRED_INFORMATION_NOT_PROJECTED', false)
    const storedEntries = loop.exportState().contextDocument?.information ?? []
    assert.equal(storedEntries.some((entry) => entry.body.includes('组织后的研究记录。'.repeat(20)) && !entry.body.includes('projected excerpt')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('decline days are marked even when the period finishes higher', async () => {
  const bars = [
    { date: '2026-11-01', open: 10, high: 10, low: 9, close: 10, volume: 100 },
    { date: '2026-11-02', open: 10, high: 10, low: 8, close: 9, volume: 120 },
    { date: '2026-11-03', open: 9, high: 12, low: 9, close: 11, volume: 140 },
  ]
  assert.deepEqual(declineDays(bars).map((day) => day.date), ['2026-11-02'])
  const analysis = analyzeResearchSeries({
    ticker: '000682',
    bars,
    rules: [],
    agreements: [],
    goalStatement: '研究 000682 近一个月量价，下跌时在页面标注下跌',
  })
  assert.equal(analysis.recommendation.stance, 'negative')
  assert.match(analysis.summary, /2026-11-02/)
  assert.equal(analysis.summary.includes('本段没有下跌'), false)
})

test('a rejected research evidence diff still stores the goal agreement and finishes', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let loop: RuntimeLoop
  let proposedEvidenceDiff = false
  let sawEvidenceRejection = false
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      const rendered = request.messages.map((message) => message.content).join('\n')
      if (rendered.includes('EVIDENCE_NOT_FOUND') || rendered.includes('EVIDENCE_NOT_BOUND')) sawEvidenceRejection = true
      if (proposedEvidenceDiff) return ask(request)
      if (last?.role === 'tool') {
        proposedEvidenceDiff = true
        const projection = loop.exportState().contextDocumentProjections?.at(-1)
        const candidateId = loop.exportState().contextDocument?.candidates.find((candidate) => candidate.evidenceRefs.length > 0 && (!projection?.[1]?.sourceCandidateIds?.length || projection[1].sourceCandidateIds.includes(candidate.id)))?.id
        assert.ok(candidateId, JSON.stringify({ projection: projection?.[1]?.sourceCandidateIds, candidates: loop.exportState().contextDocument?.candidates.map((candidate) => candidate.id) }))
        return unboundResearchEvidenceDiff(request, candidateId)
      }
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价，下跌时在页面标注下跌',
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-without-agreement-list')
    },
  }
  loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    contextOrganization: { enabled: false },
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 20_000, 'evidence rejection did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-evidence-rejection'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-evidence-rejection'), 1)
    await settled
    assert.equal(sawEvidenceRejection, true)
    assert.equal(loop.exportState().snapshot.run.failure?.code === 'EVIDENCE_NOT_FOUND', false)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text.includes('下跌时在页面标注下跌')), true)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /下跌时在页面标注下跌/)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /下跌/)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a rule change callback updates the application instead of asking the human to restate the page', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let sawRestateRepair = false
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user' && !message.name)?.content ?? ''
      const rendered = request.messages.map((message) => message.content).join('\n')
      if (/应用回叫|回叫类型/.test(rendered) && last?.role !== 'tool') {
        if (rendered.includes('Do not ask the human to restate')) {
          sawRestateRepair = true
          return toolCall('update_research_application', {
            agreements: ['回调后在页面写明已处理'],
            rules: ['回调后重新分析'],
            pages: [{ page_id: 'home', title: '回调后的研究页', sections: ['goal', 'agreements', 'summary', 'data'] }],
          }, 'callback-shape-after-restate')
        }
        const match = request.messages.map(message => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
        assert.ok(match)
        const binding = JSON.parse(match[0]) as RuntimeRequestBinding
        return {
          provider: 'custom', model: 'loop-test', finishReason: 'stop', raw: {},
          text: JSON.stringify({
            envelopeVersion: 2, binding, decision: 'ask_user',
            userMessage: '应用页面要求的规则调整具体是什么？请粘贴页面说明原文或要点，以便我更新研究规则并写入项目上下文。',
            actions: [{ kind: 'ask_user', question: '请粘贴页面说明原文', blockingTaskIds: [binding.taskId] }],
            planProposal: null, candidateDiffs: [], evidenceRequests: [], uncertainties: [], waitSpec: null, completionCheck: null,
          }),
        }
      }
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-before-callback')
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
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const first = waitForRun(loop, 15_000, 'initial research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-before-restate'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-before-restate'), 1)
    await first
    const pageUrl = JSON.parse(fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json'), 'utf8')) as { pageUrl?: string }
    assert.equal(typeof pageUrl.pageUrl, 'string')
    const response = await fetch(`${pageUrl.pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    await waitFor('callback page was not updated', 15_000, async () => {
      const html = fs.existsSync(researchPagePath(project)) ? fs.readFileSync(researchPagePath(project), 'utf8') : ''
      return html.includes('回调后在页面写明已处理') ? html : undefined
    })
    assert.equal(sawRestateRepair, true)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /回调后在页面写明已处理/)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /回调后在页面写明已处理/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text === '回调后在页面写明已处理'), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a rule change callback writes back before context organization', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let callbackStarted = false
  let organizerDuringCallback = false
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const rendered = request.messages.map((message) => message.content).join('\n')
      if (/context organizer|Context organizer|上下文组织/i.test(rendered)) {
        if (callbackStarted) organizerDuringCallback = true
        return { provider: 'custom', model: 'loop-test', finishReason: 'stop', raw: {}, text: '{}' }
      }
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user' && !message.name)?.content ?? ''
      if (/应用回叫|回叫类型/.test(userText) || /应用回叫|回叫类型/.test(rendered)) {
        callbackStarted = true
        return ask(request)
      }
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-before-immediate-callback')
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const first = waitForRun(loop, 15_000, 'initial research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-before-immediate-callback'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-before-immediate-callback'), 1)
    await first
    const latest = JSON.parse(fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json'), 'utf8')) as { pageUrl?: string }
    assert.equal(typeof latest.pageUrl, 'string')
    const response = await fetch(`${latest.pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    await waitFor('callback writeback missing', 15_000, async () => {
      const html = fs.existsSync(researchPagePath(project)) ? fs.readFileSync(researchPagePath(project), 'utf8') : ''
      const context = loop.exportState().snapshot.projectContextDocumentMarkdown ?? ''
      return html.includes('回调已处理') && context.includes('回调已处理') ? html : undefined
    })
    assert.equal(organizerDuringCallback, false)
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /回调已处理/)
    assert.equal(loadResearchGoal(project)?.agreements.some((item) => item.text.includes('回调已处理')), true)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a research page without a title still writes the application page', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-without-title')
    },
  }
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const settled = waitForRun(loop, 15_000, 'untitled research page did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-untitled-page'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-untitled-page'), 1)
    await settled
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    const shaped = JSON.parse(fs.readFileSync(path.join(project, '.capybara', 'applications', 'market-research', 'application.json'), 'utf8')) as { pages: Array<{ pageId: string; title: string }> }
    assert.equal(shaped.pages[0]?.pageId, 'home')
    assert.equal(shaped.pages[0]?.title, 'home')
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a research callback settles when finish omits completionCheck after the writeback', { timeout: 30_000 }, async () => {
  await assertCallbackSettles((request, binding) => ({
    provider: 'custom',
    model: 'loop-test',
    finishReason: 'stop',
    raw: {},
    text: JSON.stringify({
      binding,
      decision: 'finish',
      userMessage: '回调已处理，页面和上下文都已写回。',
      completionCheck: null,
    }),
  }))
})

test('a research callback settles when continue only restates the completed writeback', { timeout: 30_000 }, async () => {
  await assertCallbackSettles((request, binding) => ({
    provider: 'custom',
    model: 'loop-test',
    finishReason: 'stop',
    raw: {},
    text: JSON.stringify({
      envelopeVersion: 2,
      binding,
      decision: 'continue',
      userMessage: '回调已经交付，页面和上下文都已写回。',
      actions: [],
      planProposal: null,
      candidateDiffs: [],
      evidenceRequests: [],
      uncertainties: [],
      waitSpec: null,
      completionCheck: null,
    }),
  }))
})

test('a research callback settles after an out-of-scope propose_diff when the agreement is already written', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  let sawScopeRepair = false
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user' && !message.name)?.content ?? ''
      const rendered = request.messages.map((message) => message.content).join('\n')
      if (rendered.includes('CANDIDATE_NOT_IN_PROJECT_SCOPE')) {
        sawScopeRepair = true
        const match = request.messages.map(message => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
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
            decision: 'finish',
            userMessage: '回调已处理，约定已在项目上下文中。',
            actions: [],
            planProposal: null,
            candidateDiffs: [],
            evidenceRequests: [],
            uncertainties: [],
            waitSpec: null,
            completionCheck: {
              taskId: binding.taskId,
              requiredEvidenceRefs: [],
              requiredActions: [],
              unresolvedUncertaintyIds: [],
              summary: '回调已处理，约定已在项目上下文中。',
            },
          }),
        }
      }
      if (last?.role === 'tool' && /应用回叫|回叫类型/.test(userText)) {
        return outOfScopeResearchDiff(request, '回调后在页面写明已处理')
      }
      if (/应用回叫|回叫类型/.test(userText)) {
        return toolCall('update_research_application', {
          agreements: ['回调后在页面写明已处理'],
          pages: [{ page_id: 'home', title: '回调后的研究页', sections: ['goal', 'agreements', 'summary', 'data'] }],
        }, 'callback-scope-shape')
      }
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-research-app')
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
    const first = waitForRun(loop, 15_000, 'initial research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'), 1)
    await first
    const pageUrl = await waitFor('application page was not served', 5_000, async () => {
      const stateFile = path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json')
      if (!fs.existsSync(stateFile)) return undefined
      const latest = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { pageUrl?: string }
      return latest.pageUrl
    })
    const callbackSettled = waitForRun(loop, 15_000, 'callback run did not settle after the out-of-scope diff')
    const response = await fetch(`${pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    await callbackSettled
    assert.equal(sawScopeRepair, true)
    assert.equal(loop.exportState().snapshot.run.status, 'completed')
    assert.match(fs.readFileSync(researchPagePath(project), 'utf8'), /回调后在页面写明已处理/)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /回调后在页面写明已处理/)
    assert.equal((loop.exportState().snapshot.projectContextDocumentMarkdown ?? '').includes('candidate-e15a1459-1896-43c7-adb9-0ab86bdaa172'), false)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('an out-of-scope propose_diff does not settle a research callback when the proposed agreement is missing', { timeout: 30_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const missingBody = '这条约定还没有写入项目上下文'
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user' && !message.name)?.content ?? ''
      if (request.messages.some((message) => message.content.includes('CANDIDATE_NOT_IN_PROJECT_SCOPE'))
        || (last?.role === 'tool' && /应用回叫|回叫类型/.test(userText))) {
        return outOfScopeResearchDiff(request, missingBody)
      }
      if (/应用回叫|回叫类型/.test(userText)) {
        return toolCall('update_research_application', {
          agreements: ['回调后在页面写明已处理'],
          pages: [{ page_id: 'home', title: '回调后的研究页', sections: ['goal', 'agreements', 'summary', 'data'] }],
        }, 'callback-missing-shape')
      }
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-research-app')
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
    const first = waitForRun(loop, 15_000, 'initial research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'), 1)
    await first
    const pageUrl = await waitFor('application page was not served', 5_000, async () => {
      const stateFile = path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json')
      if (!fs.existsSync(stateFile)) return undefined
      const latest = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { pageUrl?: string }
      return latest.pageUrl
    })
    const callbackFailed = waitForRunFailure(loop, 20_000, 'missing agreement diff settled the callback')
    const response = await fetch(`${pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    await callbackFailed
    const failure = loop.exportState().snapshot.run.failure
    assert.equal(failure?.code, 'RUNTIME_CONTEXT_DIFF_CANDIDATE_SCOPE')
    assert.equal((loop.exportState().snapshot.projectContextDocumentMarkdown ?? '').includes(missingBody), false)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /回调后在页面写明已处理/)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

test('a finish without completionCheck does not settle before the research writeback', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const match = request.messages.map(message => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
      assert.ok(match)
      return {
        provider: 'custom',
        model: 'loop-test',
        finishReason: 'stop',
        raw: {},
        text: JSON.stringify({
          envelopeVersion: 2,
          binding: JSON.parse(match[0]),
          decision: 'finish',
          userMessage: '还没有更新应用。',
          actions: [],
          planProposal: null,
          candidateDiffs: [],
          evidenceRequests: [],
          uncertainties: [],
          waitSpec: null,
          completionCheck: null,
        }),
      }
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
    setResearchGoal(project, { statement: '研究 000682 近一个月量价', updatedBy: 'human' })
    const failed = waitForRunFailure(loop, 15_000, 'incomplete finish settled without a writeback')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-incomplete-finish'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-incomplete-finish'), 1)
    await failed
    assert.equal(fs.existsSync(researchPagePath(project)), false)
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

async function assertCallbackSettles(finish: (request: LlmChatRequest, binding: RuntimeRequestBinding) => LlmChatResponse): Promise<void> {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user' && !message.name)?.content ?? ''
      if (last?.role === 'tool') {
        const match = request.messages.map(message => message.content).join('\n').match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
        assert.ok(match)
        return finish(request, JSON.parse(match[0]) as RuntimeRequestBinding)
      }
      if (/应用回叫|回叫类型/.test(userText)) {
        return toolCall('update_research_application', {
          agreements: ['回调后在页面写明已处理'],
          pages: [{ page_id: 'home', title: '回调后的研究页', sections: ['goal', 'agreements', 'summary', 'data'] }],
        }, 'callback-settle-shape')
      }
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      }, 'shape-research-app')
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
    const first = waitForRun(loop, 15_000, 'initial research run did not settle')
    loop.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'))
    loop.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'), 1)
    await first
    const pageUrl = await waitFor('application page was not served', 5_000, async () => {
      const stateFile = path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json')
      if (!fs.existsSync(stateFile)) return undefined
      const latest = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { pageUrl?: string }
      return latest.pageUrl
    })
    const callbackSettled = waitForRun(loop, 15_000, 'callback run did not settle')
    const response = await fetch(`${pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    await callbackSettled
    const page = fs.readFileSync(researchPagePath(project), 'utf8')
    assert.match(page, /回调后在页面写明已处理/)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /回调后在页面写明已处理/)
    assert.equal(loop.exportState().snapshot.run.status, 'completed')
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
}

function waitForRunFailure(loop: RuntimeLoop, timeoutMs: number, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: ${JSON.stringify(loop.exportState().snapshot.run)}`)), timeoutMs)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === 'failed') {
        clearTimeout(timer)
        unsubscribe()
        resolve()
      } else if (event.payload.status === 'completed') {
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(label))
      }
    })
  })
}

test('reconnecting a session restores the research application page and its agent callback', { timeout: 20_000 }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'loop-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      const last = request.messages.at(-1)
      if (last?.role === 'tool') return ask(request)
      return toolCall('update_research_application', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
      }, 'shape-research-app')
    },
  }
  const first = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    contextOrganization: { enabled: false },
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    const settled = waitForRun(first, 15_000, 'initial research run did not settle')
    first.validate(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'))
    first.execute(chatCommand('research-session', '请按我的研究目标更新行情应用。', 'research-goal-message'), 1)
    await settled
    first.close()
    await closeMarketResearchApplications()
    const restored = new RuntimeLoop({
      projectDir: project,
      sessionId: 'research-session',
      llm,
      stepDelayMs: 0,
      streamDelayMs: 0,
      contextOrganization: { enabled: false },
      marketResearchProviders: { marketData: fallingBars },
    })
    try {
      const pageUrl = await waitFor('restored application page was not served', 5_000, async () => {
        const latestFile = path.join(project, '.capybara', 'applications', 'market-research', 'state', 'latest.json')
        if (!fs.existsSync(latestFile)) return undefined
        const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8')) as { pageUrl?: string }
        if (!latest.pageUrl) return undefined
        try {
          const page = await fetch(latest.pageUrl)
          return page.ok ? latest.pageUrl : undefined
        } catch {
          return undefined
        }
      })
      const page = await fetch(pageUrl)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /研究 000682 近一个月量价/)
      const called = waitForRun(restored, 15_000, 'restored callback run did not settle')
      const response = await fetch(`${pageUrl}api/call-agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'reanalyze', text: '请按当前约定再分析一次' }),
      })
      assert.equal(response.status, 202)
      await called
    } finally {
      restored.close()
    }
  } finally {
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

const liveGlmKey = process.env.BIGMODEL_API_KEY?.trim()

test('a live GLM turn can shape the research application and remember the agreement', { timeout: 400_000, skip: !liveGlmKey }, async () => {
  const project = temporaryProject()
  initializeProjectDirectory(project)
  const llm = createLlmService({
    provider: 'custom',
    protocol: 'chat-completions',
    model: 'glm-5.3-flash',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: liveGlmKey,
    timeoutMs: 60_000,
    maxRetries: 1,
  })
  const loop = new RuntimeLoop({
    projectDir: project,
    sessionId: 'research-live-session',
    llm,
    stepDelayMs: 0,
    streamDelayMs: 0,
    contextOrganization: { enabled: false },
    marketResearchProviders: { marketData: fallingBars },
  })
  try {
    setResearchGoal(project, { statement: '研究 000682 近一个月量价，下跌时在页面标注下跌', updatedBy: 'human' })
    const first = waitForRun(loop, 180_000, 'live research run did not settle')
    const instruction = '研究目标已写入项目：研究 000682 近一个月量价，下跌时在页面标注下跌。请调用 update_research_application，根据这个目标创建或更新行情应用，把约定「下跌时在页面标注下跌」写入 agreements，并让应用自己写出页面。不要只在聊天里总结。'
    loop.validate(chatCommand('research-live-session', instruction, 'research-live-goal'))
    loop.execute(chatCommand('research-live-session', instruction, 'research-live-goal'), 1)
    await first
    assert.equal(fs.existsSync(researchPagePath(project)), true)
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /下跌时在页面标注下跌|000682/)
    const later = waitForRun(loop, 180_000, 'live later turn did not settle')
    loop.validate(chatCommand('research-live-session', '还记得上次约定吗？请继续按约定维护应用页面。', 'research-live-later'))
    loop.execute(chatCommand('research-live-session', '还记得上次约定吗？请继续按约定维护应用页面。', 'research-live-later'), 2)
    await later
    assert.match(loop.exportState().snapshot.projectContextDocumentMarkdown ?? '', /000682/)
  } catch (error) {
    if (error instanceof LlmRequestError) {
      throw new Error(`live GLM call failed: ${error.message.replaceAll(liveGlmKey ?? '', '[redacted]')}`)
    }
    throw error
  } finally {
    loop.close()
    await closeMarketResearchApplications()
    fs.rmSync(project, { recursive: true, force: true })
  }
})

function unboundResearchEvidenceDiff(request: LlmChatRequest, candidateId: string): LlmChatResponse {
  const rendered = request.messages.map((message) => message.content).join('\n')
  const bindingMatch = [...request.messages.map(message => message.content).join('\n').matchAll(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/g)].at(-1)
  assert.ok(bindingMatch)
  const project = [...rendered.matchAll(/<!-- capybara:context-binding data=(\{.*?\}) -->/g)]
    .map((match) => JSON.parse(match[1]!) as { scope?: string; documentId: string; baseRevision: number; projectionId: string; projectionHash: string })
    .filter((item) => item.scope === 'session')
    .at(-1)
  assert.ok(project)
  return {
    provider: 'custom',
    model: 'loop-test',
    finishReason: 'stop',
    raw: {},
    text: JSON.stringify({
      envelopeVersion: 2,
      binding: JSON.parse(bindingMatch[0]),
      decision: 'propose_diff',
      userMessage: '把研究约定写入项目上下文。',
      actions: [],
      planProposal: null,
      candidateDiffs: [{
        scope: 'session',
        documentId: project.documentId,
        baseRevision: project.baseRevision,
        projectionId: project.projectionId,
        projectionHash: project.projectionHash,
        target: { section: 'information', headingPath: ['行情研究约定'] },
        operation: 'add_entry',
        payload: { body: '下跌时在页面标注下跌', evidenceRefs: ['evidence-not-on-this-candidate'] },
        candidateId,
        idempotencyKey: 'research-evidence-not-bound',
      }],
      evidenceRequests: [],
      uncertainties: [],
      waitSpec: null,
      completionCheck: null,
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

function outOfScopeResearchDiff(request: LlmChatRequest, body: string): LlmChatResponse {
  const rendered = request.messages.map((message) => message.content).join('\n')
  const bindingMatch = [...request.messages.map(message => message.content).join('\n').matchAll(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/g)].at(-1)
  assert.ok(bindingMatch)
  const project = [...rendered.matchAll(/<!-- capybara:context-binding data=(\{.*?\}) -->/g)]
    .map((match) => JSON.parse(match[1]!) as { scope?: string; documentId: string; baseRevision: number; projectionId: string; projectionHash: string })
    .filter((item) => item.scope === 'project')
    .at(-1)
  assert.ok(project)
  return {
    provider: 'custom',
    model: 'loop-test',
    finishReason: 'stop',
    raw: {},
    text: JSON.stringify({
      envelopeVersion: 2,
      binding: JSON.parse(bindingMatch[0]),
      decision: 'propose_diff',
      userMessage: '把回调约定写入项目上下文。',
      actions: [],
      planProposal: null,
      candidateDiffs: [{
        scope: 'project',
        documentId: project.documentId,
        baseRevision: project.baseRevision,
        projectionId: project.projectionId,
        projectionHash: project.projectionHash,
        target: { section: 'information', headingPath: ['行情研究约定'] },
        operation: 'add_entry',
        payload: { body, evidenceRefs: ['evidence-not-in-project'] },
        candidateId: 'candidate-e15a1459-1896-43c7-adb9-0ab86bdaa172',
        idempotencyKey: 'rule-change-agreement-callback-processed-v3',
      }],
      evidenceRequests: [],
      uncertainties: [],
      waitSpec: null,
      completionCheck: null,
    }),
  }
}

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
