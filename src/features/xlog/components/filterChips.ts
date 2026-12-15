// 판 머리에 적을 **거름 요약** — 그 판에 무엇이 걸려 있는가.
//
// 거름(서비스·IP·응답·에러만)은 판마다 다른데, 보이는 곳은 툴바 하나이고 툴바는 지금 판 것이다.
// 판을 눌러 봐야만 알 수 있어서, 나란히 띄운 두 판의 점 수가 왜 다른지 화면만으로는 몰랐다.
//
// **순수 함수다.** 글자만 만든다.

import type { XLogFilterState } from '../types/xlog';
import { t } from '../../../i18n';

/** 칩 하나 — 짧은 글자. 길면 자른다(전부는 `title` 로) */
const MAX_TEXT = 14;

function clip(s: string): string {
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
}

function seconds(ms: number): string {
  const v = ms / 1000;
  return `${Number.isInteger(v) ? v : v.toFixed(1)}${t('초')}`;
}

/** 걸린 조건을 하나씩. 없으면 빈 배열 — 서버 고르기는 판 이름이 말하므로 넣지 않는다 */
export function filterChips(f: XLogFilterState): string[] {
  const out: string[] = [];
  if (f.errorOnly) out.push(t('에러만'));
  for (const r of f.patterns) {
    const text = r.text.trim();
    if (text === '') continue;
    const field = r.field === 'service' ? t('서비스') : 'IP';
    out.push(`${field}${r.exclude ? '≠' : ' '}${clip(text)}`);
  }
  if (f.elapsedMs > 0) out.push(`${f.elapsedExclude ? '<' : '≥'}${seconds(f.elapsedMs)}`);
  return out;
}
