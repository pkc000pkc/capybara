---
name: solve-appworld-tasks
description: Solve stateful AppWorld benchmark tasks through API discovery, authenticated application calls, state verification, and Supervisor completion. Use when the current task runs in an AppWorld environment or requires operating its simulated apps through the appworld_execute project tool.
---

# Solve AppWorld Tasks

## Workflow

1. Search the resource catalog for `AppWorld` and load the returned execution tool and this Skill.
   If an independent read-only branch will be delegated, also search for and load the exact
   `appworld:appworld_readonly_execute` resource before completing the discovery step. A search
   hit alone does not activate a tool.
2. Use the pre-bound `apis` object directly; never import it or inspect Python internals.
3. Call API-document helpers with keyword arguments. Use
   `show_api_descriptions(app_name="...")` to list one app and
   `show_api_doc(app_name="...", api_name="...")` for an exact signature.
4. Inspect only the relevant API descriptions and exact API documents. Combine related read-only
   documentation calls into one execution when practical.
5. Obtain account credentials through the Supervisor API when authentication is required.
6. When `execute_workflow` is projected, combine a predictable chain of two or more
   `appworld_execute` calls into one temporary workflow. Use direct `appworld_execute` for
   discovery or when the next arguments depend on interpreting a result. Read-only child agents
   may use `appworld_readonly_execute` for approved read APIs and cannot complete the task.
7. Before any call that changes AppWorld state, compare the current instruction with the code that will run. Read-only inspection may happen before that comparison.
8. Call the minimum application APIs needed to satisfy the instruction. Do not run a state change until the comparison matches.
9. Read the affected state back and verify it against the same instruction requirements, not against the code's own condition.
10. Call `apis.supervisor.complete_task()` for action tasks or `apis.supervisor.complete_task(answer=value)` for information tasks.
11. Finish only after `appworld_execute` returns `completed: true`.

## Answer format

When calling complete_task with an answer, submit only the value the instruction asks for—the number, name, list, or other result itself—not a prose explanation of how you got it. Working notes may go in prints or comments. Prefer a bare scalar or a simple {"answer":"<value>"} wrapper when that matches the asked form. When the instruction does not ask for a value, call complete_task() with no answer.

## Reconstructing collection changes

When a task describes changes in messages, notes, or search results, first build the complete
desired collection from all relevant pages. Paginate explicitly until the source is exhausted,
resolve every title to a stable ID, and write down the desired ID set before mutating. That
desired set is still checked by the instruction comparison below. Do not mutate until the
comparison matches. Read the current collection, compute exact `to_add` and `to_remove` sets,
apply only those deltas, then read
the collection again and compare the full stable-ID set. Repair any remaining delta and do not
complete the task while a requested add or removal is missing, even if the mutation response says
success.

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
- Source: where the deciding information comes from. If the instruction names a source, use that source. If it does not, name the source the code will actually use, and decide whether that source can express the instruction.
- Unchanged: what the instruction says not to change.

The code may already be written. Do not run its changes yet. For each requirement, point at the condition, the loop range, the data source, and the objects that code will change.

Revise the mismatched part and compare again when any of these is true:

- The instruction states a requirement and the code has no corresponding implementation.
- The code's condition does not mean the same thing as the instruction sentence.
- The code's data source cannot express the instruction.
- The code changes something the instruction says to leave unchanged.
- The code adds a condition the instruction does not state, and that condition changes the result.

When the instruction names a relationship, the mutating code must include a `relationship_comparison` record before the mutation runs. Copy `instruction_sentence` from the current instruction text. Also record the code `filter`, the `source` the code actually calls, and the `field` in that source that expresses the named relationship. Do not write that sentence by restating the code. The runtime does not execute the mutation when the record is missing or that field cannot express the relationship, and it does not assign the relationship to one fixed app.

```python
relationship_comparison = {
    "instruction_sentence": "<sentence copied from the current instruction>",
    "filter": "<filter expression that also appears in this code>",
    "source": "apis.<app>.<read_operation>",
    "field": "<field that expresses the relationship named in that sentence>",
}
```

Change state only when every requirement matches. After the change, read the state again and check it against the same instruction requirements. Do not use the code's own condition, or a result printed before the change, as the standard.

If the code fails to run, repair only the error that blocks execution. Do not change what the instruction means while repairing it.

This comparison does not depend on a fixed list of task types. A new wording in the instruction is still a requirement, and the code must implement that sentence.

When the instruction uses the words, read `and` as intersection, `or` as union, and `at least` or `at most` as inclusive. When Own playlists limits the search to the user's own library, that limit is the range in this comparison.

## Constraints

- Treat each execution result as authoritative and preserve state across calls.
- Never inspect task databases, host files, evaluator code, ground truth, or private metadata.
- Never invent API names or parameters; inspect their documentation first.
- Treat `show_api_doc` and other API-document helper parameters as keyword-only.
- Avoid broad listings when a filtered API is available.
- Do not change AppWorld state until the instruction comparison matches.
- Do not retry a mutating call until its resulting state has been checked.
- Keep printed output narrow enough to remain useful in context.

Read [the API workflow reference](references/api-workflow.md) when API discovery, login, or completion semantics are unclear.
