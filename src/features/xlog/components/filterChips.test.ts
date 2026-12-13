// 판 머리 거름 요약 — 걸린 것만, 짧게
import { describe, expect, it } from 'vitest';
import { filterChips } from './filterChips';
import { DEFAULT_FILTER } from '../types/xlog';

describe('filterChips', () => {
  it('아무것도 안 걸렸으면 비었다 — 서버 고르기는 판 이름이 말한다', () => {
    expect(filterChips({ ...DEFAULT_FILTER, objHashSet: new Set([1]) })).toEqual([]);
  });

  it('에러만 · 서비스 · 제외 IP · 응답 하한을 순서대로', () => {
    expect(
      filterChips({
        ...DEFAULT_FILTER,
        errorOnly: true,
        elapsedMs: 1500,
        patterns: [
          { field: 'service', text: 'payment', exclude: false },
          { field: 'ip', text: '10.0', exclude: true },
          { field: 'service', text: '  ', exclude: false },
        ],
      }),
    ).toEqual(['에러만', '서비스 payment', 'IP≠10.0', '≥1.5초']);
  });

  it('미만 조건은 < 로, 긴 글자는 자른다', () => {
    const out = filterChips({
      ...DEFAULT_FILTER,
      elapsedMs: 3000,
      elapsedExclude: true,
      patterns: [{ field: 'service', text: '/api/very/long/service/path', exclude: false }],
    });
    expect(out).toEqual(['서비스 /api/very/lon…', '<3초']);
  });
});
