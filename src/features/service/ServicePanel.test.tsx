// 서비스 판 — Task 를 합쳐 보이고, 줄을 누르면 그 Task 로 들어가는가
import { listen } from '@tauri-apps/api/event';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicePanel } from './ServicePanel';
import type { XLogColumns } from '../xlog/types/xlog';
import type { CounterUpdate } from '../xlog/types/counter';
import { FakeCanvasContext } from '../../test/fakeCanvas';

type Handler = (e: { payload: unknown }) => void;
let handlers: Map<string, Handler[]>;

const realGetContext = HTMLCanvasElement.prototype.getContext;
beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = function () {
    return new FakeCanvasContext();
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
});
afterAll(() => {
  HTMLCanvasElement.prototype.getContext = realGetContext;
});

beforeEach(() => {
  handlers = new Map();
  vi.mocked(listen).mockImplementation(((event: string, cb: Handler) => {
    handlers.set(event, [...(handlers.get(event) ?? []), cb]);
    return Promise.resolve(() => {});
  }) as unknown as typeof listen);
});

afterEach(() => vi.clearAllMocks());

function emit(event: string, payload: unknown) {
  act(() => {
    for (const h of handlers.get(event) ?? []) h({ payload });
  });
}

function xlogs(rows: { obj: number; elapsed: number; error?: boolean }[]): XLogColumns {
  const n = rows.length;
  const zeros = () => new Array<number>(n).fill(0);
  const blanks = () => new Array<string>(n).fill('');
  const now = Date.now();
  return {
    txid: rows.map((_, i) => `t${i}`),
    gxid: blanks(),
    caller: blanks(),
    end_time: rows.map(() => now - 500),
    elapsed: rows.map(r => r.elapsed),
    obj_hash: rows.map(r => r.obj),
    service: zeros(),
    error: rows.map(r => (r.error ? 1 : 0)),
    x_type: zeros(),
    cpu: zeros(),
    sql_count: zeros(),
    sql_time: zeros(),
    apicall_count: zeros(),
    apicall_time: zeros(),
    ipaddr: blanks(),
    kbytes: zeros(),
    thread_name_hash: zeros(),
  };
}

const AGENTS = new Map([
  [1, '/ip-10-0-0-1/order'],
  [2, '/ip-10-0-0-2/order'],
  [3, '/ip-10-0-0-3/order'],
]);

function mount(onOpenTask = vi.fn()) {
  render(
    <ServicePanel enabled tasks={new Set([1, 2, 3])} agentMap={AGENTS} service="order" onOpenTask={onOpenTask} />,
  );
  return onOpenTask;
}

describe('ServicePanel', () => {
  it('서비스 전체는 Task 를 합친 값이고, Task 마다 한 줄', async () => {
    mount();
    await waitFor(() => expect(handlers.get('xlog-data')).toBeDefined());
    emit('xlog-data', xlogs([
      { obj: 1, elapsed: 100 },
      { obj: 2, elapsed: 200 },
      { obj: 3, elapsed: 300, error: true },
      { obj: 9, elapsed: 9_000 }, // 다른 서비스
    ]));
    // 1초마다 다시 센다
    // 평균 응답 칸(전체 200) · 두 번째 Task 의 평균과 p90(한 건이라 둘 다 200)
    await waitFor(() => expect(screen.getAllByText('200ms')).toHaveLength(3), { timeout: 2_500 });
    expect(screen.getByText('33.33%')).toBeTruthy();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText('ip-10-0-0-1')).toBeTruthy();
  });

  it('Heap 이 남들보다 튀는 Task 에 까닭을 적는다', async () => {
    mount();
    await waitFor(() => expect(handlers.get('counter-data')).toBeDefined());
    const heap: CounterUpdate = {
      time: Date.now(),
      counter: 'HeapTotUsage',
      values: [
        { obj_hash: 1, value: 400, total: 1_000 },
        { obj_hash: 2, value: 420, total: 1_000 },
        { obj_hash: 3, value: 900, total: 1_000 },
      ],
    };
    emit('counter-data', heap);
    await waitFor(() => expect(screen.getByText(/Heap 남들의 2\.\d배/)).toBeTruthy());
    expect(screen.getByText('40~90%')).toBeTruthy();
  });

  it('줄을 누르면 그 Task 의 Active 판, XLog 단추는 XLog 판', async () => {
    const onOpen = mount();
    const rows = screen.getAllByRole('row').slice(1);
    fireEvent.click(rows[1]);
    expect(onOpen).toHaveBeenLastCalledWith(2, 'active');
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'XLog' }));
    expect(onOpen).toHaveBeenLastCalledWith(3, 'xlog');
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});
