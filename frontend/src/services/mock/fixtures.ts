/**
 * 契约样本读取层。
 *
 * 全部字节来自 contract/fixtures/（由 contract/export-fixtures.mjs 从真实运行的服务端录制）。
 * 这里**不手写任何业务假数据**；需要「注入」才能覆盖的验收项，集中在 scenarios.ts 并逐条标注。
 *
 * 类型断言说明：JSON 模块导入会把字面量放宽成 `string`，无法直接赋值给契约的联合类型，
 * 因此这里统一用 `as` 断言到 contract/roundtable.types.ts 的类型；形状漂移由
 * tests/fixtures.test.ts 的不变量断言兜底（seq===appliedSeq、账本无 total、unknown.costIsZero=false 等）。
 */
import type {
  CreateMeetingResponse,
  ErrorResponse,
  Ledger,
  MeetingEvent,
  MeetingSnapshot,
  ParticipantListResponse,
  SkipResponse,
  StartMeetingResponse,
} from '@contract/roundtable.types';

import createMeetingFixture from '@contract/fixtures/create-meeting.response.json';
import startMeetingFixture from '@contract/fixtures/start-meeting.response.json';
import snapshotFixture from '@contract/fixtures/snapshot.response.json';
import ledgerFixture from '@contract/fixtures/ledger.response.json';
import skipRejectionsFixture from '@contract/fixtures/skip-rejections.json';
import errorsFixture from '@contract/fixtures/errors.json';
import cursorEdgesFixture from '@contract/fixtures/cursor-edges.response.json';
import replayUnavailableFixture from '@contract/fixtures/replay-unavailable.response.json';
import eventTypesFixture from '@contract/fixtures/event-types.json';
import eventsRaw from '@contract/fixtures/events.sample.jsonl?raw';
import manifest from '@contract/fixtures/manifest.json';
import modelsFixture from '@contract/fixtures/models.response.json';
import controlsFixture from '@contract/fixtures/controls.response.json';

export const FIXTURE_MANIFEST = manifest;
export const fixtureModels = modelsFixture.response as ParticipantListResponse;
export const fixtureControls = controlsFixture.cases;

export const fixtureCreateMeeting = createMeetingFixture.response as CreateMeetingResponse;
export const fixtureStartMeeting = startMeetingFixture.response as StartMeetingResponse;
export const fixtureSnapshot = snapshotFixture.response as MeetingSnapshot;
export const fixtureLedger = ledgerFixture.response as Ledger;

/** 整场事件流（58 行，每行一个事件）。 */
export const fixtureEvents: MeetingEvent[] = eventsRaw
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => JSON.parse(l) as MeetingEvent);

/** 每种事件一条真实样本。 */
export const fixtureEventSamples = eventTypesFixture.samples as Record<string, MeetingEvent>;

/** 游标边界：四种 400 的 reason + accepted 边界。 */
export const fixtureCursorEdges = cursorEdgesFixture;

/** 显式游标 0 的 409。 */
export const fixtureReplayUnavailable = replayUnavailableFixture;

/** skip 的四种拒绝 + 暂停中的成功路径。 */
export const fixtureSkip = skipRejectionsFixture;

export type SkipRejectionCase = { http: number; body: ErrorResponse & Record<string, unknown> };
export const fixtureSkipRejections = skipRejectionsFixture.cases as Record<string, SkipRejectionCase>;
export const fixtureSkipSuccess = skipRejectionsFixture.successPathWhilePaused as {
  http: number;
  body: SkipResponse;
};

/** 统一错误信封的四类实例 + 废弃路由 409。 */
export const fixtureErrors = errorsFixture.cases as Record<
  string,
  { http: number; body: ErrorResponse & Record<string, unknown> }
>;

/** 样本里登记的保留窗口起点（replay-unavailable.response.json）。 */
export const fixtureEarliestSeq = replayUnavailableFixture.explicitZero.body.earliestSeq;
export const fixtureSnapshotSeqInReplay = replayUnavailableFixture.explicitZero.body.snapshotSeq;
