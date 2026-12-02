// 天気の値を見る表（room の「天気の値を見る」・kiosk の W・検証モードの「天気の値」で共通）と、今の MET Norway の値の受け取り
import { type LiveWeather, metAsWeather } from '../met-norway.ts';
import { DAY_KIND_LABEL, type Weather } from '../weather.ts';

/** 開発サーバーが、アプリが保存した MET Norway の答え（data/weather-cache.json）から今の値を返す所（vite.config.ts） */
export const DEV_WEATHER = '/__weather';

/**
 * 今の MET Norway の値を受け取る。アプリではメイン側から届く（1 分ごと・新しい予報を取れたとき）。
 * 開発サーバーのブラウザでは、アプリが保存した答えを 1 分ごとに読む（開発サーバーは MET Norway に取りに行かない。
 * アプリで最後に取った答えなので、24 時間より古ければ値なし）
 */
export function watchLiveWeather(cb: (w: LiveWeather | null) => void): LiveWeather | null {
  if (window.soracity) {
    window.soracity.onWeather(cb);
    return window.soracity.weather;
  }
  if (import.meta.env.DEV) {
    const load = (): void => {
      fetch(DEV_WEATHER, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((w: LiveWeather | null) => cb(w), () => {});
    };
    load();
    setInterval(load, 60_000);
  }
  return null;
}

/** MET Norway の値がないときの説明 */
export function noMetText(): string {
  if (window.soracity) return 'MET Norway：値なし（config/app.json の weatherSource が met でない・まだ取れていない・24 時間より古い）';
  if (import.meta.env.DEV) return 'MET Norway：値なし（開発サーバーは、アプリが保存した答え data/weather-cache.json を読む。アプリで一度取っていない・24 時間より古い）';
  return 'MET Norway：値なし（アプリで開いたときだけ届く）';
}

const hm = (ms: number | undefined): string => (ms === undefined ? '—' : new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** MET Norway の値の状態（1 行）。usable が false なら「日時を動かしているので使わない」 */
export function metStateText(live: LiveWeather | null, usable: boolean): string {
  if (!live) return noMetText();
  const from = window.soracity ? '' : '・アプリが保存した値を開発サーバーで読んだもの';
  return `MET Norway：${live.stage === 'fresh' ? '最新' : '保存した値'}（${hm(live.fetchedAt)} に取得${from}）${usable ? '' : '。日時を動かしているので画面には使わない'}`;
}

/**
 * MET Norway の値・作った天気（・画面に使っている値）を並べた表の HTML。
 * use を渡さない（undefined）ときは「使用中」の列を出さない。notes は表の上に出す説明（エスケープする）
 */
export function weatherTableHtml(o: { live: LiveWeather | null; made: Weather; nowMs: number; use?: Weather | null; notes: string[] }): string {
  const r = o.live?.reading ?? null;
  const n = (v: number | undefined, d: number, unit: string): string => (v === undefined ? '—' : `${v.toFixed(d)}${unit}`);
  const kindOf = (w: Weather | null | undefined): string => (w ? DAY_KIND_LABEL[w.kind] : '—');
  const mw = o.made;
  const use = o.use;
  // [項目, MET Norway, 作った天気, 画面に使っている値]
  const rows: [string, string, string, string][] = [
    ['天気の型', r ? `${r.symbol ?? '—'}${r.symbol ? `（${kindOf(metAsWeather(r, mw))}）` : ''}` : '—', kindOf(mw), kindOf(use)],
    ['気温', n(r?.tempC, 1, '℃'), n(mw.tempC, 1, '℃'), n(use?.tempC, 1, '℃')],
    ['湿度', n(r?.humidityPct, 0, '%'), n(mw.humidity, 0, '%'), n(use?.humidity, 0, '%')],
    ['雲量', n(r?.cloudPct, 0, '%'), n(mw.cloud, 0, '%'), n(use?.cloud, 0, '%')],
    ['雲量（低・中・高）', r ? `${n(r.cloudLowPct, 0, '')} / ${n(r.cloudMidPct, 0, '')} / ${n(r.cloudHighPct, 0, '')} %` : '—', '—', '—'],
    ['霧', n(r?.fogPct, 0, '%'), '—', '—'],
    ['風速', n(r?.windMS, 1, ' m/s'), n(mw.windMS, 1, ' m/s'), n(use?.windMS, 1, ' m/s')],
    ['突風', n(r?.gustMS, 1, ' m/s'), '—', '—'],
    ['風が吹いてくる方位', n(r?.windFromDeg, 0, '°'), n(mw.windFromDeg, 0, '°'), n(use?.windFromDeg, 0, '°')],
    ['雨量（1 時間）', n(r?.precip1hMM, 1, ' mm'), n(mw.rain1h, 1, ' mm'), n(use?.rain1h, 1, ' mm')],
    ['紫外線（晴れたとき）', n(r?.uvClearSky, 1, ''), '—', '—'],
    ['値の時刻', hm(r?.time), hm(o.nowMs), '—'],
    ['予報が作られた時刻', hm(r?.modelUpdated), '—', '—'],
  ];
  const cols = use === undefined ? 3 : 4;
  const cell = 'padding:1px 4px;border-bottom:1px solid #3333';
  return o.notes.filter(Boolean).map((t) => `<div>${esc(t)}</div>`).join('')
    + `<table style="border-collapse:collapse;margin-top:4px;width:100%"><tr>${['', 'MET', '作った天気', '使用中'].slice(0, cols).map((h, i) => `<th style="${cell};text-align:${i ? 'right' : 'left'};white-space:nowrap">${h}</th>`).join('')}</tr>`
    + rows.map((row) => `<tr>${row.slice(0, cols).map((v, i) => `<td style="${cell};text-align:${i ? 'right' : 'left'}${i ? ';white-space:nowrap' : ''}">${esc(v)}</td>`).join('')}</tr>`).join('') + '</table>';
}

/**
 * W キーで画面の左上に重ねる、天気の値の枠（検証・room モード用。展示モードは src/ui/kiosk.ts が同じ枠を作る）。
 * 中身は呼ぶ側が、見えている間だけ書き込む
 */
export function mountWeatherHud(): HTMLElement {
  let column = document.getElementById('kiosk-hud');
  if (!column) {
    column = document.createElement('div');
    column.id = 'kiosk-hud';
    document.body.appendChild(column);
  }
  const box = document.createElement('div');
  box.id = 'kiosk-wx';
  box.className = 'kiosk-hud';
  box.hidden = true;
  column.appendChild(box);
  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key.toLowerCase() !== 'w') return;
    box.hidden = !box.hidden;
    e.preventDefault();
  });
  return box;
}
