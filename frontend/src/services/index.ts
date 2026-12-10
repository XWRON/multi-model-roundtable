/**
 * 传输层选择：真实 HTTP 或 fixtures 回放。
 *
 * - 默认：真实后端（契约 Base URL http://127.0.0.1:8788，开发期经 Vite 同源代理）。
 * - VITE_ROUNDTABLE_MOCK=1：contract/fixtures 回放，可用 ?scenario=<name> 选边界场景。
 *
 * 组件层只消费这里导出的 api / events，不允许出现 `if (mock)`。
 */
import { createApi, type HttpMethod, type JsonClient } from '../api/endpoints';
import { requestJson } from '../api/http';
import { connectEvents, type SseConnectOptions } from '../api/sse';
import { createFixtureClient, createFixtureEvents } from './mock/client';
import { getScenario, DEFAULT_SCENARIO, SCENARIOS, type Scenario } from './mock/scenarios';

export interface EventsConnector {
  connect: (opts: Omit<SseConnectOptions, 'baseUrl'>) => Promise<void>;
}

function readScenarioName(): string | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('scenario');
}

const useMock = import.meta.env.VITE_ROUNDTABLE_MOCK === '1';
const baseUrl = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '');
const scenario: Scenario | null = useMock ? getScenario(readScenarioName()) : null;

const httpClient: JsonClient = {
  request: <T>(method: HttpMethod, path: string, body?: unknown, signal?: AbortSignal) =>
    requestJson<T>(baseUrl, method, path, body, signal).then((r) => r.body),
};

const httpEvents: EventsConnector = {
  connect: (opts) => connectEvents({ ...opts, baseUrl }),
};

const client: JsonClient = scenario ? createFixtureClient({ scenario }) : httpClient;
const events: EventsConnector = scenario
  ? createFixtureEvents({ scenario, frameDelayMs: 30 })
  : httpEvents;

export const api = createApi(client);
export const eventStream = events;

/** mock 模式下可直达的样本会议 id；真实模式下为 null（组件按数据渲染，不写 if (mock)）。 */
export const sampleMeetingId: string | null = scenario ? scenario.snapshot.meetingId : null;

/** 上游说明：页面顶部如实告诉用户当前连的是什么。 */
export const upstream = scenario
  ? {
      kind: 'mock' as const,
      label: '模拟上游（contract/fixtures 回放）',
      detail: `${scenario.description}｜来源：${scenario.provenance}`,
      scenarioName: scenario.name,
      availableScenarios: Object.keys(SCENARIOS),
      defaultScenario: DEFAULT_SCENARIO,
    }
  : {
      kind: 'http' as const,
      label: import.meta.env.VITE_ROUNDTABLE_UPSTREAM === 'mock' ? '本地模拟模型' : 'API 连接模式',
      detail: `HTTP ${baseUrl || '同源 /api'}。模型上游由服务端配置。`,
      scenarioName: null,
      availableScenarios: [] as string[],
      defaultScenario: DEFAULT_SCENARIO,
    };
