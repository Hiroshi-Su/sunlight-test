import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMPTY_CACHE, MET_JITTER_MS, MET_MIN_REPEAT_MS, type MetCache, type MetForecast, checkUserAgent, handleMetResponse, metHeaders, metReadingAt, metUrl, nextFetchAt } from '../src/met-norway.ts';

const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k.toLowerCase()] ?? null });

// 答えの形を小さくまねたもの（1 時間ごとの 2 つの時刻）
const FORECAST: MetForecast = {
  properties: {
    meta: { updated_at: '2026-11-25T06:00:00Z' },
    timeseries: [
      {
        time: '2026-11-25T09:00:00Z',
        data: {
          instant: { details: { air_temperature: 10, relative_humidity: 60, cloud_area_fraction: 20, cloud_area_fraction_low: 10, wind_speed: 2, wind_from_direction: 350 } },
          next_1_hours: { summary: { symbol_code: 'fair_day' }, details: { precipitation_amount: 0 } },
        },
      },
      {
        time: '2026-11-25T10:00:00Z',
        data: {
          instant: { details: { air_temperature: 12, relative_humidity: 50, cloud_area_fraction: 60, cloud_area_fraction_low: 30, wind_speed: 4, wind_from_direction: 10 } },
          next_6_hours: { summary: { symbol_code: 'rain' }, details: { precipitation_amount: 3 } },
        },
      },
    ],
  },
};

test('緯度・経度は小数 4 桁で切り捨てる', () => {
  assert.equal(metUrl(35.698765, 139.123456), 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=35.6987&lon=139.1234');
  assert.equal(metUrl(-33.86789, 151.2, 12.6), 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=-33.8678&lon=151.2&altitude=13');
});

test('User-Agent：名前と連絡先が要る。使えない言葉・ブラウザのふりは断る', () => {
  assert.equal(checkUserAgent('Soracity/0.1 info@example.com'), null);
  assert.equal(checkUserAgent('Soracity/0.1 https://example.com'), null);
  assert.match(checkUserAgent('')!, /ありません/);
  assert.match(checkUserAgent('Soracity/0.1')!, /連絡先/);
  assert.match(checkUserAgent('MyTestApp/0.1 a@example.com')!, /mytestapp/);
  assert.match(checkUserAgent('okhttp/4 a@example.com')!, /okhttp/);
  assert.match(checkUserAgent('Mozilla/5.0 (Macintosh) a@example.com')!, /ブラウザ/);
});

test('次に取ってよい時刻：Expires と 3 時間の遅い方に、ずらす分を足す', () => {
  assert.equal(nextFetchAt(EMPTY_CACHE, 0.5), 0);
  const c: MetCache = { ...EMPTY_CACHE, fetchedAt: 1000, expires: 1000 + 3600_000 };
  assert.equal(nextFetchAt(c, 0), 1000 + MET_MIN_REPEAT_MS);
  const late: MetCache = { ...c, expires: 1000 + 5 * 3600_000 };
  assert.equal(nextFetchAt(late, 1), 1000 + 5 * 3600_000 + MET_JITTER_MS);
});

test('取り直すときは、前の Last-Modified をそのまま If-Modified-Since に入れる', () => {
  assert.equal(metHeaders('Soracity/0.1 a@example.com', EMPTY_CACHE)['If-Modified-Since'], undefined);
  const c: MetCache = { lastModified: 'Tue, 25 Nov 2026 06:10:00 GMT', expires: 0, fetchedAt: 1, forecast: FORECAST };
  assert.equal(metHeaders('Soracity/0.1 a@example.com', c)['If-Modified-Since'], 'Tue, 25 Nov 2026 06:10:00 GMT');
});

test('答えの扱い：200 は保存、304 は前の値のまま、203 は知らせ、403 は止める、429・5xx は取り直す', () => {
  const now = Date.parse('2026-11-25T09:30:00Z');
  const h = headers({ expires: 'Tue, 25 Nov 2026 10:00:00 GMT', 'last-modified': 'Tue, 25 Nov 2026 06:10:00 GMT' });
  const ok = handleMetResponse(200, h, JSON.stringify(FORECAST), EMPTY_CACHE, now);
  assert.equal(ok.outcome, 'updated');
  assert.equal(ok.cache.lastModified, 'Tue, 25 Nov 2026 06:10:00 GMT');
  assert.equal(ok.cache.expires, Date.parse('2026-11-25T10:00:00Z'));
  const nm = handleMetResponse(304, h, '', ok.cache, now + 1);
  assert.equal(nm.outcome, 'notModified');
  assert.equal(nm.cache.forecast, ok.cache.forecast);
  assert.equal(handleMetResponse(203, h, JSON.stringify(FORECAST), EMPTY_CACHE, now).outcome, 'deprecated');
  assert.equal(handleMetResponse(403, h, '<html>', ok.cache, now).outcome, 'stop');
  assert.equal(handleMetResponse(429, h, '', ok.cache, now).outcome, 'retry');
  assert.equal(handleMetResponse(503, h, '', ok.cache, now).outcome, 'retry');
  assert.equal(handleMetResponse(200, h, 'not json', ok.cache, now).outcome, 'retry');
});

test('今の時刻の値：前後の時刻の間を直線でつなぎ、風向きは近い方へ回る', () => {
  const r = metReadingAt(FORECAST, Date.parse('2026-11-25T09:30:00Z'))!;
  assert.equal(r.tempC, 11);
  assert.equal(r.cloudPct, 40);
  assert.equal(r.cloudLowPct, 20);
  assert.equal(r.windMS, 3);
  assert.ok(Math.abs(r.windFromDeg! - 0) < 1e-9 || Math.abs(r.windFromDeg! - 360) < 1e-9);
  assert.equal(r.precip1hMM, 0);
  assert.equal(r.symbol, 'fair_day');
  assert.equal(r.modelUpdated, Date.parse('2026-11-25T06:00:00Z'));
  // 予報の範囲の後ろは端の値。1 時間ごとの雨がなければ 6 時間の値を 6 で割る
  const end = metReadingAt(FORECAST, Date.parse('2026-11-25T12:00:00Z'))!;
  assert.equal(end.tempC, 12);
  assert.equal(end.precip1hMM, 0.5);
  assert.equal(metReadingAt(null, 0), null);
});
