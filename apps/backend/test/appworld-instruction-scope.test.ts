import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  appworldInstructionScopeBlock,
  appworldInstructionScopeFailure,
  selectAppworldTaskInstruction,
} from '#core/appworld-instruction-scope'

const playInstruction = 'Start playing the existing collection that best matches.'

function code(body: string): { code: string } {
  return { code: body }
}

test('playing an existing collection does not authorize create, add, or queue assembly', () => {
  const blocked = appworldInstructionScopeBlock(playInstruction, code([
    'apis.player.play_music(collection_id="existing")',
    'apis.library.create_playlist(title="new")',
    'apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")',
    'apis.player.add_to_queue(item_id="chosen")',
    'apis.player.create_queue(item_ids=["chosen"])',
  ].join('\n')))
  assert.deepEqual(blocked?.blockedOperations, [
    'create_playlist',
    'add_song_to_playlist',
    'add_to_queue',
    'create_queue',
  ])
  const failure = appworldInstructionScopeFailure(blocked!)
  assert.equal(failure.code, 'INSTRUCTION_SCOPE_GATE')
  assert.match(failure.message, /INSTRUCTION_SCOPE_GATE/)
  assert.match(failure.message, /did not authorize/)
  assert.match(failure.message, /create_playlist/)
  assert.match(failure.message, /add_song_to_playlist/)
  assert.match(failure.message, /add_to_queue/)
  assert.deepEqual(failure.details.blockedOperations, blocked?.blockedOperations)
})

test('an authorized play call, login, documentation, and complete_task stay allowed', () => {
  const allowed = code([
    'print(apis.api_docs.show_api_doc(app_name="library", api_name="create_playlist"))',
    'apis.player.login(username="user", password="secret")',
    'apis.player.show_playlist_library()',
    'apis.player.play_music(collection_id="existing")',
    'apis.supervisor.complete_task()',
  ].join('\n'))
  assert.equal(appworldInstructionScopeBlock(playInstruction, allowed), undefined)
  assert.equal(appworldInstructionScopeBlock('', allowed), undefined)
})

test('explicit create and add authorize only those families', () => {
  const createOnly = 'Create a collection for the chosen items.'
  assert.equal(appworldInstructionScopeBlock(createOnly, code('apis.library.create_playlist(title="new")')), undefined)
  assert.deepEqual(
    appworldInstructionScopeBlock(createOnly, code('apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")'))?.blockedOperations,
    ['add_song_to_playlist'],
  )
  const addOnly = 'Add the chosen item to the existing collection.'
  assert.equal(appworldInstructionScopeBlock(addOnly, code('apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")')), undefined)
  assert.deepEqual(
    appworldInstructionScopeBlock(addOnly, code('apis.library.create_playlist(title="new")'))?.blockedOperations,
    ['create_playlist'],
  )
  const both = 'Create a collection and add the chosen item to it.'
  assert.equal(appworldInstructionScopeBlock(both, code([
    'apis.library.create_playlist(title="new")',
    'apis.library.add_song_to_playlist(collection_id="new", item_id="chosen")',
  ].join('\n'))), undefined)
})

test('negated or incidental wording does not authorize a write family', () => {
  const negated = 'Do not create a collection. Start playing the existing one.'
  assert.deepEqual(
    appworldInstructionScopeBlock(negated, code('apis.library.create_playlist(title="new")'))?.blockedOperations,
    ['create_playlist'],
  )
  const incidental = 'Use the additional existing collection and start playing it.'
  assert.deepEqual(
    appworldInstructionScopeBlock(incidental, code('apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")'))?.blockedOperations,
    ['add_song_to_playlist'],
  )
  assert.equal(appworldInstructionScopeBlock(incidental, code('apis.player.play_music(collection_id="existing")')), undefined)
})

test('remove does not authorize delete, and an explicit like does not authorize create', () => {
  assert.equal(appworldInstructionScopeBlock('Remove the existing item.', code('apis.library.remove_item(item_id="chosen")')), undefined)
  assert.deepEqual(
    appworldInstructionScopeBlock('Remove the existing item.', code('apis.library.delete_item(item_id="chosen")'))?.blockedOperations,
    ['delete_item'],
  )
  assert.equal(appworldInstructionScopeBlock('Like the existing item.', code('apis.library.like_item(item_id="chosen")')), undefined)
  assert.deepEqual(
    appworldInstructionScopeBlock('Play the likely existing collection.', code('apis.library.like_item(item_id="chosen")'))?.blockedOperations,
    ['like_item'],
  )
})

test('the gate reads the user instruction, not the model plan or a child prompt', () => {
  const instruction = selectAppworldTaskInstruction({
    goal: playInstruction,
    planGoal: 'Create a collection and add the chosen items to it.',
  })
  assert.equal(instruction, playInstruction)
  assert.ok(appworldInstructionScopeBlock(instruction, code('apis.library.create_playlist(title="new")')))
  const childInstruction = selectAppworldTaskInstruction({
    goal: 'Create a collection because that is the delegated plan.',
    planGoal: 'Create a collection and add items.',
    childUserInstruction: playInstruction,
  })
  assert.equal(childInstruction, playInstruction)
  assert.deepEqual(
    appworldInstructionScopeBlock(childInstruction, code('apis.library.create_playlist(title="new")'))?.blockedOperations,
    ['create_playlist'],
  )
  assert.equal(appworldInstructionScopeBlock(childInstruction, code('apis.player.play_music(collection_id="existing")')), undefined)
  const missingParent = selectAppworldTaskInstruction({
    goal: 'Create a collection.',
    childUserInstruction: '',
  })
  assert.deepEqual(
    appworldInstructionScopeBlock(missingParent, code('apis.library.create_playlist(title="new")'))?.blockedOperations,
    ['create_playlist'],
  )
})

test('workflow-resolved appworld_execute code uses the same instruction scope', () => {
  const resolvedStepArguments = code('apis.library.create_playlist(title="new")\napis.library.add_song_to_playlist(collection_id="new", item_id="chosen")')
  const workflowGoal = 'Create a collection and add the chosen item.'
  assert.equal(workflowGoal.includes('Create'), true)
  assert.deepEqual(
    appworldInstructionScopeBlock(playInstruction, resolvedStepArguments)?.blockedOperations,
    ['create_playlist', 'add_song_to_playlist'],
  )
})

test('the prewrite boundary gates direct and workflow appworld_execute calls before dispatch', () => {
  const source = fs.readFileSync(new URL('../src/core/runtime-loop.ts', import.meta.url), 'utf8')
  const executeStart = source.indexOf('private async executeToolStep')
  const resolve = source.indexOf('resolveWorkflowValue(definition.arguments', executeStart)
  const gate = source.indexOf('appworldInstructionScopeBlock(this.appworldTaskInstruction(), request.arguments)', executeStart)
  const dispatch = source.indexOf('this.toolDispatcher.dispatch', executeStart)
  assert.ok(executeStart > 0)
  assert.ok(resolve > executeStart)
  assert.ok(gate > resolve)
  assert.ok(dispatch > gate)
  assert.match(source, /userInstruction: this\.childExecution \? \(this\.childExecution\.userInstruction \?\? ''\) : this\.taskControl\.goal/)
  assert.match(source, /appworldInstructionScopeFailure\(instructionScopeBlock\)/)
})
