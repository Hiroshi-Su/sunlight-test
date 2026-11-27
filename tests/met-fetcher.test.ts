// MET Norway をメイン側で取りに行く部分（electron/weather.ts）と、取り直しの間隔・値の古さ（src/met-norway.ts）。
// ネットには触れない（fetch を差し替える）
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startMetFetcher } from '../electron/weather.ts';
import { EMPTY_CACHE, MET_FRESH_MS, MET_MIN_REPEAT_MS, MET_SAVED_MS, type MetCache, type MetForecast, kindOfSymbol, liveWeather, metAsWeather, metRetryDelayMs, parseMetCache } from '../src/met-norway.ts';

const T0 = Date.parse('2026-11-25T09:30:00Z');
const FORECAST: MetForecast = {
  properties: {
    meta: { updated_at: '2026-11-25T06:00:00Z' },
    timeseries: [
      { time: '2026-11-25T09:00:00Z', data: { instant: { details: { cloud_area_fraction: 20, wind_speed: 2, wind_from_direction: 350 } }, next_1_hours: { summary: { symbol_code: 'lightrainshowers_day' } } } },
      { time: '2026-11-25T10:00:00Z', data: { instant: { details: { cloud_area_fraction: 60, wind_speed: 4, wind_from_direction: 10 } } } },
    ],
  },
};
const cacheWith = (fetchedAt: number): MetCache => ({ lastModified: 'Tue, 25 Nov 2026 06:10:00 GMT', expires: fetchedAt + 1800_000, fetchedAt, forecast: FORECAST });

test('取り直しの間隔：10 → 20 → 40 → 60 分、429 は 1 時間から倍に 6 時間まで', () => {
  assert.deepEqual([1, 2, 3, 4, 9].map((n) => metRetryDelayMs(n, 503) / 60_000), [10, 20, 40, 60, 60]);
  assert.deepEqual([1, 2, 3, 4].map((n) => metRetryDelayMs(n, 429) / 3600_000), [1, 2, 4, 6]);
  assert.equal(metRetryDelayMs(1, null), 10 * 60_000);
});

test('値の古さ：7 時間までは最新、24 時間までは保存した値、それより古ければ使わない', () => {
  assert.equal(liveWeather(EMPTY_CACHE, T0), null);
  assert.equal(liveWeather(cacheWith(T0 - 3600_000), T0)?.stage, 'fresh');
  assert.equal(liveWeather(cacheWith(T0 - MET_FRESH_MS - 1), T0)?.stage, 'saved');
  assert.equal(liveWeather(cacheWith(T0 - MET_SAVED_MS - 1), T0), null);
  assert.equal(liveWeather(cacheWith(T0), T0)?.reading.cloudPct, 40);
});

test('保存したファイルが壊れていても空にして動く', () => {
  assert.deepEqual(parseMetCache(null), EMPTY_CACHE);
  assert.deepEqual(parseMetCache({ forecast: { properties: {} }, fetchedAt: 'x' }), { lastModified: null, expires: 0, fetchedAt: 0, forecast: null });
  assert.deepEqual(parseMetCache(JSON.parse(JSON.stringify(cacheWith(T0)))), cacheWith(T0));
});

test('天気の記号から型、MET の値を作った天気の形に（無い値は作った天気で埋める）', () => {
  assert.equal(kindOfSymbol('clearsky_night'), 'sunny');
  assert.equal(kindOfSymbol('lightrainshowers_day'), 'shower');
  assert.equal(kindOfSymbol('heavyrain'), 'rain');
  assert.equal(kindOfSymbol('sleetshowers_day'), 'snow');
  assert.equal(kindOfSymbol('fog'), 'cloudy');
  assert.equal(kindOfSymbol(undefined), undefined);
  const base = { cloud: 90, humidity: 80, tempC: 5, windMS: 1, windFromDeg: 90, rain1h: 2, kind: 'rain' as const };
  const w = metAsWeather({ time: T0, cloudPct: 30, windMS: 3 }, base);
  assert.deepEqual(w, { ...base, cloud: 30, windMS: 3 });
});

// 差し替えた fetch と時計で、取りに行く部分を動かす
function harness(responses: (() => Response | Promise<Response>)[], cache?: MetCache) {
  const dir = mkdtempSync(join(tmpdir(), 'met-'));
  const cacheFile = join(dir, 'weather-cache.json');
  if (cache) writeFileSync(cacheFile, JSON.stringify(cache));
  let now = T0;
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const logs: { type: string; data?: Record<string, unknown> }[] = [];
  const updates: MetCache[] = [];
  const timers: { at: number; fn: () => void }[] = [];
  const f = startMetFetcher({
    userAgent: 'Soracity/0.1 test@example.com', latitude: 35.123456, longitude: 139.987654, cacheFile,
    log: (type, data) => logs.push({ type, data }), onUpdate: (c) => updates.push(c),
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      const r = responses.shift();
      if (!r) throw new Error('no more responses');
      return r();
    }) as unknown as typeof fetch,
    now: () => now, rand: () => 0,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1); },
  });
  // 次の予定の時刻まで時計を進めて動かす
  const step = async (): Promise<void> => {
    const t = timers.shift();
    assert.ok(t, '予定がない');
    now = t.at;
    t.fn();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return { f, calls, logs, updates, timers, step, cacheFile, now: () => now };
}
const ok = (headers: Record<string, string> = {}) => () => new Response(JSON.stringify(FORECAST), { status: 200, headers: { 'last-modified': 'Tue, 25 Nov 2026 06:10:00 GMT', expires: 'Tue, 25 Nov 2026 10:00:00 GMT', ...headers } });

test('取りに行く：最初はすぐ、次は Expires と 3 時間の遅い方。保存し、If-Modified-Since を付ける', async () => {
  const h = harness([ok(), () => new Response(null, { status: 304, headers: { expires: 'Tue, 25 Nov 2026 14:00:00 GMT' } })]);
  assert.equal(h.timers[0]!.at, T0); // 保存した答えがなければすぐ
  await h.step();
  assert.equal(h.calls[0]!.url, 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=35.1234&lon=139.9876');
  assert.equal(h.calls[0]!.headers['User-Agent'], 'Soracity/0.1 test@example.com');
  assert.equal(h.calls[0]!.headers['If-Modified-Since'], undefined);
  assert.equal(h.updates.length, 1);
  assert.equal(JSON.parse(readFileSync(h.cacheFile, 'utf8')).forecast.properties.timeseries.length, 2);
  assert.equal(h.f.nextAt(), T0 + MET_MIN_REPEAT_MS); // Expires（10:00）より 3 時間後の方が遅い
  await h.step();
  assert.equal(h.calls[1]!.headers['If-Modified-Since'], 'Tue, 25 Nov 2026 06:10:00 GMT');
  assert.equal(h.updates.length, 2);
  assert.equal(h.f.cache().fetchedAt, T0 + MET_MIN_REPEAT_MS);
  h.f.stop();
});

test('起動し直しても、保存した答えの Expires と 3 時間の間隔を守る', () => {
  const h = harness([], cacheWith(T0 - 3600_000));
  assert.equal(h.updates.length, 1); // 保存した答えをすぐ渡す
  assert.equal(h.timers[0]!.at, T0 - 3600_000 + MET_MIN_REPEAT_MS);
  h.f.stop();
});

test('失敗したら保存した答えはそのままで、10 → 20 分後に取り直す。ログは状態が変わったときだけ', async () => {
  const saved = cacheWith(T0 - 4 * 3600_000);
  const h = harness([() => { throw new Error('offline'); }, () => new Response('x', { status: 503 }), () => new Response('x', { status: 503 }), ok()], saved);
  await h.step();
  assert.equal(h.f.nextAt(), h.now() + 10 * 60_000);
  assert.equal(h.f.cache().fetchedAt, saved.fetchedAt);
  await h.step();
  assert.equal(h.f.nextAt(), h.now() + 20 * 60_000);
  await h.step();
  assert.equal(h.f.nextAt(), h.now() + 40 * 60_000);
  assert.equal(h.logs.filter((l) => l.type === 'weather-retry').length, 2); // ネット → 503（503 が 2 回続いても 1 回だけ）
  await h.step();
  assert.equal(h.f.cache().fetchedAt, h.now());
  h.f.stop();
});

test('403 などは止める（設定を直すまで取りに行かない）', async () => {
  const h = harness([() => new Response('forbidden', { status: 403 })]);
  await h.step();
  assert.equal(h.f.nextAt(), null);
  assert.equal(h.timers.length, 0);
  assert.ok(h.logs.some((l) => l.type === 'weather-stop'));
});
