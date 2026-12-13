// src/features/xlog/components/XLogToolbar.tsx

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TextFilter, XLogFilterState } from '../types/xlog';
import { firstRule, setFirstRule } from '../types/xlog';
import type { PastRange, XLogMode } from '../types/timeRange';
import { checkRange, defaultPastRange } from '../types/timeRange';
import { TimeInput } from '../../../components/TimeInput';
import { t } from '../../../i18n';
import { serverNow } from '../utils/serverClock';

/**
 * XLog 조회 조건 — **한 줄이다.**
 *
 * 예전에는 두 줄째(«조건 더보기»)에 Y축·범위·저장본·Y최대·밀집·응답이 섞여 있어, 무엇이 점을
 * 거르고(응답) 무엇이 그리는 모양만 바꾸는지(Y축·범위·Y최대·밀집) 무엇이 아예 다른 일인지(저장본)
 * 구분되지 않았다. 거르는 것만 여기 남기고, 그리는 모양은 판 머리의 «차트 ▾»
 * (`XLogChartSettings`), 저장본은 트랜잭션 목록 머리로 옮겼다.
 */
interface XLogToolbarProps {
  filter: XLogFilterState;
  onFilterChange: (f: Partial<XLogFilterState>) => void;
  mode: XLogMode;
  onModeChange: (m: XLogMode) => void;
  /** 과거 모드에서 실제로 조회 중인 구간. null 이면 아직 조회 안 함 */
  pastRange: PastRange | null;
  onPastRangeChange: (r: PastRange | null) => void;
  /**
   * 넓은 구간에서 찾기 창을 연다.
   *
   * 드래그와 **다른 일**이라 따로 둔다 — 드래그는 «이 구간에 뭐가 있나» 이고
   * 이건 «어디 있는지 모르는 걸 찾는다» 다.
   */
  onWideSearch?: () => void;
  /** 필터 창을 연다 */
  onOpenFilters?: () => void;
  /**
   * 판이 여럿 보일 때 **이 툴바가 고치는 판** 이름. 있으면 맨 앞에 적는다 — 툴바는 하나이고 지금 판 것인데,
   * 그 판이 어느 것인지 판 머리 강조로만 알려서 다른 판을 고치고 «판마다 다르게 안 된다» 로 읽혔다
   */
  editing?: string;
  // 둘 다 **없으면 버튼을 안 그린다** — 떼어 낸 창은 그 창들이 메인 창 탭을 고치므로 두지 않는다
}

/**
 * 이전에는 레이블과 값이 같은 밝기(T.text)라 "Y축"과 "응답시간"이 같은 무게로 읽혔다.
 * 레이블은 물러나고 **값만 밝다.** 읽어야 할 건 현재 설정값이지 그 이름이 아니다.
 *
 * 그리고 네 컨트롤을 같은 간격으로 늘어놓으면 관계가 안 보인다.
 * 축·범위(무엇을 그리나)와 에러·최소(무엇을 거르나)를 구분선으로 나눈다.
 */
const CONTROL =
  'rounded border border-line-control bg-input px-1.5 py-0.5 text-body text-fg';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 툴바가 **한 줄에 안 들어갈 때 접는 단계.** 두 줄로 넘기면 과거로 갈 때(구간 칸이 붙을 때)·판을 오갈 때 툴바 높이가
 * 바뀌어 아래 판들이 통째로 튀었다. 그래서 줄은 늘 하나이고, 모자라면 덜 쓰는 것부터 접는다.
 *
 * 1. `트랜잭션 찾기` 를 돋보기만 — 글자는 툴팁에 남는다
 * 2. 서비스·IP 칸을 좁게
 * 3. 서비스·IP·응답 인라인 칸을 내린다 — 같은 조건이 `필터` 창에 있고, 걸린 개수는 `필터 +N` 으로 보인다
 * 4. 그래도 넘치면(아주 좁은 뗀 창) 그때만 두 줄
 */
const MAX_FOLD = 4;

/**
 * 넘치면 한 단계 더 접고, 넓어지면 한 단계 편다.
 *
 * 펴도 되는지는 «그 단계에서 넘쳤을 때 필요했던 폭» 을 적어 두고 견준다 — 펴 보고 넘치면 다시 접는 식이면
 * 넓이가 경계에 걸릴 때 깜빡인다. 모드가 바뀌면(구간 칸이 붙거나 빠지면) 적어 둔 폭이 맞지 않아 처음부터 잰다.
 * 재는 것은 그리기 전(`useLayoutEffect`)이라 접히는 과정이 화면에 보이지 않는다.
 */
function useFold(resetKey: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const [fold, setFold] = useState(0);
  const need = useRef<number[]>([]);
  const [seenKey, setSeenKey] = useState(resetKey);
  if (seenKey !== resetKey) {
    setSeenKey(resetKey);
    setFold(0);
    need.current = [];
  }
  const check = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setFold(f => {
      if (f < MAX_FOLD && el.scrollWidth > el.clientWidth) {
        need.current[f] = el.scrollWidth;
        return f + 1;
      }
      const prev = need.current[f - 1];
      if (f > 0 && prev !== undefined && el.clientWidth >= prev) return f - 1;
      return f;
    });
  }, []);
  // 접거나 편 뒤에도 다시 잰다 — 한 단계로 모자라면 그리기 전에 이어서 접힌다
  useLayoutEffect(check);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [check]);
  return { ref, fold };
}

export function XLogToolbar({
  filter,
  onFilterChange,
  mode,
  onModeChange,
  pastRange,
  onPastRangeChange,
  onWideSearch,
  onOpenFilters,
  editing,
}: XLogToolbarProps) {
  const { ref: rowRef, fold } = useFold(mode);
  /** 인라인 칸이 내려가 있나 — 그러면 서비스·IP·응답 조건도 `필터` 쪽 개수에 센다 */
  const inlineHidden = fold >= 3;
  const liveRules = filter.patterns.filter(r => r.text.trim() !== '').length;
  /** 인라인 칸에 안 보이는 조건 수. 창을 열지 않고도 «더 걸려 있다» 를 안다 */
  const extraRules = inlineHidden ? liveRules + (filter.elapsedMs > 0 ? 1 : 0) : Math.max(0, liveRules - 2);
  // 입력 중인 값. **조회를 눌러야** 실제 구간이 된다 —
  // 타이핑할 때마다 수만 건을 다시 받으면 안 된다.
  const [draft, setDraft] = useState<PastRange>(() => defaultPastRange(serverNow()));

  // 휠로 확대하면 구간이 밖에서 바뀐다. 입력칸이 따라가지 않으면
  // 화면이 보여주는 구간과 입력값이 어긋나 어느 쪽이 진짜인지 알 수 없다.
  useEffect(() => {
    if (pastRange) setDraft(pastRange);
  }, [pastRange]);

  // **과거로 넘어가는 그때의** 최근 10분으로 채운다. 칸의 기본값은 툴바가 처음 그려진 때(앱을 켠 때·탭을
  // 옮긴 때)라, 몇 시간 켜 두고 과거로 가면 아침의 10분이 떠 있고 `조회` 가 그것을 받았다.
  // 버튼이 아니라 모드를 본다 — 단축키(Ctrl+R)로 넘어가도 같아야 한다.
  //
  // **넘어가는 순간 그 10분을 바로 조회한다.** `조회` 를 누르기 전까지는 판 머리가 «● 실시간» 그대로이고 실시간 점이
  // 계속 그려져, 과거를 보는 중인지 알 수 없었다. 다른 구간은 칸을 고쳐 `조회` 로 다시 받는다
  useEffect(() => {
    if (mode === 'past' && pastRange === null) {
      const r = defaultPastRange(serverNow());
      setDraft(r);
      onPastRangeChange(r);
    }
    // 모드가 바뀔 때만. pastRange 가 null 로 돌아가는 것(실시간으로 갈 때)에 다시 돌 이유가 없다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  // «최근 10분» · «미래» 는 콜렉터 시계로 — PC 시계가 틀리면 조회 구간이 그만큼 밀린다
  const check = checkRange(draft, serverNow());

  /**
   * 칸의 구간을 같은 시각대 그대로 며칠 앞으로 옮겨 **바로 조회한다** — «어제 이맘때도 이랬나» 를 보는 단추.
   * 날짜 칸을 두 번 고치고 `조회` 를 누르던 일이다. 판마다 따로라, 판을 복제해 한쪽만 옮기면 나란히 견준다
   */
  const shiftDays = (days: number) => {
    const r = { stime: draft.stime - days * DAY_MS, etime: draft.etime - days * DAY_MS };
    setDraft(r);
    if (checkRange(r, serverNow()).ok) onPastRangeChange(r);
  };

  return (
    <div className="shrink-0 border-b border-line bg-raised px-3 py-1">
      <div
        ref={rowRef}
        data-fold={fold}
        className={`flex items-center gap-x-3 gap-y-1 ${fold >= MAX_FOLD ? 'flex-wrap' : 'flex-nowrap'}`}
      >
      {editing !== undefined && (
        <span
          className="flex max-w-40 shrink-0 items-center gap-1 truncate rounded bg-accent/15 px-1.5 py-0.5 text-micro text-accent-bright"
          title={t('툴바와 왼쪽 트리는 이 판을 고칩니다. 다른 판을 고치려면 그 판을 누르세요')}
        >
          {t('고치는 판')} <span className="truncate font-semibold">{editing}</span>
        </span>
      )}
      {/* 모드가 나머지 전부의 의미를 바꾸므로 맨 앞이다 */}
      <div className="flex shrink-0 overflow-hidden rounded border border-line-control">
        {(['live', 'past'] as XLogMode[]).map(m => (
          <button
            key={m}
            onClick={() => {
              onModeChange(m);
              // 실시간으로 돌아가면 과거 조회를 버린다. 남겨두면 다음에 과거로 갈 때
              // 예전 구간이 되살아나 혼란스럽다.
              if (m === 'live') onPastRangeChange(null);
            }}
            aria-pressed={mode === m}
            // 묶음 안이라 저마다 테두리를 두르지 않는다 — 가른 선은 묶음이 갖고 있다.
            className={`px-2 py-0.5 text-micro transition-colors ${
              mode === m ? 'bg-accent text-white' : 'text-fg-dim hover:bg-hover hover:text-fg-muted'
            }`}
          >
            {m === 'live' ? t('실시간') : t('과거')}
          </button>
        ))}
      </div>


      {mode === 'past' && (
        <>
          <TimeInput ms={draft.stime} onChange={v => setDraft(d => ({ ...d, stime: v }))} className={`${CONTROL} shrink-0`} />
          <span className="text-micro text-fg-faint">→</span>
          <TimeInput ms={draft.etime} onChange={v => setDraft(d => ({ ...d, etime: v }))} className={`${CONTROL} shrink-0`} />
          <button
            onClick={() => onPastRangeChange({ ...draft })}
            disabled={!check.ok}
            title={check.reason ?? t('이 구간을 조회합니다')}
            className={`btn shrink-0 px-2 py-0.5 text-micro ${
              check.ok ? 'border-accent text-accent-bright' : ''
            }`}
          >
            {t('조회')}
          </button>
          <div className="flex shrink-0 gap-1">
            {[1, 7].map(d => (
              <button
                key={d}
                onClick={() => shiftDays(d)}
                title={t('같은 시각대를 {n}일 앞으로 옮겨 조회합니다').replace('{n}', String(d))}
                className="btn px-1.5 py-0.5 text-micro"
              >
                −{t('{n}일').replace('{n}', String(d))}
              </button>
            ))}
          </div>
          {/* 막힌 이유를 말해 주지 않으면 버튼이 왜 안 눌리는지 알 수 없다 */}
          {!check.ok && <span className="shrink-0 whitespace-nowrap text-micro text-warn">{check.reason}</span>}
          {/* 조회한 구간과 휠 단축키는 판 머리의 «과거 …» 에 적힌다 — 여기 또 적으면 한 줄에 안 들어간다 */}
          <span className="h-4 w-px bg-line" aria-hidden />
        </>
      )}
      <label
        className="flex shrink-0 cursor-pointer items-center gap-1.5 text-body text-fg-muted hover:text-fg"
        title={t('실패한 트랜잭션만 남긴다')}
      >
        <input
          type="checkbox"
          checked={filter.errorOnly}
          onChange={e => onFilterChange({ errorOnly: e.target.checked })}
        />
        {t('에러만')}
      </label>
      {/* 서비스·IP 는 **가장 자주 거는 조건**이라 첫 줄에 둔다 — Y축·범위는 한 번 정하면 잘 안 바꾼다.
          인라인 칸은 첫 줄짜리 뷰다. 팝업에서 여러 줄을 걸어 둔 사람이 여기서
          글자를 고쳤다고 나머지 줄이 사라지면 안 된다(setFirstRule). */}
      {!inlineHidden && <TextCond
        narrow={fold >= 2}
        label={t('서비스')}
        value={firstRule(filter, 'service')}
        placeholder={t('URL 일부')}
        onChange={v => onFilterChange({ patterns: setFirstRule(filter, 'service', v) })}
      />}
      {!inlineHidden && <TextCond
        narrow={fold >= 2}
        label="IP"
        value={firstRule(filter, 'ip')}
        // 예시 IP 를 깔아 두면 이미 들어 있는 값으로 읽힌다 — 무엇을 넣는 칸인지만 적는다
        placeholder={t('IP 일부')}
        onChange={v => onFilterChange({ patterns: setFirstRule(filter, 'ip', v) })}
      />}

      {/* 응답시간은 초로 받는다 — Y축이 Elapsed(sec) 라 눈으로 본 값을 그대로 옮기게 된다.
          내부는 ms 다. 0.2 같은 소수도 받으므로 예전 ms 입력이 하던 일을 잃지 않는다. */}
      {!inlineHidden && <Field label={t('응답')}>
        <Direction
          exclude={filter.elapsedExclude}
          onChange={v => onFilterChange({ elapsedExclude: v })}
          onLabel={t('이상')}
          offLabel={t('미만')}
        />
        <input
          type="number"
          className={`${CONTROL} tnum w-14 text-right font-mono`}
          value={filter.elapsedMs === 0 ? '' : filter.elapsedMs / 1000}
          min={0}
          step={0.1}
          placeholder="0"
          aria-label={t('응답시간 (초)')}
          title={t('0 이나 빈 칸이면 조건 없음')}
          onChange={e => {
            const sec = Number(e.target.value);
            onFilterChange({ elapsedMs: Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0 });
          }}
        />
        <span className="text-micro text-fg-faint">{t('초')}</span>
      </Field>}

      {/* 조건이 두 줄을 넘어가면 인라인으로는 못 다룬다 — 거기서부터는 창이 맡는다 */}
      {onOpenFilters && <button
        onClick={onOpenFilters}
        title={inlineHidden ? t('서비스·IP·응답 조건은 창이 좁아 여기로 들어왔습니다') : t('포함·제외를 여러 줄로 겁니다')}
        className={`btn shrink-0 px-2 py-0.5 text-micro ${inlineHidden && extraRules > 0 ? 'border-accent text-accent-bright' : ''}`}
      >
        {t('필터')}
        {extraRules > 0 ? ` +${extraRules}` : ''}
      </button>}

      {/* **찾기는 오른쪽 끝, 채운 버튼이다.** 모드와 거름 사이에 회색으로 끼어 있을 때는
          거름의 하나처럼 읽혀 아무도 누르지 않았다. 이건 거름이 아니라 «서버에 묻는» 다른 일이고,
          검색은 오른쪽 위에서 찾는 손버릇이 있다.
          드래그로는 «이 구간에 뭐가 있나» 만 볼 수 있다. 어디 있는지 모르는 걸 넓은 구간에서
          찾는 입구다 */}
      {onWideSearch && <button
        onClick={onWideSearch}
        title={t('구간과 조건(서비스·IP·로그인 등)을 정해 서버에서 찾습니다. 드래그 없이 넓은 구간도 됩니다')}
        aria-label={t('트랜잭션 찾기')}
        className="ml-auto flex shrink-0 items-center gap-1.5 rounded border border-accent bg-accent px-2.5 py-0.5 text-small font-medium text-white hover:brightness-110"
      >
        <svg aria-hidden width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="7" cy="7" r="5" />
          <path d="M11 11l4 4" strokeLinecap="round" />
        </svg>
        {fold < 1 && t('트랜잭션 찾기')}
      </button>}
      </div>

    </div>
  );
}

/**
 * 포함/제외 스위치.
 *
 * **켜짐/꺼짐이 아니라 방향이다.** 체크박스로 두면 "제외 해제"가 "조건 없음"으로
 * 읽히는데 실제로는 포함으로 뒤집히는 것이라 늘 헷갈린다. 두 말을 다 적어 둔다.
 */
function Direction({
  exclude,
  onChange,
  onLabel,
  offLabel,
}: {
  exclude: boolean;
  onChange: (v: boolean) => void;
  /** exclude=false 일 때 보일 말 */
  onLabel: string;
  /** exclude=true 일 때 보일 말 */
  offLabel: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!exclude)}
      aria-pressed={exclude}
      title={exclude ? t('제외 조건 — 눌러서 포함으로') : t('포함 조건 — 눌러서 제외로')}
      /* **양쪽 다 색을 준다.**
       *
       * 한쪽만 칠해 두니(제외=warn, 포함=회색) «이상/포함/포함» 이 찾기·저장본·필터 같은
       * 평범한 버튼과 같은 회색이라, 셋 중 어느 것이 눌러서 뒤집히는 것인지 구분이 안 됐다.
       * 규칙을 하나로 둔다 — **회색은 일을 시키는 버튼, 색이 있는 것은 상태를 쥔 버튼.**
       *
       * 색이 방향을 말한다: 들이는 쪽은 accent(조건을 건다), 거르는 쪽은 warn(빼낸다).
       *
       * `.btn` 의 호버(테두리·배경이 밝아짐)는 여기 색에 덮인다 — 레이어가 뒤라 유틸이 이긴다.
       * 그래서 호버 신호를 밝기로 따로 준다. 없으면 «눌리는 것» 임을 색으로만 알게 된다. */
      className={`btn px-1.5 py-0.5 text-micro transition-all hover:brightness-125 ${
        exclude
          ? 'border-warn bg-warn/10 text-warn'
          : 'border-accent-bright bg-accent/10 text-accent-bright'
      }`}
    >
      {exclude ? offLabel : onLabel}
    </button>
  );
}

function TextCond({
  label,
  value,
  placeholder,
  onChange,
  narrow = false,
}: {
  /** 툴바 폭이 모자랄 때 칸을 좁힌다(`useFold`) */
  narrow?: boolean;
  label: string;
  value: TextFilter;
  placeholder: string;
  onChange: (v: TextFilter) => void;
}) {
  /**
   * **글자가 비면 방향을 담아 둘 줄이 없다.**
   *
   * 조건 한 줄은 글자가 있을 때만 존재한다(setFirstRule — 빈 글자는 줄을 지운다).
   * 그래서 빈 칸에서 «포함»을 눌러도 상위 상태가 그대로라 버튼이 안 뒤집혔다.
   * 방향을 먼저 정하고 글자를 치는 순서가 막히면 안 되므로, 줄이 없는 동안만
   * 화면이 방향을 들고 있다가 글자가 들어올 때 그 방향으로 줄을 만든다.
   */
  const [draftExclude, setDraftExclude] = useState(value.exclude);
  const exclude = value.text === '' ? draftExclude : value.exclude;

  // 줄이 살아 있는 동안의 방향은 상위가 진짜다 — 필터 창에서 뒤집으면 여기도 따라간다
  useEffect(() => {
    if (value.text !== '') setDraftExclude(value.exclude);
  }, [value.text, value.exclude]);

  return (
    <Field label={label}>
      <Direction
        exclude={exclude}
        onChange={v => {
          setDraftExclude(v);
          onChange({ text: value.text, exclude: v });
        }}
        onLabel={t('포함')}
        offLabel={t('제외')}
      />
      <input
        type="text"
        value={value.text}
        placeholder={placeholder}
        spellCheck={false}
        className={`${CONTROL} ${narrow ? 'w-16' : 'w-28'}`}
        onChange={e => onChange({ text: e.target.value, exclude })}
      />
      {value.text !== '' && (
        // **글자 크기가 곧 누를 수 있는 넓이가 아니다.** 미니 아이콘 하나만 두면
        // 실제로 눌리지 않는다 — 자리를 따로 잡아 준다.
        <button
          type="button"
          onClick={() => onChange({ ...value, text: '' })}
          aria-label={`${label} ${t('조건 지우기')}`}
          title={`${label} ${t('조건 지우기')}`}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-micro text-fg-faint hover:bg-hover hover:text-fg"
        >
          ✕
        </button>
      )}
    </Field>
  );
}

/**
 * 이름표 + 컨트롤 묶음.
 *
 * **`<label>` 이면 안 된다.** 라벨을 누르면 브라우저가 그 클릭을 안쪽 입력칸으로 넘기는데,
 * 안에 버튼(포함/제외, 지우기 ✕)이 있으면 그 버튼이 영영 안 눌린다 — 실제로 안 눌렸다.
 */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <span className="text-micro text-fg-dim">{label}</span>
      {children}
    </div>
  );
}
