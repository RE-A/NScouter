// 이름이 겹친 서버 찾기의 계약
//
//   · 주소가 A→B→A 로 되돌아오면 겹침 — 재배포로 한 번 바뀐 것(A→B)은 아니다
//   · 오래된 기록은 버린다
//   · 콜렉터의 MAYBE_OBJ_DUP 알림은 글에 든 이름으로 찾는다

import { describe, expect, it } from 'vitest';
import { DUP_WINDOW_MS, EMPTY_DUP, dupSuspects, isDupAlert, observeAddresses, observeDupAlert } from './dupNames';
import type { AgentObject } from '../types/xlog';

function agent(hash: number, address: string, name = `/h/svc${hash}`): AgentObject {
  return { obj_hash: hash, obj_type: 'tomcat', obj_name: name, address, version: '', alive: true, wakeup: 0, tags: [] };
}

function feed(addrs: string[], start = 0): ReturnType<typeof observeAddresses> {
  return addrs.reduce((s, a, i) => observeAddresses(s, [agent(1, a)], start + i * 10_000), EMPTY_DUP);
}

describe('주소로 찾기', () => {
  it('A→B→A 로 되돌아오면 겹침이다', () => {
    const got = dupSuspects(feed(['10.0.0.1', '10.0.0.2', '10.0.0.1']));
    expect(got.get(1)?.addresses).toEqual(['10.0.0.1', '10.0.0.2']);
    expect(got.get(1)?.byAlert).toBe(false);
  });

  it('한 번 바뀐 것(재배포)은 아니다', () => {
    expect(dupSuspects(feed(['10.0.0.1', '10.0.0.1', '10.0.0.2', '10.0.0.2'])).size).toBe(0);
  });

  it('주소가 늘 같으면 아니다', () => {
    expect(dupSuspects(feed(['10.0.0.1', '10.0.0.1', '10.0.0.1'])).size).toBe(0);
  });

  it('창보다 오래된 기록은 버린다 — 오래전 왔다 갔다는 지금 겹침이 아니다', () => {
    let s = feed(['10.0.0.1', '10.0.0.2', '10.0.0.1']);
    expect(dupSuspects(s).size).toBe(1);
    s = observeAddresses(s, [agent(1, '10.0.0.1')], 20_000 + DUP_WINDOW_MS + 1);
    expect(dupSuspects(s).size).toBe(0);
  });

  it('죽은 것·주소 없는 것은 세지 않는다', () => {
    let s = EMPTY_DUP;
    for (const [i, a] of ['10.0.0.1', '', '10.0.0.1'].entries()) s = observeAddresses(s, [agent(1, a)], i * 10_000);
    s = observeAddresses(s, [{ ...agent(1, '10.0.0.9'), alive: false }], 40_000);
    expect(dupSuspects(s).size).toBe(0);
  });
});

describe('콜렉터 알림으로 찾기', () => {
  it('글에 든 이름의 서버를 겹침으로 — 긴 이름이 먼저 맞는다', () => {
    const list = [agent(1, 'a', '/vm/safs'), agent(2, 'b', '/vm/safs-batch')];
    const s = observeDupAlert(EMPTY_DUP, 'Maybe duplicated objNames!! Please check /vm/safs-batch', list, 0);
    const got = dupSuspects(s);
    expect([...got.keys()]).toEqual([2]);
    expect(got.get(2)?.byAlert).toBe(true);
  });

  it('모르는 이름이면 그대로', () => {
    expect(observeDupAlert(EMPTY_DUP, 'Maybe duplicated objNames!! /x/y', [agent(1, 'a')], 0)).toBe(EMPTY_DUP);
  });

  it('알림 제목을 가린다', () => {
    expect(isDupAlert('MAYBE_OBJ_DUP')).toBe(true);
    expect(isDupAlert('INACTIVE_OBJECT')).toBe(false);
  });
});
