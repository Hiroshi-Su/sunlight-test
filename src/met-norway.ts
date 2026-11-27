// MET Norway の Locationforecast 2.0（https://api.met.no/weatherapi/locationforecast/2.0/）の呼び方と、答えの読み方。
// ここはネットに触れない（取りに行くのはメイン側だけ。docs/system.md 4.1 節）。使用条件と、守ること・作り方は docs/met-norway.md。
//
// 守ること（守らないと 403・429 で止められる。docs/met-norway.md 2 章）
// - User-Agent に、アプリの名前と連絡先（会社のメールか Web サイト）を入れる。連絡先は公開のリポジトリに書かず .env から読む
// - 緯度・経度は小数 4 桁まで。Expires の時刻までは取り直さない。取り直すときは If-Modified-Since に前の Last-Modified をそのまま入れる
// - 日本は全世界のモデル（ECMWF、約 9km、6 時間ごとに更新）なので、同じ場所は 3 時間より短い間隔で取り直さない
// - 毎時ちょうどに取りに行かない（取る時刻を数分ずらす）

import type { DayKind, Weather } from './weather.ts';

/** complete：雲の高さごとの量・霧・紫外線・突風も入る（compact は雲の量の合計だけ）。取る回数は少ないので complete を使う */
export const MET_URL = 'https://api.met.no/weatherapi/locationforecast/2.0/complete';
/** 同じ場所を取り直す最短の間隔（北欧の外は 3 時間。docs/met-norway.md） */
export const MET_MIN_REPEAT_MS = 3 * 3600_000;
/** 取る時刻をずらす幅（毎時ちょうどに集まらないように） */
export const MET_JITTER_MS = 10 * 60_000;

/** 緯度・経度を小数 4 桁で切り捨て、高さ（m、整数。わかれば気温の補正に使われる）を付けた URL */
export function metUrl(latitude: number, longitude: number, altitudeM?: number): string {
  const four = (v: number): string => (Math.trunc(v * 1e4) / 1e4).toFixed(4).replace(/\.?0+$/, '');
  const q = new URLSearchParams({ lat: four(latitude), lon: four(longitude) });
  if (altitudeM !== undefined && Number.isFinite(altitudeM)) q.set('altitude', String(Math.round(altitudeM)));
  return `${MET_URL}?${q}`;
}

/** 使ってはいけない User-Agent に含まれる言葉（使うと 403）。ほかに、例の名前「MyTestApp」も 403 になる */
const BANNED_AGENTS = ['okhttp', 'dalvik', 'fhttp', 'java', 'mytestapp'];

/** User-Agent が決まりに合っているか。合っていれば null、合っていなければ理由 */
export function checkUserAgent(ua: string | undefined): string | null {
  const s = (ua ?? '').trim();
  if (!s) return 'User-Agent がありません（.env の MET_NORWAY_USER_AGENT に、アプリの名前と連絡先を書く）';
  const low = s.toLowerCase();
  const bad = BANNED_AGENTS.find((w) => low.includes(w));
  if (bad) return `User-Agent に使えない言葉（${bad}）が入っています`;
  if (/mozilla\/|applewebkit|chrome\//.test(low)) return 'ブラウザのふりをした User-Agent は使えません';
  const contact = /[^\s@]+@[^\s@]+\.[^\s@]+/.test(s) || /(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?/i.test(s.split(/\s+/).slice(1).join(' '));
  if (!contact) return 'User-Agent に連絡先（メールアドレスか Web サイト）がありません';
  return null;
}

/** 前に取った答えと、次に取ってよい時刻（現地の置き場に保存する） */
export interface MetCache {
  /** 前の答えの Last-Modified（そのまま If-Modified-Since に入れる） */
  lastModified: string | null;
  /** 前の答えの Expires（ms。この時刻までは取り直さない） */
  expires: number;
  /** 最後に取りに行った時刻（ms） */
  fetchedAt: number;
  /** 答えの中身（読める形のもの） */
  forecast: MetForecast | null;
}

export const EMPTY_CACHE: MetCache = { lastModified: null, expires: 0, fetchedAt: 0, forecast: null };

/** 次に取りに行ってよい時刻（ms）。Expires と、最短の間隔の遅い方に、ずらす分（0〜rand × MET_JITTER_MS）を足す */
export function nextFetchAt(cache: MetCache, rand: number): number {
  if (!cache.fetchedAt) return 0;
  return Math.max(cache.expires, cache.fetchedAt + MET_MIN_REPEAT_MS) + Math.max(0, Math.min(1, rand)) * MET_JITTER_MS;
}

/** 送るヘッダー（gzip はふつうの fetch が自分で付けて解く） */
export function metHeaders(userAgent: string, cache: MetCache): Record<string, string> {
  const h: Record<string, string> = { 'User-Agent': userAgent, 'Accept-Encoding': 'gzip, deflate' };
  if (cache.lastModified && cache.forecast) h['If-Modified-Since'] = cache.lastModified;
  return h;
}

/**
 * 答えの状態ごとの扱い
 * - updated / notModified：使える。deprecated（203）は使えるが、約 1 か月で止まる知らせなのでログに出して直す
 * - retry：あとで取り直す（429・5xx・ネットが切れた）。429 はすぐに回数を減らす
 * - stop：設定を直すまで取りに行かない（400・403・404・422。403 は User-Agent の誤りか、決まりを破って止められた）
 */
export type MetOutcome = 'updated' | 'notModified' | 'deprecated' | 'retry' | 'stop';

/** 答え（状態・ヘッダー・本文）を受け取り、次の保存する値と扱いを決める */
export function handleMetResponse(
  status: number, headers: { get(name: string): string | null }, body: string, cache: MetCache, now: number,
): { cache: MetCache; outcome: MetOutcome; message?: string } {
  const expiresAt = Date.parse(headers.get('expires') ?? '');
  const expires = Number.isFinite(expiresAt) ? expiresAt : now + MET_MIN_REPEAT_MS;
  if (status === 304) return { cache: { ...cache, expires, fetchedAt: now }, outcome: 'notModified' };
  if (status === 200 || status === 203) {
    let forecast: MetForecast;
    try {
      forecast = JSON.parse(body) as MetForecast;
      if (!Array.isArray(forecast?.properties?.timeseries)) throw new Error('timeseries がありません');
    } catch (e) {
      return { cache: { ...cache, fetchedAt: now }, outcome: 'retry', message: `答えが読めません：${e instanceof Error ? e.message : String(e)}` };
    }
    const next: MetCache = { lastModified: headers.get('last-modified'), expires, fetchedAt: now, forecast };
    return status === 203
      ? { cache: next, outcome: 'deprecated', message: 'この版の API は終わる予定です（HTTP 203）。新しい版に移す' }
      : { cache: next, outcome: 'updated' };
  }
  const stop = status === 400 || status === 403 || status === 404 || status === 422;
  const why: Record<number, string> = {
    400: '問い合わせの形が違います（緯度・経度の桁など）', 403: 'User-Agent の誤りか、決まりを破って止められています',
    404: 'データがありません', 422: '場所が対象の範囲の外です', 429: '取りに行く回数が多すぎます',
  };
  return { cache: { ...cache, fetchedAt: now }, outcome: stop ? 'stop' : 'retry', message: `HTTP ${status}：${why[status] ?? 'サービスの不調'}` };
}

// ---- 答えの形（必要なところだけ）----
interface MetInstant {
  air_temperature?: number;
  relative_humidity?: number;
  cloud_area_fraction?: number;
  cloud_area_fraction_low?: number;
  cloud_area_fraction_medium?: number;
  cloud_area_fraction_high?: number;
  fog_area_fraction?: number;
  wind_speed?: number;
  wind_from_direction?: number;
  wind_speed_of_gust?: number;
  ultraviolet_index_clear_sky?: number;
}
interface MetPeriod { summary?: { symbol_code?: string }; details?: { precipitation_amount?: number } }
export interface MetForecast {
  properties: {
    meta?: { updated_at?: string };
    timeseries: { time: string; data: { instant: { details: MetInstant }; next_1_hours?: MetPeriod; next_6_hours?: MetPeriod } }[];
  };
}

/** 今の時刻の天気（予報の値を、前後の時刻の間でなめらかにつないだもの）。無い値は undefined */
export interface MetReading {
  /** 値の時刻（ms） */
  time: number;
  /** 予報が作られた時刻（ms。わからなければ undefined） */
  modelUpdated?: number;
  cloudPct?: number;
  cloudLowPct?: number;
  cloudMidPct?: number;
  cloudHighPct?: number;
  fogPct?: number;
  tempC?: number;
  humidityPct?: number;
  windMS?: number;
  windFromDeg?: number;
  gustMS?: number;
  /** 1 時間の雨量（mm。1 時間ごとの値がなければ、6 時間の値を 6 で割ったもの） */
  precip1hMM?: number;
  /** 天気の記号（clearsky_day・rain など） */
  symbol?: string;
  uvClearSky?: number;
}

/** 値が範囲内なら返し、外なら捨てる */
const inRange = (v: number | undefined, lo: number, hi: number): number | undefined => (v !== undefined && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

/** 時刻 now の天気。前後の 2 つの時刻の値を直線でつなぐ（風向きは角度の近い方へ）。予報の範囲の外なら端の値。予報がなければ null */
export function metReadingAt(forecast: MetForecast | null, now: number): MetReading | null {
  const ts = forecast?.properties.timeseries ?? [];
  if (ts.length === 0) return null;
  const times = ts.map((t) => Date.parse(t.time));
  let i = times.findIndex((t) => t > now);
  if (i === -1) i = ts.length;
  const a = ts[Math.max(0, i - 1)]!, b = ts[Math.min(ts.length - 1, i)]!;
  const ta = times[Math.max(0, i - 1)]!, tb = times[Math.min(ts.length - 1, i)]!;
  const k = tb > ta ? Math.min(1, Math.max(0, (now - ta) / (tb - ta))) : 0;
  const da = a.data.instant.details, db = b.data.instant.details;
  const lerp = (key: keyof MetInstant): number | undefined => {
    const x = da[key], y = db[key];
    if (x === undefined) return y;
    if (y === undefined) return x;
    return x + (y - x) * k;
  };
  let windFromDeg: number | undefined;
  if (da.wind_from_direction !== undefined && db.wind_from_direction !== undefined) {
    const d = ((db.wind_from_direction - da.wind_from_direction + 540) % 360) - 180;
    windFromDeg = (da.wind_from_direction + d * k + 360) % 360;
  } else windFromDeg = da.wind_from_direction ?? db.wind_from_direction;
  const p1 = a.data.next_1_hours?.details?.precipitation_amount;
  const p6 = a.data.next_6_hours?.details?.precipitation_amount;
  const updated = Date.parse(forecast?.properties.meta?.updated_at ?? '');
  return {
    time: now,
    modelUpdated: Number.isFinite(updated) ? updated : undefined,
    cloudPct: inRange(lerp('cloud_area_fraction'), 0, 100),
    cloudLowPct: inRange(lerp('cloud_area_fraction_low'), 0, 100),
    cloudMidPct: inRange(lerp('cloud_area_fraction_medium'), 0, 100),
    cloudHighPct: inRange(lerp('cloud_area_fraction_high'), 0, 100),
    fogPct: inRange(lerp('fog_area_fraction'), 0, 100),
    tempC: inRange(lerp('air_temperature'), -60, 60),
    humidityPct: inRange(lerp('relative_humidity'), 0, 100),
    windMS: inRange(lerp('wind_speed'), 0, 80),
    windFromDeg: inRange(windFromDeg, 0, 360),
    gustMS: inRange(lerp('wind_speed_of_gust'), 0, 100),
    precip1hMM: inRange(p1 ?? (p6 !== undefined ? p6 / 6 : undefined), 0, 300),
    symbol: a.data.next_1_hours?.summary?.symbol_code ?? a.data.next_6_hours?.summary?.symbol_code,
    uvClearSky: inRange(lerp('ultraviolet_index_clear_sky'), 0, 20),
  };
}

// ---- 取り直しの間隔・値の古さ・映像に渡す形（メイン側・画面側の両方で使う）----

/** 失敗したときに取り直すまでの間隔（docs/system.md 4.4 節）。10 → 20 → 40 → 60 分と延ばす。
 *  429（回数が多すぎる）は、すぐに回数を減らす：1 時間から始めて倍にし、6 時間まで */
export function metRetryDelayMs(failures: number, status: number | null): number {
  const n = Math.max(1, Math.round(failures));
  if (status === 429) return Math.min(6 * 3600_000, 3600_000 * 2 ** (n - 1));
  return [10, 20, 40, 60][Math.min(n, 4) - 1]! * 60_000;
}

/** 予報を使ってよい古さ。日本の予報は 6 時間ごとに作り直されるので、取ってから 7 時間（1 回取り逃しても）は「最新」、
 *  24 時間までは「保存した値」として使う。それより古ければ使わず、作った天気にする */
export const MET_FRESH_MS = 7 * 3600_000;
export const MET_SAVED_MS = 24 * 3600_000;

/** 画面側に渡す、今の天気（MET Norway の予報から）。使えないときは null */
export interface LiveWeather {
  source: 'met';
  /** fresh = 最新（取ってから 7 時間以内）、saved = 保存した値（24 時間以内） */
  stage: 'fresh' | 'saved';
  /** 最後に取れた時刻（ms） */
  fetchedAt: number;
  reading: MetReading;
}

/** 保存した答えから、時刻 now の天気。答えがない・古すぎるときは null */
export function liveWeather(cache: MetCache, now: number): LiveWeather | null {
  if (!cache.forecast || !cache.fetchedAt) return null;
  const age = now - cache.fetchedAt;
  if (age < 0 || age > MET_SAVED_MS) return null;
  const reading = metReadingAt(cache.forecast, now);
  if (!reading) return null;
  return { source: 'met', stage: age <= MET_FRESH_MS ? 'fresh' : 'saved', fetchedAt: cache.fetchedAt, reading };
}

/** 保存したファイルの中身を確かめる。形が違えば空にする（壊れたファイルで止まらない） */
export function parseMetCache(raw: unknown): MetCache {
  const o = raw as Partial<MetCache> | null;
  if (!o || typeof o !== 'object') return EMPTY_CACHE;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const forecast = o.forecast && Array.isArray(o.forecast.properties?.timeseries) ? o.forecast : null;
  return { lastModified: typeof o.lastModified === 'string' ? o.lastModified : null, expires: num(o.expires), fetchedAt: num(o.fetchedAt), forecast };
}

/** 天気の記号（clearsky_day・lightrainshowers_night など）から、作った天気の型に近いもの */
export function kindOfSymbol(symbol: string | undefined): DayKind | undefined {
  if (!symbol) return undefined;
  const s = symbol.replace(/_(day|night|polartwilight)$/, '');
  if (/snow|sleet/.test(s)) return 'snow';
  if (/showers/.test(s)) return 'shower';
  if (/rain/.test(s)) return 'rain';
  if (s === 'cloudy' || s === 'fog') return 'cloudy';
  if (s === 'partlycloudy' || s === 'fair') return 'fair';
  if (s === 'clearsky') return 'sunny';
  return undefined;
}

/** MET Norway の値を、作った天気と同じ形に。無い値は base（作った天気）で埋める */
export function metAsWeather(r: MetReading, base: Weather): Weather {
  return {
    cloud: r.cloudPct ?? base.cloud,
    humidity: r.humidityPct ?? base.humidity,
    tempC: r.tempC ?? base.tempC,
    windMS: r.windMS ?? base.windMS,
    windFromDeg: r.windFromDeg ?? base.windFromDeg,
    rain1h: r.precip1hMM ?? base.rain1h,
    kind: kindOfSymbol(r.symbol) ?? base.kind,
  };
}
