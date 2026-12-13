// XLog 탭의 계약
//
// 여기서 지키려는 것:
//   · 새 탭은 **지금 탭을 복제**한다 — 비교하려고 여는 것이니 날짜만 바꾸면 되게
//   · 복제본이 원본과 **상태를 나눠 갖지 않는다** (Set 얕은 복사 함정)
//   · 마지막 하나는 안 닫힌다 — 다 닫으면 돌아올 길이 없다
//   · 닫으면 **이웃**으로 옮긴다 (매번 첫 탭으로 튀지 않는다)
//   · 고친 것은 **그 탭만** 바뀐다. 그게 탭을 나눈 이유다
//   · 서버 고르기도 **탭마다**다 — 한쪽을 고쳐도 다른 탭은 그대로
//   · 화면 분할: 끌어 놓은 자리에 서고, 상한을 넘기면 바꾼다. 판을 내려도 탭은 남는다
//   · 이름은 붙일 수 있고, 안 붙인 이름이 겹치면 순번으로 가른다

import { describe, expect, it } from 'vitest';
import {
  activate,
  activeTab,
  addTab,
  importTabs,
  clearSelections,
  closeTab,
  initialTabs,
  MAX_XLOG_TABS,
  patchActive,
  renameTab,
  setRatio,
  setResolved,
  setPinned,
  setSelection,
  linkedSelection,
  addPanel,
  openPinned,
  focusXLog,
  kindOf,
  setCounterLabel,
  tabLabels,
  tabTitle,
} from './xlogTabs';

/** 2026-10-19 14:00 ~ 15:30 */
const RANGE = {
  stime: new Date(2026, 9, 19, 14, 0).getTime(),
  etime: new Date(2026, 9, 19, 15, 30).getTime(),
};

describe('처음', () => {
  it('탭 하나로 시작하고 그게 활성이다', () => {
    const s = initialTabs();
    expect(s.tabs).toHaveLength(1);
    expect(activeTab(s).key).toBe(s.activeKey);
    expect(activeTab(s).mode).toBe('live');
  });
});

describe('탭 이름', () => {
  it('실시간은 실시간이라 적는다', () => {
    expect(tabTitle(activeTab(initialTabs()))).toBe('실시간');
  });

  it('과거는 구간이 곧 이름이다', () => {
    const tab = { ...activeTab(initialTabs()), mode: 'past' as const, pastRange: RANGE };
    expect(tabTitle(tab)).toBe('10/19 14:00~15:30');
  });

  it('날짜를 넘기면 끝 날짜도 적는다 — 안 적으면 거꾸로 읽힌다', () => {
    const tab = {
      ...activeTab(initialTabs()),
      mode: 'past' as const,
      pastRange: {
        stime: new Date(2026, 9, 19, 23, 0).getTime(),
        etime: new Date(2026, 9, 20, 1, 0).getTime(),
      },
    };
    expect(tabTitle(tab)).toBe('10/19 23:00~10/20 01:00');
  });

  it('과거인데 구간을 아직 안 정했으면 그렇게 적는다', () => {
    const tab = { ...activeTab(initialTabs()), mode: 'past' as const, pastRange: null };
    expect(tabTitle(tab)).toBe('과거');
  });
});

describe('탭 더하기', () => {
  it('지금 탭을 복제한다', () => {
    let s = initialTabs();
    s = patchActive(s, { mode: 'past', pastRange: RANGE });
    s = addTab(s);

    expect(s.tabs).toHaveLength(2);
    expect(activeTab(s).mode).toBe('past');
    expect(activeTab(s).pastRange).toEqual(RANGE);
  });

  it('복제본이 원본 바로 옆에 온다 — 맨 뒤로 보내면 비교할 둘이 떨어진다', () => {
    let s = initialTabs();
    const first = s.activeKey;
    s = addTab(s);           // [first, A]
    s = addTab(s);           // [first, A, B]  (A 옆)
    s = activate(s, first);
    s = addTab(s);           // [first, C, A, B]

    expect(s.tabs[0].key).toBe(first);
    expect(s.tabs[1].key).toBe(s.activeKey);
  });

  it('복제본이 원본과 고른 서버를 나눠 갖지 않는다', () => {
    let s = initialTabs();
    s = setResolved(s, s.activeKey, new Set([1, 2]));
    s = addTab(s);
    // 복제본에서 서버를 더해도 원본이 안 바뀌어야 한다
    activeTab(s).filter.objHashSet.add(99);

    const origin = s.tabs.find(t => t.key !== s.activeKey);
    expect([...(origin?.filter.objHashSet ?? [])].sort()).toEqual([1, 2]);
  });

  it('상한을 넘기면 더 안 는다 — 버퍼가 탭마다 따로다', () => {
    let s = initialTabs();
    for (let i = 0; i < MAX_XLOG_TABS + 3; i++) s = addTab(s);
    expect(s.tabs).toHaveLength(MAX_XLOG_TABS);
  });
});

describe('탭 닫기', () => {
  it('마지막 하나는 안 닫는다', () => {
    const s = initialTabs();
    expect(closeTab(s, s.activeKey)).toBe(s);
  });

  it('보던 탭을 닫으면 이웃으로 옮긴다', () => {
    let s = initialTabs();
    s = addTab(s);
    const middle = s.activeKey;
    s = addTab(s);
    const last = s.activeKey;
    s = activate(s, middle);

    s = closeTab(s, middle);
    expect(s.activeKey).toBe(last);
  });

  it('맨 끝을 닫으면 그 앞으로 옮긴다', () => {
    let s = initialTabs();
    s = addTab(s);
    const last = s.activeKey;

    s = closeTab(s, last);
    expect(s.tabs).toHaveLength(1);
    expect(s.activeKey).toBe(s.tabs[0].key);
  });

  it('안 보던 탭을 닫아도 보던 자리는 그대로다', () => {
    let s = initialTabs();
    const first = s.tabs[0].key;
    s = addTab(s);
    const watching = s.activeKey;

    s = closeTab(s, first);
    expect(s.activeKey).toBe(watching);
  });
});

describe('조건은 탭마다다', () => {
  it('고친 것은 그 탭만 바뀐다', () => {
    let s = initialTabs();
    s = addTab(s);
    const other = s.tabs.find(t => t.key !== s.activeKey)!;

    s = patchActive(s, { mode: 'past', pastRange: RANGE });

    expect(activeTab(s).mode).toBe('past');
    expect(s.tabs.find(t => t.key === other.key)?.mode).toBe('live');
  });

  it('서버 고르기도 그 탭만 바뀐다 — «결제» 탭을 고쳐도 «주문» 탭은 그대로', () => {
    let s = addTab(initialTabs());
    const other = s.tabs.find(t => t.key !== s.activeKey)!;
    s = patchActive(s, { selection: { services: new Set(['pay']), hashes: new Set() } });
    s = setResolved(s, s.activeKey, new Set([7]));

    expect([...activeTab(s).selection.services]).toEqual(['pay']);
    expect([...activeTab(s).filter.objHashSet]).toEqual([7]);
    const o = s.tabs.find(t => t.key === other.key)!;
    expect(o.selection.services.size).toBe(0);
    expect(o.filter.objHashSet.size).toBe(0);
  });

  it('복제본은 고른 서버를 물려받는다 — 비교하려고 여는 것이니 다시 고르지 않게', () => {
    let s = initialTabs();
    s = patchActive(s, { selection: { services: new Set(['pay']), hashes: new Set([3]) } });
    s = addTab(s);
    expect([...activeTab(s).selection.services]).toEqual(['pay']);
  });

  it('푼 해시가 같으면 상태를 그대로 돌려준다 — 10초마다 차트가 다시 서지 않게', () => {
    let s = initialTabs();
    s = setResolved(s, s.activeKey, new Set([1, 2]));
    expect(setResolved(s, s.activeKey, new Set([2, 1]))).toBe(s);
  });

  it('콜렉터를 갈아타면 모든 탭의 고르기를 비운다', () => {
    let s = addTab(initialTabs());
    s = patchActive(s, { selection: { services: new Set(['pay']), hashes: new Set() } });
    s = setResolved(s, s.activeKey, new Set([7]));
    s = clearSelections(s);
    for (const t of s.tabs) {
      expect(t.selection.services.size).toBe(0);
      expect(t.filter.objHashSet.size).toBe(0);
    }
  });
});

describe('화면 분할', () => {
  /** 탭 n 개, 판은 처음 하나 */
  const tabs = (n: number) => {
    let s = initialTabs();
    for (let i = 1; i < n; i++) s = addTab(s);
    return activate(s, s.tabs[0].key);
  };

  it('처음에는 판 하나다', () => {
    const s = initialTabs();
    expect(s.panes).toEqual([s.activeKey]);
  });

  it('안 띄운 탭을 누르면 지금 판 자리에 띄운다 — 옆 판은 그대로', () => {
    let s = tabs(3);
    const [a, b, c] = s.tabs.map(t => t.key);
    s = { ...s, panes: [a, b], activeKey: b }; // 판 둘 [a, b], 지금 판 b
    s = activate(s, c);
    expect(s.panes).toEqual([a, c]);
    expect(s.activeKey).toBe(c);
  });

  it('띄운 탭을 누르면 그 판으로 옮기기만 한다', () => {
    let s = tabs(2);
    const [a, b] = s.tabs.map(t => t.key);
    s = { ...s, panes: [a, b], activeKey: b };
    s = activate(s, a);
    expect(s.panes).toEqual([a, b]);
    expect(s.activeKey).toBe(a);
  });

  it('새 탭은 지금 판 자리에 연다', () => {
    let s = tabs(2);
    const [a, b] = s.tabs.map(t => t.key);
    s = { ...s, panes: [a, b], activeKey: b };
    s = addTab(s);
    expect(s.panes[0]).toBe(a);
    expect(s.panes[1]).toBe(s.activeKey);
    expect(s.panes).toHaveLength(2);
  });

  it('띄운 탭을 닫으면 판에서도 빠진다', () => {
    let s = tabs(3);
    const [a, b] = s.tabs.map(t => t.key);
    s = { ...s, panes: [a, b], activeKey: b };
    s = closeTab(s, b);
    expect(s.panes).toEqual([a]);
    expect(s.activeKey).toBe(a);
  });

  it('판 하나뿐일 때 그 탭을 닫으면 이웃 탭을 띄운다', () => {
    const s = tabs(2);
    const [a, b] = s.tabs.map(t => t.key);
    const after = closeTab(s, a);
    expect(after.panes).toEqual([b]);
    expect(after.activeKey).toBe(b);
  });

  it('몫은 한쪽이 사라지지 않게 묶인다', () => {
    const s = initialTabs();
    expect(setRatio(s, 0.01).ratio).toBe(0.2);
    expect(setRatio(s, 0.99).ratio).toBe(0.8);
    expect(setRatio(s, Number.NaN)).toBe(s);
  });
});

describe('탭 이름 붙이기', () => {
  it('붙인 이름이 조건에서 만든 이름보다 앞선다', () => {
    const s = initialTabs();
    const named = renameTab(s, s.activeKey, '  결제 서버  ');
    expect(tabTitle(activeTab(named))).toBe('결제 서버');
  });

  it('비우면 조건에서 만든 이름으로 돌아간다', () => {
    const s = initialTabs();
    const back = renameTab(renameTab(s, s.activeKey, '결제'), s.activeKey, '   ');
    expect(activeTab(back).title).toBeUndefined();
    expect(tabTitle(activeTab(back))).toBe('실시간');
  });

  it('그 탭만 바뀐다', () => {
    const two = addTab(initialTabs());
    const [first] = two.tabs;
    const named = renameTab(two, first.key, '결제');
    expect(named.tabs[0].title).toBe('결제');
    expect(named.tabs[1].title).toBeUndefined();
  });

  it('복제본은 붙인 이름을 안 물려받는다 — 둘 다 «결제» 면 못 가른다', () => {
    const s = initialTabs();
    const two = addTab(renameTab(s, s.activeKey, '결제'));
    expect(activeTab(two).title).toBeUndefined();
  });
});

describe('탭 줄 이름', () => {
  it('안 붙인 실시간 탭 둘은 순번으로 가른다', () => {
    const two = addTab(initialTabs());
    expect(tabLabels(two.tabs)).toEqual(['실시간', '실시간 2']);
  });

  it('겹치지 않으면 순번을 안 붙인다', () => {
    const two = addTab(initialTabs());
    const named = renameTab(two, two.tabs[1].key, '주문');
    expect(tabLabels(named.tabs)).toEqual(['실시간', '주문']);
  });

  it('붙인 이름끼리 겹쳐도 가른다', () => {
    let s = addTab(addTab(initialTabs()));
    for (const t of s.tabs) s = renameTab(s, t.key, 'A');
    expect(tabLabels(s.tabs)).toEqual(['A', 'A 2', 'A 3']);
  });
});

describe('다른 창의 탭 들이기', () => {
  it('들인 탭은 새 키를 받고 첫 것이 지금 판에 뜬다 — 창마다 키를 따로 세서 겹칠 수 있다', () => {
    const here = initialTabs();
    const there = addTab(initialTabs());
    const s = importTabs(here, there.tabs);
    expect(s.tabs).toHaveLength(3);
    expect(new Set(s.tabs.map(t => t.key)).size).toBe(3);
    expect(s.activeKey).toBe(s.tabs[1].key);
    expect(s.panes).toEqual([s.tabs[1].key]);
  });

  it('조건과 고르기는 그대로 온다', () => {
    let there = initialTabs();
    there = patchActive(there, { selection: { services: new Set(['pay']), hashes: new Set() }, title: '결제' });
    const s = importTabs(initialTabs(), there.tabs);
    expect(s.tabs[1].title).toBe('결제');
    expect([...s.tabs[1].selection.services]).toEqual(['pay']);
  });

  it('상한을 넘겨도 버리지 않는다 — 합치다가 조건을 잃으면 안 된다', () => {
    let many = initialTabs();
    for (let i = 1; i < MAX_XLOG_TABS; i++) many = addTab(many);
    const s = importTabs(many, addTab(initialTabs()).tabs);
    expect(s.tabs.length).toBe(MAX_XLOG_TABS + 2);
  });

  it('들일 것이 없으면 그대로', () => {
    const s = initialTabs();
    expect(importTabs(s, [])).toBe(s);
  });
});

describe('트리 따라감 / 고정', () => {
  const sel = (...names: string[]) => ({ services: new Set(names), hashes: new Set<number>() });
  /** 탭 셋 — 모두 따라감. 복제는 고정으로 열리므로 풀어서 만든다 */
  const three = () => {
    let s = addTab(addTab(initialTabs()));
    for (const t of s.tabs) s = setPinned(s, t.key, false);
    return s;
  };

  it('따라감 판에서 고르면 따라감 판 전부가 바뀐다', () => {
    const s = setSelection(three(), sel('pay'));
    expect(s.tabs.every(t => [...t.selection.services].join() === 'pay')).toBe(true);
  });

  it('고정 판은 제 고르기를 지키고, 그 판에서 고르면 그 판만 바뀐다', () => {
    let s = setSelection(three(), sel('pay'));
    const [a, b] = s.tabs.map(t => t.key);
    s = setPinned(s, a, true);
    s = activate(s, b);
    s = setSelection(s, sel('order'));
    expect([...s.tabs[0].selection.services]).toEqual(['pay']);
    expect([...s.tabs[1].selection.services]).toEqual(['order']);
    expect([...s.tabs[2].selection.services]).toEqual(['order']);

    s = activate(s, a);
    s = setSelection(s, sel('batch'));
    expect([...s.tabs[0].selection.services]).toEqual(['batch']);
    expect([...s.tabs[1].selection.services]).toEqual(['order']);
  });

  it('고정을 풀면 따라감 고르기를 받는다 — 따라감 판이 없으면 제 것을 그대로', () => {
    let s = setSelection(three(), sel('pay'));
    const [a, b, c] = s.tabs.map(t => t.key);
    s = setPinned(s, a, true);
    s = activate(s, b);
    s = setSelection(s, sel('order'));
    s = setPinned(s, a, false);
    expect(s.tabs[0].pinned).toBeUndefined();
    expect([...s.tabs[0].selection.services]).toEqual(['order']);

    s = setPinned(setPinned(setPinned(s, a, true), b, true), c, true);
    expect(linkedSelection(s)).toBeNull();
    s = setPinned(s, c, false);
    expect([...s.tabs[2].selection.services]).toEqual(['order']);
  });

  it('복제한 XLog 판은 늘 고정으로, 지금 고른 서버 그대로 열린다', () => {
    const base = initialTabs();
    expect(addTab(setPinned(base, base.activeKey, true)).tabs.map(t => !!t.pinned)).toEqual([true, true]);
    expect(addTab(initialTabs()).tabs.map(t => !!t.pinned)).toEqual([false, true]);
  });

  it('XLog 판을 여럿 띄우면 서로 다른 서버를 본다 — 복제한 판에서 고르면 그 판만, 원래 판에서 고르면 원래 판만', () => {
    let s = setSelection(initialTabs(), sel('pay'));
    const first = s.activeKey;
    s = addTab(s);
    const copy = s.activeKey;
    expect([...s.tabs[1].selection.services]).toEqual(['pay']);
    s = setSelection(s, sel('order'));
    s = activate(s, first);
    s = setSelection(s, sel('member'));
    const by = (k: string) => [...(s.tabs.find(t => t.key === k)?.selection.services ?? [])];
    expect(by(first)).toEqual(['member']);
    expect(by(copy)).toEqual(['order']);
  });
});

describe('XLog 말고 다른 판', () => {
  const sel = (...names: string[]) => ({ services: new Set(names), hashes: new Set<number>() });

  it('따라감 고르기를 받아 지금 판 옆에 열고 지금 판이 된다', () => {
    let s = setSelection(initialTabs(), sel('pay'));
    s = addPanel(s, 'eq');
    expect(s.tabs.map(kindOf)).toEqual(['xlog', 'eq']);
    expect(s.activeKey).toBe(s.tabs[1].key);
    expect([...s.tabs[1].selection.services]).toEqual(['pay']);
    expect(s.tabs[1].pinned).toBeUndefined();
  });

  it('따라감이라 트리를 고치면 XLog 판과 함께 바뀐다', () => {
    let s = addPanel(initialTabs(), 'counter', 'TPS');
    s = setSelection(s, sel('order'));
    expect(s.tabs.every(t => [...t.selection.services].join() === 'order')).toBe(true);
  });

  it('이름은 종류에서 — 카운터는 카운터 표시명', () => {
    setCounterLabel(n => (n === 'TPS' ? 'TPS (건/초)' : n));
    const s = addPanel(addPanel(initialTabs(), 'counter', 'TPS'), 'alert');
    expect(tabLabels(s.tabs)).toEqual(['실시간', 'TPS (건/초)', 'Alert']);
  });

  it('상한을 넘기면 더 안 연다', () => {
    let s = initialTabs();
    for (let i = 0; i < MAX_XLOG_TABS + 2; i++) s = addPanel(s, 'eq');
    expect(s.tabs).toHaveLength(MAX_XLOG_TABS);
  });
});

describe('대상이 박힌 판 열기 (트리 오른쪽 클릭)', () => {
  const sel = (...names: string[]) => ({ services: new Set(names), hashes: new Set<number>() });

  it('고정 판으로 연다 — 트리를 고쳐도 안 바뀐다', () => {
    let s = openPinned(initialTabs(), 'xlog', sel('pay'));
    expect(s.tabs).toHaveLength(2);
    expect(s.tabs[1].pinned).toBe(true);
    s = activate(s, s.tabs[0].key);
    s = setSelection(s, sel('order'));
    expect([...s.tabs[1].selection.services]).toEqual(['pay']);
  });

  it('같은 종류·같은 대상의 고정 판이 있으면 그 판을 앞으로 — 새로 열지 않는다', () => {
    let s = openPinned(initialTabs(), 'counter', sel('pay'), 'TPS');
    const key = s.activeKey;
    s = activate(s, s.tabs[0].key);
    s = openPinned(s, 'counter', sel('pay'), 'TPS');
    expect(s.tabs).toHaveLength(2);
    expect(s.activeKey).toBe(key);
    // 카운터가 다르면 다른 판
    s = openPinned(s, 'counter', sel('pay'), 'ElapsedTime');
    expect(s.tabs).toHaveLength(3);
  });
});


describe('focusXLog — 파고들 XLog 판', () => {
  it('지금 판이 XLog 면 그대로, 아니면 보이는 따라감 XLog 판으로', () => {
    let s = initialTabs();
    const x0 = s.activeKey;
    s = addPanel(s, 'visualize');
    expect(focusXLog(s).activeKey).toBe(x0);
    const x1 = addPanel(initialTabs(), 'xlog');
    expect(focusXLog(x1)).toBe(x1);
  });

  it('XLog 판이 없으면 하나 연다', () => {
    let s = initialTabs();
    s = addPanel(s, 'alert');
    const only = closeTab(s, s.tabs[0].key);
    const out = focusXLog(only);
    expect(out.tabs.map(kindOf)).toEqual(['alert', 'xlog']);
    expect(kindOf(activeTab(out))).toBe('xlog');
  });
});

describe('openBeside — 새 판을 옆에 세우나', () => {
  const sel = { services: new Set<string>(), hashes: new Set([7]) };

  it('트리에서 연 고정 판은 옆에, 여럿을 열어 격자로 놓을 때는 탭으로', () => {
    const one = openPinned(initialTabs(), 'counter', sel, 'TPS');
    expect(activeTab(one).openBeside).toBe(true);
    const many = openPinned(initialTabs(), 'xlog', sel, undefined, false);
    expect(activeTab(many).openBeside).toBeUndefined();
    expect(activeTab(many).pinned).toBe(true);
  });

  it('파고들며 연 XLog 판도 옆에', () => {
    let s = addPanel(initialTabs(), 'visualize');
    s = closeTab(s, s.tabs[0].key);
    expect(activeTab(focusXLog(s)).openBeside).toBe(true);
  });
});

describe('tabLabels — 고정 판 이름에 대상', () => {
  it('붙인 이름이 없는 고정 판만 «이름 · 대상»', () => {
    const sel = (h: number) => ({ services: new Set<string>(), hashes: new Set([h]) });
    let s = initialTabs();
    s = openPinned(s, 'counter', sel(1), 'TPS');
    s = openPinned(s, 'xlog', sel(2));
    // 같은 종류·대상의 고정 판이 있으니 새로 열지 않는다
    expect(openPinned(s, 'xlog', sel(2), undefined, false).tabs).toHaveLength(3);
    const name = (g: { hashes: ReadonlySet<number> }) => (g.hashes.has(1) ? 'shop-1' : g.hashes.has(2) ? 'shop-2' : null);
    const labels = tabLabels(s.tabs, name);
    // 카운터 이름은 다른 시험이 바꿔 둔 표기를 따른다(`setCounterLabel`) — 대상만 본다
    expect(labels.some(l => l.startsWith('TPS') && l.endsWith(' · shop-1'))).toBe(true);
    expect(labels).toContain('실시간 · shop-2');
    // 따라감 판(첫 판)은 대상을 안 붙인다
    expect(labels[0]).toBe('실시간');
    // 이름을 붙였으면 그대로
    const renamed = renameTab(s, s.tabs[1].key, '결제');
    expect(tabLabels(renamed.tabs, name)).toContain('결제');
  });
});

describe('판 이름에 대상', () => {
  const target = (sel: { services: ReadonlySet<string> }) => [...sel.services][0] ?? null;
  it('따라감 판에도 대상을 붙인다 — 나란히 띄우면 무엇을 보는지 알아야 한다', () => {
    const s0 = initialTabs();
    const s = { ...s0, tabs: s0.tabs.map(t => ({ ...t, selection: { services: new Set(['order']), hashes: new Set<number>() } })) };
    expect(tabLabels(s.tabs, target)).toEqual(['실시간 · order']);
  });
  it('Alert 판에는 붙이지 않는다 — 고른 서버로 거르지 않는다', () => {
    const s = addPanel(initialTabs(), 'alert');
    const sel = { services: new Set(['order']), hashes: new Set<number>() };
    const tabs = s.tabs.map(t => ({ ...t, selection: sel }));
    expect(tabLabels(tabs, target)).toEqual(['실시간 · order', 'Alert']);
  });
});
