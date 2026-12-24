const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { createBackendRuntimeManager } = require('../electron/backend-runtime-host.cjs')

test('an application session message starts an agent run instead of a fixed acknowledgement', async () => {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-application-callback-'))
  const seen = []
  const llm = {
    getConfig() {
      return { provider: 'custom', protocol: 'responses', model: 'callback-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }
    },
    async chat(request) {
      seen.push(request)
      return { provider: 'custom', model: 'callback-test', text: JSON.stringify({ status: 'completed', content: '已按应用请求更新研究约定。' }), finishReason: 'stop', raw: {} }
    },
  }
  const host = createBackendRuntimeManager({
    runtimeOptions: { llm, stepDelayMs: 0, streamDelayMs: 0, contextOrganization: { enabled: false } },
    emit() {},
  })
  try {
    await host.ready
    const workspace = { workspaceId: 'project:application-callback', workspaceName: 'Application callback', projectPath }
    const webContents = {}
    const connection = await host.connect({ ...workspace, webContents })
    const called = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('application callback did not start a model run')), 15_000)
      const timerHandle = setInterval(() => {
        if (!seen.length) return
        clearInterval(timerHandle)
        clearTimeout(timer)
        resolve()
      }, 20)
    })
    const result = await host.sendSessionMessage({
      workspace,
      sourceSessionId: 'application:project:application-callback',
      targetSessionId: connection.sessionId,
      type: 'chat.message',
      payload: { text: '缺少近三年研报，请按约定再分析' },
    })
    await called
    assert.equal(result.agentRunStarted, true)
    assert.match(result.callbackText, /已启动 Agent 运行/)
    assert.equal(result.callbackText.includes('已收到来自'), false)
    const user = seen[0].messages.find((message) => message.role === 'user')
    assert.match(user.content, /缺少近三年研报/)
    assert.match(user.content, /update_research_application/)
    assert.equal(user.content.includes('我是'), false)
  } finally {
    await host.closeAll()
    fs.rmSync(projectPath, { recursive: true, force: true })
  }
})
