// 기간 통계 HTML 보고서 — 결과 한 장을 남에게 넘길 수 있게 파일 하나로
//
// 비교 보고서(`statsReport`)와 같이 **바깥 것을 하나도 부르지 않는다**. 판정이 없으니 구성이 단순하다:
// 조건 · 합계 · 일별 합계(막대) · 서비스 표(시간 비중 순) · 용어.

import type { ServiceStats, StatsResult } from './statsApi';
import { esc } from './statsReport';
import { splitService } from './statsFormat';
import { termHelp, type Term } from './statsGlossary';
import { busyMs, coveredSecs, dailyTotals, dayLabel, dayWindows, DEFAULT_PERIOD_SORT, periodTotals, sortPeriod, timeFilterText } from './periodModel';

type Tr = (s: string) => string;

const int = (v: number) => Math.round(v).toLocaleString();
const pad = (n: number) => String(n).padStart(2, '0');

function when(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function periodReport(r: StatsResult, tr: Tr): string {
  const req = r.request;
  const tz = req.tz_offset_ms;
  const secs = coveredSecs(r.ranges);
  const rows = sortPeriod(
    r.services.filter(s => s.current !== null),
    DEFAULT_PERIOD_SORT,
    periodTotals(r.services, secs).busy,
  );
  const tot = periodTotals(rows, secs);
  const days = dailyTotals(rows);
  const wins = dayWindows(r.ranges);
  const pats = req.task_patterns ?? [];
  const target = req.groups[0] ?? (pats.length > 0 ? pats : req.servers).join(', ');
  const filter = timeFilterText(req.weekdays ?? [], req.hour_from ?? 0, req.hour_to ?? 0, tr);
  const servers = [...new Set(r.ranges.flatMap(x => x.servers))].sort();

  const tip = (k: Term) => ` title="${esc(termHelp(k))}"`;
  const svc = (name: string) => {
    const { head, tail } = splitService(name);
    return `<span class="h">${esc(head)}</span><b>${esc(tail)}</b>`;
  };
  const row = (s: ServiceStats) => {
    const c = s.current;
    if (!c) return '';
    const share = tot.busy > 0 ? (busyMs(c) / tot.busy) * 100 : 0;
    return `<tr><td class="svc">${svc(s.service)}</td><td class="n"><span class="bar" style="width:${Math.max(1, Math.round(share))}px"></span>${share.toFixed(1)}%</td><td class="n b">${int(c.count)}</td><td class="n">${c.tps.toFixed(2)}</td><td class="n">${(c.peak_tps ?? 0).toFixed(2)}</td><td class="n">${int(c.avg_ms)}</td><td class="n">${int(c.p50_ms)}</td><td class="n">${int(c.p90_ms)}</td><td class="n">${int(c.p99_ms)}</td><td class="n">${int(c.max_ms)}</td><td class="n${c.errors > 0 ? ' bad' : ''}">${(c.error_rate * 100).toFixed(2)}%</td><td class="n">${int(c.errors)}</td></tr>`;
  };
  const dayMax = Math.max(1, ...days.map(d => d.count));
  const dayRows = days
    .map(
      (d, i) =>
        `<tr><td>${esc(wins[i] ? dayLabel(wins[i].stime, tz, tr) : `#${i + 1}`)}</td><td class="n"><span class="bar" style="width:${Math.round((d.count / dayMax) * 120)}px"></span>${int(d.count)}</td><td class="n">${d.tps.toFixed(2)}</td><td class="n">${int(d.avg_ms)}</td><td class="n${d.errors > 0 ? ' bad' : ''}">${(d.error_rate * 100).toFixed(2)}%</td></tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><title>${esc(req.title)}</title>
<style>
:root{--ink:#1d1d2b;--muted:#5d6472;--faint:#8a90a0;--line:#e4e6ee;--soft:#f6f7fb;--accent:#3b5bdb;--accent-soft:#e7ecff;--bad:#c92a2a}
*{box-sizing:border-box}
body{font-family:system-ui,"Malgun Gothic","Apple SD Gothic Neo",sans-serif;margin:0;padding:32px 40px;color:var(--ink);background:#fff;line-height:1.45}
h1{font-size:22px;margin:0 0 14px}h2{font-size:16px;margin:32px 0 8px}
.head{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start;border:1px solid var(--line);border-radius:10px;padding:16px 20px;background:var(--soft)}
.meta{font-size:13px;color:var(--muted);border-collapse:collapse}.meta td{padding:2px 14px 2px 0;vertical-align:top}.meta .k{color:var(--faint)}
.kpis{display:flex;gap:10px;flex-wrap:wrap;margin-left:auto}
.kpi{border:1px solid var(--line);background:#fff;border-radius:8px;padding:8px 14px;min-width:96px}.kpi .l{font-size:11px;color:var(--muted)}.kpi .v{font-size:20px;font-weight:700}.kpi.bad .v{color:var(--bad)}
.legend{font-size:12px;color:var(--muted);margin:8px 2px 0}
.help{text-decoration:underline dotted var(--faint);text-underline-offset:3px;cursor:help}
.wrap{border:1px solid var(--line);border-radius:10px;overflow:hidden;display:inline-block;max-width:100%}
table.t{border-collapse:collapse;font-size:13px}
.t th,.t td{border-bottom:1px solid var(--line);padding:6px 9px;text-align:left;white-space:nowrap}
.t thead th{background:var(--soft);font-weight:600;color:var(--muted)}.t th.n,.t td.n{text-align:right}
.t tbody tr:nth-child(even){background:#fbfbfd}.t tbody tr:last-child td{border-bottom:0}
.t td.b{font-weight:600}.t td.bad{color:var(--bad);font-weight:600}
.bar{display:inline-block;height:8px;background:var(--accent-soft);border:1px solid var(--accent);border-radius:2px;margin-right:6px;vertical-align:middle}
td.svc{font-family:ui-monospace,Consolas,monospace;white-space:normal;max-width:520px;overflow-wrap:anywhere}td.svc .h{display:block;color:var(--faint);font-size:11px}td.svc b{color:#111}
.gloss{margin-top:36px;border:1px solid var(--line);border-radius:10px;padding:14px 20px;background:var(--soft);font-size:12px;color:var(--muted)}
.gloss dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 18px;margin:8px 0 0}.gloss dt{font-weight:700;color:var(--ink)}.gloss dd{margin:0;white-space:pre-line}
@media print{body{padding:12px}.wrap{overflow:visible}}
</style></head><body>
<h1>${esc(req.title)}</h1>
<div class="head">
<table class="meta">
<tr><td class="k">${esc(tr('대상'))}</td><td>${esc(target)}</td></tr>
<tr><td class="k">${esc(tr('기간'))}</td><td>${when(req.current.stime)} – ${when(req.current.etime)}</td></tr>
<tr><td class="k">${esc(tr('요일 · 시각'))}</td><td>${esc(filter || tr('매일 · 하루 전체'))} <span class="k">(${wins.length}${esc(tr('일'))} · ${int(secs / 3600)}${esc(tr('시간'))})</span></td></tr>
<tr><td class="k">${esc(tr('서버'))}</td><td>${servers.length}${esc(tr('대'))}</td></tr>
<tr><td class="k">${esc(tr('수집'))}</td><td>${esc(r.collectors.join(' + '))} · ${esc(tr('만든 시각'))} ${when(Date.now())}</td></tr>
</table>
<div class="kpis">
<div class="kpi"><div class="l">${esc(tr('서비스'))}</div><div class="v">${rows.length.toLocaleString()}</div></div>
<div class="kpi"><div class="l">${esc(tr('건수'))}</div><div class="v">${int(tot.count)}</div></div>
<div class="kpi"><div class="l">${esc(tr('평균 TPS'))}</div><div class="v">${tot.tps.toFixed(2)}</div></div>
<div class="kpi"><div class="l">${esc(tr('평균(ms)'))}</div><div class="v">${int(tot.avg)}</div></div>
<div class="kpi${tot.errors > 0 ? ' bad' : ''}"><div class="l">${esc(tr('에러율'))}</div><div class="v">${tot.count > 0 ? ((tot.errors / tot.count) * 100).toFixed(2) : '0.00'}%</div></div>
</div>
</div>
${days.length > 1 ? `<h2>${esc(tr('일별 합계'))}</h2><div class="wrap"><table class="t"><thead><tr><th>${esc(tr('날짜'))}</th><th class="n">${esc(tr('건수'))}</th><th class="n">TPS</th><th class="n">${esc(tr('평균(ms)'))}</th><th class="n">${esc(tr('에러율'))}</th></tr></thead><tbody>${dayRows}</tbody></table></div>` : ''}
<h2>${esc(tr('서비스'))} <span class="legend">${rows.length.toLocaleString()} · ${esc(tr('시간 비중(건수 × 평균) 순'))}</span></h2>
<div class="wrap"><table class="t"><thead><tr><th>${esc(tr('서비스'))}</th><th class="n">${esc(tr('시간 비중'))}</th><th class="n"${tip('count')}><span class="help">${esc(tr('건수'))}</span></th><th class="n"${tip('tps')}><span class="help">${esc(tr('평균 TPS'))}</span></th><th class="n">${esc(tr('피크 TPS'))}</th><th class="n"${tip('avg')}><span class="help">${esc(tr('평균(ms)'))}</span></th><th class="n"${tip('p50')}><span class="help">p50(ms)</span></th><th class="n"${tip('p90')}><span class="help">p90(ms)</span></th><th class="n"${tip('p99')}><span class="help">p99(ms)</span></th><th class="n"${tip('max')}><span class="help">${esc(tr('최대(ms)'))}</span></th><th class="n"${tip('err')}><span class="help">${esc(tr('에러율'))}</span></th><th class="n">${esc(tr('에러 건수'))}</th></tr></thead>
<tbody>${rows.map(row).join('\n')}</tbody></table></div>
<p class="legend">${esc(tr('피크 TPS 는 가장 붐빈 1시간 칸의 TPS 입니다. 고른 요일·시각 밖의 트랜잭션은 세지 않았습니다.'))}</p>
<div class="gloss"><b>${esc(tr('용어 설명'))}</b><dl>
${(['count', 'tps', 'avg', 'p50', 'p90', 'p99', 'max', 'err'] as Term[])
  .map(k => {
    const [name, ...rest] = termHelp(k).split(' — ');
    return `<dt>${esc(name)}</dt><dd>${esc(rest.join(' — '))}</dd>`;
  })
  .join('\n')}
</dl></div>
</body></html>`;
}
