const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { createBackendRuntimeManager } = require('../electron/backend-runtime-host.cjs')

function bindingFrom(request) {
  const rendered = (request.messages ?? []).map((message) => String(message.content ?? '')).join('\n')
  const match = [...rendered.matchAll(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/g)].at(-1)
  assert.ok(match, 'runtime request binding was missing')
  return JSON.parse(match[0])
}

function ask(request) {
  const binding = bindingFrom(request)
  return {
    provider: 'custom',
    model: 'loop-host-test',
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

function toolCall(id, args) {
  return {
    provider: 'custom',
    model: 'loop-host-test',
    text: '',
    finishReason: 'tool_calls',
    raw: {},
    toolCalls: [{ id, name: 'update_research_application', arguments: args }],
  }
}

function waitFor(events, predicate, timeoutMs, label) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      const found = events.find(predicate)
      if (found) return resolve(found)
      if (Date.now() - started >= timeoutMs) return reject(new Error(label))
      setTimeout(poll, 40)
    }
    poll()
  })
}

test('desktop runtime host closes the research callback loop onto the page and context', { timeout: 30_000 }, async () => {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-research-loop-host-'))
  const events = []
  const llm = {
    getConfig() {
      return { provider: 'custom', protocol: 'responses', model: 'loop-host-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }
    },
    async chat(request) {
      const last = request.messages.at(-1)
      const userText = [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? ''
      if (last?.role === 'tool') return ask(request)
      if (/应用回叫|回叫类型/.test(userText)) {
        return toolCall('callback-shape', {
          agreements: ['回调后在页面写明已处理'],
          pages: [{ page_id: 'home', title: '回调后的研究页', sections: ['goal', 'agreements', 'summary', 'data'] }],
        })
      }
      return toolCall('shape-research-app', {
        goal: '研究 000682 近一个月量价',
        agreements: ['下跌时在页面标注下跌'],
        pages: [{ page_id: 'home', title: '量价异动', sections: ['goal', 'decline', 'data'] }],
      })
    },
  }
  const host = createBackendRuntimeManager({
    runtimeOptions: {
      llm,
      stepDelayMs: 0,
      streamDelayMs: 0,
      contextOrganization: { enabled: false },
      marketResearchProviders: {
        marketData: {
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
        },
      },
    },
    emit: ({ event }) => events.push(event),
  })
  try {
    await host.ready
    const workspace = { workspaceId: 'project:research-loop-host', workspaceName: 'Research loop host', projectPath }
    const webContents = {}
    const connection = await host.connect({ ...workspace, webContents })
    await host.send({
      runtimeId: connection.runtimeId,
      webContents,
      frame: {
        version: 1,
        kind: 'command',
        id: 'research-goal-message',
        type: 'chat.message.send',
        sessionId: connection.sessionId,
        timestamp: new Date().toISOString(),
        payload: {
          clientMessageId: 'research-goal-client',
          content: [{ type: 'text', text: '请按我的研究目标更新行情应用。' }],
          autoStart: true,
        },
      },
    })
    await waitFor(events, (event) => event.type === 'run.state.changed' && ['paused', 'completed', 'failed'].includes(event.payload?.status), 15_000, 'initial research run did not settle')
    const failed = events.find((event) => event.type === 'run.state.changed' && event.payload?.status === 'failed')
    assert.equal(failed, undefined, failed?.payload?.failure?.message ?? 'initial research run failed')
    const pagePath = path.join(projectPath, '.capybara', 'applications', 'market-research', 'pages', 'index.html')
    const latestPath = path.join(projectPath, '.capybara', 'applications', 'market-research', 'state', 'latest.json')
    assert.equal(fs.existsSync(pagePath), true)
    assert.match(fs.readFileSync(pagePath, 'utf8'), /下跌时在页面标注下跌/)
    const pageUrl = JSON.parse(fs.readFileSync(latestPath, 'utf8')).pageUrl
    assert.equal(typeof pageUrl, 'string')
    events.length = 0
    const response = await fetch(`${pageUrl}api/call-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'rule_change', text: '请按页面说明调整研究规则' }),
    })
    assert.equal(response.status, 202)
    await waitFor(events, (event) => event.type === 'run.state.changed' && ['paused', 'completed', 'failed'].includes(event.payload?.status), 15_000, 'callback run did not settle')
    const callbackFailed = events.find((event) => event.type === 'run.state.changed' && event.payload?.status === 'failed')
    assert.equal(callbackFailed, undefined, callbackFailed?.payload?.failure?.message ?? 'callback run failed')
    const after = fs.readFileSync(pagePath, 'utf8')
    assert.match(after, /回调后的研究页/)
    assert.match(after, /回调后在页面写明已处理/)
    const snapshot = [...events].reverse().find((event) => event.type === 'runtime.snapshot')
      ?? [...events].reverse().find((event) => event.type === 'runtime.context.documents.updated')
    const contextText = JSON.stringify(snapshot?.payload ?? {})
    const stored = fs.readFileSync(path.join(projectPath, '.capybara', 'applications', 'market-research', 'goal.json'), 'utf8')
    assert.match(stored, /回调后在页面写明已处理/)
    const projectContext = fs.existsSync(path.join(projectPath, '.capybara', 'context'))
      ? fs.readdirSync(path.join(projectPath, '.capybara', 'context'), { recursive: true }).map((name) => {
        const file = path.join(projectPath, '.capybara', 'context', String(name))
        return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : ''
      }).join('\n')
      : ''
    assert.match(`${contextText}\n${projectContext}`, /回调后在页面写明已处理/)
  } finally {
    await host.closeAll()
    fs.rmSync(projectPath, { recursive: true, force: true })
  }
})
