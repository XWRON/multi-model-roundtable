# contract/fixtures

契约版本：**1.1.1**（与 `contract/contract.json` 的 `version` 一致，审计会核对）

由 `node contract/export-fixtures.mjs` 从**真实运行中的服务端**录下来，不是手写的。
每份样本的录制时间见 `manifest.json` 中对应的 `capturedAt`。本次保留原 10 份样本原文，新增模型和控制端点样本。

**响应样本共 12 个**（`manifest.json` 登记 12 条）。
`manifest.json` 与本文 `README.md` 是**说明文件，不计入样本数**——统计口径以 manifest 的
`sampleCount` 为准，审计会把它与磁盘上的 `.json`/`.jsonl` 数量对齐。

**来源声明**：样本来自 `phase05/src/server.mjs` 的真实 HTTP 响应；上游模型是
`phase05/src/mock-upstream.mjs` 本地桩，因此这些样本**只证明服务端的出参形状，
不构成任何真实厂商 API 的验证结论**。

**安全声明**：本目录不含 API Key、Bearer 令牌、账号口令、JWT、环境变量赋值、
用户主目录绝对路径、内网/回路地址、邮箱/手机号/身份证号。
审计脚本：`node contract/audit-fixtures.mjs`（由 `verify-contract.mjs` 第 4k 条断言调用）。

**未实现声明**：`contract.json` 里 status 为 `contract_only` 的端点**没有任何样本**，
它们在本目录中一律不存在——不拿假响应冒充已实现。

| 文件 | 端点 | 用途 |
|---|---|---|
| `create-meeting.response.json` | meetings.create | 两步建会第一步：status=IDLE、warnings 在花钱前就可见、budget 原样回显 |
| `start-meeting.response.json` | meetings.start | 两步建会第二步：INITIALIZING，允许重复调用被发现（409 meeting_already_started） |
| `skip-rejections.json` | meetings.agent.skip | skip 的四种拒绝形状 + 「暂停→收尾→跳过下一轮→恢复」这条阶段 1 唯一可用路径 |
| `snapshot.response.json` | meetings.snapshot | 断线重连整屏重建的数据源：含 agents[].turnId、双暂停开关、persistence 健康度、projection 自证 |
| `ledger.response.json` | meetings.ledger | 分币种账本；没有 total 字段是有意设计（跨币种不相加），unknown.costIsZero 恒为 false |
| `events.sample.jsonl` | meetings.events | 一整场会议的事件流，每行一个事件，用于实现 SSE 解析与状态机（元数据在 manifest.json 里） |
| `event-types.json` | meetings.events | 每种事件一条真实样本（同类型取第一条），做 TS 类型与渲染分支的对照表 |
| `replay-unavailable.response.json` | meetings.events | 显式 lastEventId=0 在保留窗口被裁剪后必须 409；无游标则 200 + 首帧 snapshot——两者不能混为一谈 |
| `cursor-edges.response.json` | meetings.events | 游标四种 400 的 reason 与 accepted 边界，供前端与后端对齐错误码（不靠 message 分支） |
| `errors.json` | meetings.create | 统一错误信封 { ok:false, code, message, ... } 的四类实例 + 废弃路由的 409 |
| `models.response.json` | models.list | 模型列表、能力声明、计费和配置状态，供前端配置页回放 |
| `controls.response.json` | meetings.display.hold | 七种控制的 HTTP 状态与响应体，含重复操作、非法输入、终态及单条中止和整场结束 |

每个 `.json` 的 `_meta` 里都有 `source / capturedAt / purpose / endpoint / implemented`；
`.jsonl` 每行必须是事件本体，元数据统一登记在 `manifest.json`。
