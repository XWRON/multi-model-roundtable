/**
 * 端点薄封装。
 *
 * 路径逐字取自 contract/contract.json 的 endpoints[]；类型全部 import 自
 * contract/roundtable.types.ts —— 这里不声明任何 interface。
 */
import type {
  CancelTurnResponse,
  CreateMeetingRequest,
  CreateMeetingResponse,
  CreateParticipantRequest,
  DisplayHoldResponse,
  DisplayReleaseResponse,
  EndMeetingResponse,
  GenerateSummaryResponse,
  InterjectRequest,
  InterjectResponse,
  Ledger,
  MeetingListItem,
  MeetingPauseResponse,
  MeetingResumeResponse,
  MeetingSnapshot,
  Paginated,
  Participant,
  ParticipantListResponse,
  SkipResponse,
  StartMeetingRequest,
  StartMeetingResponse,
} from '@contract/roundtable.types';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** 传输层抽象：http 或 fixtures。业务层只认这个接口，不认 fetch。 */
export interface JsonClient {
  request<T>(method: HttpMethod, path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
}

const m = (meetingId: string) => encodeURIComponent(meetingId);
const a = (agentId: string) => encodeURIComponent(agentId);

export function createApi(client: JsonClient) {
  return {
    /** GET /api/models —— 参与者与能力声明列表。 */
    listModels: (signal?: AbortSignal) =>
      client.request<ParticipantListResponse>('GET', '/api/models', undefined, signal),

    /** GET /api/meetings —— 分页会议列表（历史记录与全量费用汇总的数据源）。 */
    listMeetings: (params: { limit?: number; cursor?: string | null } = {}, signal?: AbortSignal) => {
      const query = new URLSearchParams();
      if (params.limit) query.set('limit', String(params.limit));
      if (params.cursor) query.set('cursor', params.cursor);
      const suffix = query.toString() ? `?${query}` : '';
      return client.request<Paginated<MeetingListItem>>('GET', `/api/meetings${suffix}`, undefined, signal);
    },

    /** POST /api/participants —— 添加模型；只接受 apiKeyEnv，不接收明文 Key。 */
    createParticipant: (req: CreateParticipantRequest) =>
      client.request<Participant>('POST', '/api/participants', req),

    /** DELETE /api/participants/{id} —— env 模型软停用；config 模型移除。 */
    deleteParticipant: (id: string) =>
      client.request<{ ok: true; softDeleted: true }>('DELETE', `/api/participants/${encodeURIComponent(id)}`),

    /** POST /api/meetings/{id}/summary —— 会后补总结，仅 COMPLETED；省略 modelId 时服务端优先选未参会模型。 */
    generateMeetingSummary: (id: string, modelId?: string) =>
      client.request<GenerateSummaryResponse>(
        'POST',
        `/api/meetings/${encodeURIComponent(id)}/summary`,
        modelId ? { modelId } : {},
      ),

    /** POST /api/meetings —— 只落库，status=IDLE，零上游调用、零费用。 */
    createMeeting: (req: CreateMeetingRequest) =>
      client.request<CreateMeetingResponse>('POST', '/api/meetings', req),

    /** POST /api/meetings/{id}/start —— 真正开跑；重复调用 409 meeting_already_started。 */
    startMeeting: (meetingId: string, req: StartMeetingRequest = {}) =>
      client.request<StartMeetingResponse>('POST', `/api/meetings/${m(meetingId)}/start`, req),

    /** GET /api/meetings/{id}/snapshot —— 断线对账唯一可信来源。 */
    getSnapshot: (meetingId: string, signal?: AbortSignal) =>
      client.request<MeetingSnapshot>('GET', `/api/meetings/${m(meetingId)}/snapshot`, undefined, signal),

    /** GET /api/meetings/{id}/ledger —— 账本明细（含 turns[]）唯一来源。 */
    getLedger: (meetingId: string, signal?: AbortSignal) =>
      client.request<Ledger>('GET', `/api/meetings/${m(meetingId)}/ledger`, undefined, signal),

    /** 暂停显示（停推流，上游继续跑）。 */
    displayHold: (meetingId: string) =>
      client.request<DisplayHoldResponse>('POST', `/api/meetings/${m(meetingId)}/display/hold`, {}),

    /** 恢复显示（把积压一次性放出来）。 */
    displayRelease: (meetingId: string) =>
      client.request<DisplayReleaseResponse>('POST', `/api/meetings/${m(meetingId)}/display/release`, {}),

    /** 暂停会议（不起新 turn，在飞跑完）。 */
    meetingPause: (meetingId: string) =>
      client.request<MeetingPauseResponse>('POST', `/api/meetings/${m(meetingId)}/meeting/pause`, {}),

    /** 恢复会议。 */
    meetingResume: (meetingId: string) =>
      client.request<MeetingResumeResponse>('POST', `/api/meetings/${m(meetingId)}/meeting/resume`, {}),

    /** 结束整场会议。 */
    endMeeting: (meetingId: string) =>
      client.request<EndMeetingResponse>('POST', `/api/meetings/${m(meetingId)}/end`, {}),

    /** 停止这一条 Turn（寻址单位是参与者；响应回 turnId）。会议会继续往下跑。 */
    stopAgent: (meetingId: string, agentId: string) =>
      client.request<CancelTurnResponse>('POST', `/api/meetings/${m(meetingId)}/agent/${a(agentId)}/stop`, {}),

    /** 跳过尚未启动的 Turn；目标轮以响应里的 round/scope 为准，前端不推断。 */
    skipAgent: (meetingId: string, agentId: string) =>
      client.request<SkipResponse>('POST', `/api/meetings/${m(meetingId)}/agent/${a(agentId)}/skip`, {}),

    /** 插话：一律排队，本轮结束后补一轮。 */
    interject: (meetingId: string, req: InterjectRequest) =>
      client.request<InterjectResponse>('POST', `/api/meetings/${m(meetingId)}/interject`, req),
  };
}

export type RoundtableApi = ReturnType<typeof createApi>;
