// 상세 포함 보고서의 계약
//
//   · 한 건의 모양은 상세 창 «전문 보기» 와 같다 — 화면과 파일을 맞춰 볼 수 있어야 한다
//   · 못 받은 건도 빠뜨리지 않는다 — 머리말과 까닭을 적는다
//   · 받기는 정한 수만큼만 동시에, 결과는 넣은 순서대로

import { describe, expect, it } from 'vitest';
import { mapLimited, xlogReport, type ReportItem } from './xlogReport';
import { profileFullText } from './profileFullText';
import type { ProfileStep } from '../types/profile';
import type { SXLog } from '../types/xlog';

const X: SXLog = {
  txid: 't1', gxid: '0', caller: '0', endTime: new Date(2026, 0, 2, 3, 4, 5, 678).getTime(), elapsed: 1284,
  objHash: 1, service: 11, error: 0, xType: 0, cpu: 0, sqlCount: 1, sqlTime: 190, apiCallCount: 0, apiCallTime: 0,
  ipAddr: '10.0.0.1', allocKBytes: 0, threadNameHash: 0,
};
const SQL: ProfileStep = {
  kind: 'Sql', parent: -1, index: 0, start_time: 81, start_cpu: 0, hash: 31, param: '', elapsed: 190, error: 0, updated: 0,
};
const TEXTS = { 11: '/order/submit', 31: 'select * from orders' };

const ok: ReportItem = { xlog: X, objName: 'ord-1', serviceName: '/order/submit', steps: [SQL], texts: TEXTS };

describe('xlogReport', () => {
  it('건마다 순번을 달고, 본문은 전문 보기와 같다', () => {
    const out = xlogReport([ok, { ...ok, xlog: { ...X, txid: 't2' } }], '2026-12-07 10:00');
    expect(out).toContain('2건');
    expect(out).toContain('#1 / 2');
    expect(out).toContain('#2 / 2');
    const one = profileFullText({ xlog: X, steps: [SQL], texts: TEXTS, objName: 'ord-1', serviceName: '/order/submit', depths: [0] });
    expect(out).toContain(one);
    expect(out).toContain('select * from orders');
  });

  it('못 받은 건도 머리말과 까닭을 남기고, 머리에 그 수를 적는다', () => {
    const out = xlogReport([ok, { ...ok, xlog: { ...X, txid: 't9' }, steps: null, failure: 'timeout' }], 'now');
    expect(out).toContain('프로파일을 받지 못한 건: 1건');
    expect(out).toContain('► txid    = t9');
    expect(out).toContain('( 프로파일을 받지 못했습니다: timeout )');
  });
});

describe('mapLimited', () => {
  it('정한 수만큼만 동시에 돌리고, 결과는 넣은 순서대로', async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    const out = await mapLimited(
      [5, 1, 4, 2, 3],
      2,
      async v => {
        running++;
        peak = Math.max(peak, running);
        await new Promise(r => setTimeout(r, v));
        running--;
        return v * 10;
      },
      n => done.push(n),
    );
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
    expect(done).toEqual([1, 2, 3, 4, 5]);
  });

  it('멈추면 남은 것을 시작하지 않는다', async () => {
    const signal = { cancelled: false };
    const seen: number[] = [];
    await mapLimited([1, 2, 3, 4], 1, async v => {
      seen.push(v);
      if (v === 2) signal.cancelled = true;
      return v;
    }, undefined, signal);
    expect(seen).toEqual([1, 2]);
  });
});
