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

Call APIs through `apis.<app_name>.<api_name>(**parameters)`. Whether a call may change state is decided only by the skill section "Compare the instruction with the code before mutating."

For collection or playlist updates, follow the execution contract: paginate the source, resolve titles to stable IDs, apply `to_add` and `to_remove`, then re-read the full ID set.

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
