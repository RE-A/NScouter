import { describe, expect, it } from 'vitest';
import { PEAK_HOLD_MS, peaksOf, recordPeaks } from './peakHold';

describe('peakHold', () => {
  it('최근 30초의 최고치를 붙들고, 지나면 놓는다', () => {
    let log = recordPeaks(new Map(), new Map([[1, 8]]), 0);
    log = recordPeaks(log, new Map([[1, 2]]), 2_000);
    expect(peaksOf(log).get(1)).toBe(8);
    log = recordPeaks(log, new Map([[1, 3]]), PEAK_HOLD_MS + 1);
    expect(peaksOf(log).get(1)).toBe(3);
  });

  it('이번에 없는 서버는 지운다', () => {
    let log = recordPeaks(new Map(), new Map([[1, 8], [2, 5]]), 0);
    log = recordPeaks(log, new Map([[1, 1]]), 2_000);
    expect([...peaksOf(log).keys()]).toEqual([1]);
  });
});
