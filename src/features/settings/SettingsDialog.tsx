// src/features/settings/SettingsDialog.tsx

import { clampWideMax, WIDE_MAX_CHOICES, WIDE_TOTAL_CAP } from '../xlog/hooks/wideSearchAll';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clearCache, getCacheInfo, getConfig, removeInactiveObjects, saveConfig, type AppConfig, type CacheInfo, type PerfPrefs } from '../xlog/api/scouterApi';
import { DEFAULT_PERF } from '../xlog/api/perfDefaults';
import { NumberField } from './NumberField';
import {
  applyConfigToViewOptions,
  clampFontScale,
  FONT_SCALES,
} from '../xlog/hooks/useViewOptions';
import { T, F, FONT_MONO } from '../../styles/tokens';
import { clampHideMin, DEFAULT_HIDE_MIN, HIDE_MINUTES } from '../xlog/components/hiddenInactive';
import { t, toLang, type Lang } from '../../i18n';
import { clampMaxItems, DEFAULT_MAX_ITEMS } from '../xlog/store/XLogDataStore';
import { SHORTCUT_HELP, type ShortcutAction } from '../xlog/hooks/shortcuts';
import { LogLevelSelector } from '../xlog/components/LogLevelSelector';
import { THEMES, toTheme, applyTheme, currentTheme, type ThemeId } from '../../styles/theme';
import { DEFAULT_GROUP_RULE, groupByService, type GroupRule } from '../xlog/components/instanceGroup';
import { getObjectList } from '../xlog/api/scouterApi';
import type { AgentObject } from '../xlog/types/xlog';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { McpSection } from './McpSection';

/**
 * 단축키가 무엇을 하는지.
 *
 * **조합 목록은 여기 두지 않는다.** 판정하는 코드(`shortcuts.ts`)가 그대로 주므로
 * 키를 고쳐도 이 창이 거짓말을 하지 않는다. 여기 있는 건 «무슨 뜻인가» 뿐이다.
 */
export const SHORTCUT_LABEL: Record<ShortcutAction, string> = {
  'close-detail': '보고 있는 상세 닫기',
  'focus-search': '프로파일 검색으로 이동',
  // 도움말에는 `Ctrl+1` 한 줄만 나온다 — 뜻은 «1 ~ 9»
  'dashboard-1': 'N 번째 대시보드 (Ctrl+1 ~ Ctrl+9, 위쪽 줄 순서)',
  'dashboard-2': '2 번째 대시보드',
  'dashboard-3': '3 번째 대시보드',
  'dashboard-4': '4 번째 대시보드',
  'dashboard-5': '5 번째 대시보드',
  'dashboard-6': '6 번째 대시보드',
  'dashboard-7': '7 번째 대시보드',
  'dashboard-8': '8 번째 대시보드',
  'dashboard-9': '9 번째 대시보드',
  'close-detail-tab': '상세 탭 닫기',
  'cycle-detail-next': '다음 상세 탭',
  'cycle-detail-prev': '이전 상세 탭',
  'open-settings': '설정 열기',
  'toggle-mode': '실시간 ↔ 과거',
  reload: '다시 조회 (과거 구간)',
};

interface SettingsDialogProps {
  onClose: () => void;
}

/**
 * 고를 수 있는 상한. 값을 자유로 받지 않는 이유는 글자 크기와 같다 —
 * 손으로 친 수(0, 10억)가 그대로 들어오면 화면이 비거나 앱이 무거워진다.
 */
const BUFFER_CHOICES = [300_000, 500_000, 1_000_000, 2_000_000, 3_000_000] as const;

/** 로컬 캐시 상한으로 고를 수 있는 값(MB). 기본 2GB */
const CACHE_CHOICES = [1024, 2048, 3072, 5120] as const;
const DEFAULT_CACHE_MB = 2048;

/** 바이트 → 사람이 읽는 크기 */
function humanBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)}MB`;
  return `${Math.round(n / 1024)}KB`;
}

/**
 * 대략적인 메모리(MB).
 *
 * 30만 건에서 heapUsed 113MB 를 쟀다(perf-baseline). 건당 ~0.38KB 로 잡는다 —
 * **정확한 수가 아니라 크기 감각**을 주려는 것이다.
 */
function estimatedMb(items: number): number {
  return Math.round((items * 0.38) / 1024);
}

export const SettingsDialog = memo(function SettingsDialog({ onClose }: SettingsDialogProps) {
  const [config, setConfig] = useState<AppConfig>({});
  const [dataDir, setDataDir] = useState('');
  /** SQL 바인딩 값을 문장에 채울지. 기본은 채우기 */
  const [bindInline, setBindInline] = useState(true);
  /** 글자 크기 배율 */
  const [fontScale, setFontScale] = useState(1);
  /** 화면 언어 */
  const [lang, setLangValue] = useState<Lang>('ko');
  /** 색 벌 */
  const [theme, setTheme] = useState<ThemeId>(currentTheme);
  /**
   * 마지막으로 **저장된** 테마.
   *
   * 고르는 즉시 화면에 걸지만(색 조합은 봐야 고를 수 있다), 저장 없이 닫으면
   * 되돌려야 한다 — «구경만 했는데 바뀜어 있다» 가 되면 어디서 바뎀지 모른다.
   */
  // **지금 걸린 테마에서 시작한다.** 'dark' 로 두면 설정을 읽기 전에 닫힐 때(StrictMode 가 effect 를
  // 한 번 걷었다 다시 거는 것도 그렇다) 라이트를 쓰던 화면이 어두운 색으로 바뀌었다
  const savedTheme = useRef<ThemeId>(currentTheme());
  /** 논리 서비스 묶기 규칙 */
  const [groupRule, setGroupRule] = useState<GroupRule>(DEFAULT_GROUP_RULE);
  /**
   * 미리보기용 명단.
   *
   * **정규식은 눈으로만 보고 맞추기 어렵다.** 지금 붙어 있는 서버들로
   * 몇 개 묶음이 나오는지를 보여 줌다 — 0 이면 규칙이 안 맞는 것이다.
   */
  const [sample, setSample] = useState<AgentObject[]>([]);
  /** 비활성 자동 정리 주기(분). 0 은 끕 */
  const [hideMin, setHideMin] = useState(DEFAULT_HIDE_MIN);
  /** 콜렉터에서 지우기 — 한 번 더 눌러야 지운다(남의 화면까지 바뀐다). 'done' 이면 지웠다 */
  const [purge, setPurge] = useState<'idle' | 'confirm' | 'busy' | 'done' | string>('idle');

  /** 지금 규칙으로 몇 개가 묶이나 — 정규식이 깨져 있으면 그것도 여기서 말한다 */
  const rulePreview = useMemo(() => {
    if (sample.length === 0) return t('접속하면 지금 붙어 있는 서버로 미리 보여 드립니다.');
    try {
      new RegExp(groupRule.pattern);
    } catch {
      return t('정규식이 잘못됐습니다. 저장해도 묶이지 않습니다.');
    }
    const g = groupByService(sample, groupRule);
    const members = [...g.values()].reduce((n, l) => n + l.length, 0);
    return g.size === 0
      ? t('지금 규칙으로는 묶이는 것이 없습니다.')
      : `${g.size}${t('개 서비스 · ')}${members}${t('대 묶임')}`;
  }, [sample, groupRule]);
  /** XLog 버퍼에 담아 둘 최대 건수 */
  const [bufferMax, setBufferMax] = useState(DEFAULT_MAX_ITEMS);
  /** 트랜잭션 찾기로 모두 모을 최대 건수 */
  const [wideMax, setWideMax] = useState<number>(WIDE_TOTAL_CAP);
  /** 로컬 캐시 상한(MB) */
  const [cacheMb, setCacheMb] = useState<number>(DEFAULT_CACHE_MB);
  /** 로컬 캐시가 지금 쓰는 양 */
  const [cacheInfo, setCacheInfo] = useState<CacheInfo | null>(null);
  const [clearing, setClearing] = useState(false);
  /** 콜렉터 동시 요청·페이지 크기·미리 받기 */
  const [perf, setPerf] = useState<PerfPrefs>(DEFAULT_PERF);
  const setPerfField = <K extends keyof PerfPrefs>(k: K, v: PerfPrefs[K]) => setPerf(p => ({ ...p, [k]: v }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getConfig().then(cfg => {
      setConfig(cfg);
      setDataDir(cfg.data_dir ?? '');
      setBindInline(cfg.sql_bind_inline ?? true);
      setFontScale(clampFontScale(cfg.ui_font_scale ?? 1));
      setLangValue(toLang(cfg.ui_language));
      const th = toTheme(cfg.ui_theme);
      setTheme(th);
      setHideMin(clampHideMin(cfg.hide_inactive_min));
      setGroupRule({
        tagKey: cfg.group_rule?.tag_key ?? DEFAULT_GROUP_RULE.tagKey,
        pattern: cfg.group_rule?.pattern ?? DEFAULT_GROUP_RULE.pattern,
      });
      savedTheme.current = th;
      setBufferMax(clampMaxItems(cfg.xlog_point_budget ?? DEFAULT_MAX_ITEMS));
      setWideMax(clampWideMax(cfg.wide_search_max ?? WIDE_TOTAL_CAP));
      setCacheMb(cfg.cache_max_mb ?? DEFAULT_CACHE_MB);
      setPerf({ ...DEFAULT_PERF, ...cfg.perf });
    }).catch(() => {});
    getCacheInfo().then(setCacheInfo).catch(() => {});
    // 미리보기는 지금 붙어 있을 때만 된다. 안 붙어 있으면 조용히 비워 둔다.
    getObjectList().then(setSample).catch(() => {});
  }, []);

  // 저장 없이 닫으면 구경하던 테마를 두고 가지 않는다.
  useEffect(() => () => {
    if (currentTheme() !== savedTheme.current) applyTheme(savedTheme.current);
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next: AppConfig = {
        ...config,
        data_dir: dataDir.trim() || null,
        sql_bind_inline: bindInline,
        ui_font_scale: fontScale,
        ui_language: lang,
        ui_theme: theme,
        group_rule: { tag_key: groupRule.tagKey, pattern: groupRule.pattern },
        hide_inactive_min: hideMin,
        xlog_point_budget: bufferMax,
        wide_search_max: wideMax,
        cache_max_mb: cacheMb,
        perf,
      };
      await saveConfig(next);
      setConfig(next);
      // **저장만 하면 열려 있는 화면은 안 바뀐다.** 설정을 닫고 다시 열어야
      // 반영되면 저장이 안 된 것으로 읽힌다.
      applyConfigToViewOptions(next);
      savedTheme.current = theme;
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
    // **여기 빠뜨리면 조용히 옛 값이 저장된다.** `theme` 이 빠져 있어서, 테마를 고르고
    // 저장하면 처음 값(dark)이 그대로 쓰였다 — 화면에서는 「바꿔도 안 먹는다」로 보인다.
  }, [config, dataDir, bindInline, fontScale, lang, bufferMax, wideMax, cacheMb, perf, theme, groupRule, hideMin]);

  return (
    <Dialog
      title={t('설정')}
      onClose={onClose}
      widthClass="w-[500px]"
      bodyClassName="flex flex-col gap-5 overflow-y-auto px-[18px] py-4"
      footer={
        <>
          {saved && <span className="mr-auto text-body text-ok">{t('저장 완료')}</span>}
          <Button size="md" onClick={onClose}>{t('취소')}</Button>
          <Button variant="primary" size="md" onClick={handleSave} disabled={saving}>
            {saving ? t('저장 중…') : t('저장')}
          </Button>
        </>
      }
    >
      {/* 데이터 디렉토리 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('데이터 디렉토리')}</div>
        <div style={sectionDescStyle}>
          {t('로그 파일과 설정 파일이 저장될 경로입니다.')}<br />
          {t('비워두면')} <code style={codeStyle}>{t('실행파일 경로/')}</code>{' '}
          {t('가 사용됩니다.')}
        </div>
        <input
          style={inputStyle}
          value={dataDir}
          onChange={e => setDataDir(e.target.value)}
          placeholder={t('비워두면 실행파일 경로 사용')}
          spellCheck={false}
        />
      </div>

      {/* 언어 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('언어')}</div>
        <div style={sectionDescStyle}>
          {t(
            t('Scouter 용어(TPS·XLog·Elapsed)는 원래 영어라 두 언어에서 같습니다. 바뀌는 것은 설명과 레이블입니다.'),
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {(['ko', 'en'] as Lang[]).map(v => {
            const on = v === lang;
            return (
              <Button
                key={v}
                onClick={() => setLangValue(v)}
                aria-pressed={on}
                size="md"
                style={{ fontSize: F.base }}
              >
                {v === 'ko' ? '한국어' : 'English'}
              </Button>
            );
          })}
        </div>
      </div>

      {/* 테마 — **고르기 전에 보여준다.**
          이름만 적어 두면 «슬레이트» 가 무슨 색인지 눌러 봐야 안다. 조각마다
          `data-theme` 를 걸어 그 테마의 진짜 변수로 그린다 (tokens.css 참고). */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('테마')}</div>
        <div style={sectionDescStyle}>
          {t('화면 전체와 차트에 함께 적용됩니다.')}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
          {THEMES.map(th => {
            const on = th.id === theme;
            return (
              <Button
                key={th.id}
                onClick={() => { setTheme(th.id); applyTheme(th.id); }}
                aria-pressed={on}
                title={t(th.hint)}
                size="md"
                className="gap-1.5 pl-1"
              >
                {/* 미리보기 — 바탕·강조·글자 세 가지면 성격이 드러난다 */}
                <span data-theme={th.id} style={swatchStyle}>
                  <span style={{ ...swatchCell, background: 'var(--bg-surface)' }} />
                  <span style={{ ...swatchCell, background: 'var(--accent)' }} />
                  <span style={{ ...swatchCell, background: 'var(--text)' }} />
                </span>
                <span style={{ color: on ? T.text : T.textDim }}>{t(th.label)}</span>
              </Button>
            );
          })}
        </div>
      </div>

      {/* 서비스 묶기 — ECS 처럼 한 서비스가 Task 여러 개로 뜨는 곳용 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('서비스 묶기')}</div>
        <div style={sectionDescStyle}>
          {t('한 서비스가 여러 대로 뜨는 곳(ECS · 쿠버네티스)에서, 어느 Task 가 어느 서비스인지를 정합니다.')}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
          <label style={pathRowStyle}>
            <span style={pathLabelStyle}>{t('태그 키')}</span>
            <input
              value={groupRule.tagKey}
              onChange={e => setGroupRule(r => ({ ...r, tagKey: e.target.value }))}
              spellCheck={false}
              title={t('에이전트가 이 키로 태그를 보내면 그 값이 곧 서비스 이름입니다')}
              style={ruleInputStyle}
            />
          </label>
          <label style={pathRowStyle}>
            <span style={pathLabelStyle}>{t('이름 규칙')}</span>
            <input
              value={groupRule.pattern}
              onChange={e => setGroupRule(r => ({ ...r, pattern: e.target.value }))}
              spellCheck={false}
              title={t('태그가 없을 때 쓰는 정규식. 첫 캐처 괄호 안이 서비스 이름이 됩니다')}
              style={{ ...ruleInputStyle, fontFamily: FONT_MONO }}
            />
          </label>
        </div>
        {/* **정규식은 눈으로만 보고 맞추기 어렵다.** 지금 붙어 있는 서버로
            몇 개로 묶이는지를 바로 보여 준다 — 0 이면 규칙이 안 맞는 것이다. */}
        <div style={{ ...sectionDescStyle, marginTop: 6 }}>{rulePreview}</div>

        {/* 내려간 서버 숨기기 — 서비스 묶기 옆에 둔다. Task 가 갈리면서 쌓이는 것이라
            같은 이야기의 뒷면이다. **이 PC 화면에서만** 숨긴다 — 콜렉터는 안 건드린다 */}
        <div style={{ ...sectionTitleStyle, marginTop: 14 }}>{t('내려간 서버 숨기기')}</div>
        <div style={sectionDescStyle}>
          {t('콜렉터는 내려간 서버를 스스로 지우지 않습니다. 내려간 지 이만큼 지난 서버를 이 PC 화면에서만 숨깁니다 — 콜렉터와 다른 사람 화면은 그대로입니다.')}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {HIDE_MINUTES.map(m => (
            <Button
              key={m}
              onClick={() => setHideMin(m)}
              aria-pressed={hideMin === m}
              size="md"
              style={{ fontSize: F.small }}
            >
              {m === 0 ? t('안 숨김') : m < 60 ? `${m}${t('분')}` : `${m / 60}${t('시간')}`}
            </Button>
          ))}
        </div>
        {/* 콜렉터에서 실제로 지우기 — 깊이 두고 한 번 더 묻는다. 남의 화면까지 바뀌는 유일한 길이다 */}
        <div style={{ ...sectionDescStyle, marginTop: 10 }}>
          <span style={{ color: T.warn }}>
            {t('콜렉터에서 지우기는 같은 콜렉터를 보는 모든 사람 화면에서 사라집니다.')}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {purge === 'confirm' ? (
            <>
              <Button
                size="md"
                style={{ fontSize: F.small, color: T.error }}
                onClick={() => {
                  setPurge('busy');
                  removeInactiveObjects()
                    .then(() => setPurge('done'))
                    .catch(e => setPurge(String(e)));
                }}
              >
                {t('모든 사람 화면에서 지우기')}
              </Button>
              <Button size="md" style={{ fontSize: F.small }} onClick={() => setPurge('idle')}>
                {t('취소')}
              </Button>
            </>
          ) : (
            <Button size="md" style={{ fontSize: F.small }} disabled={purge === 'busy'} onClick={() => setPurge('confirm')}>
              {purge === 'busy' ? t('지우는 중…') : t('내려간 서버를 콜렉터에서 지우기…')}
            </Button>
          )}
          {purge === 'done' && <span style={{ fontSize: F.small, color: T.textMuted }}>{t('지웠습니다')}</span>}
          {purge !== 'idle' && purge !== 'confirm' && purge !== 'busy' && purge !== 'done' && (
            <span style={{ fontSize: F.small, color: T.error }}>{purge}</span>
          )}
        </div>
      </div>

      {/* 글자 크기 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('글자 크기')}</div>
        <div style={sectionDescStyle}>
          {t('화면 전체에 적용됩니다. 표·차트 눈금·프로파일 본문이 같은 비율로 커집니다.')}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {FONT_SCALES.map(v => {
            const on = Math.abs(v - fontScale) < 0.001;
            return (
              <Button
                key={v}
                onClick={() => setFontScale(v)}
                aria-pressed={on}
                size="md"
                // 고른 배율이 어떤 크기인지 **버튼 글자 자체로** 보여준다
                style={{ fontSize: Math.round(13 * v) }}
              >
                {v === 1 ? t('보통') : `×${v}`}
              </Button>
            );
          })}
        </div>
      </div>

      {/* 버퍼 상한 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('XLog 점 예산 (앱 전체)')}</div>
        <div style={sectionDescStyle}>
          {t('떠 있는 XLog 판 전부가 나눠 쓰는 최대 건수입니다. 넘으면 판 상관없이 가장 오래된 점부터 버립니다 — 판이 많을수록 판마다 남는 시간이 짧아집니다. 창(범위)은 30분인데 화면에는 그보다 짧은 구간만 남는다면 이 값이 먼저 걸린 것입니다. 올릴수록 메모리를 씁니다.')}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {BUFFER_CHOICES.map(v => {
            const on = v === bufferMax;
            return (
              <Button
                key={v}
                onClick={() => setBufferMax(v)}
                aria-pressed={on}
                title={`${estimatedMb(v)}MB`}
                size="md"
              >
                {/* «30만» 같은 말은 언어마다 자릿수 감각이 다르다. 숫자를 그대로 적는다 */}
                {v.toLocaleString()}
              </Button>
            );
          })}
        </div>
        {/* **메모리를 숨기지 않는다.** 고르는 값이 곧 이 앱이 지고 갈 무게다 */}
        <div style={{ ...sectionDescStyle, marginTop: 6 }}>
          {t('선택한 값의 대략적인 메모리:')} {estimatedMb(bufferMax)}MB
          {bufferMax > DEFAULT_MAX_ITEMS ? ` · ${t('기본값보다 큽니다')}` : ''}
          {bufferMax >= 3_000_000 ? ` · ${t('메모리가 넉넉한 PC 에서만 쓰세요')}` : ''}
        </div>
      </div>

      {/* 트랜잭션 찾기 상한 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('트랜잭션 찾기 상한')}</div>
        <div style={sectionDescStyle}>
          {t('트랜잭션 찾기(넓은 구간)로 모두 모을 최대 건수입니다. 넘으면 그 시각까지 찾은 것만 목록에 올리고 어디까지 찾았는지 알려 줍니다. 올릴수록 메모리를 쓰고 오래 걸립니다.')}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {WIDE_MAX_CHOICES.map(v => {
            const on = v === wideMax;
            return (
              <Button
                key={v}
                onClick={() => setWideMax(v)}
                aria-pressed={on}
                title={`${estimatedMb(v)}MB`}
                size="md"
              >
                {v.toLocaleString()}
              </Button>
            );
          })}
        </div>
        <div style={{ ...sectionDescStyle, marginTop: 6 }}>
          {t('다 모았을 때의 대략적인 메모리:')} {estimatedMb(wideMax)}MB
        </div>
      </div>

      {/* 로컬 캐시 — **한 번 받은 것은 다시 받지 않는다** (Rust `cache` 머리말) */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('로컬 캐시')}</div>
        <div style={sectionDescStyle}>
          {t('지난 XLog·프로파일·이름 사전을 이 PC 에 담아 두고, 같은 구간을 다시 볼 때 콜렉터에 묻지 않습니다. 에러·느린 트랜잭션의 프로파일은 미리 받아 둡니다. 상한을 넘으면 오래된 것부터 지웁니다.')}
        </div>
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          {CACHE_CHOICES.map(v => (
            <Button key={v} onClick={() => setCacheMb(v)} aria-pressed={v === cacheMb} size="md">
              {v / 1024}GB
            </Button>
          ))}
        </div>
        <div style={{ ...sectionDescStyle, marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>
            {t('지금 사용:')} {cacheInfo ? humanBytes(cacheInfo.total_bytes) : '-'}
            {cacheInfo && cacheInfo.files > 1 ? ` · ${t('콜렉터')} ${cacheInfo.files}${t('개')}` : ''}
          </span>
          <Button
            size="xs"
            disabled={clearing}
            onClick={() => {
              setClearing(true);
              clearCache().then(setCacheInfo).catch(e => setError(String(e))).finally(() => setClearing(false));
            }}
            title={t('담아 둔 것을 다 지웁니다. 다음 조회부터 다시 콜렉터에서 받아 쌓습니다')}
          >
            {clearing ? t('비우는 중…') : t('비우기')}
          </Button>
        </div>
      </div>

      {/* 콜렉터 요청 — **기본값은 왕복 500ms 를 기준으로 잰 값이다** (Rust `PerfPrefs` 머리말) */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('콜렉터 요청')}</div>
        <div style={sectionDescStyle}>
          {t('콜렉터는 연결 하나에 요청 하나만 받아, 멀수록 요청마다 시간이 듭니다. 그래서 여러 개를 동시에 묻습니다. 기본값은 왕복 500ms 콜렉터를 기준으로 잰 값입니다 — 콜렉터가 가까우면 줄여도 되고, 콜렉터의 동시 연결이 빠듯하면 줄이세요.')}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
          <NumberField label={t('과거 조회 — 동시 조각')} value={perf.past_parallel} min={1} max={16} onChange={v => setPerfField('past_parallel', v)}
            hint={t('과거 구간을 몇 조각으로 나눠 동시에 받을지')} />
          <NumberField label={t('통계 — 동시 조각')} value={perf.stats_parallel} min={1} max={16} onChange={v => setPerfField('stats_parallel', v)} />
          <NumberField label={t('트랜잭션 찾기·AI — 동시 조각')} value={perf.scan_parallel} min={1} max={16} onChange={v => setPerfField('scan_parallel', v)}
            hint={t('넓은 구간 찾기와 AI 목록 조회가 구간을 몇 조각씩 동시에 받을지')} />
          <NumberField label={t('프로파일 — 동시 받기')} value={perf.profile_workers} min={1} max={64} onChange={v => setPerfField('profile_workers', v)}
            hint={t('프로파일 검색(화면·AI)이 프로파일을 몇 개씩 동시에 받을지')} />
          <NumberField label={t('이름 사전 — 동시 조회')} value={perf.text_workers} min={1} max={16} onChange={v => setPerfField('text_workers', v)}
            hint={t('SQL 문장·서비스 이름을 100개 묶음으로 몇 개씩 동시에 물을지')} />
          <NumberField label={t('구간 페이지 크기')} value={perf.page_rows} min={1000} max={50000} unit={t('건')} onChange={v => setPerfField('page_rows', v)}
            hint={t('트랜잭션 찾기·응답시간 분포·AI 목록 조회가 한 번에 받는 건수. 클수록 요청이 줄고 메모리를 조금 더 씁니다')} />
          <label style={radioRowStyle}>
            <input type="checkbox" checked={perf.prefetch_enabled} onChange={e => setPerfField('prefetch_enabled', e.target.checked)} />
            <span style={{ color: T.textMuted }}>{t('문제 트랜잭션의 프로파일 미리 받기')}</span>
          </label>
          <NumberField label={t('미리 받기 — 응답시간 이상')} value={perf.prefetch_min_elapsed_ms} min={500} max={60000} unit="ms"
            disabled={!perf.prefetch_enabled} onChange={v => setPerfField('prefetch_min_elapsed_ms', v)}
            hint={t('실시간으로 보는 중 이 응답시간 이상이거나 에러인 트랜잭션의 프로파일을 뒤에서 받아 둡니다')} />
          <NumberField label={t('미리 받기 — 초당 최대')} value={perf.prefetch_per_sec} min={1} max={100} unit={t('건')}
            disabled={!perf.prefetch_enabled} onChange={v => setPerfField('prefetch_per_sec', v)} />
          <div>
            <Button size="xs" onClick={() => setPerf(DEFAULT_PERF)}>{t('기본값으로')}</Button>
          </div>
        </div>
      </div>

      {/* SQL 표시 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('SQL 바인딩 파라미터')}</div>
        <div style={sectionDescStyle}>
          {t('프로파일의 SQL 은 값 대신')} <code style={codeStyle}>?</code>{' '}
          {t('로 옵니다. 값을 문장에 채워 넣으면 그대로 복사해 DB 에 붙일 수 있습니다.')}
        </div>
        {([
          ['inline', t('문장에 채워서 보기'), t('예) where id=126')],
          ['separate', t('값을 따로 보기'), t('예) where id=? · 바인딩 126')],
        ] as const).map(([mode, label, hint]) => {
          const on = mode === 'inline' ? bindInline : !bindInline;
          return (
            <label key={mode} style={radioRowStyle}>
              <input
                type="radio"
                name="sql-bind"
                checked={on}
                onChange={() => setBindInline(mode === 'inline')}
              />
              <span style={{ color: on ? T.text : T.textDim }}>{label}</span>
              <span style={{ color: T.textFaint, fontSize: F.micro }}>{hint}</span>
            </label>
          );
        })}
      </div>

      {/* AI 연결 — **저장 단추와 따로 바로 적용된다** (McpSection 머리말) */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('AI 연결 (MCP)')}</div>
        <div style={sectionDescStyle}>
          {t('Claude Code · Cursor 가 이 앱을 거쳐 문제 있는 트랜잭션을 찾고 상세를 읽게 합니다. 앱이 켜져 있고 콜렉터에 접속해 있을 때만 붙습니다.')}
          <br />
          {t('이 PC(127.0.0.1)에서만 열리고, 토큰이 있어야 읽습니다. 읽기만 합니다. 여기 값은 바로 적용됩니다.')}
        </div>
        <McpSection />
      </div>

      {/* 단축키 — **적어 두지 않으면 없는 기능이다.** 목록은 판정 코드가 그대로 준다 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('단축키')}</div>
        <div style={sectionDescStyle}>
          {t('입력칸에 글자를 치는 중에는 동작하지 않습니다. Esc 는 그 칸에서 빠져나옵니다.')}
        </div>
        <div style={{ marginTop: 8 }}>
          {SHORTCUT_HELP.map(row => (
            <div key={row.keys} style={pathRowStyle}>
              <span style={{ ...pathLabelStyle, fontFamily: FONT_MONO }}>{row.keys}</span>
              <span style={pathValueStyle}>{t(SHORTCUT_LABEL[row.action])}</span>
            </div>
          ))}
        </div>
      </div>

      {/* 현재 경로 정보 */}
      <div style={sectionStyle}>
        <div style={sectionTitleStyle}>{t('현재 저장 경로')}</div>
        <div style={pathRowStyle}>
          <span style={pathLabelStyle}>{t('설정 파일')}</span>
          <span style={pathValueStyle}>
            {dataDir.trim()
              ? `${dataDir.trim()}\\config.json`
              : `${t('(실행파일 경로)')}\\config.json`}
          </span>
        </div>
        <div style={pathRowStyle}>
          <span style={pathLabelStyle}>{t('로그 파일')}</span>
          <span style={pathValueStyle}>
            {dataDir.trim()
              ? `${dataDir.trim()}\\logs\\nscouter.log`
              : `${t('(실행파일 경로)')}\\logs\\nscouter.log`}
          </span>
        </div>
        {/* **레벨을 경로 옆에 둔다.** 헤더에도 같은 선택기가 있지만 라벨이 없어서,
            «로그 좀 받아 주세요» 를 받은 사람이 설정 창을 뒤지다 못 찾았다.
            로그 이야기를 하러 오는 자리는 여기다 — 파일이 어디 있는지 바로 위에 적혀 있다. */}
        <div style={pathRowStyle}>
          <span style={pathLabelStyle}>{t('기록 수준')}</span>
          <LogLevelSelector />
        </div>
        <div style={sectionDescStyle}>
          {t('평소에는 ERROR 로 둡니다. 문제를 재현해 보여 줄 때만 DEBUG 로 올리고, 끝나면 되돌리세요 — 파일이 빠르게 커집니다.')}
        </div>
        <div style={{ ...sectionDescStyle, marginTop: 8, color: T.warn }}>
          {t('※ 경로 변경은 앱 재시작 후 적용됩니다.')}
        </div>
      </div>

      {/* 마지막 접속 정보 (읽기 전용) */}
      {(config.last_host || config.last_port || config.last_user) && (
        <div style={sectionStyle}>
          <div style={sectionTitleStyle}>{t('마지막 접속 정보')}</div>
          <div style={pathRowStyle}>
            <span style={pathLabelStyle}>{t('호스트')}</span>
            <span style={pathValueStyle}>{config.last_host ?? '-'}</span>
          </div>
          <div style={pathRowStyle}>
            <span style={pathLabelStyle}>{t('포트')}</span>
            <span style={pathValueStyle}>{config.last_port ?? '-'}</span>
          </div>
          <div style={pathRowStyle}>
            <span style={pathLabelStyle}>{t('사용자')}</span>
            <span style={pathValueStyle}>{config.last_user ?? '-'}</span>
          </div>
        </div>
      )}

      {error && <div style={errorStyle}>{error}</div>}
    </Dialog>
  );
});

// ─── 스타일 ────────────────────────────────────────────────────

const sectionStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: F.small,
  fontWeight: 700,
  color: T.textMuted,
  letterSpacing: 1,
  textTransform: 'uppercase',
  marginBottom: 2,
};

const sectionDescStyle: React.CSSProperties = {
  fontSize: F.small,
  color: T.textFaint,
  lineHeight: 1.6,
};

/** 라디오 한 줄 — 이름표와 예시를 같은 줄에 둔다 */
const radioRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 8,
  padding: '3px 0',
  cursor: 'pointer',
};

const codeStyle: React.CSSProperties = {
  background: T.bgHover,
  padding: '1px 5px',
  borderRadius: 3,
  fontFamily: 'monospace',
  fontSize: F.small,
  color: T.textMuted,
};

const inputStyle: React.CSSProperties = {
  background: T.bgSurface,
  border: `1px solid ${T.borderStrong}`,
  borderRadius: 4,
  color: T.text,
  padding: '7px 10px',
  fontSize: F.body,
  fontFamily: 'monospace',
  outline: 'none',
  width: '100%',
  boxSizing: 'border-box',
};

const pathRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
};

const pathLabelStyle: React.CSSProperties = {
  fontSize: F.small,
  color: T.textFaint,
  width: 60,
  flexShrink: 0,
  paddingTop: 1,
};

const pathValueStyle: React.CSSProperties = {
  fontSize: F.small,
  color: T.textDim,
  fontFamily: 'monospace',
  wordBreak: 'break-all',
};

/** 규칙 입력칸 — 길어서 한 줄을 다 쓴다 */
const ruleInputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  background: T.bgInput,
  border: `1px solid ${T.borderControl}`,
  borderRadius: 4,
  color: T.text,
  padding: '3px 6px',
  fontSize: F.small,
};

/** 세 칸짜리 색 조각. 테두리는 그 테마의 구분선이라 조각 자체가 밝기 차를 보여준다 */
const swatchStyle: React.CSSProperties = {
  display: 'inline-flex',
  overflow: 'hidden',
  borderRadius: 3,
  border: '1px solid var(--border-strong)',
};

const swatchCell: React.CSSProperties = {
  display: 'block',
  width: 9,
  height: 16,
};

const errorStyle: React.CSSProperties = {
  fontSize: F.body,
  color: T.error,
  background: 'rgba(255,77,79,0.08)',
  border: '1px solid rgba(255,77,79,0.2)',
  borderRadius: 4,
  padding: '6px 10px',
};
