// 상세 포함 보고서 — 목록의 트랜잭션마다 «전문 보기» 글자를 이어 붙인 한 파일.
//
// 장애 보고서 · 티켓에 붙이거나, 여러 건을 한 번에 훑어 «같은 SQL 에서 느렸나» 를 보는 용도다.
// 한 건의 모양은 상세 창의 «전문 보기»(`profileFullText`)와 **같다** — 두 곳이 다르면
// 받은 사람이 화면과 파일을 맞춰 볼 수 없다.
//
// **순수 함수다.** 프로파일을 받는 일은 부르는 쪽이 한다.

import type { ProfileStep } from '../types/profile';
import type { SXLog } from '../types/xlog';
import { profileFullText } from './profileFullText';
import { stepDepth } from './stepLayout';

/** 보고서의 한 건 */
export interface ReportItem {
  xlog: SXLog;
  objName: string;
  serviceName: string;
  /** 받은 프로파일. 못 받았으면 null 이고 `failure` 에 까닭이 있다 */
  steps: readonly ProfileStep[] | null;
  texts: Record<number, string>;
  failure?: string;
}

const BAR = '='.repeat(96);

/** 스텝마다 깊이 — 상세 창 목록 · 전문과 같은 계산 */
function depthsOf(steps: readonly ProfileStep[]): number[] {
  const parents = steps.map(s => (s.kind === 'Unknown' ? -1 : s.parent));
  return steps.map((_, i) => stepDepth(parents, i));
}

/**
 * 보고서 글자. 머리에 몇 건인지 · 언제 만들었는지 · 못 받은 건수를 적고,
 * 트랜잭션마다 `#순번 / 전체` 를 단 구분선 뒤에 전문을 둔다.
 */
export function xlogReport(items: readonly ReportItem[], createdAt: string): string {
  const failed = items.filter(it => it.steps === null).length;
  const out = [
    `NScouter 트랜잭션 상세 보고서 — ${items.length.toLocaleString('en-US')}건 · ${createdAt}`,
    ...(failed > 0 ? [`프로파일을 받지 못한 건: ${failed.toLocaleString('en-US')}건 (해당 건에 까닭을 적었다)`] : []),
  ];
  items.forEach((it, i) => {
    out.push('', BAR, `#${i + 1} / ${items.length}`, BAR);
    if (it.steps === null) {
      // 머리말은 목록에 있는 값이라 프로파일 없이도 적는다 — 어느 건이 빠졌는지는 알아야 한다
      out.push(
        profileFullText({ xlog: it.xlog, steps: [], texts: it.texts, objName: it.objName, serviceName: it.serviceName, depths: [] })
          .split('\n')
          .filter(l => l.startsWith('►'))
          .join('\n'),
        '',
        `( 프로파일을 받지 못했습니다: ${it.failure ?? '알 수 없음'} )`,
      );
      return;
    }
    out.push(
      profileFullText({
        xlog: it.xlog,
        steps: it.steps,
        texts: it.texts,
        objName: it.objName,
        serviceName: it.serviceName,
        depths: depthsOf(it.steps),
      }),
    );
  });
  return out.join('\n');
}

/**
 * `items` 를 `limit` 개씩 동시에 처리한다. 순서는 넣은 순서대로 돌려준다.
 * 콜렉터는 연결 하나에 요청 하나라, 한꺼번에 수백 건을 던지면 다른 조회까지 막힌다.
 */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  onDone?: (done: number) => void,
  signal?: { cancelled: boolean },
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length && !signal?.cancelled) {
      const i = next++;
      out[i] = await fn(items[i], i);
      done++;
      onDone?.(done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
