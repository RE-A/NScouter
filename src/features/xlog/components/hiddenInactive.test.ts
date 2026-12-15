import { afterEach, describe, expect, it } from 'vitest';
import type { AgentObject } from '../types/xlog';
import {
  clampHideMin,
  DEFAULT_HIDE_MIN,
  hideDead,
  isHidden,
  loadHidden,
  pruneHidden,
  saveHidden,
} from './hiddenInactive';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

function agent(hash: number, alive: boolean, wakeup: number): AgentObject {
  return { obj_hash: hash, obj_type: 'tomcat', obj_name: `/h/a${hash}`, address: '', version: '', alive, wakeup, tags: [] };
}

describe('isHidden — 자동', () => {
  it('죽은 지 정한 분이 지나면 숨긴다', () => {
    expect(isHidden(agent(1, false, NOW - 61 * MIN), new Map(), NOW, 60)).toBe(true);
    expect(isHidden(agent(1, false, NOW - 59 * MIN), new Map(), NOW, 60)).toBe(false);
  });

  it('살아 있으면 오래돼도 숨기지 않는다', () => {
    expect(isHidden(agent(1, true, NOW - 600 * MIN), new Map(), NOW, 60)).toBe(false);
  });

  it('0 이면 자동으로는 안 숨긴다, 신호를 한 번도 안 보낸 것도', () => {
    expect(isHidden(agent(1, false, NOW - 600 * MIN), new Map(), NOW, 0)).toBe(false);
    expect(isHidden(agent(1, false, 0), new Map(), NOW, 60)).toBe(false);
  });

  it('골라 둔 것은 숨기지 않는다 — 목록에서 사라지면 못 푼다', () => {
    expect(isHidden(agent(1, false, NOW - 600 * MIN), new Map(), NOW, 60, new Set([1]))).toBe(false);
  });
});

describe('손으로 숨기기', () => {
  it('지금 죽은 것만 적고, 적힌 것은 바로 숨는다', () => {
    const list = [agent(1, false, NOW - MIN), agent(2, true, NOW)];
    const h = hideDead(new Map(), list);
    expect([...h.keys()]).toEqual([1]);
    expect(isHidden(list[0], h, NOW, 0)).toBe(true);
  });

  it('숨긴 뒤 다시 신호가 오면(같은 이름으로 다시 떴다 또 죽으면) 다시 보인다', () => {
    const h = hideDead(new Map(), [agent(1, false, NOW - MIN)]);
    expect(isHidden(agent(1, false, NOW), h, NOW, 0)).toBe(false);
  });

  it('목록에서 사라졌거나 다시 산 것은 버리고, 바뀐 것이 없으면 같은 것을 준다', () => {
    const h = hideDead(new Map(), [agent(1, false, NOW - MIN), agent(2, false, NOW - MIN), agent(3, false, NOW - MIN)]);
    const kept = [agent(1, false, NOW - MIN), agent(2, true, NOW)];
    expect([...pruneHidden(h, kept).keys()]).toEqual([1]);
    const once = pruneHidden(h, kept);
    expect(pruneHidden(once, kept)).toBe(once);
  });
});

describe('설정 값·저장', () => {
  afterEach(() => localStorage.clear());

  it('없으면 기본 1시간, 목록에 없는 값도 기본', () => {
    expect(clampHideMin(undefined)).toBe(DEFAULT_HIDE_MIN);
    expect(clampHideMin(7)).toBe(DEFAULT_HIDE_MIN);
    expect(clampHideMin(0)).toBe(0);
    expect(clampHideMin(360)).toBe(360);
  });

  it('콜렉터마다 따로 남고, 비우면 지운다', () => {
    saveHidden('A', new Map([[1, 5]]));
    expect([...loadHidden('A')]).toEqual([[1, 5]]);
    expect(loadHidden('B').size).toBe(0);
    saveHidden('A', new Map());
    expect(localStorage.length).toBe(0);
  });

  it('깨진 값은 빈 것으로', () => {
    localStorage.setItem('nscouter.hiddenInactive.A', '{x');
    expect(loadHidden('A').size).toBe(0);
  });
});
