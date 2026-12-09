# AppWorld API Workflow

Use these calls only through `appworld_execute`.

The execution environment already defines `apis`. Do not use `import apis`, `from apis import ...`,
`.__doc__`, or other Python introspection.

## Discover

```python
print(apis.api_docs.show_app_descriptions())
print(apis.api_docs.show_api_descriptions(app_name="supervisor"))
print(apis.api_docs.show_api_doc(app_name="supervisor", api_name="show_account_passwords"))
```

All API-document helper arguments are keyword-only. Related documentation calls may be placed in
the same `appworld_execute` block to avoid unnecessary model rounds.

Inspect the descriptions for the one or two apps implied by the task. Then inspect the exact API document before calling an unfamiliar API.

## Authenticate

Use the Supervisor's documented account-password API to obtain the task user's credentials. Call each app's documented login API and retain the returned access token in the stateful Python environment.

## Act And Verify

Before a call that changes state, compare the current task instruction with the code that will run. List every requirement in the current task instruction that can change the result, from the instruction text itself. For each one, check the code's condition, data source, range, and the objects it will change. Revise a mismatch and compare again. When the instruction names a relationship, include a relationship_comparison record first: copy instruction_sentence from the current instruction, and name the code filter, the data source, and the field in that source that expresses the relationship. Do not write that sentence by restating the code. Only then call APIs through `apis.<app_name>.<api_name>(**parameters)`.

After a mutation, call a read API and check the result against those same instruction requirements, not against the code's own condition. A runtime error may be repaired only so the code can run. Do not change the task's meaning while repairing it. Check identifiers, quantities, recipients, dates, and status values against the instruction.

For collection or playlist updates, treat messages and notes as a paginated source of truth. Read
all pages, extract every requested item, resolve names to stable IDs, and calculate the exact
desired-ID set before writing. Compare it with the current set (`to_add = desired - current`,
`to_remove = current - desired`), apply only those deltas, then re-read and compare the complete
set. Repair until the sets are identical; counts or mutation success messages alone are not proof.

## Complete

For action-only tasks:

```python
apis.supervisor.complete_task()
```

For tasks asking for information:

```python
apis.supervisor.complete_task(answer=answer_value)
```

When calling complete_task with an answer, submit only the value the instruction asks for—the number, name, list, or other result itself—not a prose explanation of how you got it. Working notes may go in prints or comments. Prefer a bare scalar or a simple {"answer":"<value>"} wrapper when that matches the asked form. When the instruction does not ask for a value, call complete_task() with no answer.

The surrounding tool result must report `completed: true` before the Agent returns a completed Loop status.
