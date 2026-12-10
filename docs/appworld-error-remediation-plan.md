# AppWorld 错题改造方案

## 1. 改造目标

当前链路主要是：

```text
工具调用
  → 工具结果回到上下文
  → 模型继续判断
  → 模型再次调用工具
```

改造后的目标链路是：

```text
原始工具结果
  → 结构化观察
  → 实体与关系索引
  → 派生目标集合
  → 写入前门禁
  → Workflow 或直接执行
  → 写入后读回
  → 断言验证
  → 完成门禁
```

本方案针对两批 AppWorld 定向样本暴露出的五类问题：

1. 跨应用信息提取后，实体、金额、时间和关系没有准确关联。
2. 写入操作前缺少最终参数校验。
3. 写入后没有完整验证题目要求的状态断言。
4. 文件、状态变化和最终回答没有形成事务闭环。
5. A2A 在两批样本中都没有实际触发。

本文件定义改造边界、状态和验收方式，代码实现以当前 RuntimeLoop、协议和 AppWorld runner 为准。

## 2. 当前实现与缺口

| 能力 | 当前实现 | 真实缺口 |
| --- | --- | --- |
| 工具结果保存 | 已生成 tool-result artifact、observation、evidence 和语义观察 | 仍需把多个工具结果组成业务级跨应用事实关系 |
| 实体提取 | `extractRuntimeEntitySnapshots` 可识别稳定 ID，并保留类型、别名、关系引用、状态和来源 | 没有自动解决多候选的跨应用身份关联 |
| Schema 对齐 | 已有 `align`、`validate_schema`、`join` Workflow 节点 | 只能按字段和显式 key 对齐，不能稳定处理业务实体关系 |
| 写入前校验 | 有能力投影、权限、Schema、Workflow 和 AppWorld 字面目标证据门禁 | 仍需由任务计划提供金额、交易集合等业务级参数断言 |
| 写入后验证 | 有 completion action、evidence、action ledger 和 verification plan | 题目级最终状态断言仍需适配器或 Workflow 提供 |
| 事务闭环 | 有 `OperationBundle`、artifact、receipt、语义阶段、失败 reconcile 标记和 Workflow recovery | 业务级补偿动作仍需由具体适配器定义 |
| A2A | 有 child store、结果读取、消费审核、权限隔离和确定性推荐 | 真实 AppWorld 题目仍需验证推荐到委派、等待、消费的完整链路 |

相关现有实现：

- [`runtime-entity-snapshot.ts`](../apps/backend/src/core/runtime-entity-snapshot.ts)
- [`schema-alignment.ts`](../apps/backend/src/core/workflows/schema-alignment.ts)
- [`runtime-loop.ts`](../apps/backend/src/core/runtime-loop.ts)
- [`runtime-capability-projection.ts`](../apps/backend/src/core/runtime-capability-projection.ts)
- [`AppWorld guidance`](../examples/appworld/plugins/appworld-guidance/variables.json)

## 3. 核心数据结构

### 3.1 结构化观察 `ObservationRecord`

每个工具结果保留原始 artifact，同时生成结构化观察。

```ts
interface ObservationRecord {
  id: string
  toolName: string
  artifactId: string
  capturedAt: string
  outputSchemaId?: string
  valueKind: 'json' | 'text' | 'table' | 'command'
  status: 'observed' | 'normalized' | 'invalid'
  collections: CollectionSnapshot[]
  sourceHash: string
}
```

原始结果始终保留。结构化结果作为索引和计算输入，不能替代原始证据。

### 3.2 实体快照 `EntitySnapshot`

```ts
interface EntitySnapshot {
  id: string
  entityType: string
  canonicalId?: string
  aliases: string[]
  fields: Record<string, unknown>
  sourceRefs: string[]
  relationRefs: string[]
  capturedAt: string
  confidence: 'high' | 'medium' | 'low'
  status: 'verified' | 'candidate' | 'ambiguous'
  hash: string
}
```

当前 `extractRuntimeEntitySnapshots` 只做稳定 ID 提取。改造后补充实体类型、应用来源、别名、关系字段、来源 artifact、时间范围、候选状态和字段哈希。

### 3.3 派生集合 `DerivedSet`

跨工具任务不应让模型反复从原始文本中重新计算，而应保存派生集合。

```ts
interface DerivedSet {
  id: string
  name: string
  sourceRefs: string[]
  predicate: string
  members: Array<{
    entityId: string
    fields: Record<string, unknown>
    sourceRefs: string[]
  }>
  excludedMembers?: Array<{
    entityId: string
    reason: string
    sourceRefs: string[]
  }>
  hash: string
  status: 'complete' | 'partial' | 'ambiguous'
}
```

Venmo 任务至少需要保存全部室友、已付款人员、尚未付款人员、已存在请求人员和最终需要创建请求的人员集合。

Spotify 任务至少需要保存歌曲库、专辑库、播放列表歌曲集合、满足时长要求的候选播放列表和最终队列歌曲集合。

## 4. 跨应用信息提取改造

### 4.1 统一观察层

```text
tool-result artifact
  → outputSchema 校验
  → 集合识别
  → 实体提取
  → 字段规范化
  → 关系候选建立
  → EntitySnapshot
```

规范化只做确定性处理：

- 字段名映射
- 字符串清理
- 数字类型转换
- 日期标准化
- 列表去重
- 稳定 ID 提取
- 来源绑定

语义不明确的内容保留为 `candidate` 或 `ambiguous`，不能自动提升为事实。

### 4.2 身份和关系解析

跨应用关联需要独立的 `IdentityResolver`。

```text
候选记录 A
  + 候选记录 B
  + 共享 email、user_id、交易 ID 或文档来源
  → 关系确认
```

解析结果保留：

```ts
interface RelationResolution {
  leftEntityId: string
  rightEntityId: string
  relation: string
  sourceRefs: string[]
  matchKeys: string[]
  status: 'verified' | 'candidate' | 'ambiguous'
}
```

现有 `joinWorkflowRecords` 继续定位为确定性连接算子。身份解析不能在多候选时默认选择第一条。

## 5. 写入前参数校验

新增 `SideEffectIntent`，所有有副作用的工具调用都要先生成并校验。

```ts
interface SideEffectIntent {
  id: string
  toolName: string
  operation: string
  targetSetId?: string
  targetEntityIds: string[]
  arguments: Record<string, unknown>
  sourceRefs: string[]
  preconditionRefs: string[]
  argumentHash: string
  targetSetHash?: string
  idempotencyKey: string
  verificationPlanId: string
  reversibility: 'reversible' | 'compensatable' | 'irreversible'
}
```

运行时在写入前检查：

1. 所有目标实体来自当前运行的真实 artifact。
2. 所有金额、备注、状态和 ID 都有来源。
3. 目标集合没有 `ambiguous` 成员。
4. 目标集合不是意外为空或超出任务范围。
5. 参数 hash 与来源快照一致。
6. 同一 `idempotencyKey` 没有执行过。
7. 已存在的目标记录不会被重复创建。
8. 不可逆操作拥有前置验证 receipt。

当前能力投影判断工具是否可调用。新增门禁判断具体参数是否具备足够证据。

## 6. AppWorld 专用执行账本

`appworld_execute` 的参数是 Python 代码，RuntimeLoop 无法仅凭通用 JSON Schema 判断代码内部修改了哪些实体。因此需要 AppWorld 专用的执行账本。

```ts
interface AppWorldActionLedger {
  taskId: string
  codeHash: string
  readOperations: string[]
  mutationOperations: string[]
  targetRefs: string[]
  mutationCount: number
  beforeSnapshotRef?: string
  afterSnapshotRef?: string
  completionProbe: {
    completed: boolean
    checkedAt: string
  }
}
```

账本由 AppWorld runner 或执行端生成。RuntimeLoop 负责校验、保存和绑定，不自行猜测 Python 代码的业务语义。

需要区分：

- 普通读取结果用于形成实体和派生集合。
- `completed` 只作为最终完成信号。
- 中途不能使用评测结果调整策略。
- `completed: false` 不能被当成具体失败原因。
- 任务完成探针不能替代普通业务状态验证。

## 7. 写入后验证

当前 `validateTaskCompletion` 主要检查工具动作、evidence、Workflow、child、计划节点和运行状态。新增 `VerificationPlan` 检查。

```ts
interface VerificationPlan {
  id: string
  taskId: string
  assertions: Array<{
    id: string
    sourceRef: string
    expression: string
    expected?: unknown
    severity: 'required' | 'informational'
  }>
  readbackRefs: string[]
  status: 'pending' | 'passed' | 'failed'
  receiptId?: string
}
```

每个副作用节点需要具备读回节点和 assert 节点，或者由专用能力适配器提供验证。

推荐的 Workflow 结构：

```text
read_sources
  → normalize_records
  → derive_target_set
  → assert_target_set
  → write_records
  → readback_records
  → assert_final_state
  → return_answer
```

该结构覆盖 Venmo 收款人、金额、备注，Spotify 队列歌曲集合，评论和点赞交易 ID 集合，CSV 文件路径和内容，以及最终回答中的金额和统计值。

## 8. 复合任务事务闭环

新增任务级 `OperationBundle`，统一管理跨文件和外部应用操作。

```ts
interface OperationBundle {
  id: string
  taskId: string
  phase:
    | 'observed'
    | 'derived'
    | 'prepared'
    | 'applied'
    | 'verifying'
    | 'verified'
    | 'completed'
    | 'needs_reconcile'
  inputSnapshotRefs: string[]
  derivedSetRefs: string[]
  sideEffectIntentRefs: string[]
  verificationPlanRefs: string[]
  artifactRefs: string[]
  receiptRefs: string[]
}
```

状态迁移：

```text
observed
  → derived
  → prepared
  → applied
  → verifying
  → verified
  → completed
```

任何阶段失败都进入 `needs_reconcile`。进入该状态后停止后续副作用，重新读取真实状态，比较初始快照、目标集合和当前状态，只生成剩余必要操作，并重新执行验证。

文件导出后再删除账户的任务需要形成：

```text
读取资源
  → 生成 CSV artifact
  → 验证文件路径
  → 验证表头
  → 验证内容和唯一性
  → 保存验证 receipt
  → 执行账户删除
  → 验证账户状态
  → 完成任务
```

账户删除不能和文件生成放在同一个无条件 Workflow 节点中。

## 9. A2A 改造

### 9.1 当前状态

当前已经具备：

- 子任务存储
- 父子身份绑定
- 能力子集
- 结果 hash
- `read_child_result`
- `consume_child_result`
- 子结果候选化
- 父代理最终完成权限

缺口在于是否启用 A2A 主要依赖模型主动调用 `delegate_task`。两批 AppWorld 样本中 `delegate_task` 都没有实际调用。

### 9.2 确定性触发条件

RuntimeLoop 根据任务图和当前观察结果生成 `delegationRecommendation`。

建议在以下条件出现时进入委派阶段：

1. 存在两个以上相互独立的只读来源。
2. 任务跨越两个以上应用，且来源可以并行调查。
3. 预计工具轮数超过设定阈值。
4. 当前任务同时包含文件读取、关系解析和状态验证。
5. 主代理正在等待多个互不依赖的证据。
6. 某个分支只需要读取和整理，不需要父代理即时判断。

运行时状态增加：

```ts
interface DelegationRecommendation {
  required: boolean
  candidateTaskIds: string[]
  reason: string
  estimatedToolRounds: number
  allowedParallelism: number
}
```

### 9.3 委派后的状态

```text
父代理提交多个 delegate_task
  → 多个子代理并行运行
  → 父代理暂停依赖这些结果的工作
  → 子代理不能继续开启子代理
  → 父代理统一读取和审核结果
  → 接受结果后解除依赖节点
```

子代理结果先进入候选和 evidence。父代理消费审核后，才能用于完成计划节点。

## 10. 提示词调整

现有 AppWorld playbook 已包含读取、分页、筛选、写入和验证要求。改造重点是把运行时状态变成结构化输入，不继续堆叠长篇自然语言。

Runtime Prompt 增加：

```json
{
  "observations": [],
  "entitySnapshots": [],
  "derivedSets": [],
  "sideEffectIntents": [],
  "verificationPlans": [],
  "delegationRecommendation": {},
  "transactionPhase": "derived"
}
```

模型输出重点增加：

```json
{
  "decision": "tool_call",
  "actions": [],
  "verificationPlan": {},
  "sideEffectIntent": {},
  "uncertainties": []
}
```

完成时需要携带：

```json
{
  "decision": "finish",
  "userMessage": "...",
  "completionCheck": {
    "requiredActions": [],
    "requiredEvidenceRefs": [],
    "verificationReceiptRefs": [],
    "answerRefs": [],
    "unresolvedUncertaintyIds": []
  }
}
```

提示词负责提出计划和判断，代码负责验证引用、状态、集合和回执。

## 11. 实施阶段

### 阶段一

建立观察和实体索引。

- 扩展 `runtime-entity-snapshot`
- 增加工具输出集合识别
- 增加来源、时间、状态和 hash
- 保留原始 artifact
- 增加实体快照单元测试

### 阶段二

建立派生集合和关系解析。

- 增加 `DerivedSet`
- 增加跨工具身份关联
- 扩展 `join` 的来源和冲突记录
- 增加金额、时间和关系字段测试

### 阶段三

建立写入前门禁。

- 增加 `SideEffectIntent`
- 将目标集合、参数来源和 hash 绑定到工具调用
- 对副作用 Workflow 节点增加前置校验
- 对 AppWorld 增加执行账本接口

### 阶段四

建立写入后验证和事务状态。

- 增加 `VerificationPlan`
- 强制副作用节点具备读回或专用验证
- 扩展 `validateTaskCompletion`
- 增加 `needs_reconcile` 状态
- 增加文件和不可逆操作门禁

### 阶段五

建立确定性 A2A 触发。

- 增加委派复杂度判断
- 将建议投影到 Runtime Prompt
- 父代理等待子结果
- 多子代理并行
- 子代理禁止继续委派
- 增加真实 A2A 触发率和消费率指标

## 12. 验收标准

| 指标 | 目标 |
| --- | --- |
| 工具结果结构化成功率 | 所有可解析结果进入观察索引 |
| 实体关联准确率 | 目标实体无错误匹配 |
| 写入前参数拦截率 | 错误金额、用户和交易集合被阻断 |
| 写入后验证覆盖率 | 每个副作用都有验证 receipt |
| 重复写入率 | 0 |
| 复合任务未验证完成率 | 0 |
| 最终答案引用验证事实比例 | 100% |
| A2A 应触发任务的触发率 | 100% |
| A2A 子结果消费率 | 100% |
| 未完成任务错误完成率 | 0 |

优先顺序是先建立观察层、派生集合、写入前门禁和写入后验证，再完善 A2A 触发策略。这样可以避免子代理并行产生更多未经验证的候选结果。

## 13. 当前实施记录

本轮已经落地以下闭环：

- 工具结果保留原始 artifact，并从 `{ ok, result }` 包装中提取稳定实体快照。
- 每个可观察结果生成带来源 artifact、哈希和时间的语义观察，并自动形成有证据来源的派生实体集合。
- 有副作用的调用生成 `SideEffectIntent` 和 `VerificationPlan`。AppWorld 在缺少先前观察或目标引用时把验证标成证据不足，但不再因此拒绝派发。
- AppWorld runner 返回 `actionLedger`，记录代码哈希、读写操作、目标引用、变更数量和完成探针。RuntimeLoop 将它绑定到副作用意图和完成验证中。
- AppWorld 有副作用调用的完成门禁要求 `completed` 探针通过。只读调用由 `actionLedger.mutationCount === 0` 标记为已验证，不阻塞任务完成。
- 语义账本进入快照、checkpoint、导出状态和恢复状态，并以有界投影进入 Runtime Prompt。父代理的语义投影限制为 1400 字符，子代理沿用自身的任务与证据上下文，不额外注入语义账本投影，超过父代理限制时降级为计数、稳定 ID 和证据引用，原始结果仍通过 artifact 回读。
- `delegationRecommendation` 根据活动任务、跨应用观察和预计工具轮次进入运行时投影，继续由现有 A2A 权限和父代理审核机制执行。
- 实体快照保留稳定 ID、规范 ID、别名、关系引用、来源 artifact、哈希、置信度和候选状态。跨应用的语义身份冲突仍保留给模型和证据审核，不由确定性索引擅自合并。
- AppWorld 写入前证据仍记录在语义账本里：字面写入目标是否出现在已观察到的实体 ID 中。后来的决定删除了据此返回 `SEMANTIC_PREWRITE_GATE`、不调用外部执行端的执行拦截；缺少观察证据或出现未知字面目标时，调用仍会派发并执行。
- 失败的副作用验证计划会把语义事务阶段置为 `needs_reconcile`，不会因为没有 pending 计划而误报为 `verified`。
- `OperationBundle` 会在观察、派生、准备、执行、验证、失败 reconcile 和完成阶段累计输入快照、派生集、意图、验证计划、artifact 与 receipt 引用，并随 RuntimeLoop 快照、checkpoint 和恢复状态持久化。

验证覆盖：协议和后端类型检查、语义账本定向测试、实体快照测试、AppWorld runner 与只读策略测试均通过。RuntimeLoop 的原生工具多轮回归在语义投影压缩后通过，不再触发该用例此前遇到的上下文预算错误。AppWorld adapter smoke 以及 Project Context 防泄漏测试通过。完整 App 回归当前为 45/46，唯一失败是已有的 Skill 引用场景断言，定向的原生工具多轮用例单独通过。当前完整后端回归共 779 项，通过 772 项，失败 7 项，失败集中在既有 Skill、文件投影、A2A 长链路和训练兼容场景，语义账本新增的 12 项定向用例均通过。该结果说明本轮改造的定向闭环通过，但仓库整体仍有既有基线失败，不能表述为全仓库绿灯。

## 14. 本轮验收边界

已经可以由代码直接证明的部分：

- 原始工具结果、结构化观察、实体快照、派生集合和证据来源会一起保存，并可随 RuntimeLoop 状态恢复。
- AppWorld runner 会返回确定性的 `actionLedger`，RuntimeLoop 会保存并用于写入后验证。
- AppWorld 有副作用调用仍做写入后完成核对。写入前的证据不足不再拦截派发。读取调用不会被错误地要求完成探针。
- 语义投影有运行时字符上限，压缩不会删除原始 artifact 或快照中的完整数据。
- 失败验证会进入 `needs_reconcile`，完成判断不会越过该状态。
- `OperationBundle` 的引用集合和阶段会随观察、写入结果和完成门禁同步更新，恢复后可继续核对同一事务。

仍需在真实 AppWorld 题目上继续验收的部分：

- 业务实体的跨应用身份关联、金额和时间关系需要由 Workflow 算子、模型判断和证据审核共同完成。当前确定性层只建立候选索引，不自行解决多候选语义冲突。
- 题目级的完整最终状态断言需要由任务计划或 AppWorld 适配器提供。`completed` 探针只证明评测端接受当前状态，不能替代每个业务断言的读回。
- A2A 推荐已经进入运行时投影，是否实际委派仍需由启用 `childAgentEnabled` 的定向题验证真实触发、等待、消费和父代理完成门禁。
- A2A 定向回归目前为 23/24。唯一失败是子代理长链路在 JSON-only 修复轮达到既有上下文预算，诊断为固定提示词与控制 schema 的预算不足，未指向语义账本数据错误。
