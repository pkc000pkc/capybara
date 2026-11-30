import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = path.dirname(fileURLToPath(import.meta.url))
const runner = path.join(root, 'runner.mjs')

function runRunner(workspace, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner], { env: { ...process.env, CAPYBARA_PROJECT_DIR: workspace } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) reject(new Error(`runner exited ${code}: ${stderr}`))
      else resolve(JSON.parse(stdout))
    })
    child.stdin.end(JSON.stringify(input))
  })
}

test('AppWorld runner returns a deterministic action ledger with completion probe', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'capybara-appworld-runner-'))
  await fs.mkdir(path.join(workspace, '.capybara'), { recursive: true })
  let executeBody
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    if (request.url === '/execute') {
      executeBody = JSON.parse(raw)
      response.end(JSON.stringify({ output: { rows: [{ id: 'user-2' }] } }))
      return
    }
    response.end(JSON.stringify({ output: false }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const endpoint = `http://127.0.0.1:${address.port}`
  await fs.writeFile(path.join(workspace, '.capybara', 'appworld-case-state.json'), JSON.stringify({ endpoint, taskId: 'task-1' }))
  try {
    const result = await runRunner(workspace, {
      id: 'call-1',
      tool: 'appworld_execute',
      arguments: { code: 'rows = apis.venmo.list_users()\napis.venmo.create_payment_request(user_id="user-2")' },
    })
    assert.equal(executeBody.task_id, 'task-1')
    assert.equal(result.ok, true)
    assert.equal(result.result.completed, false)
    assert.equal(result.result.actionLedger.taskId, 'task-1')
    assert.equal(result.result.actionLedger.mutationCount, 1)
    assert.deepEqual(result.result.actionLedger.targetRefs, ['user-2'])
    assert.equal(result.result.actionLedger.completionProbe.completed, false)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await fs.rm(workspace, { recursive: true, force: true })
  }
})
