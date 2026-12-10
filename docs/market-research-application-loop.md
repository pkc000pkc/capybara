# Market research application loop

This note maps the market-research sample (`000682` and any other six-digit ticker) onto the locked Agent ↔ Application loop. The legacy five-step `market_research` tool remains available. The loop itself is `update_research_application` plus the application server under `.capybara/applications/market-research/`.

| Check | What the sample does |
| --- | --- |
| 1. Natural-language goal | `goal.json` is a persistent goal. The workbench saves the statement before asking the agent, and a later statement revises the same goal. |
| 2. Agent creates or updates the application | `update_research_application` rewrites `application.json`: pages, rules, name, and the next version (`v1`, `v2`, …). It does not only start or stop a frozen `market-dashboard` `v1`. |
| 3. Application runs itself | After the agent shapes it, the application server fetches bars, analyzes them with the current rules and agreements, writes `pages/index.html`, and repeats on its own interval. The page can also post `/api/run`. A missing `examples/stock-analysis/000682_analysis.py` no longer blocks the legacy pipeline; a builtin analyzer is written instead. |
| 4. People read the page | The rendered page carries the goal, agreements, analysis, and data. The workbench opens that page and treats chat as the place to change the goal. |
| 5. Application calls the agent | Page actions post `/api/call-agent`. That handler starts a real `chat.message.send` run. The workbench “应用呼叫 Agent” button uses the same session-message path. Neither path returns the old fixed acknowledgement. |
| 6. Outcomes enter context | The tool writes the goal and agreements into the project context entry `行情研究约定`. A later model turn sees that entry, and the next application run follows the stored agreement. |
