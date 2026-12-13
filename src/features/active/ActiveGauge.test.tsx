// 게이지 — «가장 오래된 것» 이 조회 사이에도 흐르는가 (검토 A4)
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveGauge } from './ActiveGauge';
import type { ActiveService } from '../xlog/types/object';

const row: ActiveService = {
  obj_hash: 1, id: 1, name: 'exec-1', service: '/shop/checkout', stat: 'RUNNABLE',
  elapsed: 2_800, cpu: 0, ip: '', login: '', sql: '', subcall: '', txid: 'tx1',
};
const counts = { total: 1, step1: 0, step2: 1, step3: 0, maxElapsed: 2_800 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(() => vi.useRealTimers());

describe('ActiveGauge', () => {
  it('받은 시각을 주면 다음 조회 전에도 오르고, 3초를 넘기면 그 자리에서 빨개진다', () => {
    render(<ActiveGauge counts={counts} oldest={row} oldestServer="shop-1" at={10_000} />);
    expect(screen.getByText('2.8초')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const v = screen.getByText('3.2초');
    expect(v.className).toContain('text-danger');
  });

  it('받은 시각이 없으면(흐린 값) 멈춰 있다', () => {
    render(<ActiveGauge counts={counts} oldest={row} oldestServer="shop-1" at={null} />);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('2.8초')).toBeTruthy();
  });

  it('3초 이상이 있을 때만 테두리가 숨 쉰다', () => {
    const { rerender } = render(<ActiveGauge counts={counts} oldest={row} oldestServer="shop-1" at={null} />);
    expect(screen.queryByTestId('stuck-pulse')).toBeNull();
    rerender(<ActiveGauge counts={{ ...counts, step2: 0, step3: 1, maxElapsed: 4_000 }} oldest={row} oldestServer="shop-1" at={null} />);
    expect(screen.getByTestId('stuck-pulse')).toBeTruthy();
  });
});
