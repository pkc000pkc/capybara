import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { contextCacheVariableSection } from '#core/context-cache-assembly'
import { initializeProjectDirectory } from '#core/project-initializer'
import { ProjectResources } from '#core/project-resources'
import { RuntimeLoop, type RuntimeLlm } from '#core/runtime-loop'
import type { ClientCommand, ControlEnvelopeV2, RuntimeRequestBinding } from '#protocol/runtime-protocol'
import type { LlmChatRequest, LlmChatResponse } from '#util/llm'

function binding(request: LlmChatRequest): RuntimeRequestBinding {
  const system = request.messages.find((message) => message.role === 'system')?.content ?? ''
  const match = system.match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
  assert.ok(match, 'actual model request must include its full runtime binding')
  return JSON.parse(match[0]) as RuntimeRequestBinding
}

function envelope(request: LlmChatRequest, overrides: Partial<ControlEnvelopeV2>): LlmChatResponse {
  const value: ControlEnvelopeV2 = {
    envelopeVersion: 2, binding: binding(request), decision: 'continue', userMessage: '',
    actions: [], candidateDiffs: [], evidenceRequests: [], uncertainties: [], planProposal: null, waitSpec: null, completionCheck: null,
    ...overrides,
  }
  return {
    provider: 'custom', model: 'cache-test', finishReason: 'stop', raw: { usage: { prompt_tokens: 80, completion_tokens: 6, total_tokens: 86, prompt_tokens_details: { cached_tokens: 50 } } },
    text: JSON.stringify(value),
    usage: { inputTokens: 80, outputTokens: 6, totalTokens: 86, cacheReadTokens: 50, parsed: { inputTokens: 80, outputTokens: 6, totalTokens: 86, cacheReadTokens: 50 } },
  }
}

function command(clientMessageId: string, text: string): ClientCommand {
  return {
    version: 1, kind: 'command', id: `command-${clientMessageId}`, type: 'chat.message.send',
    sessionId: 'cache-session', timestamp: new Date().toISOString(),
    payload: { clientMessageId, content: [{ type: 'text', text }], autoStart: true },
  }
}

function waitFor(loop: RuntimeLoop, status: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`run did not reach ${status}: ${JSON.stringify(loop.exportState().snapshot.run)}`)) }, 8000)
    const unsubscribe = loop.onEvent((event) => {
      if (event.type !== 'run.state.changed') return
      if (event.payload.status === status) { clearTimeout(timer); unsubscribe(); resolve() }
      else if (event.payload.status === 'failed' && status !== 'failed') {
        clearTimeout(timer); unsubscribe(); reject(new Error(event.payload.failure?.message ?? 'run failed'))
      }
    })
  })
}

test('runtime appends new content as messages and leaves the earlier context variable unchanged', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-cache-append-'))
  initializeProjectDirectory(projectDir)
  const requests: LlmChatRequest[] = []
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'cache-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(structuredClone({ ...request, signal: undefined }))
      if (requests.length === 1) {
        return { ...envelope(request, {}), text: '', toolCalls: [{ id: 'search-files', name: 'search_resources', arguments: { query: 'files', kinds: ['tool'], limit: 1 } }] }
      }
      return envelope(request, {
        decision: 'finish',
        userMessage: '目录已核对。',
        completionCheck: { taskId: binding(request).taskId, requiredActions: ['call:search-files'], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], summary: '完成' },
      })
    },
  }
  const loop = new RuntimeLoop({
    projectDir, sessionId: 'cache-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    contextOrganization: { enabled: true, minGroups: 1000 },
  })
  try {
    const done = waitFor(loop, 'completed')
    const send = command('cache-append', '查找文件工具')
    loop.validate(send)
    loop.execute(send, 1)
    await done
    assert.equal(requests.length, 2)
    const firstVariable = contextCacheVariableSection(requests[0]!.messages[0]!.content)
    const secondVariable = contextCacheVariableSection(requests[1]!.messages[0]!.content)
    assert.ok(firstVariable.startsWith('# Project Context'))
    assert.equal(secondVariable, firstVariable)
    assert.ok(requests[1]!.messages.length > requests[0]!.messages.length)
    const appended = requests[1]!.messages.find((message) => message.name === 'context_cache_update')
    assert.ok(appended, 'new context must stay on the message list')
    assert.equal(appended?.role, 'user')
    assert.notEqual(appended?.content, firstVariable)
    assert.ok(requests[1]!.messages.some((message) => message.role === 'tool' && message.name === 'search_resources'))
    const measurement = loop.getCacheHitMeasurement()
    assert.equal(measurement.variable.compressionCount, 0)
    assert.equal(measurement.details.length, 2)
    assert.equal(measurement.details[0]?.parsedUsage?.prompt_tokens, 80)
    assert.equal(measurement.details[0]?.parsedResponseUsage?.cacheReadTokens, 50)
    assert.equal(measurement.totals.length, 1)
    assert.equal(measurement.totals[0]?.runStatus, 'completed')
    assert.equal(measurement.totals[0]?.requestCount, 2)
    assert.equal(measurement.totals[0]?.summedParsedFields.cacheReadTokens, 100)
    assert.equal(measurement.totals[0]?.summedParsedFields.inputTokens, 160)
    assert.equal(measurement.totals[0]?.recordedRatios['cacheReadTokens/inputTokens'], 100 / 160)
  } finally {
    loop.close()
    fs.rmSync(projectDir, { recursive: true, force: true })
  }
})

test('compression rewrites the whole earlier context variable and then later appends stay on the message list', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-cache-compress-'))
  initializeProjectDirectory(projectDir)
  new ProjectResources(projectDir).saveSettings({ context: { max_input_tokens: 12_400, context_window_tokens: 16_000 } })
  const requests: LlmChatRequest[] = []
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'cache-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async (request) => {
      requests.push(structuredClone({ ...request, signal: undefined }))
      if (requests.length === 1) {
        return { ...envelope(request, {}), text: '', toolCalls: [{ id: 'search-files', name: 'search_resources', arguments: { query: 'files', kinds: ['tool'], limit: 1 } }] }
      }
      return envelope(request, {
        decision: 'finish',
        userMessage: '压缩后继续。',
        completionCheck: { taskId: binding(request).taskId, requiredActions: ['call:search-files'], requiredEvidenceRefs: [], unresolvedUncertaintyIds: [], summary: '完成' },
      })
    },
  }
  const loop = new RuntimeLoop({
    projectDir, sessionId: 'cache-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    contextOrganization: { enabled: true, minGroups: 1000 },
  })
  try {
    const done = waitFor(loop, 'completed')
    const send = command('cache-compress', '查找文件工具并在需要时整理上下文')
    loop.validate(send)
    loop.execute(send, 1)
    await done
    const measurement = loop.getCacheHitMeasurement()
    assert.ok(requests.length >= 2)
    assert.ok(measurement.variable.compressionCount >= 1, 'compression must rewrite the whole variable')
    assert.ok(measurement.variable.content.startsWith('# Project Context'))
    assert.ok(measurement.variable.compressedAt)
    const later = requests.at(-1)!
    assert.equal(contextCacheVariableSection(later.messages[0]!.content), measurement.variable.content)
    assert.notEqual(
      contextCacheVariableSection(requests[0]!.messages[0]!.content),
      contextCacheVariableSection(later.messages[0]!.content),
    )
    assert.ok(measurement.totals[0])
    assert.equal(measurement.totals[0]?.requestCount, measurement.details.length)
  } finally {
    loop.close()
    fs.rmSync(projectDir, { recursive: true, force: true })
  }
})
