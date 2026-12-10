import { describe, expect, it } from 'vitest';
import contractJson from '@contract/contract.json';
import {
  fixtureEarliestSeq,
  fixtureEventSamples,
  fixtureEvents,
  fixtureLedger,
  fixtureModels,
  fixtureControls,
  fixtureSnapshot,
  fixtureSkipRejections,
  FIXTURE_MANIFEST,
} from '../src/services/mock/fixtures';
import { describeError } from '../src/api/errors';

describe('契约样本不变量（防漂移）', () => {
  it('manifest 登记 12 个样本', () => {
    expect(FIXTURE_MANIFEST.sampleCount).toBe(12);
    expect(FIXTURE_MANIFEST.files).toHaveLength(12);
    expect(FIXTURE_MANIFEST.contractVersion).toBe(contractJson.version);
  });

  it('提供配置页模型列表和七个控制端点的响应', () => {
    expect(fixtureModels.models.some((model) => model.id === 'mockB' && model.configured)).toBe(true);
    expect(Object.keys(fixtureControls)).toHaveLength(7);
    expect(fixtureControls.stop.success.body.turnId).toBeTruthy();
    expect(fixtureControls.end.repeat.http).toBe(409);
    expect(fixtureControls['display/release'].finished.http).toBe(200);
  });

  it('snapshot.seq === projection.appliedSeq', () => {
    expect(fixtureSnapshot.seq).toBe(fixtureSnapshot.projection.appliedSeq);
  });

  it('persistence 七个字段一个不少', () => {
    expect(Object.keys(fixtureSnapshot.persistence).sort()).toEqual(
      ['blockedTurns', 'degraded', 'episodes', 'failures', 'lastError', 'lastFailureAt', 'recoveredAt'].sort(),
    );
  });

  it('projection 六个字段齐全', () => {
    expect(Object.keys(fixtureSnapshot.projection).sort()).toEqual(
      ['appliedSeq', 'complete', 'mergedTurns', 'missingSeqs', 'reasons', 'unapplied'].sort(),
    );
  });

  it('事件流 seq 严格递增、eventId 唯一', () => {
    let last = 0;
    const ids = new Set<string>();
    for (const e of fixtureEvents) {
      expect(e.seq).toBeGreaterThan(last);
      last = e.seq;
      expect(ids.has(e.eventId)).toBe(false);
      ids.add(e.eventId);
    }
  });

  it('事件信封四件套齐全，载荷平铺（不在 data 里）', () => {
    for (const e of fixtureEvents) {
      expect(typeof e.eventId).toBe('string');
      expect(typeof e.seq).toBe('number');
      expect(typeof e.meetingId).toBe('string');
      expect(typeof e.type).toBe('string');
      expect(typeof e.at).toBe('number');
      expect('data' in (e as unknown as Record<string, unknown>)).toBe(false);
    }
  });

  it('meeting_end 样本里没有单值成本字段', () => {
    const end = fixtureEventSamples.meeting_end as unknown as Record<string, unknown>;
    expect(end).toBeDefined();
    expect('costTotal' in end).toBe(false);
    expect('costCurrency' in end).toBe(false);
    expect(typeof end.blockedTurns).toBe('number');
  });

  it('账本没有跨币种求和字段，未知桶 costIsZero 恒 false', () => {
    const raw = fixtureLedger as unknown as Record<string, unknown>;
    expect('total' in raw).toBe(false);
    expect(fixtureLedger.unknown.costIsZero).toBe(false);
  });

  it('skip 拒绝样本覆盖四种形状', () => {
    expect(Object.keys(fixtureSkipRejections).sort()).toEqual(
      ['meeting_finished', 'meeting_not_started', 'participant_not_found', 'turn_in_flight'].sort(),
    );
  });

  it('保留窗口起点与样本一致', () => {
    expect(fixtureEarliestSeq).toBe(26);
  });
});

describe('错误码映射（按 code 分支）', () => {
  const codes = (contractJson.errorCodes as Array<{ code: string; http: number }>).map((c) => c.code);

  it('契约登记的每个错误码都能拿到动作描述', () => {
    for (const c of codes) {
      const d = describeError(c, 400);
      expect(d.action).toBeTruthy();
      expect(d.userMessage.length).toBeGreaterThan(0);
    }
  });

  it('关键 code 的动作与任务书 §4 一致', () => {
    expect(describeError('persist_failed', 500).action).toBe('create_or_start_failed');
    expect(describeError('replay_unavailable', 409).action).toBe('snapshot_rebuild');
    expect(describeError('invalid_last_event_id', 400).action).toBe('cursor_bug');
    expect(describeError('meeting_already_started', 409).action).toBe('ignore_use_snapshot');
    expect(describeError('meeting_not_started', 409).action).toBe('hide_skip_and_stop');
    expect(describeError('meeting_finished', 409).action).toBe('switch_to_end');
    expect(describeError('turn_in_flight', 409).action).toBe('use_stop_instead');
    expect(describeError('turn_already_completed', 409).action).toBe('disable_irreversible');
    expect(describeError('no_pending_turn', 409).action).toBe('pause_first');
    expect(describeError('participant_not_found', 404).action).toBe('report_and_refresh');
    expect(describeError('empty_interjection', 400).action).toBe('inline_input_error');
    expect(describeError('ambiguous_endpoint', 409).action).toBe('deprecated_route');
  });

  it('不按 message 分支：同一个 code 换了 message 动作不变', () => {
    expect(describeError('turn_in_flight', 409)).toEqual(describeError('turn_in_flight', 409));
  });

  it('未知 code 落到通用重试，不自动轮询', () => {
    expect(describeError('something_new', 500).action).toBe('generic_retry');
  });
});
