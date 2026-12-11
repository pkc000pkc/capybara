import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import nunjucks from 'nunjucks'
import { duplicateToolCandidateIds } from '#core/prompt-candidate-filter'
import { initializeProjectDirectory } from '#core/project-initializer'
import { RuntimeLoop, type RuntimeLlm } from '#core/runtime-loop'
import { buildV2RuntimePrompt } from '#core/v2-prompts'
import type { ClientCommand, ControlEnvelopeV2, RuntimeRequestBinding } from '#protocol/runtime-protocol'
import type { LlmChatRequest, LlmChatResponse } from '#util/llm'

const repo = path.resolve(import.meta.dirname, '../../..')
const read = (relative: string) => fs.readFileSync(path.join(repo, relative), 'utf8')

test('duplicate tool results stay out of the system-prompt candidate list', () => {
  const instruction = 'Send the note titled TASK-KEEP-FULL-INSTRUCTION to the listed people and leave every other note unchanged.'
  const preview = `tool-preview-${'x'.repeat(80)}`
  const artifact = 'artifact-tool-1'
  const ids = duplicateToolCandidateIds([
    { id: 'user-1', status: 'pending', rawArtifactId: 'msg-1', normalizedContent: instruction, source: { actor: 'user' } },
    { id: 'tool-1', status: 'pending', rawArtifactId: artifact, normalizedContent: preview, source: { actor: 'tool' } },
    { id: 'tool-kept', status: 'pending', rawArtifactId: 'artifact-gone', normalizedContent: `only-in-candidate-${'y'.repeat(80)}`, source: { actor: 'tool' } },
  ], [
    { role: 'user', content: instruction },
    { role: 'tool', content: JSON.stringify({ ok: true, runtime_receipt: { resultArtifactId: artifact }, result: preview }) },
  ])
  assert.deepEqual(ids, ['tool-1'])
  assert.deepEqual(duplicateToolCandidateIds([
    { id: 'user-1', status: 'pending', rawArtifactId: 'msg-1', normalizedContent: instruction, source: { actor: 'user' } },
  ], [{ role: 'user', content: instruction }]), [])
})

test('the task instruction remains a complete user message', async () => {
  const instruction = 'TASK-KEEP-FULL-INSTRUCTION: update only the records the instruction names, then stop.'
  const template = path.resolve(import.meta.dirname, '../templates/project')
  const systemRoot = path.join(os.homedir(), '.capybara')
  for (const relative of ['tools/files', 'skills/project-files']) {
    const target = path.join(systemRoot, relative)
    if (!fs.existsSync(target)) fs.cpSync(path.join(template, relative), target, { recursive: true })
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capybara-prompt-slim-'))
  initializeProjectDirectory(root)
  let messages: LlmChatRequest['messages'] = []
  let settle: () => void = () => {}
  const seen = new Promise<void>(resolve => { settle = resolve })
  const llm: RuntimeLlm = {
    getConfig: () => ({ provider: 'custom', protocol: 'responses', model: 'prompt-slim-test', baseUrl: 'http://127.0.0.1/unused', timeoutMs: 1000, maxRetries: 0 }),
    chat: async request => {
      messages = request.messages
      settle()
      const match = request.messages[0]!.content.match(/\{"sessionId":"[^"]+","runId":"[^"]+","requestId":"[^"]+","taskId":"[^"]+","stateRevision":\d+\}/)
      assert.ok(match)
      const binding = JSON.parse(match[0]) as RuntimeRequestBinding
      const envelope: ControlEnvelopeV2 = {
        envelopeVersion: 2, binding, decision: 'continue', userMessage: '', actions: [],
        planProposal: null, candidateDiffs: [], evidenceRequests: [], uncertainties: [], waitSpec: null,
        completionCheck: null, reasoningNextStep: '继续核对题面。',
      }
      return { provider: 'custom', model: 'prompt-slim-test', finishReason: 'stop', raw: {}, text: JSON.stringify(envelope) } satisfies LlmChatResponse
    },
  }
  const loop = new RuntimeLoop({
    projectDir: root, sessionId: 'prompt-slim-session', llm, stepDelayMs: 0, streamDelayMs: 0,
    contextOrganization: { minGroups: 100 }, ownPlaylistLibrary: true, humanInTheLoop: false,
  })
  const command = {
    version: 1, kind: 'command', id: 'prompt-slim-1', type: 'chat.message.send', sessionId: 'prompt-slim-session',
    timestamp: new Date().toISOString(),
    payload: { clientMessageId: 'message-1', content: [{ type: 'text', text: instruction }], autoStart: true },
  } as ClientCommand
  loop.validate(command)
  loop.execute(command, 1)
  await seen
  loop.close()
  fs.rmSync(root, { recursive: true, force: true })
  const user = messages.filter(message => message.role === 'user').map(message => message.content).join('\n')
  assert.ok(user.includes(instruction), 'user message lost the task instruction')
})

test('the rendered AppWorld project prompt drops the manuals and keeps one comparison', () => {
  const variables = JSON.parse(read('examples/appworld/plugins/appworld-guidance/variables.json')).variables as Array<{ key: string; value: string }>
  const base = JSON.parse(read('examples/appworld/.capybara/system-variables.json')).variables as Array<{ key: string; value: string }>
  const map = Object.fromEntries([...base, ...variables].map(item => [item.key, item.value]))
  const skill = read('examples/appworld/skills/solve-appworld-tasks/SKILL.md').replace(/^---[\s\S]*?---\n/, '')
  const hook = read('apps/backend/templates/project/.capybara/harnesses/hook-authoring/hook-authoring.j2')
  const project = nunjucks.renderString(read('examples/appworld/main.j2'), {
    builtin: { variables: map },
    tools: [{ name: 'appworld_execute', description: 'Execute AppWorld Python.' }],
    harnesses: [
      { name: 'hook-authoring', content: hook },
      { name: 'appworld-runtime', content: read('examples/appworld/plugins/appworld-guidance/harnesses/appworld/runtime.j2') },
    ],
    skills: {
      catalog: [{ id: 'solve-appworld-tasks', description: 'Solve AppWorld tasks.' }],
      active: [{ name: 'solve-appworld-tasks', instructions: skill, references: [] }],
    },
  })
  const projectExperience = map.appworld_project_experience ?? ''
  const runExperience = map.appworld_run_experience ?? ''
  assert.ok(projectExperience.length > 1000)
  assert.ok(runExperience.length > 1000)
  assert.equal(project.includes('Hook authoring protocol'), false)
  assert.equal(project.includes('approved AppWorld experience'), false)
  assert.equal(project.includes('replay-verified run experience'), false)
  assert.equal(project.includes(projectExperience), false)
  assert.equal(project.includes(runExperience), false)
  assert.equal(project.split('## Compare the instruction with the code before mutating').length, 2)
  assert.match(project, /\{"status":"completed","content":/)
  assert.match(project, /appworld_execute/)
  assert.match(project, /apis\.supervisor\.complete_task/)
  const taskIds = ['652485c_2', '229360a_2', '6ea6792_2', 'ccb4494_3', 'b0a8eae_2']
  const facing = [
    project,
    read('examples/appworld/skills/solve-appworld-tasks/SKILL.md'),
    read('apps/backend/templates/system-prompts/v2/constitution.md'),
    read('apps/backend/templates/system-prompts/v2/runtime.md'),
  ].join('\n')
  for (const taskId of taskIds) assert.equal(facing.includes(taskId), false, taskId)
  assert.doesNotMatch(facing, /housemate/)
  assert.doesNotMatch(skill, /must come from the address book|must come from contacts/)

  const binding = { sessionId: 's', runId: 'r', requestId: 'q', taskId: 'task', stateRevision: 1 }
  const decisions = ['continue', 'propose_plan', 'wait', 'propose_diff', 'reflect', 'finish'] as const
  const prompt = buildV2RuntimePrompt({
    documentRevision: 1, projectionProfile: 'runtime-default', pendingCandidateCount: 0,
    binding, allowedDecisions: decisions, hasCompletedActions: false, humanInTheLoop: false, ownPlaylistLibrary: true,
    runtimeState: { allowedDecisions: decisions },
  })
  const full = buildV2RuntimePrompt({
    documentRevision: 1, projectionProfile: 'runtime-default', pendingCandidateCount: 0,
    binding, allowedDecisions: decisions, hasCompletedActions: false, humanInTheLoop: false,
    runtimeState: { allowedDecisions: decisions },
  })
  assert.ok(full.length - prompt.length > 5000, `expected a shorter AppWorld schema, delta ${full.length - prompt.length}`)
  assert.match(prompt, /envelopeVersion/)
  assert.match(prompt, /native tool channel/)
  assert.match(prompt, /running or completed/)
})
