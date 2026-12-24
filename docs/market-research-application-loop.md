# 行情研究应用闭环

这份说明把行情研究样板（`000682` 以及其他六位证券代码）对照到已锁定的 Agent ↔ Application 闭环。旧的五步 `market_research` 工具仍保留。闭环本身走 `update_research_application`，以及项目目录 `.capybara/applications/market-research/` 下的应用服务。

| 验收 | 样板现在做什么 |
| --- | --- |
| 1. 人用自然语言下达或调整研究目标 | `goal.json` 保存持久目标。工作台先保存这句话，再交给 Agent。同一目标可以修订。 |
| 2. Agent 创建或更新该 Application | `update_research_application` 重写 `application.json`：页面、规则、名称，以及下一个版本（`v1`、`v2`…）。这不是只启停冻结的 `market-dashboard` `v1`。 |
| 3. Application 自行拉数、分析并写出页面 | Agent 塑造应用后，应用服务自己拉日线，按当前规则和约定分析，写入 `pages/index.html`，并按自己的间隔再跑。页面也可以 `POST /api/run`。会话重新连接时，已塑造的应用会重新对外提供页面。缺少 `examples/stock-analysis/000682_analysis.py` 时，旧流水线会写入内置分析脚本，不再直接失败。 |
| 4. 人主要从应用页面看结果 | 页面带有目标、约定、分析和日线。工作台打开这一页；聊天用来改目标。 |
| 5. 应用能回调 Agent | 页面上的缺数据、改规则、再分析会 `POST /api/call-agent`，宿主据此发出 `chat.message.send` 并真正跑一轮模型。工作台的「应用呼叫 Agent」走同一条会话消息路径。回调之后，Agent 需要把结果写回页面和项目上下文。页面会等待目标修订、应用版本或最近一轮运行变化后刷新。 |
| 6. 结果进入 context，下一轮还记得约定 | 工具把目标和约定写入项目上下文条目「行情研究约定」。后续模型轮次能看到这条约定；下一次应用自跑会按约定改变页面。 |

## 测试

- `apps/backend/test/market-research-loop.test.ts`：目标持久化、应用版本递增、应用自跑、页面回调、回调后同时写回页面和上下文、重连后恢复页面与回调，以及后续轮次仍能看到约定。
- `apps/workbench/test/application-agent-callback.test.cjs`：应用会话消息会启动模型运行，不再返回固定回执。
- 凡是真正调用模型的测试，只从环境变量 `BIGMODEL_API_KEY` 读取智谱密钥，使用仓库已有的 `main-glm` 配置：`glm-5.3-flash`，`https://open.bigmodel.cn/api/paas/v4`。密钥不会写入代码、文档或日志。环境里没有这把密钥时，这些 live 测试跳过。
- `glm-5.3-flash` 不能关闭思考。运行时对这类模型使用合法的 `reasoning_effort: low`，避免默认 `max` 思考把项目默认的 2000 输出额度用在可见工具调用和 JSON 信封之前。输出被截断时，运行时会要求模型重发完整结果，而不是把半截文本当成最终答复。
- 工具轮之后，发给 GLM 的历史消息不能带 `content: null`，空的 assistant+tool_calls 会省略 content，并回传 `reasoning_content`。否则提供方会返回 HTTP 400 / 1214 `messages 参数非法`。
- 默认输入预算裁掉最早历史时，必须保留最近一条 user 消息。GLM 不接受只有 system、assistant、tool 而没有 user 的请求，同样会返回 1214。
- 补回 user 之后如果请求仍超默认输入预算，运行时会丢掉或压缩较早的大块工具结果，但保留最近一轮工具结果，并且最终请求必须落在可用输入预算内。
- 若模型返回从 `binding` 开始、缺少 `envelopeVersion` 或空数组的 finish 对象，运行时会补成 ControlEnvelopeV2。`completionCheck.requiredEvidenceRefs` 里若误写了已完成的 `call:` 回执，且这些回执不是文档证据 ID，运行时会去掉它们；可见工具结果足够时可以用 `[]`。
- 工作流断言会把常见的 JavaScript 谓词（`===`、`!==`、`&&`、`||`、`.includes`）改写成 JSONata。断言根已经是步骤输入、但路径仍写成 `input.` 时，只有该前缀路径在步骤输入上不存在，才会按包装后的输入再求值。条件本身为假时，断言仍然失败。
- 模型用 `runtime/deadline` 等待自己创建的 deadline 时，运行时按已有的 `deadline` 等待处理。其他不受支持的等待会要求模型修复协议，可以结束任务或改用受支持的等待，而不会在页面已经写出后直接让整次运行失败。
- 研究回调已经写回页面和上下文后，如果 finish 缺少 `completionCheck`，运行时会用当前 binding 和已登记回执补成有效的完成检查。页面还没写回时，这种 finish 不会被接受。回调写回后，只复述已完成交付的 continue 也会收口，不会因为缺少新的 reasoning step 让整次运行失败。

桌面壳里的整条点击验收需要单独做。后端和 IPC 测试覆盖闭环机制，但不能代替 Electron 窗口里的人工或脚本点击。
