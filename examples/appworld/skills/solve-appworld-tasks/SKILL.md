---
name: solve-appworld-tasks
description: Solve stateful AppWorld benchmark tasks through API discovery, authenticated application calls, state verification, and Supervisor completion. Use when the current task runs in an AppWorld environment or requires operating its simulated apps through the appworld_execute project tool.
---

# Solve AppWorld Tasks

## Workflow

1. Search the resource catalog for `AppWorld` and load the returned execution tool and this Skill.
   If an independent read-only branch will be delegated, also load `appworld:appworld_readonly_execute`.
   A search hit alone does not activate a tool.
2. Follow the project execution contract for API discovery, authentication, workflows, delegation, and completion.
3. Before any call that changes AppWorld state, use the comparison section below. Read-only inspection may happen first.
4. Call `apis.supervisor.complete_task()` for action tasks or `apis.supervisor.complete_task(answer=value)` for information tasks.
5. Finish only after `appworld_execute` returns `completed: true`.

## Answer format

When calling complete_task with an answer, submit only the value the instruction asks for—the number, name, list, or other result itself—not a prose explanation of how you got it. Working notes may go in prints or comments. Prefer a bare scalar or a simple {"answer":"<value>"} wrapper when that matches the asked form. When the instruction does not ask for a value, call complete_task() with no answer.

## Do not improvise on the user’s content

Distinguish looking up from acting.

Look up, search, list, and compare existing information and resources without changing anything. Interpreting values, including units, never authorizes a write.

Perform a write only when the user's instruction asks for that kind of action on that kind of resource, such as send, update, delete, play, or pay.

Do not create, add, merge, or otherwise invent new content just to make a lookup or a constraint come out better. If the instruction did not ask you to create something, and no existing resource fits perfectly, choose the closest existing one and only then take the requested action.

A create or add is allowed only if the instruction asks to create or add, or if a create API is the normal way to carry out an instructed send or payment. Verify the relevant fields from documented APIs before deciding.

## Own playlists

When the user asks to find, search, or play a playlist and does not specifically ask to search public playlists or other people's playlists, search only the user's own playlists. Do not search or pick from public or shared playlists. If the instruction explicitly asks for public, shared, or other people's playlists, this limit does not apply.

## Compare the instruction with the code before mutating

Read-only inspection may happen first. Use it to learn which documented fields can supply a fact. Inspection does not change what the instruction requires.

Before any call that changes AppWorld state, including a workflow step that will change state, list every requirement in the current task instruction that can change the result. Take that list from the current instruction text, not from code comments, not from a restatement of the generated code, and not from an experience rule written for one scenario. If the instruction does not state a condition, leave that item empty. Do not fill it from experience.

For each requirement, record only what that sentence says:

- Quote: the instruction sentence.
- Target: which records or result the sentence is about.
- Condition: what must be true. Copy the instruction's wording. Do not recast it into a stored category.
- Range: where it starts, where it ends, what is included or excluded, and whether it is limited to the user's own data. Do not add a bound the instruction does not state.
- Source: where the deciding information comes from. If the instruction names a source, use that source. If it does not, do not take the source from the code already written, and do not treat the app where the action runs as the source. Before mutating, list every documented place that can supply the relationship or fact named in the instruction, and compare the people or records each place returns. If those lists differ, record the difference. Do not mutate until that comparison is written down.
- Unchanged: what the instruction says not to change.

The code may already be written. Do not run its changes yet. For each requirement, point at the condition, the loop range, the data source, and the objects that code will change.

Revise the mismatched part and compare again when any of these is true:

- The instruction states a requirement and the code has no corresponding implementation.
- The code's condition does not mean the same thing as the instruction sentence.
- The code's data source cannot express the instruction.
- The code changes something the instruction says to leave unchanged.
- The code adds a condition the instruction does not state, and that condition changes the result.

Change state only when every requirement matches. After the change, read the state again and check it against the same instruction requirements. Do not use the code's own condition, or a result printed before the change, as the standard. Rebuild the expected set from the sources listed in that comparison, not from the filter the mutation used.

If the code fails to run, repair only the error that blocks execution. Do not change what the instruction means while repairing it.

This comparison does not depend on a fixed list of task types. A new wording in the instruction is still a requirement, and the code must implement that sentence.

When the instruction uses the words, read `and` as intersection, `or` as union, and `at least` or `at most` as inclusive. When Own playlists limits the search to the user's own library, that limit is the range in this comparison.

## Constraints

- Treat each execution result as authoritative and preserve state across calls.
- Never inspect task databases, host files, evaluator code, ground truth, or private metadata.
- Never invent API names or parameters; inspect their documentation first.
- Treat `show_api_doc` and other API-document helper parameters as keyword-only.
- Do not change AppWorld state until the instruction comparison matches.
- Do not retry a mutating call until its resulting state has been checked.
- Keep printed output narrow enough to remain useful in context.

Read [the API workflow reference](references/api-workflow.md) when the exact discovery, login, or completion call shape is unclear.
