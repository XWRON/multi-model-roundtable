/**
 * Multi-Model Roundtable · 前后端共享类型（契约 v1.1.5 · revision model-onboarding，2026-12-09；在此之前的基线与 v1.1.2 相同）
 *
 * v1.1.5 相对 v1.1.4（只做加法，向后兼容）：
 * - `CreateParticipantRequest.apiKey` 改为可用的只写入口：服务端把 Key 写入本机 `.env` 的新变量，
 *   `models.json` 只保存该变量名；响应、日志、GET /api/models 都不回显明文。
 * - 新增厂商/模型预设只影响前端表单预填，不改变接口语义。
 *
 * v1.1.4 相对 v1.1.3（只做加法，向后兼容）：
 * - 新增 `POST /api/meetings/{id}/summary`：只对 COMPLETED 会议补总结，写入快照 summary，不发新事件、不改账本。
 * - `GenerateSummaryRequest`（可选 modelId）与 `GenerateSummaryResponse`（summary + reusedParticipant）。
 *
 * v1.1.3 相对 v1.1.2（只做加法，向后兼容）：
 * - 启用契约里早已预留、但状态为 contract_only 的端点：POST/DELETE /api/participants、GET /api/meetings。
 * - `CreateParticipantRequest` 增加 `apiKeyEnv` / `maxTokens` / `thinking`：Key 只从环境变量读取，不存明文。
 * - `Participant` 增加可选的 `source`（env / config），列表页据此提示“环境变量配置 / 界面添加”。
 * - 图片附件按模型能力分流：`imageInput=true` 的模型收到原图，其余模型只收到文件名与大小。
 *
 * v1.1.2 相对 v1.1.1（只做加法，向后兼容）：
 * - `CreateMeetingRequest.attachments?`：最多 6 个会议附件，缺省 = 无附件。
 * - `CreateMeetingResponse.attachments?` 与 `MeetingSnapshot.attachments?`：元信息（不含正文 / base64）。
 * - 文本附件进入讨论与总结上下文；图片按模型能力分流（见 v1.1.3 修正）。
 *
 * 这是前后端唯一的类型来源：MiniMax 的 Mock 数据与 DeepSeek 的真实响应必须都能通过它。
 * 与 `reports/多模型圆桌V2.1_接口契约冻结_v1.1.1.md` 第 4 章逐条对应；端点清单见 `contract/contract.json`。
 *
 * 三条阅读约定：
 * 1. 事件时间用 epoch 毫秒（number），DTO 时间用 ISO 字符串。混用是线上 bug 高发点，故分开命名。
 * 2. 所有 id 都是**不透明字符串**，客户端不得解析、拼接或假设前缀（服务端可能换生成策略）。
 * 3. 凡 `cost.status === 'unknown'`，金额字段必须为 null；任何情况下不得折算成 0。
 *
 * 终审复审（v1.1.1-final / final-review-2）**只做加法与语义收紧，不删已有字段**：
 * - 新增 `SnapshotProjection`：快照自证（complete / appliedSeq / missingSeqs / unapplied / reasons），
 *   崩溃恢复后 seq 只能推进到「已应用的事件」，无法应用时不得生成看似完整的快照。
 * - `PersistenceState` 增加 recoveredAt / episodes / blockedTurns：降级→恢复必须显式可读。
 * - 新增 `persist_recovered` 事件；`persist_error` 明确「一个降级周期一次」。
 * - `StopReason` 增加 `persistence_degraded`；`MeetingEndEvent` 增加 `blockedTurns`。
 * - `InvalidLastEventIdResponse`：游标非法/超范围/重复参数统一 400，并给出 `reason`。
 * - final-review-2 收紧三处：`persist_recovered` 的发出时序（补写提交 + 重投影校验后才发）、
 *   `complete=false` 的服务端投递边界（只投递 seq<=appliedSeq）、`TurnRecord.turnId`（事件与账本一一对应）。
 *
 * v1.1.1 相对 v1.1 的增删（每一条都有对应的机器断言，见 contract/verify-contract.mjs）：
 * - `meeting_end` 删除 `costTotal` / `costCurrency`：单值合计会被读成跨币种总花费（只覆盖预算币种）。
 *   费用统一走 `ledger.byCurrency` + `ledger.unknown`。
 * - 重放游标区分「没有游标」与「显式 0」：显式 0 同样接受缺口检查；新增 `invalid_last_event_id`。
 * - 新增 `PersistenceState`（随快照返回）与 `persist_error` 事件：写库失败必须可见，不许静默。
 * - 新增 `persist_failed`（500）：建会/启动的关键落库失败时返回，且必须回滚。
 * - `StopReason` 增加 `process_restart`：进程崩溃后恢复的会议明确收成 ERROR，不假装还在跑。
 * - 新增 `Stage1ReachableStatus`：阶段 1 可达状态白名单，前端不得依赖白名单外的状态。
 *
 * v1.1 相对 v1.0 的增删（对应 P1–P4 决策，逐条可测）：
 * - 新增 `SkipScope` / `SkipResponse` / `SkipRejection`：skip 只跳过尚未启动的 Turn（P4）。
 * - 新增 `ReplayUnavailableResponse`：过旧 lastEventId 的 409 形状与前端回落流程（M5）。
 * - `MeetingStatus` 标注 `WAITING_USER` 阶段 1 不可达，前端不得依赖。
 * - 新增 `errorCodes` 相关成员：unknown_participant / meeting_already_started / meeting_not_started /
 *   turn_in_flight / turn_already_completed / no_pending_turn / replay_unavailable / already_skipped。
 * - 新增第 10 节 `PersistencePort`：仓储接口（P1），业务层不得直接依赖 SQLite 方言。
 */

/* ============================================================
 * 0. 基础枚举
 * ========================================================== */

/**
 * 会议生命周期。
 * - `IDLE`：已创建未启动。**创建阶段不得产生任何上游请求与费用**（P2）。
 * - `WAITING_USER`：阶段 1 **不可达**（插话走队列，会议保持 DISCUSSING/PAUSED）。
 *   保留枚举只为类型完整；前端不得据此设计任何界面分支。
 * - `SUMMARIZING`：阶段 1 同样不进入，阶段 2 才有。
 */
export type MeetingStatus =
  | 'IDLE'
  | 'INITIALIZING'
  | 'DISCUSSING'
  | 'PAUSED'
  | 'WAITING_USER'
  | 'SUMMARIZING'
  | 'COMPLETED'
  | 'ERROR';

/**
 * 阶段 1 **可达**的状态白名单（v1.1.1）。
 *
 * 完整枚举里保留 `WAITING_USER` / `SUMMARIZING` 是为了阶段 2 的向后兼容，
 * 但阶段 1 的服务端不会产生它们。前端做分支时必须 `switch` 在白名单上，
 * 不认识的（含 `WAITING_USER`、`SUMMARIZING`、以及未来新增的）一律走默认分支（不要写 UI）。
 *
 * 契约校验脚本会同时检查：源码里没有给 `WAITING_USER` 赋值、测试跑完全程没出现过它。
 */
export type Stage1ReachableStatus =
  | 'IDLE'
  | 'INITIALIZING'
  | 'DISCUSSING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'ERROR';

/** 运行时可直接 forEach 的白名单（与上面的联合类型逐项对应，`.d.ts` 里也可用）。 */
export declare const STAGE1_REACHABLE_STATUSES: readonly Stage1ReachableStatus[];

/** 单个参与者在会议内的运行态。注意与 MeetingStatus 不是一套，UI 不要混用。 */
export type ParticipantRunStatus =  | 'idle'
  | 'running'
  | 'done'
  | 'aborted'
  | 'skipped'
  | 'error';

/** 接入通道。冻结值只有这三个，`official_api` 之类的写法不在契约内。 */
export type Channel = 'api' | 'web_manual' | 'web_auto';

export type ProviderType = 'api' | 'mock' | 'web_manual';

export type StopReason = 'user_end' | 'budget_exceeded' | 'process_restart' | 'persistence_degraded';

/** 预算超支后的停止策略。 */
export type OnExceed = 'stop_new_turns' | 'abort_all';

/** 未知费用模型的约束方式。none = 明确不设上限（仅当用户显式选择）。 */
export type UnknownCapMode = 'call_cap' | 'token_cap' | 'call_and_token_cap' | 'none';

/* ============================================================
 * 1. 能力声明（冻结粒度：厂商 × 模型 × 通道）
 * ========================================================== */

/**
 * 能力状态。硬约束（`lintCapabilities` 断言）：
 * - verified 必须有 evidence.source；
 * - unverified / unknown 的 value 必须为 null，不能写 true；
 * - declared 必须有 source，且不得当作已验证结论使用。
 */
export type CapabilityStatus = 'verified' | 'declared' | 'unverified' | 'unknown';

export type CapabilityKey =
  | 'streaming'
  | 'cancellation'
  | 'usage'
  | 'usageCachedTokens'
  | 'structuredOutput'
  | 'toolCalling'
  | 'contextWindow'
  | 'priceKnown'
  | 'imageInput'
  | 'reasoningTokensExposed';

/** usage 的形态：'final_chunk' 表示只在流的最后一帧给出；null 表示未测/不存在。 */
export type CapabilityValue = boolean | number | string | null;

export interface CapabilityEvidence {
  /** 可复核来源，例如 "test/cross-vendor.json#C2"。 */
  source: string;
  /** 实测数值，例如 { stopToSocketCloseMs: 1 }。declared/unverified 时可为 null。 */
  measured: Record<string, number | string | boolean> | null;
  note?: string;
}

export interface Capability {
  value: CapabilityValue;
  status: CapabilityStatus;
  evidence: CapabilityEvidence | null;
}

/** 计费口径。priceStatus 不是 verified 时，任何费用都不得写入金额账本。 */
export interface Billing {
  currency: 'USD' | 'CNY' | null;
  priceStatus: 'verified' | 'unknown';
  source: string | null;
  note?: string;
}

/**
 * 能力记录。结构上**没有**「厂商级能力」这一层——
 * 「DeepSeek 支持 toolCalling」这种说法在这个类型里无法表达。
 */
export interface CapabilityRecord {
  vendor: string;
  modelId: string;
  channel: Channel;
  billing: Billing | null;
  caps: Record<CapabilityKey, Capability>;
}

/* ============================================================
 * 2. 参与者 / 模型
 * ========================================================== */

export interface Participant {
  /** 不透明 id，作为 participantId / agentId 在会议内使用。 */
  id: string;
  name: string;
  vendor: string;
  /** 厂商侧的模型名，例如 deepseek-flash、qwen-plus。 */
  model: string;
  providerType: ProviderType;
  channel: Channel;
  billing: Billing | null;
  /** 精简能力视图：value + status，供列表页直接渲染徽章。 */
  capabilities: Record<CapabilityKey, { value: CapabilityValue; status: CapabilityStatus }>;
  capabilityRecord: CapabilityRecord;
  /** 该参与者的凭据是否已配置。false 时不得允许加入会议。 */
  configured: boolean;
  /** v1.1.3：来源。env = .env 配置；config = 界面添加（models.json）。旧响应可省略。 */
  source?: 'env' | 'config';
}

export interface ParticipantListResponse {
  models: Participant[];
}

/**
 * 新建参与者（M2）。apiKey 是**只写字段**：任何 GET/PATCH 响应都不会回显它，
 * 只会给 `masked`（形如 `sk-3v5g…el91`）。前端不得把 Key 放进 localStorage。
 */
export interface CreateParticipantRequest {
  name: string;
  vendor: string;
  model: string;
  providerType: ProviderType;
  channel: Channel;
  baseURL?: string;
  /** 只写：服务端写入本机 .env 的新变量；models.json 只保存变量名，响应/日志不回显明文。 */
  apiKey?: string;
  /** v1.1.3：凭据所在的环境变量名；Key 值只从进程环境读取。 */
  apiKeyEnv?: string;
  /** v1.1.3：输出上限；缺省沿用厂商默认。 */
  maxTokens?: number;
  /** v1.1.3：思考开关；缺省走厂商默认。 */
  thinking?: 'enabled' | 'disabled';
  /** 覆盖默认能力声明。只允许声明 declared / unverified，verified 只能由测试写入。 */
  capabilityOverrides?: Partial<Record<CapabilityKey, { status: 'declared' | 'unverified'; source: string }>>;
}

export interface PatchParticipantRequest {
  name?: string;
  model?: string;
  baseURL?: string;
  /** 只写；传空字符串表示「清除凭据」，响应仍不回显。 */
  apiKey?: string;
  enabledForAutoDiscussion?: boolean;
}

export interface ParticipantTestResponse {
  ok: boolean;
  /** 真实探测到的模型名（不是配置里写的那个）。可用于发现「名字还在、行为已换」。 */
  servedModel: string | null;
  latencyMs: number | null;
  streaming: 'verified' | 'failed' | 'not_tested';
  usageShape: 'final_chunk' | 'absent' | 'unknown';
  error: { code: ErrorCode; message: string } | null;
}

/* ============================================================
 * 3. 会议创建 / 启动
 * ========================================================== */

export interface BudgetRequest {
  /** 金额预算。只约束「价目可核验且币种匹配」的参与者。 */
  amount?: number | null;
  /** 金额预算必须带币种，否则 400 budget_currency_required。 */
  currency?: 'USD' | 'CNY' | null;
  onExceed?: OnExceed;
  unknownPolicy?: {
    mode: UnknownCapMode;
    maxCallsPerParticipant?: number | null;
    maxTokensTotal?: number | null;
  };
}

export interface CreateMeetingRequest {
  topic: string;
  /** 参与者 id 列表。空数组 → 400 no_model_selected（不做「默认全选」以外的静默兜底）。 */
  participantIds: string[];
  /** 讨论轮数，默认 1。交叉讨论在阶段 1 由 maxRounds ≥ 2 表达。 */
  maxRounds?: number;
  budget?: BudgetRequest;
  /** null 显式关闭。省略保留旧客户端行为。启用会额外调用所选模型。 */
  summaryModelId?: string | null;
  /** v1.1.2：会议附件，最多 6 个；缺省 = 无附件，旧客户端行为不变。 */
  attachments?: MeetingAttachment[];
}

/**
 * v1.1.2 会议附件（请求侧）。
 * 文本类进入讨论与总结上下文；图片按模型能力分流：声明 imageInput=true 的模型收到原图，
 * 其余模型只收到文件名与大小。快照只保留元信息，不含 base64。
 */
export interface MeetingAttachment {
  /** 原始文件名，≤ 120 字符，仅展示。 */
  name: string;
  /** 白名单：text/*、application/json、image/png、image/jpeg、image/webp。 */
  mime: string;
  /** 原始字节数。 */
  size: number;
  kind: 'text' | 'image';
  /** kind=text 必填：UTF-8 文本，服务端截断到 40,000 字符并标记 truncated。 */
  text?: string;
  /** kind=image 可选：≤ 2MB base64，仅存档，不进入模型上下文。 */
  dataBase64?: string;
}

/** 附件元信息（响应 / 快照侧）。不含 text 与 base64，避免快照与 SSE 帧膨胀。 */
export interface MeetingAttachmentMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'text' | 'image';
  /** 文本类实际进入上下文的字符数（截断后）。图片为 0。 */
  textChars: number;
  /** 是否因长度上限被截断。 */
  truncated: boolean;
}

export interface BudgetWarning {
  code:
    | 'unknown_cost_default_cap_applied'
    | 'unknown_cost_capped_not_budgeted'
    | 'currency_out_of_budget_scope'
    | 'unknown_cost_uncapped';
  message: string;
  affected?: string[] | null;
  appliedPolicy?: unknown | null;
}

export interface BudgetPolicyEcho {
  amount: number | null;
  currency: 'USD' | 'CNY' | null;
  onExceed: OnExceed;
  unknownPolicy: {
    mode: UnknownCapMode;
    maxCallsPerParticipant: number | null;
    maxTokensTotal: number | null;
    explicit?: boolean;
    budgetActive?: boolean;
  };
  /** 金额预算实际覆盖到的参与者。 */
  inScope: string[];
  /** 可计价但币种不匹配 —— 金额预算对其不生效，不做汇率折算。 */
  outOfScope: string[];
  /** 费用未知的参与者。 */
  unknownModels: string[];
}

/**
 * 创建会议响应（201）。**语义：只创建，不启动。**
 * 此时 status 必为 IDLE，不会产生任何上游调用，也不会产生费用。
 */
export interface CreateMeetingResponse {
  meetingId: string;
  status: 'IDLE';
  topic: string;
  createdAt: string;
  participantIds: string[];
  budget: BudgetPolicyEcho;
  warnings: BudgetWarning[];
  /** v1.1.2：附件元信息回显；无附件时省略。 */
  attachments?: MeetingAttachmentMeta[];
}

export interface StartMeetingRequest {
  /** 首轮议题补充说明，可空。真正的议题以 CreateMeetingRequest.topic 为准。 */
  message?: string;
}

export interface StartMeetingResponse {
  ok: true;
  meetingId: string;
  status: 'INITIALIZING';
  startedAt: string;
}

/**
 * skip 的作用范围（P4）。
 * - `current_round`：当前轮已经开始 dispatch，但该参与者的 turn 还没启动。
 * - `next_round`：当前轮已收尾 / 会议处于暂停且下一轮尚未 dispatch，skip 落到即将开始的那一轮。
 * 证据：无论哪种范围，响应都回显 `round`，前端必须按回显的轮次展示，不得自行推断。
 */
export type SkipScope = 'current_round' | 'next_round';

/**
 * skip 成功（200）。**只影响尚未启动的 Turn**；在飞 Turn 一律拒绝（用 stop）。
 * 幂等：重复 skip 返回 `already:true` + `code:'already_skipped'`，不是 4xx。
 */
export interface SkipResponse {
  ok: true;
  /** true 表示这次调用没有改变状态（之前已经跳过）。 */
  already: boolean;
  code?: 'already_skipped';
  agentId: string;
  /** 实际生效的轮次。 */
  round: number;
  scope: SkipScope;
  /** 请求时会议是否处于暂停（暂停下的 skip 会在恢复后生效）。 */
  gated: boolean;
  requestedAt: EpochMs;
}

/**
 * skip 拒绝（4xx）。这三种拒绝不是失败，是「这个指令不该作用于这里」：
 * - `turn_in_flight` 409：该参与者有在飞 Turn。skip 不会中止已发出的请求，要停请用 stop。
 * - `turn_already_completed` 409：目标轮该参与者已经跑过（调用与费用已发生，不可撤销）。
 * - `no_pending_turn` 409：没有可作用的目标轮（未启动 / 轮间空档且未暂停 / 已结束见下）。
 * - `meeting_not_started` 409：会议仍是 IDLE，没有「当前轮」。
 * - `meeting_finished` 409：会议已结束。
 * - `participant_not_found` 404：agentId 不在本场会议里。
 */
export interface SkipRejection {
  ok: false;
  code: 'turn_in_flight' | 'turn_already_completed' | 'no_pending_turn'
    | 'meeting_not_started' | 'meeting_finished' | 'participant_not_found';
  message: string;
  /** 拒绝时若已知具体轮次/在飞 turn，一并给出，便于前端定位。 */
  round?: number;
  turnId?: string;
  scope?: SkipScope;
}

/**
 * 重放窗口不足（M5）· 409。
 *
 * 触发条件（v1.1.1 修订）：**显式**给出游标 且 `lastEventId < earliestSeq - 1`。
 * 「显式」包括 `Last-Event-ID` 头、query 参数 `lastEventId`（含 `0`），以及 `mode=replay`（等价于 0）。
 *
 * 关键区别，前端务必分清：
 * - **没有游标**：首次连接，服务端回 `event: snapshot` 首帧，与重放无关，不会 409。
 * - **显式 `lastEventId=0`**：客户端要求「从头重放」。若保留窗口已被裁剪，必须 409 ——
 *   否则服务端只能从最早保留的那条开始发，前端会把有洞的流当连续事件拼接。
 *
 * 前端回落（唯一正确做法）：
 * 1. 立刻 GET /api/meetings/{id}/snapshot，整屏重建；
 * 2. lastSeq = snapshot.seq；
 * 3. 从 snapshot.seq 续连 /events，**禁止**继续拼接旧 buffer。
 *
 * 注意：浏览器 `EventSource` 无法读取非 2xx 的响应体。用 EventSource 的实现只能看到
 * 「连接失败」，因此必须把「任何非 200 的 SSE 连接失败」都当成 replay_unavailable 处理，
 * 统一走 snapshot 重建。用 fetch 流式读取的实现才能读到本结构。
 */
export interface ReplayUnavailableResponse {
  ok: false;
  code: 'replay_unavailable';
  message: string;
  /** 客户端实际提供的游标（显式 0 就是 0；mode=replay 无游标时为 0）。 */
  lastEventId: number;
  /** 服务端仍保留的最小 seq。 */
  earliestSeq: number;
  /** 服务端当前最大 seq，等于快照的 seq；从这里续连不会有缺口。 */
  snapshotSeq: number;
}

/**
 * 游标非法 · 400（v1.1.1 终审复审细化）。
 *
 * 关键约定（前后端必须一致）：
 * - **空字符串 / 全空白** = 「没有游标」，不是非法值：返回 200 + 首帧 snapshot。
 *   浏览器首次连接不会带 `Last-Event-ID`；前端用 `?lastEventId=${lastId ?? ''}` 拼 URL 也会产生空值。
 * - **显式 0** 是真实游标，必须照常接受缺口检查（过旧就 409 replay_unavailable）。
 * - **超出安全整数**（> 2^53-1）不是「很大的游标」，而是无法比较的值：400 out_of_range。
 * - **重复且互相矛盾**的参数（`?lastEventId=5&lastEventId=10`，或合并后的 `Last-Event-ID: 5, 10`）
 *   一律 400 duplicate_param —— 服务端不替用户猜哪个才是意图。
 * - `Last-Event-ID` 头与 `lastEventId` 查询参数同时出现时，**头优先**（SSE 规范）；
 *   这不是歧义，是有定义的优先级，前端不要依赖「后者覆盖前者」。
 */
export interface InvalidLastEventIdResponse {
  ok: false;
  code: 'invalid_last_event_id';
  message: string;
  /** 原始输入（重复参数时是数组或合并后的字符串）。 */
  lastEventId: string | string[] | null;
  reason: 'not_integer' | 'negative' | 'out_of_range' | 'duplicate_param';
}

/* ============================================================
 * 4. 用量与费用
 * ========================================================== */

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** 缓存命中（按厂商语义：DeepSeek 为 prompt_cache_hit_tokens）。 */
  cachedInputTokens?: number | null;
  totalTokens?: number | null;
}

/** 费用未知的原因。前端必须能区分「没价目」与「没拿到 usage」。 */
export type CostReason =
  | 'price_unknown'
  | 'usage_missing'
  | 'turn_failed'
  | 'unknown';

/** 费用对象。status='unknown' 时 amount 与 currency 必须为 null。 */
export interface CostInfo {
  amount: number | null;
  currency: 'USD' | 'CNY' | null;
  status: 'known' | 'unknown';
  reason: CostReason | null;
}

export interface CurrencyLedger {
  /** 该币种下已知费用合计（只含 priceStatus=verified 的轮次）。 */
  knownCost: number;
  turns: number;
  /** 该币种的预算上限；未设则该币种无预算。 */
  budget: number | null;
  remaining: number | null;
}

/**
 * 账本。**刻意没有 total / crossCurrencyTotal 字段**。
 * 需要跨币种合计的一方请自行决定汇率并自担责任 —— 服务端不提供这个能力。
 */
export interface Ledger {
  meetingId?: string;
  status?: MeetingStatus;
  stop?: { reason: StopReason; code: string | null; at: EpochMs; detail: unknown } | null;
  byCurrency: Partial<Record<'USD' | 'CNY', CurrencyLedger>>;
  total?: undefined;
  unknown: {
    turns: number;
    inputTokens: number;
    outputTokens: number;
    reasons: Partial<Record<CostReason, number>>;
    /** 恒为 false。存在的意义就是防止调用方把这个桶读成 0。 */
    costIsZero: false;
  };
  budget: {
    /** 是否真的存在预算。false 表示「没设预算」，不等于「预算为 0」。 */
    active: boolean;
    amount: number | null;
    currency: 'USD' | 'CNY' | null;
    onExceed: OnExceed;
    unknownPolicy: BudgetPolicyEcho['unknownPolicy'];
    inScope: string[];
    outOfScope: string[];
    unknownModels: string[];
  };
  /** participantId → 实际调用次数（含失败）。 */
  calls: Record<string, number>;
  exceeded: { code: string; at: EpochMs; detail: unknown } | null;
  /** 会议级账本才有的逐轮明细。 */
  turns?: TurnRecord[];
}

export interface TurnRecord {
  agentId: string;
  round: number;
  status: ParticipantRunStatus;
  /**
   * 这一次发言的稳定标识，格式 `trn_{meetingId}_{agentId}_{turnCount}`。
   *
   * v1.1.1 复审新增：账本里的 Turn 必须能与事件里的 Turn 对上，否则「取消/审计/费用归属」
   * 只能靠 agentId+round 猜。同轮多参与者必须不同；同一参与者跨轮必须不同。
   * 阶段 1 起该字段恒有值（`status: 'skipped'` 不存在 Turn，也就没有 turnId）。
   */
  turnId?: string | null;
  usage?: Usage | null;
  cost?: number | null;
  costReason?: CostReason | null;
  costCurrency?: 'USD' | 'CNY' | null;
  priceKnown?: boolean;
  error?: { code: string; message: string } | null;
}

/** 快照里携带的预算摘要（不是账本，别拿它做统计）。 */
export interface BudgetSummary {
  /** 只表示「用户设了金额预算」。false ≠ 预算为 0，而是「没设」。 */
  active: boolean;
  currency: 'USD' | 'CNY' | null;
  amount: number | null;
  /**
   * 已花金额（只含价目可核验且币种匹配的轮次）。
   * **P3 闸门语义：spent 可能大于 amount**——预算只在「启动新 Turn 前」检查，
   * 最后一个已启动的 Turn 会跑完并记账。实测超支 2.12 倍（0.000212 / 0.0001）。
   * 前端必须把这一点写成明示文案，不得暗示「到达预算即停」。
   */
  spent: number | null;
  remaining: number | null;
  unknownTurns: number;
  unknownCostNote: string | null;
  exceeded: string | null;
}

/* ============================================================
 * 5. 快照（断线对账的唯一可信来源）
 * ========================================================== */

export interface SnapshotParticipant {
  id: string;
  name: string;
  status: ParticipantRunStatus;
  /** 已生成的完整文本。**不受 displayHeld 约束**——快照是对账通道，不是推送通道。 */
  text: string;
  /** 当前在飞 Turn 的 id，取消按钮要用它寻址；无在飞则为 null。 */
  turnId: string | null;
  currentRound: number | null;
  /** 暂停显示期间积压的未推送字数。 */
  heldChars: number;
  usage: Usage | null;
  cost: number | null;
  costReason: CostReason | null;
  costCurrency: 'USD' | 'CNY' | null;
  turnCount: number;
}

/**
 * 仓储健康度（v1.1.1）。随快照与 `persist_error` 事件一起出现。
 *
 * 三种状态要分清，前端文案不同：
 * - 正常：`degraded === false`，什么都没发生。
 * - 降级运行：`degraded === true`，会议还在内存里跑，但磁盘上不完整。**必须显示提示**。
 * - 建会/启动失败：不会出现在这里，而是 HTTP 500 `persist_failed`，会议根本没建/没启动。
 */
export interface PersistenceState {
  degraded: boolean;
  /** 失败的写次数（含事件追加）。只增不减，用于展示「已连续失败 N 次」。 */
  failures: number;
  lastError: string | null;
  lastFailureAt: EpochMs | null;
  /** 最近一次从降级恢复的时刻；null = 从未恢复过（或从未降级）。 */
  recoveredAt: EpochMs | null;
  /** 降级周期数。同一周期内反复失败不重复计数；恢复后再坏才算新周期。 */
  episodes: number;
  /** 因降级被拒绝启动的 Turn 数。>0 时会议最终必为 ERROR（stop.reason=persistence_degraded）。 */
  blockedTurns: number;
}

/**
 * 快照投影自证（v1.1.1 终审复审）。
 *
 * 快照不是「内存的截图」，而是「事件流投影到 seq 的结果」。这组字段让前端能判断
 * 眼前这份快照到底是完整历史，还是从残缺的事件流里重建出来的：
 *
 * - `seq`（快照顶层）= `appliedSeq`：只有**成功应用**的事件才能推进它；
 * - `complete=false`：必须显示「历史不完整」横幅，并禁用导出/「以此为据」的操作；
 * - `missingSeqs`：事件表里缺的序号（诊断事件不落库、事件被裁剪都会造成）；
 * - `unapplied`：存在但无法应用的事件（未知类型 / agentId 对不上 / 载荷损坏），
 *   遇到它时投影**立即停止推进**，绝不跳过它继续拼一个「看起来完整」的快照；
 * - `mergedTurns`：账本落后时从事件补出来的 Turn 数（崩溃时在飞的 Turn 必然如此）。
 */
export interface SnapshotProjection {
  complete: boolean;
  appliedSeq: number;
  missingSeqs: number[];
  unapplied: Array<{ seq: number | null; type: string | null; reason: ProjectionRejectReason }>;
  reasons: ProjectionRejectReason[];
  mergedTurns: number;
}

export type ProjectionRejectReason =
  | 'malformed_envelope'
  | 'wrong_meeting'
  | 'unknown_event_type'
  | 'unknown_agent'
  | 'malformed_payload'
  | 'event_gap'
  | 'record_ahead_of_events'
  | 'status_mismatch'
  | 'meeting_end_missing'
  | 'snapshot_ahead_of_events'
  | 'text_divergence'
  | 'turns_mismatch'
  | 'ledger_ahead_of_events';

export interface MeetingSummary {
  modelId: string;
  modelName: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'budget_blocked' | 'cancelled';
  turnId: string | null;
  text: string;
  error?: { code: string; message: string };
}

/** v1.1.4：会后补总结请求。modelId 省略时由服务端优先选择未参会的可用模型。 */
export interface GenerateSummaryRequest {
  modelId?: string;
}

/** v1.1.4：会后补总结响应。reusedParticipant=true 表示复用了参会模型（不足三个模型时的回退）。 */
export interface GenerateSummaryResponse {
  ok: true;
  summary: MeetingSummary;
  reusedParticipant: boolean;
}

export interface MeetingSnapshot {
  /** null 表示建会时显式关闭，旧会议可省略。 */
  summary?: MeetingSummary | null;
  /** v1.1.2：会议附件元信息（不含正文）；旧会议可省略。 */
  attachments?: MeetingAttachmentMeta[];
  meetingId: string;
  status: MeetingStatus;
  /** 已应用的事件序号 = projection.appliedSeq。与 SSE 的 seq 同一空间，用于对账。 */
  seq: number;
  topic: string;
  createdAt: string;
  maxRounds: number;
  interjections: number;
  displayHeld: boolean;
  meetingPaused: boolean;
  /**
   * 仓储健康度（v1.1.1）。
   *
   * `degraded: true` 表示：会议在内存里还在跑，但**关键数据没有完整落盘**。
   * 前端必须据此显示「本场未持久化，重启后会丢失」的提示，不得把它当正常会议展示。
   * 建会/启动时的关键落库失败不会走到这里 —— 那两种直接 500 persist_failed，不建会不启动。
   */
  persistence: PersistenceState;
  /** 投影自证：这份快照是从完整事件流重建的，还是从残片里拼的。前端必须读它。 */
  projection: SnapshotProjection;
  stop: { reason: StopReason; code: string | null; at: EpochMs; detail: unknown } | null;
  budget: BudgetSummary;
  models: Array<{
    id: string;
    name: string;
    vendor: string;
    model: string;
    channel: Channel;
    currency: 'USD' | 'CNY' | null;
    priceStatus: 'verified' | 'unknown';
  }>;
  agents: SnapshotParticipant[];
}

/* ============================================================
 * 6. SSE 事件
 * ========================================================== */

export type EpochMs = number;

/**
 * 事件信封。所有事件都带这四个字段，前端可用 eventId 去重、seq 排序。
 * 注意：载荷是**平铺**在这一层上的（不是嵌在 data 里），这是为了兼容阶段 0.5 已验收的实现。
 */
export interface EventEnvelope<T extends string> {
  eventId: string;
  seq: number;
  meetingId: string;
  type: T;
  at: EpochMs;
}

/**
 * SSE 帧的两种形态：
 * - `event: snapshot` + 快照 JSON（无 id 行）：首次连接且无 Last-Event-ID 时唯一会收到的一次性帧；
 * - 其余帧均为 `id: <seq>` + `event: <type>` + `data: <事件 JSON>`。
 */
export type SseFrame =
  | { kind: 'snapshot'; snapshot: MeetingSnapshot }
  | { kind: 'event'; event: MeetingEvent };

export interface TurnResultPayload {
  agentId: string;
  turnId: string;
  round: number;
  chars: number;
  /** 首字延迟（毫秒）。null = 未收到首字。 */
  ttftMs: number | null;
  totalMs: number | null;
  /** 中止指令 → 上游 socket 关闭的耗时。只有 aborted 才有意义。 */
  abortLatencyMs: number | null;
  usage: Usage | null;
  cost: number | null;
  costReason: CostReason | null;
  costCurrency: 'USD' | 'CNY' | null;
}

export type MeetingCreatedEvent = EventEnvelope<'meeting_created'> & {
  topic: string;
  agents: string[];
  maxRounds: number;
  budget: BudgetSummary;
};

export type BudgetWarningEvent = EventEnvelope<'budget_warning'> & BudgetWarning;

export type RoundStartEvent = EventEnvelope<'round_start'> & { round: number };
export type RoundEndEvent = EventEnvelope<'round_end'> & { round: number };

export type TurnStartEvent = EventEnvelope<'turn_start'> & {
  /** 总结复用 Turn 状态、正文事件和费用账本，通过 turnId 归属。 */
  purpose?: 'summary';
  agentId: string;
  turnId: string;
  round: number;
  turnCount: number;
};

export type AgentDeltaEvent = EventEnvelope<'agent_delta'> & {
  agentId: string;
  turnId: string | null;
  round?: number;
  text: string;
  /** true 表示这是暂停显示解除后的一次性补推。 */
  flushed?: boolean;
};

/** 暂停显示期间的进度心跳：**只有字数，没有文本**。 */
export type AgentProgressEvent = EventEnvelope<'agent_progress'> & {
  agentId: string;
  turnId: string | null;
  heldChars: number;
  displayHeld: true;
  finalPending?: boolean;
};

export type AgentDoneEvent = EventEnvelope<'agent_done'> & TurnResultPayload & { flushed?: boolean };
export type AgentAbortedEvent = EventEnvelope<'agent_aborted'> & TurnResultPayload & { flushed?: boolean };

export type AgentErrorEvent = EventEnvelope<'agent_error'> & {
  agentId: string;
  turnId: string;
  round: number;
  /** 归一化后的稳定错误码，见 ErrorCode。 */
  code: string;
  /** 已脱敏的人可读信息，不含上游原始 JSON、不含密钥。 */
  message: string;
};

/**
 * 跳过原因。前 6 个由调度器给出，最后一个是用户指令：
 * - `user_skip`：用户对该参与者下了 skip（P4），只作用于尚未启动的 Turn。
 * 其余为调度器判定：预算闸门、会议结束等。
 */
export type SkipReason =
  | 'user_skip'
  | 'amount_budget_exhausted'
  | 'unknown_cost_call_cap_reached'
  | 'unknown_cost_token_cap_reached'
  | 'budget_exceeded'
  | 'user_end'
  | 'meeting_ended'
  /**
   * 存储降级：不是跳过，是**拒绝启动**。
   * 收到这个 reason 说明会议记录已经写不进磁盘，这个 Turn 根本没发出请求（0 费用）。
   * 前端必须同时展示 persistence.degraded，并把会议最终状态当 ERROR 处理。
   */
  | 'persistence_degraded';

export type AgentSkippedEvent = EventEnvelope<'agent_skipped'> & {
  agentId: string;
  round: number;
  reason: SkipReason | string;
  /** 只有 user_skip 才带：本次跳过的范围（current_round / next_round）。 */
  scope?: SkipScope;
  detail?: unknown;
};

export type DisplayHeldEvent = EventEnvelope<'display_held'> & { inFlight: string[]; note: string };
export type DisplayReleasedEvent = EventEnvelope<'display_released'> & {
  flushed: Record<string, number>;
  events: number;
};

export type MeetingPausedEvent = EventEnvelope<'meeting_paused'> & {
  inFlight: string[];
  waiting: number;
  note: string;
};
export type MeetingResumedEvent = EventEnvelope<'meeting_resumed'> & {
  restoredStatus: MeetingStatus;
  released: number;
};
export type TurnGatedEvent = EventEnvelope<'turn_gated'> & { waiting: number };

export type UserMessageEvent = EventEnvelope<'user_message'> & { text: string; target: string | null };

export type StopReasonEvent = EventEnvelope<'stop_reason'> & {
  reason: StopReason;
  code: string | null;
  stoppedAt: EpochMs;
  detail: unknown;
};

export type MeetingEndEvent = EventEnvelope<'meeting_end'> & {
  status: MeetingStatus;
  stop: { reason: StopReason; code: string | null; at: EpochMs; detail: unknown } | null;
  doneTurns: number;
  abortedTurns: number;
  errorTurns: number;
  /**
   * 费用**只在这里**：分币种（byCurrency）+ 算不出的部分（unknown）。
   *
   * v1.1.1 删除了 costTotal / costCurrency。原因是它们在任何跨币种会议里都会被读成
   * 「本场总花费」，实际只覆盖预算币种那一部分 —— 一个会被误读成总和的数字，
   * 比没有这个数字更危险。要展示合计请自己做，并自己承担汇率与口径。
   */
  ledger: Ledger;
  /** 费用未知的轮次数。是计数，不是金额，因此可以跨币种统计。 */
  costUnknownTurns: number;
  /**
   * 因存储降级被拒绝启动的 Turn 数。
   * >0 时 status 必为 ERROR、stop.reason 必为 persistence_degraded ——
   * 这不是「跳过」，是「该跑的没跑」，不能当成功收场。
   */
  blockedTurns: number;
};

export type MeetingErrorEvent = EventEnvelope<'meeting_error'> & { code: string; message: string };

/**
 * 存储写失败（v1.1.1）。会议内**只发一次**，避免刷屏；后续失败只累加 `persistence.failures`。
 * 收到它前端应立刻把界面切到「降级」样式，并提示「本场记录可能不完整」。
 */
export type PersistErrorEvent = EventEnvelope<'persist_error'> & {
  message: string;
  failures: number;
  degraded: true;
};

/**
 * 存储恢复（v1.1.1 终审复审）。一个降级周期结束时发一次，与 `persist_error` 配对。
 *
 * `repairedEvents` 是恢复时补写回事件表的事件条数：降级期间的 delta 只进了内存，
 * 恢复后必须补写，否则事件表永远有洞，重启后的投影只能标 `complete=false`。
 * 收到它前端才能把「本场未持久化」的横幅撤掉——靠轮询快照猜是不行的。
 *
 * **发出时序（final-review-2 收紧）**：探测写成功 → 差集补写（单事务提交）→ 回读校验
 * 1..seq 无缺口且重投影 `complete` → **用单个事务把 degraded=false / recoveredAt 写进会议行与快照
 * 并确认提交成功** → 才发本条。
 * 任一步失败则保持 `degraded=true` 且不发（健康状态写失败会回退内存标记，绝不提前宣告）。
 * 也就是说：**收到它 = 事件表已补齐、历史已校验、健康状态已原子落库**，不是「存储又能写了」的同义词。
 */
export type PersistRecoveredEvent = EventEnvelope<'persist_recovered'> & {
  /** 本次降级周期内累计的失败次数（恢复后仍保留，用于诊断）。 */
  failures: number;
  repairedEvents: number;
  fromSeq: number | null;
  recoveredAt: EpochMs;
  /** 发出前那次回读/重投影校验的结果，仅作诊断；`complete=false` 不会出现在已发出的事件里。 */
  verified?: { complete: boolean; appliedSeq: number };
};

export type MeetingEvent =
  | MeetingCreatedEvent
  | BudgetWarningEvent
  | RoundStartEvent
  | RoundEndEvent
  | TurnStartEvent
  | AgentDeltaEvent
  | AgentProgressEvent
  | AgentDoneEvent
  | AgentAbortedEvent
  | AgentErrorEvent
  | AgentSkippedEvent
  | DisplayHeldEvent
  | DisplayReleasedEvent
  | MeetingPausedEvent
  | MeetingResumedEvent
  | TurnGatedEvent
  | UserMessageEvent
  | StopReasonEvent
  | MeetingEndEvent
  | MeetingErrorEvent
  | PersistErrorEvent
  | PersistRecoveredEvent;

/* ============================================================
 * 7. 控制指令的响应
 * ========================================================== */

/** 统一错误信封。所有非 2xx 响应都是这个形状。 */
export interface ErrorResponse {
  ok: false;
  code: ErrorCode | string;
  message?: string;
  use?: string[];
}

export interface DisplayHoldResponse {
  ok: true;
  already: boolean;
  code?: 'display_already_held';
  inFlight?: string[];
}
export interface DisplayReleaseResponse {
  ok: true;
  already: boolean;
  code?: 'display_not_held';
  /** participantId → 补推字数。 */
  flushed: Record<string, number> | {};
}
export interface MeetingPauseResponse {
  ok: true;
  already: boolean;
  code?: 'meeting_already_paused';
  inFlight?: string[];
  waiting?: number;
}
export interface MeetingResumeResponse {
  ok: true;
  already: boolean;
  code?: 'meeting_not_paused';
  restoredStatus?: MeetingStatus;
  released?: number;
}
export interface EndMeetingResponse {
  ok: true;
}
export interface CancelTurnResponse {
  ok: true;
  agentId: string;
  turnId: string;
  /** 指令生效时刻（epoch ms）。前端用它算「取消了多久才真断」。 */
  requestedAt: EpochMs;
}
export interface InterjectRequest {
  /** 用户插话正文。空字符串 → 400 empty_interjection。 */
  text: string;
  /** 指定只让某个参与者回应；null = 全体。 */
  target?: string | null;
}

export interface InterjectResponse {
  ok: true;
  /** 恒为 true：插话一律排队，在本轮结束后补一轮。 */
  queued: true;
  wasBusy: boolean;
}

/* ============================================================
 * 8. 错误码
 * ========================================================== */

/** 服务端归一化后的稳定错误码。前端按 code 分支，不按 message 分支。 */
export type ErrorCode =
  // ---- 会议/控制 ----
  | 'meeting_not_found'
  | 'meeting_finished'
  | 'meeting_not_started'
  | 'meeting_already_started'
  | 'no_active_turn'
  | 'turn_in_flight'
  | 'turn_already_completed'
  | 'no_pending_turn'
  | 'participant_not_found'
  | 'empty_interjection'
  | 'ambiguous_endpoint'
  | 'no_model_selected'
  | 'unknown_participant'
  | 'invalid_budget'
  | 'invalid_attachment'
  | 'invalid_budget_amount'
  | 'budget_currency_required'
  | 'invalid_on_exceed'
  | 'invalid_unknown_policy'
  | 'invalid_last_event_id'
  // ---- 流/重放 ----
  | 'replay_unavailable'
  // ---- 存储（v1.1.1）----
  | 'persist_failed'
  // ---- 会后补总结（v1.1.4，HTTP 500）----
  | 'summary_failed'
  // ---- 幂等返回里出现的 code（HTTP 仍是 200） ----
  | 'already_skipped'
  | 'display_already_held'
  | 'display_not_held'
  | 'meeting_already_paused'
  | 'meeting_not_paused'
  // ---- 路由 ----
  | 'not_found'
  // ---- 上游（由 errors.mjs 归一化，跨厂商唯一） ----
  | 'invalid_model'
  | 'invalid_request'
  | 'auth_failed'
  | 'endpoint_not_found'
  | 'rate_limited'
  | 'upstream_5xx'
  | 'network_error'
  | 'missing_credential'
  | 'turn_timeout'
  | 'engine_error';

/* ============================================================
 * 9. 阶段 1 后续模块的契约（已冻结、待实现） 
 * ========================================================== */

/** M7 · 会议列表项。 */
export interface MeetingListItem {
  meetingId: string;
  topic: string;
  status: MeetingStatus;
  createdAt: string;
  completedAt: string | null;
  participantCount: number;
  rounds: number;
  /** 只给已知币种的合计，按币种分列；未知费用另计。 */
  cost: { byCurrency: Partial<Record<'USD' | 'CNY', number>>; unknownTurns: number };
}

export interface Paginated<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * M7 · 历史详情（比 snapshot 多：已完成轮次、插话、结束原因）。
 *
 * `Omit<..., 'interjections'>` 是必须的：快照里 `interjections` 只是**条数**（number），
 * 历史详情里是**逐条内容**（数组）。同名不同类型会让继承关系直接报 TS2430，
 * 所以这里显式覆盖，并说明两者语义不同 —— 前端不要混用同一个字段名做两件事。
 */
export interface MeetingHistory extends Omit<MeetingSnapshot, 'interjections'> {
  completedAt: string | null;
  turns: TurnRecord[];
  interjections: Array<{ text: string; target: string | null; at: EpochMs; round: number | null }>;
}

/** M8 · Manual Web 任务。来源必须可追溯；usage/费用保持 null，不得伪造。 */
export interface WebTask {
  taskId: string;
  meetingId: string;
  agentId: string;
  round: number;
  /** 可直接复制到目标网页的完整提示词。 */
  prompt: string;
  /** 目标站点标识，例如 'chatgpt' | 'deepseek' | 'gemini'，由创建者声明。 */
  targetSite: string;
  status: 'waiting' | 'submitted' | 'expired' | 'cancelled';
  createdAt: string;
  expiresAt: string;
  submittedAt: string | null;
}

export interface CreateWebTaskRequest {
  meetingId: string;
  agentId: string;
  /** 目标站点标识，由前端的选择器给出；服务端只记录，不校验可达性。 */
  targetSite: string;
  /** 该任务的有效期（秒），默认 1800。超时后只能取消并重新生成。 */
  ttlSeconds?: number;
}

export interface WebTaskSubmitRequest {
  /** 用户从网页复制回来的回答原文。 */
  content: string;
  /** 用户声称的来源 URL（可空，但空则来源可信度更低，必须记录）。 */
  sourceUrl?: string | null;
}

export interface WebTaskSubmitResponse {
  ok: true;
  taskId: string;
  turnId: string;
  /** 恒为 human_paste —— 手动回填永远不是 official_api。 */
  sourceType: 'human_paste';
  usage: null;
  cost: { amount: null; currency: null; status: 'unknown'; reason: 'price_unknown' };
}

/** M10 · 结构化导出（只定契约，不实现执行）。 */
export interface MeetingExport {
  meetingId: string;
  topic: string;
  status: MeetingStatus;
  createdAt: string;
  completedAt: string | null;
  participants: Array<Pick<Participant, 'id' | 'name' | 'vendor' | 'model' | 'channel'>>;
  rounds: Array<{
    round: number;
    messages: Array<{
      turnId: string;
      agentId: string;
      content: string;
      status: ParticipantRunStatus;
      usage: Usage | null;
      cost: CostInfo;
      source: { type: 'official_api' | 'human_paste' | 'web_auto'; site?: string };
    }>;
  }>;
  summary: string | null;
  ledger: Ledger;
  /** 导出格式版本，便于下游解析。 */
  schemaVersion: '1.0';
}

/* ============================================================
 * 10. 持久化端口（P1）· 阶段 1 用 SQLite 实现，接口按可迁移 PostgreSQL 设计
 * ========================================================== */

/**
 * 会议行。字段集合刻意与 SQLite 表的列一一对应，但**类型里不出现任何方言**：
 * 时间用 ISO 字符串，布尔用 boolean，JSON 用对象。
 * 迁移 PG 时只需换实现，业务层不动。
 */
export interface MeetingRecord {
  meetingId: string;
  topic: string;
  status: MeetingStatus;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  maxRounds: number;
  participantIds: string[];
  /** 解算后的预算策略（含 inScope/outOfScope/unknownModels），不是用户原始输入。 */
  budget: BudgetPolicyEcho;
  stop: { reason: StopReason; code: string | null; at: EpochMs; detail: unknown } | null;
  displayHeld: boolean;
  meetingPaused: boolean;
  /** 已发出的最大事件序号；快照的 seq 必须与它相等。 */
  seq: number;
}

/**
 * 仓储端口。**业务层只允许通过这组方法读写**，不得出现 `db.exec('...')`。
 *
 * 契约要求（P1）：
 * - `appendEvent` 以 `(meetingId, seq)` 为幂等键：同一 seq 重复写不得产生两条。
 * - `saveLedger` 存的是**整份账本**（含 turns），重启后必须与关闭前逐字相等。
 * - `saveSnapshot` 是恢复缓存，不是真值来源；真值仍是事件流 + 账本。
 * - 迁移触发条件见冻结稿第 3.3 节（多进程写 / 多租户 / >2GB 或 >千万事件 / 跨机读写）。
 */
export interface PersistencePort {
  saveMeeting(record: MeetingRecord): void;
  loadMeeting(meetingId: string): MeetingRecord | null;
  hasMeeting(meetingId: string): boolean;

  appendEvent(meetingId: string, event: MeetingEvent): void;
  eventsSince(meetingId: string, seqExclusive: number): MeetingEvent[];
  earliestSeq(meetingId: string): number | null;

  saveSnapshot(meetingId: string, snapshot: MeetingSnapshot): void;
  loadSnapshot(meetingId: string): MeetingSnapshot | null;

  saveLedger(meetingId: string, ledger: Ledger): void;
  loadLedger(meetingId: string): Ledger | null;

  saveTurns(meetingId: string, turns: TurnRecord[]): void;
  loadTurns(meetingId: string): TurnRecord[];

  /**
   * 建会失败回滚（v1.1.1）：一次删掉这场会议在五张表里的全部痕迹。
   * 没有它，`POST /api/meetings` 在写入中途失败时只能返回 500 却留下半场会议，
   * 重启后会被 recover() 复活成一场「从未启动过」的僵尸会议。
   */
  deleteMeeting(meetingId: string): void;

  close(): void;
}

