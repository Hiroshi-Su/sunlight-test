// 検証モードの UI：平面図・1 日の高度グラフ・計算値・時刻操作
import type { Clock } from '../clock.ts';
import { type PathPoint, drawDayChart, drawPlan } from '../diagram.ts';
import { kelvinAt } from '../palette.ts';
import { type ParamValues, WINDOW_SIDE_LABEL } from '../config.ts';
import type { ParamSpec } from '../scenes/types.ts';
import { type Site, type SolarState, solarState } from '../solar.ts';
import { type WeatherMode, madeWeather } from '../weather.ts';
import type { LiveWeather } from '../met-norway.ts';
import { el } from './dom.ts';
import { metStateText, mountWeatherHud, watchLiveWeather, weatherTableHtml } from './weather-values.ts';

export interface VerifyHooks {
  setArrow(on: boolean): void;
  setStripes(on: boolean): void;
}

function formatParamValue(spec: ParamSpec, value: unknown): string {
  if (spec.type === 'boolean') return value === true ? 'ON' : 'OFF';
  if (spec.type === 'color') return typeof value === 'string' ? value : '#000000';
  const n = typeof value === 'number' ? value : 0;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

export function mountVerify(
  clock: Clock, site: Site, declination: number, hooks: VerifyHooks, arrowOn: boolean,
  paramSpecs: Record<string, ParamSpec>,
  /** 作った天気の、日ごとの型の選び方（room の保存した設定と同じにする） */
  weatherMode: WeatherMode = 'random',
) {
  const ui = {
    plan: el('plan', HTMLCanvasElement),
    chart: el('chart', HTMLCanvasElement),
    clock: el('clock', HTMLElement),
    values: el('values', HTMLElement),
    now: el('now', HTMLButtonElement),
    play: el('play', HTMLButtonElement),
    speed: el('speed', HTMLSelectElement),
    time: el('time', HTMLInputElement),
    date: el('date', HTMLInputElement),
    showOverlay: el('showOverlay', HTMLInputElement),
    showStripes: el('showStripes', HTMLInputElement),
    weather: el('verify-wx', HTMLElement),
  };

  // 天気の値：MET Norway の今の値（アプリではメイン側から、開発サーバーではアプリが保存した答えから）と、この日時・場所の作った天気
  const live: { w: LiveWeather | null } = { w: null };
  live.w = watchLiveWeather((w) => { live.w = w; });
  let wxAt = -Infinity;
  // W キーで、同じ表を画面の左上にも重ねる
  const wxHud = mountWeatherHud();
  const showWeather = (): void => {
    const t = performance.now();
    if (t - wxAt < 500) return;
    wxAt = t;
    const lc = clock.local();
    const offset = Math.round((Date.UTC(lc.y, lc.mo, lc.d, 0, lc.min) - Math.floor(clock.utcMs / 60000) * 60000) / 60000);
    const made = madeWeather({ ...lc, latitude: site.latitude, longitude: site.longitude, utcOffsetMinutes: offset }, weatherMode);
    // MET Norway の値は「今」の値。日時を動かしているとき（1 時間より離れている）は、作った天気と時刻が違う
    const moved = Math.abs(clock.utcMs - Date.now()) >= 3600_000;
    const html = weatherTableHtml({
      live: live.w, made, nowMs: clock.utcMs,
      notes: [
        metStateText(live.w, true),
        live.w && moved ? 'MET の列は今の時刻の値（日時を動かしているので、作った天気の列とは時刻が違う）' : '',
        `作った天気：${site.label} の、この日時の値（日ごとの型の選び方：${weatherMode === 'weekday' ? '季節ごとに曜日で決める' : '日ごとにランダム'}）`,
        lc.min < 180 ? '作った天気：0〜3 時は、前の日の値からその日の型の値へ移っている途中（型はその日のもの）' : '',
      ],
    });
    ui.weather.innerHTML = html;
    if (!wxHud.hidden) wxHud.innerHTML = `<div><b>気象データ</b>（W で閉じる）</div>${html}`;
  };

  let pathDay: string | null = null;
  let path: PathPoint[] = [];
  const dayPath = (): PathPoint[] => {
    const day = clock.ymd();
    if (pathDay === day) return path;
    pathDay = day;
    const { y, mo, d } = clock.local();
    path = [];
    for (let min = 0; min <= 1440; min += 10) {
      const { sun, light } = solarState(new Date(clock.utcFromLocal(y, mo, d, min)), site);
      path.push({ min, az: sun.azimuth, alt: sun.altitude, enters: light.entersWindow });
    }
    return path;
  };

  const syncButtons = (): void => {
    ui.now.classList.toggle('on', clock.live);
    ui.play.textContent = clock.playing ? '❚❚' : '▶';
  };

  ui.now.addEventListener('click', () => { clock.setLive(true); syncButtons(); });
  ui.play.addEventListener('click', () => {
    clock.setLive(false);
    clock.playing = !clock.playing;
    syncButtons();
  });
  ui.speed.addEventListener('change', () => { clock.speed = Number(ui.speed.value); });
  ui.time.addEventListener('input', () => { clock.setLocalMinutes(Number(ui.time.value)); syncButtons(); });
  ui.date.addEventListener('change', () => { if (clock.setLocalDate(ui.date.value)) syncButtons(); });
  ui.showOverlay.checked = arrowOn;
  ui.showOverlay.addEventListener('change', () => hooks.setArrow(ui.showOverlay.checked));
  ui.showStripes.addEventListener('change', () => hooks.setStripes(ui.showStripes.checked));
  clock.speed = Number(ui.speed.value);
  syncButtons();

  return {
    syncArrow(on: boolean): void { ui.showOverlay.checked = on; },
    update(s: SolarState, perf: string[], paramValues: ParamValues): void {
      const { sun, light } = s;
      const lp = clock.local();
      ui.clock.textContent = clock.format();
      if (document.activeElement !== ui.time) ui.time.value = String(lp.min);
      if (document.activeElement !== ui.date) ui.date.value = clock.ymd();
      syncButtons();

      const p = dayPath();
      drawPlan(ui.plan, site, s, p, declination);
      drawDayChart(ui.chart, p, lp.min);

      const screenAngle = Math.atan2(light.dirY, light.dirX) * 180 / Math.PI;
      const rows: [string, string][] = [
        ['場所', `${site.label}（${site.name}）`],
        ['緯度 / 経度', `${site.latitude.toFixed(5)} / ${site.longitude.toFixed(5)}`],
        ['スクリーン向き（真北）', `${site.facingAzimuth.toFixed(1)}°`],
        site.windowSide === 'ceiling'
          ? ['窓', '天井（天窓・外向きは真上）']
          : ['窓の外向き（真北）', `${site.windowAzimuth.toFixed(1)}°（${WINDOW_SIDE_LABEL[site.windowSide]}）`],
        ['太陽 方位角', `${sun.azimuth.toFixed(2)}°`],
        ['太陽 高度', `${sun.altitude.toFixed(2)}°`],
        ['赤緯', `${sun.declination.toFixed(2)}°`],
        ['均時差', `${sun.equationOfTime.toFixed(2)} 分`],
        ['light x（右+）', light.x.toFixed(3)],
        ['light y（上+）', light.y.toFixed(3)],
        ['light z（奥+）', light.z.toFixed(3)],
        ['画面内の光の角度', `${screenAngle.toFixed(1)}°`],
        ['窓への入射 cos', light.windowIncidence.toFixed(3)],
        ['窓から光が入る', light.entersWindow ? '<span class="yes">入る</span>' : '入らない'],
        ['色温度（目安）', `${Math.round(kelvinAt(sun.altitude))} K`],
        ...Object.entries(paramSpecs).map(([key, spec], i): [string, string] =>
          [i === 0 ? '映像のパラメータ' : '', `${spec.label}: ${formatParamValue(spec, paramValues[key])}`]),
        ...perf.map((line, i): [string, string] => [i === 0 ? '性能' : '', line.trim()]),
      ];
      ui.values.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
      showWeather();
    },
  };
}
