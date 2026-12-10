/**
 * 错误分支表。
 *
 * 规则（任务书 §4）：**按 code 分支，不看 message**。这里把契约里的每个 code
 * 映射成一个「前端动作」，UI 层只消费动作，不自己判断 code。
 *
 * 类型来源：contract/roundtable.types.ts 的 `ErrorCode`。
 */
import type { ErrorCode } from '@contract/roundtable.types';

export type ErrorAction =
  /** 建会/启动失败：提示、不跳转、不自动重试（500 persist_failed） */
  | 'create_or_start_failed'
  /** 拉 snapshot 整屏重建（409 replay_unavailable） */
  | 'snapshot_rebuild'
  /** 前端 bug：游标拼错，按 reason 分支，清游标以 snapshot 重连并上报（400 invalid_last_event_id） */
  | 'cursor_bug'
  /** 忽略，以 snapshot 状态为准（409 meeting_already_started，多半是双击） */
  | 'ignore_use_snapshot'
  /** 隐藏 skip / 停止控件（409 meeting_not_started） */
  | 'hide_skip_and_stop'
  /** 切结束态，禁用全部控制（409 meeting_finished） */
  | 'switch_to_end'
  /** 提示改用「停止这条」并展示 turnId（409 turn_in_flight） */
  | 'use_stop_instead'
  /** 置灰 + 说明费用已产生不可撤销（409 turn_already_completed） */
  | 'disable_irreversible'
  /** 提示先暂停会议再选下一轮（409 no_pending_turn） */
  | 'pause_first'
  /** 前端 bug：上报并刷新 snapshot（404 participant_not_found） */
  | 'report_and_refresh'
  /** 输入框内提示，不弹窗（400 empty_interjection） */
  | 'inline_input_error'
  /** 定位到表单字段并展示 errors[]（400 invalid_budget* / budget_currency_required） */
  | 'form_field_errors'
  /** 旧路由已废弃，按 use[] 改调新路由（409 ambiguous_endpoint） */
  | 'deprecated_route'
  /** 配置页标红对应参与者（400 missing_credential / unknown_participant） */
  | 'mark_participant'
  /** 会议不存在：回配置页（404 meeting_not_found） */
  | 'meeting_gone'
  /** 路由/上游路径错：开发期错误（404 not_found / endpoint_not_found） */
  | 'route_bug'
  /** 通用错误条 + 手动重试按钮，不自动轮询（其他 5xx / 网络错误） */
  | 'generic_retry'
  /** 该参与者当前没有在飞 Turn（409 no_active_turn） */
  | 'no_active_turn'
  /** 单轮超时（turn_timeout） */
  | 'turn_timeout';

export interface ErrorActionDescriptor {
  action: ErrorAction;
  /** 给用户看的中文文案（不含服务端 message，避免按 message 分支）。 */
  userMessage: string;
  /** 是否属于「前端自己的 bug」，需要上报而不是提示用户。 */
  isFrontendBug: boolean;
}

const TABLE: Record<string, ErrorActionDescriptor> = {
  persist_failed: {
    action: 'create_or_start_failed',
    userMessage: '无法写入存储，请检查磁盘后重试',
    isFrontendBug: false,
  },
  replay_unavailable: {
    action: 'snapshot_rebuild',
    userMessage: '重放窗口不足，正在用快照整屏重建',
    isFrontendBug: false,
  },
  invalid_last_event_id: {
    action: 'cursor_bug',
    userMessage: '游标非法（前端缺陷），已改用快照重连',
    isFrontendBug: true,
  },
  meeting_already_started: {
    action: 'ignore_use_snapshot',
    userMessage: '会议已启动，以当前状态为准',
    isFrontendBug: false,
  },
  meeting_not_started: {
    action: 'hide_skip_and_stop',
    userMessage: '会议尚未启动',
    isFrontendBug: false,
  },
  meeting_finished: {
    action: 'switch_to_end',
    userMessage: '会议已结束',
    isFrontendBug: false,
  },
  turn_in_flight: {
    action: 'use_stop_instead',
    userMessage: '正在生成；要停止请用「停止这条」',
    isFrontendBug: false,
  },
  turn_already_completed: {
    action: 'disable_irreversible',
    userMessage: '该轮已发言，费用已产生，无法撤销',
    isFrontendBug: false,
  },
  no_pending_turn: {
    action: 'pause_first',
    userMessage: '先暂停会议，再选择下一轮要跳过的参与者',
    isFrontendBug: false,
  },
  participant_not_found: {
    action: 'report_and_refresh',
    userMessage: '参与者不存在，已刷新会议状态',
    isFrontendBug: true,
  },
  empty_interjection: {
    action: 'inline_input_error',
    userMessage: '插话内容不能为空',
    isFrontendBug: false,
  },
  invalid_budget: {
    action: 'form_field_errors',
    userMessage: '预算配置有误',
    isFrontendBug: false,
  },
  invalid_budget_amount: {
    action: 'form_field_errors',
    userMessage: '金额预算必须是正数',
    isFrontendBug: false,
  },
  budget_currency_required: {
    action: 'form_field_errors',
    userMessage: '填写了金额就必须选择币种',
    isFrontendBug: false,
  },
  invalid_on_exceed: {
    action: 'form_field_errors',
    userMessage: '超支动作非法',
    isFrontendBug: true,
  },
  invalid_unknown_policy: {
    action: 'form_field_errors',
    userMessage: '未知费用策略非法',
    isFrontendBug: true,
  },
  ambiguous_endpoint: {
    action: 'deprecated_route',
    userMessage: '该路由已废弃，请改用拆分后的新路由',
    isFrontendBug: true,
  },
  missing_credential: {
    action: 'mark_participant',
    userMessage: '参与者未配置凭据',
    isFrontendBug: false,
  },
  unknown_participant: {
    action: 'mark_participant',
    userMessage: '存在未知参与者',
    isFrontendBug: false,
  },
  no_model_selected: {
    action: 'form_field_errors',
    userMessage: '至少选择一个模型',
    isFrontendBug: false,
  },
  invalid_request: {
    action: 'form_field_errors',
    userMessage: '请求内容不完整',
    isFrontendBug: true,
  },
  meeting_not_found: {
    action: 'meeting_gone',
    userMessage: '会议不存在',
    isFrontendBug: false,
  },
  not_found: {
    action: 'route_bug',
    userMessage: '接口不存在',
    isFrontendBug: true,
  },
  endpoint_not_found: {
    action: 'route_bug',
    userMessage: '上游接口路径错误，请检查 baseURL',
    isFrontendBug: true,
  },
  no_active_turn: {
    action: 'no_active_turn',
    userMessage: '该参与者当前没有在飞的发言可停',
    isFrontendBug: false,
  },
  turn_timeout: {
    action: 'turn_timeout',
    userMessage: '本轮超时，可重试',
    isFrontendBug: false,
  },
  rate_limited: {
    action: 'generic_retry',
    userMessage: '上游限流，请稍后手动重试',
    isFrontendBug: false,
  },
  upstream_5xx: {
    action: 'generic_retry',
    userMessage: '上游服务异常，请手动重试',
    isFrontendBug: false,
  },
  network_error: {
    action: 'generic_retry',
    userMessage: '网络异常，请手动重试',
    isFrontendBug: false,
  },
  auth_failed: {
    action: 'mark_participant',
    userMessage: '上游凭据无效，请检查该参与者的密钥',
    isFrontendBug: false,
  },
  invalid_model: {
    action: 'mark_participant',
    userMessage: '上游不接受该模型名，请检查参与者配置',
    isFrontendBug: false,
  },
  engine_error: {
    action: 'generic_retry',
    userMessage: '调度引擎异常，请手动重试',
    isFrontendBug: true,
  },
};

const GENERIC_RETRY: ErrorActionDescriptor = {
  action: 'generic_retry',
  userMessage: '服务异常，请手动重试',
  isFrontendBug: false,
};

export function describeError(code: string | undefined, http?: number): ErrorActionDescriptor {
  if (code && TABLE[code]) return TABLE[code];
  // 未登记的 code：5xx 与网络错误走通用重试；其余按未知处理，同样不按 message 分支。
  if (http === undefined || http >= 500 || http === 0) return GENERIC_RETRY;
  return GENERIC_RETRY;
}

/** 契约里出现过的 code 全集，用于测试断言「表覆盖了全部 code」。 */
export const KNOWN_ERROR_CODES: readonly ErrorCode[] = [
  'meeting_not_found',
  'meeting_finished',
  'meeting_not_started',
  'meeting_already_started',
  'no_active_turn',
  'turn_in_flight',
  'turn_already_completed',
  'no_pending_turn',
  'participant_not_found',
  'empty_interjection',
  'ambiguous_endpoint',
  'no_model_selected',
  'unknown_participant',
  'invalid_budget',
  'invalid_budget_amount',
  'budget_currency_required',
  'invalid_on_exceed',
  'invalid_unknown_policy',
  'invalid_last_event_id',
  'replay_unavailable',
  'persist_failed',
  'already_skipped',
  'display_already_held',
  'display_not_held',
  'meeting_already_paused',
  'meeting_not_paused',
  'not_found',
  'invalid_model',
  'invalid_request',
  'auth_failed',
  'endpoint_not_found',
  'rate_limited',
  'upstream_5xx',
  'network_error',
  'missing_credential',
  'turn_timeout',
  'engine_error',
] as const;

export function isKnownErrorCode(code: string): code is ErrorCode {
  return (KNOWN_ERROR_CODES as readonly string[]).includes(code);
}
