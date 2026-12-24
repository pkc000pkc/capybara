import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { initializeProjectDirectory } from '#core/project-initializer'
import { RuntimeLoop, type RuntimeLlm, type RuntimeLoopOptions } from '#core/runtime-loop'
import type { ClientCommand, ControlEnvelopeV2, RuntimeRequestBinding, ServerEvent } from '#protocol/runtime-protocol'
import type { LlmChatRequest, LlmChatResponse } from '#util/llm'

function binding(request: LlmChatRequest): RuntimeRequestBinding {
  const match = [...request.messages.map(message => message.content).join('\n').matchAll(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/g)].at(-1)
  assert.ok(match)
  return JSON.parse(match[0])
}

function reply(request: LlmChatRequest, overrides: Partial<ControlEnvelopeV2>): LlmChatResponse {
  return {
    provider: 'custom', model: 'hitl-test', finishReason: 'stop', raw: {},
    text: JSON.stringify({
      envelopeVersion: 2, binding: binding(request), decision: 'continue', userMessage: '', actions: [],
      planProposal: null, candidateDiffs: [], evidenceRequests: [], uncertainties: [], waitSpec: null,
      completionCheck: null, ...overrides,
    }),
  }
}

function ask(request: LlmChatRequest): LlmChatResponse {
  const question = '请授权这次写入。'
  return reply(request, {
    decision: 'ask_user', userMessage: question,
    actions: [{ kind: 'ask_user', question, blockingTaskIds: [binding(request).taskId] }],
  })
}

function fixture(actor: (request: LlmChatRequest) => LlmChatResponse, options: Partial<RuntimeLoopOptions> = {}) {
  const template = path.resolve(import.meta.dirname, '../templates/project')
  const systemRoot = path.join(os.homedir(), '.capybara')
  for (const relative of ['tools/files', 'skills/project-files']) {
    const target = path.join(systemRoot, relative)
    if (!fs.existsSync(target)) fs.cpSync(path.join(template, relative), target, { recursive: true })
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-hitl-'))
  initializeProjectDirectory(root)
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'hitl-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async request => actor(request),
  }
  const loop = new RuntimeLoop({
    projectDir: root, sessionId: 'hitl-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    contextOrganization: { minGroups: 100 }, ...options,
  })
  const events: ServerEvent[] = []
  loop.onEvent(event => events.push(event as ServerEvent))
  let sequence = 0
  const send = (type: ClientCommand['type'], payload: unknown) => {
    const command = { version: 1, kind: 'command', id: `hitl-${++sequence}`, type, sessionId: 'hitl-session', timestamp: new Date().toISOString(), payload } as ClientCommand
    loop.validate(command)
    loop.execute(command, sequence)
  }
  return {
    loop, events, send,
    start() { send('chat.message.send', { clientMessageId: `message-${++sequence}`, content: [{ type: 'text', text: '完成这项工作。' }], autoStart: true }) },
    wait(status: 'completed' | 'failed' | 'paused') {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new Error(`run did not reach ${status}: ${JSON.stringify(loop.exportState().snapshot.run)}`)) }, 20000)
        const off = loop.onEvent(event => {
          if (event.type !== 'run.state.changed') return
          if (event.payload.status === status) { clearTimeout(timer); off(); resolve() }
          else if (event.payload.status === 'failed' && status !== 'failed') { clearTimeout(timer); off(); reject(new Error(event.payload.failure?.message)) }
        })
      })
    },
    close() { loop.close(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

test('human-in-the-loop stays on by default and ask_user pauses for a person', async () => {
  let prompt = ''
  const f = fixture(request => {
    prompt = request.messages.map(message => message.content).join('\n') ?? ''
    return ask(request)
  }, { planningRequired: true })
  try {
    const paused = f.wait('paused')
    f.start()
    await paused
    assert.equal(f.loop.exportState().snapshot.run.status, 'paused')
    assert.equal(f.loop.exportState().snapshot.contextControl?.status, 'awaiting_user')
    assert.match(prompt, /建立独立 `phase: "human_input"`/)
    assert.match(prompt, /"enum":\[[^\]]*"ask_user"/)
  } finally { f.close() }
})

test('turning human-in-the-loop off rejects ask_user without pausing', async () => {
  const prompts: string[] = []
  let calls = 0
  const f = fixture(request => {
    calls += 1
    prompts.push(request.messages.map(message => message.content).join('\n'))
    if (calls === 1) return ask(request)
    return reply(request, { decision: 'continue', userMessage: '', reasoningNextStep: '使用已经存在的最接近项并继续。' })
  }, { humanInTheLoop: false, planningRequired: true })
  try {
    const repaired = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('autonomous repair did not arrive')) }, 20000)
      const off = f.loop.onEvent(() => {
        if (calls >= 2) { clearTimeout(timer); off(); resolve() }
      })
    })
    f.start()
    await repaired
    assert.equal(f.loop.exportState().snapshot.run.status === 'pause_requested', false)
    assert.notEqual(f.loop.exportState().snapshot.contextControl?.status, 'awaiting_user')
    assert.equal(f.events.some(event => event.type === 'run.state.changed' && event.payload.status === 'pause_requested'), false)
    assert.match(prompts[0] ?? '', /本运行不向用户询问授权或选择/)
    assert.doesNotMatch(prompts[0] ?? '', /建立独立 `phase: "human_input"`/)
    assert.match(prompts[0] ?? '', /"enum":\["continue","propose_plan","reflect"\]/)
    assert.match(prompts[1] ?? '', /no human in the loop/)
    assert.match(prompts[1] ?? '', /closest already-existing match/)
  } finally { f.close() }
})
