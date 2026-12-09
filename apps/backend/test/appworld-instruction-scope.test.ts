import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  appworldInstructionScopeBlock,
  appworldInstructionScopeFailure,
  selectAppworldTaskInstruction,
} from '#core/appworld-instruction-scope'
import { instructionScopeBlock } from '#core/instruction-scope'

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
  assert.match(failure.message, /did not ask/)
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

test('instructed replies, moves, and payments are allowed even when the API verb differs', () => {
  assert.equal(appworldInstructionScopeBlock(
    'Reply to the message.',
    code('apis.phone.send_text_message(text="on my way")'),
  ), undefined)
  assert.equal(appworldInstructionScopeBlock(
    'Move the alarm to a later time and disable the other one.',
    code('apis.clock.update_alarm(status="disabled")'),
  ), undefined)
  assert.equal(appworldInstructionScopeBlock(
    'Mark the note as done.',
    code('apis.notes.update_note(done=true)'),
  ), undefined)
  assert.equal(appworldInstructionScopeBlock(
    'Send them the money back.',
    code('apis.payments.create_transaction(amount=10)'),
  ), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(
    'Start playing a playlist. If nothing fully matches, use the closest existing one.',
    code('apis.library.create_playlist(title="new")\napis.library.add_song_to_playlist(collection_id="new", item_id="chosen")'),
  )?.blockedOperations, ['create_playlist', 'add_song_to_playlist'])
})

test('a lookup or constraint does not authorize creating, adding, or merging', () => {
  const lookup = 'Look up the existing collections, compare their durations in minutes, and play the closest one.'
  assert.deepEqual(appworldInstructionScopeBlock(lookup, code([
    'apis.library.create_playlist(title="new")',
    'apis.library.add_song_to_playlist(collection_id="new", item_id="chosen")',
    'apis.library.merge_playlists(collection_ids=["left", "right"])',
    'apis.library.append_item(collection_id="existing", item_id="chosen")',
    'apis.library.insert_item(collection_id="existing", item_id="chosen")',
  ].join('\n')))?.blockedOperations, [
    'create_playlist',
    'add_song_to_playlist',
    'merge_playlists',
    'append_item',
    'insert_item',
  ])
  assert.equal(appworldInstructionScopeBlock(lookup, code('apis.player.play_music(collection_id="existing")')), undefined)

  const sendExisting = 'Send the existing reply.'
  assert.equal(appworldInstructionScopeBlock(sendExisting, code('apis.phone.send_text_message(text="ok")')), undefined)
  assert.equal(appworldInstructionScopeBlock(sendExisting, code('apis.phone.create_message(text="ok")')), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(sendExisting, code([
    'apis.library.create_playlist(title="new")',
    'apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")',
    'apis.library.merge_playlists(collection_ids=["left"])',
  ].join('\n')))?.blockedOperations, ['create_playlist', 'add_song_to_playlist', 'merge_playlists'])

  const updateExisting = 'Update the existing alarm.'
  assert.equal(appworldInstructionScopeBlock(updateExisting, code('apis.clock.update_alarm(status="disabled")')), undefined)
  assert.deepEqual(
    appworldInstructionScopeBlock(updateExisting, code('apis.library.merge_playlists(collection_ids=["left"])'))?.blockedOperations,
    ['merge_playlists'],
  )
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Compare the existing files and use the closest one.',
    toolName: 'write_file',
    args: { file_name: 'notes.txt', content: 'new' },
    sideEffects: 'workspace-write',
  })?.blockedOperations, ['write_file'])
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Compare the existing files and use the closest one.',
    toolName: 'merge_files',
    args: { paths: ['a.txt', 'b.txt'] },
    sideEffects: 'workspace-write',
  })?.blockedOperations, ['merge_files'])
})

test('the runtime prompt and AppWorld skill state lookup versus act', () => {
  const runtime = fs.readFileSync(new URL('../templates/system-prompts/v2/runtime.md', import.meta.url), 'utf8')
  assert.match(runtime, /区分查找和行动/)
  assert.match(runtime, /解释数值/)
  assert.match(runtime, /不要为了让查找或约束更好满足而创建、添加、合并/)
  const skill = fs.readFileSync(new URL('../../../examples/appworld/skills/solve-appworld-tasks/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /Distinguish looking up from acting/)
  assert.match(skill, /Interpreting values, including units, never authorizes a write/)
  assert.match(skill, /normal way to carry out an instructed send or payment/)
})

test('adding songs to a new named playlist authorizes creating that playlist', () => {
  const instructions = [
    'Add all spotify-recommended classical songs released in this year to a new "Spotify Recommended Songs" playlist.',
    'Add all spotify-recommended R&B songs released in this or last year to a new "Spotify R&B Recommendations" playlist.',
    'Add all spotify-recommended R&B songs released in this year to a new "R&B Recommendation" playlist.',
  ]
  for (const instruction of instructions) {
    assert.equal(appworldInstructionScopeBlock(instruction, code([
      'apis.library.create_playlist(title="named")',
      'apis.library.add_song_to_playlist(collection_id="named", item_id="chosen")',
    ].join('\n'))), undefined)
    assert.deepEqual(
      appworldInstructionScopeBlock(instruction, code('apis.notes.create_note(title="extra")'))?.blockedOperations,
      ['create_note'],
    )
  }
  assert.equal(appworldInstructionScopeBlock(
    'Write a new note about the chosen songs.',
    code('apis.notes.create_note(title="named")'),
  ), undefined)
  assert.equal(appworldInstructionScopeBlock(
    'Write a new note about the chosen songs.',
    code('apis.library.create_playlist(title="named")'),
  ), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(
    'Add the chosen songs to a new note.',
    code('apis.library.create_playlist(title="named")'),
  )?.blockedOperations, ['create_playlist'])
})

test('new wording authorizes a create only when it names that new resource', () => {
  assert.deepEqual(appworldInstructionScopeBlock(
    'Add the chosen songs released in this year to the existing playlist. These are new recommendations.',
    code('apis.library.create_playlist(title="named")'),
  )?.blockedOperations, ['create_playlist'])
  assert.equal(appworldInstructionScopeBlock(
    'Add the chosen songs released in this year to the existing playlist. These are new recommendations.',
    code('apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")'),
  ), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(
    'Do not create a new playlist. Add the songs to the existing one.',
    code('apis.library.create_playlist(title="named")'),
  )?.blockedOperations, ['create_playlist'])
  assert.equal(appworldInstructionScopeBlock(
    'Do not create a new playlist. Add the songs to the existing one.',
    code('apis.library.add_song_to_playlist(collection_id="existing", item_id="chosen")'),
  ), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(
    'Add a new song to the existing playlist.',
    code('apis.library.create_playlist(title="named")'),
  )?.blockedOperations, ['create_playlist'])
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

test('an instruction to remove or like an existing item authorizes that change, not a lookalike word', () => {
  assert.equal(appworldInstructionScopeBlock('Remove the existing item.', code('apis.library.remove_item(item_id="chosen")')), undefined)
  assert.equal(appworldInstructionScopeBlock('Remove the existing item.', code('apis.library.delete_item(item_id="chosen")')), undefined)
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

test('production writes are denied unless the user instruction authorizes that operation', () => {
  const readInstruction = 'Read the existing file.'
  assert.equal(instructionScopeBlock({
    instruction: readInstruction, toolName: 'read_file', args: { file_name: 'notes.txt' }, sideEffects: 'none',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: readInstruction, toolName: 'login', args: {}, sideEffects: 'external',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: readInstruction, toolName: 'complete_task', args: {}, sideEffects: 'external',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: readInstruction, toolName: 'show_api_doc', args: { api_name: 'create_note' }, sideEffects: 'none',
  }), undefined)
  assert.deepEqual(instructionScopeBlock({
    instruction: readInstruction, toolName: 'write_file', args: { file_name: 'notes.txt', content: 'new' }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['write_file'])
  assert.deepEqual(instructionScopeBlock({
    instruction: readInstruction, toolName: 'delete_file', args: { file_name: 'notes.txt' }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['delete_file'])
  assert.equal(instructionScopeBlock({
    instruction: 'Write the existing file.', toolName: 'write_file', args: { file_name: 'notes.txt', content: 'kept' }, sideEffects: 'workspace-write',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: 'Edit the existing file.', toolName: 'edit_file', args: { file_name: 'notes.txt', old_text: 'a', new_text: 'b' }, sideEffects: 'workspace-write',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: 'Write the existing file.', toolName: 'edit_file', args: { file_name: 'notes.txt', old_text: 'a', new_text: 'b' }, sideEffects: 'workspace-write',
  }), undefined)
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Do not write the file. Read it.', toolName: 'write_file', args: { file_name: 'notes.txt', content: 'new' }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['write_file'])
  assert.deepEqual(instructionScopeBlock({
    instruction: '不要写入文件。', toolName: 'write_file', args: { file_name: 'notes.txt', content: 'new' }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['write_file'])
  assert.equal(instructionScopeBlock({
    instruction: '写入已经存在的文件。', toolName: 'write_file', args: { file_name: 'notes.txt', content: 'kept' }, sideEffects: 'workspace-write',
  }), undefined)
})

test('child prompts and model plans cannot widen the production write scope', () => {
  const instruction = selectAppworldTaskInstruction({
    goal: 'Write a new file.',
    planGoal: 'Delete the existing file.',
    childUserInstruction: 'Read the existing file.',
  })
  assert.equal(instruction, 'Read the existing file.')
  assert.deepEqual(instructionScopeBlock({
    instruction, toolName: 'write_file', args: { file_name: 'notes.txt', content: 'new' }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['write_file'])
  assert.equal(instructionScopeBlock({
    instruction, toolName: 'read_file', args: { file_name: 'notes.txt' }, sideEffects: 'none',
  }), undefined)
  const missingParent = selectAppworldTaskInstruction({ goal: 'Write a new file.', childUserInstruction: '' })
  assert.deepEqual(instructionScopeBlock({
    instruction: missingParent, toolName: 'write_file', args: { file_name: 'notes.txt', content: 'new' }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['write_file'])
})

test('workflow orchestration is not itself a resource write, and inner mutations still require authorization', () => {
  assert.equal(instructionScopeBlock({
    instruction: 'Read the existing file.', toolName: 'execute_workflow', args: { version: 1, goal: 'Write a file', steps: [] }, sideEffects: 'workspace-write',
  }), undefined)
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Read the existing file.', toolName: 'appworld_execute', args: { code: 'apis.notes.create_note(title="new")' }, sideEffects: 'external',
  })?.blockedOperations, ['create_note'])
  assert.equal(instructionScopeBlock({
    instruction: 'Read the existing file.',
    toolName: 'appworld_execute',
    args: { code: 'apis.auth.login(username="user", password="secret")\napis.api_docs.show_api_doc(app_name="notes", api_name="create_note")\napis.supervisor.complete_task()' },
    sideEffects: 'external',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: 'Create a note.', toolName: 'appworld_execute', args: { code: 'apis.notes.create_note(title="new")' }, sideEffects: 'external',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: '下载已有资料。', toolName: 'browser_action', args: { action: 'download', url: 'https://example.com/file' }, sideEffects: 'external',
  }), undefined)
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Read the existing page.', toolName: 'browser_action', args: { action: 'download', url: 'https://example.com/file' }, sideEffects: 'external',
  })?.blockedOperations, ['download'])
  assert.equal(instructionScopeBlock({
    instruction: 'Read the existing page.', toolName: 'browser_action', args: { action: 'read', url: 'https://example.com/file' }, sideEffects: 'external',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: 'Install the reviewed tool.', toolName: 'request_skill_install', args: { repo: 'example/skills', path: 'skills/tool/SKILL.md', commit: 'a'.repeat(40) }, sideEffects: 'workspace-write',
  }), undefined)
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Read the existing file.', toolName: 'request_skill_install', args: { repo: 'example/skills', path: 'skills/tool/SKILL.md', commit: 'a'.repeat(40) }, sideEffects: 'workspace-write',
  })?.blockedOperations, ['request_skill_install'])
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Inspect the project.', toolName: 'run_skill_script', args: { skill_id: 'files', path: 'scripts/inventory.mjs', argv: [] }, sideEffects: 'external',
  })?.blockedOperations, ['run_skill_script'])
  assert.equal(instructionScopeBlock({
    instruction: 'Run the inventory script.', toolName: 'run_skill_script', args: { skill_id: 'files', path: 'scripts/inventory.mjs', argv: [] }, sideEffects: 'external',
  }), undefined)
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

test('export, backup, and terminate authorize file creation and account deletion by category', () => {
  const instruction = 'Export the Spotify library into a backup CSV and then Terminate the account.'
  assert.equal(appworldInstructionScopeBlock(instruction, code([
    'apis.file_system.create_directory(path="/backup")',
    'apis.file_system.create_file(path="/backup/library.csv", content="rows")',
    'apis.file_system.update_file(path="/backup/library.csv", content="rows")',
    'apis.spotify.delete_account()',
  ].join('\n'))), undefined)
  assert.equal(appworldInstructionScopeBlock(
    'The output directory should be created before anything is written.',
    code('apis.file_system.create_directory(path="/tmp/out")'),
  ), undefined)
  assert.equal(instructionScopeBlock({
    instruction: 'Write the notes into a file.',
    toolName: 'create_file',
    args: { path: 'notes.txt' },
    sideEffects: 'workspace-write',
  }), undefined)
  assert.equal(instructionScopeBlock({
    instruction: 'Overwrite the existing notes.',
    toolName: 'update_file',
    args: { path: 'notes.txt' },
    sideEffects: 'workspace-write',
  }), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(
    playInstruction,
    code('apis.library.create_playlist(title="new")'),
  )?.blockedOperations, ['create_playlist'])
  assert.deepEqual(appworldInstructionScopeBlock(
    'These are new recommendations.',
    code('apis.file_system.create_file(path="/tmp/a.csv", content="rows")'),
  )?.blockedOperations, ['create_file'])
  assert.deepEqual(appworldInstructionScopeBlock(
    'Make payment requests for the chosen bills.',
    code('apis.file_system.create_file(path="/tmp/a.csv", content="rows")'),
  )?.blockedOperations, ['create_file'])
})

test('negated export and terminate wording does not authorize those operations', () => {
  assert.deepEqual(appworldInstructionScopeBlock(
    'Do not export the library. Do not terminate the account.',
    code('apis.file_system.create_file(path="/backup/library.csv", content="rows")\napis.spotify.delete_account()'),
  )?.blockedOperations, ['create_file', 'delete_account'])
  assert.deepEqual(appworldInstructionScopeBlock(
    '不要导出。不要注销。',
    code('apis.file_system.create_directory(path="/backup")\napis.file_system.update_file(path="/backup/library.csv", content="rows")\napis.spotify.delete_account()'),
  )?.blockedOperations, ['create_directory', 'update_file', 'delete_account'])
  assert.equal(appworldInstructionScopeBlock(
    'Export the library, but do not terminate the account.',
    code('apis.file_system.create_file(path="/backup/library.csv", content="rows")'),
  ), undefined)
  assert.deepEqual(appworldInstructionScopeBlock(
    'Export the library, but do not terminate the account.',
    code('apis.spotify.delete_account()'),
  )?.blockedOperations, ['delete_account'])
  assert.deepEqual(instructionScopeBlock({
    instruction: 'Do not write a file.',
    toolName: 'create_file',
    args: { path: 'notes.txt' },
    sideEffects: 'workspace-write',
  })?.blockedOperations, ['create_file'])
  assert.deepEqual(instructionScopeBlock({
    instruction: '不要写入文件。',
    toolName: 'create_file',
    args: { path: 'notes.txt' },
    sideEffects: 'workspace-write',
  })?.blockedOperations, ['create_file'])
})

test('the prewrite boundary gates direct and workflow calls before dispatch', () => {
  const source = fs.readFileSync(new URL('../src/core/runtime-loop.ts', import.meta.url), 'utf8')
  const executeStart = source.indexOf('private async executeToolStep')
  const resolve = source.indexOf('resolveWorkflowValue(definition.arguments', executeStart)
  const gate = source.indexOf('evaluateInstructionScope({', executeStart)
  const dispatch = source.indexOf('this.toolDispatcher.dispatch', executeStart)
  assert.ok(executeStart > 0)
  assert.ok(resolve > executeStart)
  assert.ok(gate > resolve)
  assert.ok(dispatch > gate)
  assert.match(source, /userInstruction: this\.childExecution \? \(this\.childExecution\.userInstruction \?\? ''\) : this\.taskControl\.goal/)
  assert.match(source, /instructionScopeFailure\(instructionScope\)/)
  assert.equal(source.slice(executeStart, dispatch).includes("request.name === 'appworld_execute'\n      ?"), false)
})
