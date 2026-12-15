// Active 탭 계산 — **범인을 잘못 지목하지 않는가.**
//
// 이 화면은 장애 중에 «이 쿼리 때문이다» 를 말하려고 연다. 묶음 정렬이나
// 추적이 어긋나면 틀린 말을 자신 있게 하게 된다. 그 자리만 본다.

import { describe, expect, it } from 'vitest';
import {
  liveElapsed,
  advanceHolds,
  carryUnreached,
  CARRY_MS,
  EMPTY_CARRY,
  elapsedPct,
  formatElapsed,
  groupByResource,
  heldMs,
  matchesRow,
  NO_RESOURCE_KEY,
  resourceOf,
  rowKey,
  sortRows,
  stepCounts,
  stepOf,
  type Hold,
  type CarryState,
} from './activeModel';
import type { ActiveService } from '../xlog/types/object';

function row(o: Partial<ActiveService> = {}): ActiveService {
  return {
    obj_hash: 1,
    id: 10,
    name: 'http-nio-8081-exec-1',
    service: '/shop/lab/dashboard<GET>',
    stat: 'RUNNABLE',
    elapsed: 100,
    cpu: 50,
    ip: '10.0.0.1',
    login: '',
    sql: '',
    subcall: '',
    txid: 'tx1',
    ...o,
  };
}

describe('경과 단계', () => {
  it('기존 액티브 막대와 같은 경계다', () => {
    // 1초·3초. 여기서 어긋나면 같은 화면의 두 숫자가 다른 말을 한다.
    expect(stepOf(999)).toBe(1);
    expect(stepOf(1_000)).toBe(2);
    expect(stepOf(2_999)).toBe(2);
    expect(stepOf(3_000)).toBe(3);
  });

  it('가장 오래된 것을 따로 센다', () => {
    // 3단계는 3초와 60초를 같이 담는다. 건수만으로는 장애의 크기가 안 보인다.
    const c = stepCounts([row({ elapsed: 500 }), row({ elapsed: 4_000 }), row({ elapsed: 62_000 })]);
    expect(c).toMatchObject({ step1: 1, step2: 0, step3: 2, total: 3, maxElapsed: 62_000 });
  });

  it('비어 있어도 숫자를 돌려준다', () => {
    expect(stepCounts([])).toMatchObject({ total: 0, maxElapsed: 0 });
  });
});

describe('무엇을 붙들고 있나', () => {
  it('쿼리가 있으면 쿼리다', () => {
    const r = resourceOf(row({ sql: 'select 1' }));
    expect(r).toMatchObject({ kind: 'sql', label: 'select 1' });
  });

  it('쿼리와 외부 호출이 같이 오면 쿼리를 먼저 본다', () => {
    // 둘 다 찬 채로 오는 경우가 있다. 합쳐서 «기타» 로 몰면 묶음이 쓸모없어진다.
    expect(resourceOf(row({ sql: 'select 1', subcall: '/order/api' })).kind).toBe('sql');
  });

  it('둘 다 없으면 제 코드를 도는 묶음이다 — «없음» 이 아니다', () => {
    expect(resourceOf(row()).key).toBe(NO_RESOURCE_KEY);
  });

  it('같은 문장은 한 묶음이다', () => {
    // 바인드 값이 안 오므로 문장 단위로만 묶을 수 있다. 그게 곧 «이 쿼리에 N건» 이다.
    const q = 'select * from stock where product_id=?';
    const groups = groupByResource([row({ sql: q }), row({ sql: q, id: 11 })]);
    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(2);
  });

  it('건수가 아니라 가장 오래된 것으로 세운다', () => {
    // 1초짜리 100건이 8초짜리 1건을 밀어내면 이 화면을 여는 이유가 사라진다.
    const many = Array.from({ length: 5 }, (_, i) => row({ sql: 'fast', elapsed: 900, id: i }));
    const one = row({ sql: 'slow', elapsed: 8_000, id: 99 });
    expect(groupByResource([...many, one])[0].label).toBe('slow');
  });

  it('같은 조건이면 순서가 흔들리지 않는다', () => {
    // 2초마다 다시 그리는 화면이라 동률에서 순서가 바뀌면 누를 수가 없다.
    const rows = [row({ sql: 'b', elapsed: 100 }), row({ sql: 'a', elapsed: 100, id: 11 })];
    expect(groupByResource(rows).map(g => g.label)).toEqual(['a', 'b']);
    expect(groupByResource([...rows].reverse()).map(g => g.label)).toEqual(['a', 'b']);
  });
});

describe('같은 것을 붙들고 있은 시간', () => {
  it('처음 본 순간은 적지 않는다', () => {
    // 0ms 를 «0초째» 로 적으면 방금 시작한 것처럼 보인다. 사실은 모르는 것이다.
    const holds = advanceHolds(new Map(), [row({ sql: 'q' })], 1_000);
    expect(heldMs(holds, row({ sql: 'q' }), 1_000)).toBeNull();
  });

  it('같은 쿼리를 계속 잡고 있으면 쌓인다', () => {
    const r = row({ sql: 'q' });
    let holds = advanceHolds(new Map(), [r], 1_000);
    holds = advanceHolds(holds, [r], 3_000);
    expect(heldMs(holds, r, 3_000)).toBe(2_000);
  });

  it('다른 쿼리로 넘어가면 다시 센다', () => {
    // **범인을 잘못 지목하지 않기 위한 것이다.** 방금 넘어온 쿼리에 «3초째» 를
    // 붙이면 그 쿼리가 원인인 것처럼 읽힌다.
    let holds = advanceHolds(new Map(), [row({ sql: 'first' })], 1_000);
    const moved = row({ sql: 'second' });
    holds = advanceHolds(holds, [moved], 3_000);
    expect(heldMs(holds, moved, 3_000)).toBeNull();
    expect(heldMs(advanceHolds(holds, [moved], 5_000), moved, 5_000)).toBe(2_000);
  });

  it('끝난 트랜잭션은 표에서 버린다', () => {
    // 하루 종일 켜 두는 화면이다. 안 버리면 표가 무한정 자란다.
    const gone = row({ txid: 'tx1' });
    const holds = advanceHolds(advanceHolds(new Map(), [gone], 1_000), [], 2_000);
    expect(holds.size).toBe(0);
  });

  it('txid 가 없으면 추적하지 않는다', () => {
    // 다음 응답의 어느 행과 같은 것인지 말할 수 없다.
    const anon = row({ txid: null });
    const holds = advanceHolds(new Map(), [anon], 1_000);
    expect(holds.size).toBe(0);
    expect(heldMs(holds, anon, 5_000)).toBeNull();
  });

  it('앞선 추적을 건드리지 않는다', () => {
    const prev = new Map<string, Hold>([['tx1', { resourceKey: 'sql:q', since: 1_000 }]]);
    advanceHolds(prev, [row({ sql: 'other' })], 2_000);
    expect(prev.get('tx1')?.since).toBe(1_000);
  });
});

describe('목록', () => {
  it('느린 것부터 놓는다', () => {
    const rows = sortRows([row({ elapsed: 10 }), row({ elapsed: 900, id: 11 })]);
    expect(rows.map(r => r.elapsed)).toEqual([900, 10]);
  });

  it('같은 경과면 서버·스레드로 고정한다', () => {
    const a = row({ elapsed: 100, obj_hash: 2, id: 1 });
    const b = row({ elapsed: 100, obj_hash: 1, id: 5 });
    expect(sortRows([a, b]).map(r => r.obj_hash)).toEqual([1, 2]);
  });

  it('txid 가 없어도 줄 키가 흔들리지 않는다', () => {
    const anon = row({ txid: null });
    expect(rowKey(anon)).toBe(rowKey({ ...anon }));
  });

  it('한 낱말로 서비스·쿼리·호출·스레드·IP 를 가로지른다', () => {
    // 장애 중에 치는 말은 «order» 하나다.
    expect(matchesRow(row({ service: '/order/x' }), 'ORDER')).toBe(true);
    expect(matchesRow(row({ sql: 'select * from orders' }), 'order')).toBe(true);
    expect(matchesRow(row({ subcall: '/order/api' }), 'order')).toBe(true);
    expect(matchesRow(row({ name: 'order-worker-1' }), 'order')).toBe(true);
    expect(matchesRow(row({ ip: '10.9.9.9' }), '10.9')).toBe(true);
    expect(matchesRow(row(), 'order')).toBe(false);
  });

  it('빈 검색어는 전부 통과시킨다', () => {
    expect(matchesRow(row(), '   ')).toBe(true);
  });
});

describe('막대 비율', () => {
  it('가장 오래된 것이 가득 찬다', () => {
    expect(elapsedPct(8_000, 8_000)).toBe(100);
  });

  it('짧아도 사라지지는 않는다', () => {
    // 0.4초가 8초 옆에서 5% 면 막대가 안 보인다. 있다는 것은 보여야 한다.
    expect(elapsedPct(1, 60_000)).toBe(2);
  });

  it('최댓값이 0이면 0이다 — 나누지 않는다', () => {
    expect(elapsedPct(0, 0)).toBe(0);
  });
});

describe('시간 표기', () => {
  it('1초 미만은 ms 그대로다', () => {
    expect(formatElapsed(832)).toBe('832ms');
  });

  it('초 단위로 올린다', () => {
    expect(formatElapsed(12_400)).toBe('12.4초');
  });

  it('분을 넘기면 분으로 적는다', () => {
    // 5분째 붙들린 것이 «300,000ms» 로 뜨면 자릿수를 세어야 한다.
    expect(formatElapsed(300_000)).toBe('5분 00초');
    expect(formatElapsed(72_000)).toBe('1분 12초');
  });

  it('경계에서 단위가 겹치지 않는다', () => {
    expect(formatElapsed(999)).toBe('999ms');
    expect(formatElapsed(1_000)).toBe('1.0초');
    expect(formatElapsed(59_999)).toBe('60.0초');
    expect(formatElapsed(60_000)).toBe('1분 00초');
  });
});

describe('못 닿은 서버 — 떴다 사라졌다 하지 않게', () => {
  const a1 = row({ obj_hash: 1, id: 1, txid: 'a1', elapsed: 5_000 });
  const b1 = row({ obj_hash: 2, id: 2, txid: 'b1', elapsed: 900 });
  const T0 = 1_000_000;

  /** 두 서버가 다 답한 한 번의 갱신 */
  function bothAnswered(at = T0) {
    return carryUnreached(EMPTY_CARRY, {
      fresh: [a1, b1],
      answered: [1, 2],
      empty: [],
      expected: [1, 2],
      now: at, periodMs: 2_000,
    });
  }

  it('빈 팩이 온 서버의 행을 지우지 않고 지난 값으로 이어 보여준다', () => {
    // 콜렉터가 에이전트 연결을 못 얻은 경우. 지우면 «끝났다» 로 읽힌다.
    const next = carryUnreached(bothAnswered().next, {
      fresh: [b1],
      answered: [1, 2],
      empty: [1],
      expected: [1, 2],
      now: T0 + 2_000, periodMs: 2_000,
    });
    expect(next.rows.map(r => r.txid).sort()).toEqual(['a1', 'b1']);
    expect([...next.stale]).toEqual([1]);
    expect(next.missed.get(1)).toBe('empty');
  });

  it('**팩이 아예 안 온 서버도** 이어 보여준다 — 콜렉터가 묻지도 않은 경우', () => {
    // 하트비트가 끊긴 것으로 보이면 콜렉터는 그 서버를 조회 대상에서 빼고,
    // 빈 팩조차 보내지 않는다. 이 경우를 놓쳐서 «고쳤는데 여전히 깜빡인다» 가 됐다.
    const next = carryUnreached(bothAnswered().next, {
      fresh: [b1],
      answered: [2],
      empty: [],
      expected: [1, 2],
      now: T0 + 2_000, periodMs: 2_000,
    });
    expect(next.rows.map(r => r.txid).sort()).toEqual(['a1', 'b1']);
    expect([...next.stale]).toEqual([1]);
    expect(next.missed.get(1)).toBe('silent');
  });

  it('답한 서버의 행은 지난 값으로 표시하지 않는다', () => {
    const next = carryUnreached(bothAnswered().next, {
      fresh: [b1],
      answered: [2],
      empty: [],
      expected: [1, 2],
      now: T0 + 2_000, periodMs: 2_000,
    });
    expect(next.stale.has(2)).toBe(false);
  });

  it('정해진 시간을 넘기면 지난 값을 버린다 — 죽은 서버가 영원히 «실행 중» 으로 남지 않게', () => {
    const miss = (at: number, prev = bothAnswered().next) =>
      carryUnreached(prev, { fresh: [], answered: [], empty: [], expected: [1], now: at, periodMs: 2_000 });

    expect(miss(T0 + CARRY_MS).rows).toHaveLength(1);
    const over = miss(T0 + CARRY_MS + 1);
    expect(over.rows).toHaveLength(0);
    // 버렸어도 «못 닿음» 은 계속 알린다
    expect(over.missed.get(1)).toBe('silent');
  });

  it('**횟수가 아니라 시간으로 센다** — 주기를 바꿔도 같은 만큼 버틴다', () => {
    // 1초 주기로 다섯 번 못 받아도 아직 5초다. 횟수로 세면 여기서 이미 버렸다.
    let state = bothAnswered().next;
    for (let i = 1; i <= 5; i++) {
      const r = carryUnreached(state, {
        fresh: [],
        answered: [],
        empty: [],
        expected: [1],
        now: T0 + i * 1_000, periodMs: 2_000,
      });
      expect(r.rows).toHaveLength(1);
      state = r.next;
    }
  });

  it('다시 답하면 시간이 처음부터 간다', () => {
    const missed = carryUnreached(bothAnswered().next, {
      fresh: [],
      answered: [],
      empty: [],
      expected: [1],
      now: T0 + 10_000, periodMs: 2_000,
    });
    const back = carryUnreached(missed.next, {
      fresh: [a1],
      answered: [1],
      empty: [],
      expected: [1],
      now: T0 + 12_000, periodMs: 2_000,
    });
    const later = carryUnreached(back.next, {
      fresh: [],
      answered: [],
      empty: [],
      expected: [1],
      now: T0 + 12_000 + CARRY_MS, periodMs: 2_000,
    });
    expect(later.rows).toHaveLength(1);
    expect(later.stale.has(1)).toBe(true);
  });

  it('0건으로 답한 서버를 «못 받았다» 로 보지 않는다', () => {
    // 한가해진 서버는 응답에 행이 하나도 없다. 「행이 있다」 로 답했음을 가르면
    // 방금 끝난 트랜잭션이 지난 값으로 계속 남는다.
    //
    // **짧은 것은 그 자리에서 사라진다.** 긴 것은 행 단위 창(아래 describe)만큼만
    // 남는데, 그건 서버가 못 답한 것과 다른 일이라 `stale`·`missed` 에는 안 들어간다.
    const idle = carryUnreached(bothAnswered().next, {
      fresh: [],
      answered: [1, 2],
      empty: [],
      expected: [1, 2],
      now: T0 + 2_000, periodMs: 2_000,
    });
    // b1 은 900ms 짜리라 바로 사라진다. a1(5초)은 창 안에서만 남는다.
    expect(idle.rows.map(r => r.txid)).toEqual(['a1']);
    expect(idle.stale.size).toBe(0);
    expect(idle.missed.size).toBe(0);
  });

  it('한가해진 서버의 긴 행도 창이 지나면 사라진다', () => {
    let last = carryUnreached(bothAnswered().next, {
      fresh: [], answered: [1, 2], empty: [], expected: [1, 2],
      now: T0 + 2_000, periodMs: 2_000,
    });
    for (let i = 2; i <= 10; i++) {
      last = carryUnreached(last.next, {
        fresh: [], answered: [1, 2], empty: [], expected: [1, 2],
        now: T0 + 2_000 * i, periodMs: 2_000,
      });
    }
    expect(last.rows).toHaveLength(0);
  });

  it('처음부터 못 받은 서버는 이어 붙일 것이 없다 — 지어내지 않는다', () => {
    const r = carryUnreached(EMPTY_CARRY, {
      fresh: [],
      answered: [],
      empty: [],
      expected: [7],
      now: T0, periodMs: 2_000,
    });
    expect(r.rows).toHaveLength(0);
    expect(r.stale.size).toBe(0);
    expect(r.missed.get(7)).toBe('silent');
  });

  it('고르지 않은 서버가 답하지 않은 것은 알리지 않는다', () => {
    // expected 에 없는 서버는 애초에 물을 대상이 아니다.
    const r = carryUnreached(EMPTY_CARRY, {
      fresh: [b1],
      answered: [2],
      empty: [],
      expected: [2],
      now: T0, periodMs: 2_000,
    });
    expect(r.missed.size).toBe(0);
  });
});

// ─── 서버는 답했는데 그 줄만 빠질 때 ──────────────────────────
//
// 운영에서 확인된 자리다. 한 이름을 여러 인스턴스가 나눠 쓰면(ECS 컨테이너 4개)
// 콜렉터는 그 이름의 세션 큐에서 하나를 꺼내 묻는다 — 매번 다른 쪽이 답하고,
// 각자는 자기 기준으로 «완전히» 답한다. 그래서 빈손도 경고도 없이
// 37분째 도는 트랜잭션이 3틱씩 사라졌다 (txid 로 같은 것임을 확인).

describe('행 단위 이어 보이기', () => {
  const T0 = 2_000_000;
  const P = 2_000;
  /** 오래 돌고 있는 것 — 한 주기를 넘겨 살아남았다 */
  const long = row({ obj_hash: 1, id: 7, txid: 'long', elapsed: 17_000 });
  /** 금방 끝나는 것 — 다음 조회에 없는 게 정상이다 */
  const quick = row({ obj_hash: 1, id: 8, txid: 'quick', elapsed: 120 });

  function tick(prev: CarryState, fresh: ActiveService[], at: number) {
    return carryUnreached(prev, {
      fresh, answered: [1], empty: [], expected: [1], now: at, periodMs: P,
    });
  }

  it('긴 트랜잭션이 한 틱 빠지면 이어 보여준다', () => {
    const first = tick(EMPTY_CARRY, [long], T0);
    const next = tick(first.next, [], T0 + P);

    expect(next.rows.map(r => r.txid)).toEqual(['long']);
    expect([...next.carriedRows]).toHaveLength(1);
    // 서버는 멀쩡히 답했다 — 서버 단위 경고를 띄우면 거짓말이다
    expect(next.stale.size).toBe(0);
    expect(next.missed.size).toBe(0);
  });

  it('짧은 것은 메우지 않는다 — 끝나서 사라진 것이다', () => {
    const first = tick(EMPTY_CARRY, [quick], T0);
    const next = tick(first.next, [], T0 + P);

    // 초당 수십 건이 이렇게 끝난다. 다 들고 있으면 목록이 유령으로 덮인다.
    expect(next.rows).toEqual([]);
    expect(next.carriedRows.size).toBe(0);
  });

  it('돌아오면 이어 붙이기를 그만둔다', () => {
    const first = tick(EMPTY_CARRY, [long], T0);
    const gap = tick(first.next, [], T0 + P);
    const back = tick(gap.next, [long], T0 + P * 2);

    expect(back.rows.map(r => r.txid)).toEqual(['long']);
    expect(back.carriedRows.size).toBe(0);
  });

  it('돌아오지 않으면 창이 지나고 사라진다 — 끝난 것을 영원히 들고 있지 않는다', () => {
    let state = tick(EMPTY_CARRY, [long], T0).next;
    let last = tick(state, [], T0 + P);
    // 자취의 시각은 안 올라가므로 창은 첫 목격부터 잰다
    for (let i = 2; i <= 12; i++) {
      last = tick(last.next, [], T0 + P * i);
      state = last.next;
    }
    expect(last.rows).toEqual([]);
  });

  it('서버째로 못 받은 자리는 두 번 세지 않는다', () => {
    const first = tick(EMPTY_CARRY, [long], T0);
    // 이번엔 그 서버가 빈손이다 — 서버 단위 carry 가 이미 그 행을 넣는다
    const next = carryUnreached(first.next, {
      fresh: [], answered: [1], empty: [1], expected: [1], now: T0 + P, periodMs: P,
    });

    expect(next.rows.map(r => r.txid)).toEqual(['long']);
    expect(next.carriedRows.size).toBe(0);
    expect([...next.stale]).toEqual([1]);
  });
});

describe('liveElapsed — 조회 사이에도 흐른다', () => {
  it('받은 뒤 흐른 시간을 더한다', () => {
    expect(liveElapsed(2_800, 1_000, 1_500)).toBe(3_300);
  });
  it('받은 시각을 모르면 그대로, 시계가 거꾸로면 더하지 않는다', () => {
    expect(liveElapsed(2_800, null, 9_999)).toBe(2_800);
    expect(liveElapsed(2_800, 1_000, 900)).toBe(2_800);
  });
});
