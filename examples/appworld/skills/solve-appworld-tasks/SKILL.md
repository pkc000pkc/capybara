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
7. Call the minimum application APIs needed to satisfy the instruction.
8. Read the affected state back and confirm the requested values.
9. Call `apis.supervisor.complete_task()` for action tasks or `apis.supervisor.complete_task(answer=value)` for information tasks.
10. Finish only after `appworld_execute` returns `completed: true`.

## Quantity answers

When the user instruction asks for a quantity (how much, how many, a total, an amount, a count, or a sum), the answer argument to complete_task must be only the bare scalar, such as 42 or "42", not a prose explanation of how it was computed. Working notes, breakdowns, and reasoning may go in prints or comments; they must not be the answer value. If a JSON wrapper is used, prefer {"answer":"<number>"} with a numeric string, still not prose. When the instruction does not ask for a value, call complete_task() with no answer and do not invent one.

## Reconstructing collection changes

When a task describes changes in messages, notes, or search results, first build the complete
desired collection from all relevant pages. Paginate explicitly until the source is exhausted,
resolve every title to a stable ID, and write down the desired ID set before mutating. Read the
current collection, compute exact `to_add` and `to_remove` sets, apply only those deltas, then read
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

## Constraints

- Treat each execution result as authoritative and preserve state across calls.
- Never inspect task databases, host files, evaluator code, ground truth, or private metadata.
- Never invent API names or parameters; inspect their documentation first.
- Treat `show_api_doc` and other API-document helper parameters as keyword-only.
- Avoid broad listings when a filtered API is available.
- Do not retry a mutating call until its resulting state has been checked.
- Keep printed output narrow enough to remain useful in context.

Read [the API workflow reference](references/api-workflow.md) when API discovery, login, or completion semantics are unclear.
