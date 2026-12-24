import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isAppWorldProject } from '#core/experiments/experiment-manager'
import { initializeProjectDirectory } from '#core/project-initializer'
import { RuntimeLoop, type RuntimeLlm, type RuntimeLoopOptions } from '#core/runtime-loop'
import { constitutionPrompt, renderV2Prompt, V2_CONSTITUTION_PROMPT } from '#core/v2-prompts'
import type { ClientCommand, ControlEnvelopeV2, RuntimeRequestBinding } from '#protocol/runtime-protocol'
import type { LlmChatRequest, LlmChatResponse } from '#util/llm'

const hint = /search only the user's own playlists/
const quantityHint = /submit only the value the instruction asks for/
const comparisonHint = /list every requirement in the current task instruction that can change the result/

const runtimeData = {
  request_binding: {},
  output_schema: {},
  action_transport: 'provider-native',
  runtime_state: {},
  capability_catalog: [],
  workflow_guidance: { available: false },
  delegation_guidance: '',
  project_context_projection: 'project',
  session_context_projection: 'session',
  recent_messages_and_observations: 'messages',
}

const childData = {
  delegation_binding_and_local_goal: {},
  granted_capabilities_and_budget: {},
  readonly_parent_and_project_projections: 'parent',
  local_session_context_and_real_receipts: 'local',
  child_completion_requirements_and_cancellation_state: {},
}

function binding(request: LlmChatRequest): RuntimeRequestBinding {
  const match = request.messages[0]!.content.match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
  assert.ok(match)
  return JSON.parse(match[0])
}

function reply(request: LlmChatRequest): LlmChatResponse {
  const envelope: ControlEnvelopeV2 = {
    envelopeVersion: 2, binding: binding(request), decision: 'continue', userMessage: '', actions: [],
    planProposal: null, candidateDiffs: [], evidenceRequests: [], uncertainties: [], waitSpec: null,
    completionCheck: null, reasoningNextStep: '读取现有内容。',
  }
  return { provider: 'custom', model: 'playlist-hint-test', finishReason: 'stop', raw: {}, text: JSON.stringify(envelope) }
}

function firstPrompt(options: Partial<RuntimeLoopOptions> = {}): Promise<string> {
  const template = path.resolve(import.meta.dirname, '../templates/project')
  const systemRoot = path.join(os.homedir(), '.capybara')
  for (const relative of ['tools/files', 'skills/project-files']) {
    const target = path.join(systemRoot, relative)
    if (!fs.existsSync(target)) fs.cpSync(path.join(template, relative), target, { recursive: true })
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-playlist-hint-'))
  initializeProjectDirectory(root)
  let prompt = ''
  let settle: () => void = () => {}
  const seen = new Promise<void>(resolve => { settle = resolve })
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'playlist-hint-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async request => {
      prompt = request.messages[0]?.content ?? ''
      settle()
      return reply(request)
    },
  }
  const loop = new RuntimeLoop({
    projectDir: root, sessionId: 'playlist-hint-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    contextOrganization: { minGroups: 100 }, ...options,
  })
  const command = {
    version: 1, kind: 'command', id: 'playlist-hint-1', type: 'chat.message.send', sessionId: 'playlist-hint-session',
    timestamp: new Date().toISOString(),
    payload: { clientMessageId: 'message-1', content: [{ type: 'text', text: '完成这项工作。' }], autoStart: true },
  } as ClientCommand
  loop.validate(command)
  loop.execute(command, 1)
  return seen.then(() => {
    loop.close()
    fs.rmSync(root, { recursive: true, force: true })
    return prompt
  })
}

test('the own-playlist hint stays out of prompts unless the runtime flag is on', async () => {
  assert.doesNotMatch(renderV2Prompt('runtime', runtimeData), hint)
  assert.match(renderV2Prompt('runtime', runtimeData, { showOwnPlaylistLibrary: true }), hint)
  assert.doesNotMatch(renderV2Prompt('child-agent', childData), hint)
  assert.match(renderV2Prompt('child-agent', childData, { showOwnPlaylistLibrary: true }), hint)
  assert.doesNotMatch(V2_CONSTITUTION_PROMPT, hint)
  assert.match(constitutionPrompt(true), hint)
  const withoutAppWorld = await firstPrompt()
  const withAppWorld = await firstPrompt({ ownPlaylistLibrary: true })
  assert.doesNotMatch(withoutAppWorld, hint)
  assert.match(withAppWorld, hint)
  assert.doesNotMatch(withoutAppWorld, comparisonHint)
  assert.doesNotMatch(withAppWorld, comparisonHint)
  assert.doesNotMatch(withAppWorld, /capybara:instruction-comparison/)
  assert.match(withAppWorld, /Call tools on the native tool channel/)
  assert.doesNotMatch(withAppWorld, /"additionalProperties":false/)
})

test('the quantity-answer hint uses the same AppWorld switch as the playlist hint', async () => {
  assert.doesNotMatch(renderV2Prompt('runtime', runtimeData), quantityHint)
  assert.doesNotMatch(renderV2Prompt('runtime', runtimeData), comparisonHint)
  assert.match(renderV2Prompt('runtime', runtimeData, { showOwnPlaylistLibrary: true }), quantityHint)
  assert.doesNotMatch(renderV2Prompt('runtime', runtimeData, { showOwnPlaylistLibrary: true }), comparisonHint)
  assert.doesNotMatch(renderV2Prompt('child-agent', childData), comparisonHint)
  assert.doesNotMatch(renderV2Prompt('child-agent', childData, { showOwnPlaylistLibrary: true }), comparisonHint)
  assert.doesNotMatch(V2_CONSTITUTION_PROMPT, comparisonHint)
  assert.doesNotMatch(constitutionPrompt(true), comparisonHint)
  assert.doesNotMatch(renderV2Prompt('child-agent', childData), quantityHint)
  assert.match(renderV2Prompt('child-agent', childData, { showOwnPlaylistLibrary: true }), quantityHint)
  assert.doesNotMatch(V2_CONSTITUTION_PROMPT, quantityHint)
  assert.match(constitutionPrompt(true), quantityHint)
  assert.doesNotMatch(await firstPrompt(), quantityHint)
  assert.match(await firstPrompt({ ownPlaylistLibrary: true }), quantityHint)
  const skill = fs.readFileSync(new URL('../../../examples/appworld/skills/solve-appworld-tasks/SKILL.md', import.meta.url), 'utf8')
  const workflow = fs.readFileSync(new URL('../../../examples/appworld/skills/solve-appworld-tasks/references/api-workflow.md', import.meta.url), 'utf8')
  assert.match(skill, quantityHint)
  assert.match(workflow, quantityHint)
})

test('only an AppWorld project turns the own-playlist hint on', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-playlist-project-'))
  try {
    assert.equal(isAppWorldProject(root), false)
    const manifestDir = path.join(root, '.capybara')
    fs.mkdirSync(manifestDir)
    fs.writeFileSync(path.join(manifestDir, 'experiment-adapter.json'), JSON.stringify({ benchmark: { name: 'other' } }))
    assert.equal(isAppWorldProject(root), false)
    fs.writeFileSync(path.join(manifestDir, 'experiment-adapter.json'), JSON.stringify({ benchmark: { name: 'appworld' } }))
    assert.equal(isAppWorldProject(root), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  assert.equal(isAppWorldProject(path.resolve(import.meta.dirname, '../../../examples/appworld')), true)
  const source = fs.readFileSync(new URL('../src/core/experiments/experiment-manager.ts', import.meta.url), 'utf8')
  const executeStart = source.indexOf('private async executeCase')
  const humanOff = source.indexOf('humanInTheLoop: false', executeStart)
  const hintOn = source.indexOf('ownPlaylistLibrary: isAppWorldProject(this.projectDir)', executeStart)
  assert.ok(humanOff > executeStart)
  assert.ok(hintOn > humanOff)
  const skill = fs.readFileSync(new URL('../../../examples/appworld/skills/solve-appworld-tasks/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, hint)
})
