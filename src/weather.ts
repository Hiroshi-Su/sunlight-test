// 作った天気：観測データを使わず、日付・緯度経度・この土地の気候の決めごと（ClimateProfile）から、1 日ごとの天気を計算で作る。
// 同じ日付なら必ず同じ天気になる（日付から決まる乱数）。値の形は、気象データサービスから取る値（docs/system.md 4.3 節）とそろえてあるので、
// ネットが切れたときの代わりの値にも使える。
// 1 日の流れ：日付で「その日の天気の型」（快晴・夕立など）を選び、型ごとの雲の移り変わりと、日の出・日の入りから決まる気温の上下を重ねる。

/** 天気の型 */
export const DAY_KINDS = ['sunny', 'fair', 'afternoonClouds', 'cloudy', 'rain', 'shower', 'snow'] as const;
export type DayKind = typeof DAY_KINDS[number];

export const DAY_KIND_LABEL: Record<DayKind, string> = {
  sunny: '快晴', fair: '晴れ', afternoonClouds: '晴れのち曇り', cloudy: '曇り', rain: '雨', shower: '晴れ・夕方に夕立', snow: '雪',
};

/** 日ごとの型の選び方。random：季節の出やすさで選び、前の日と同じ型にはしない。weekday：季節ごとに曜日で決まった型 */
export const WEATHER_MODES = ['random', 'weekday'] as const;
export type WeatherMode = typeof WEATHER_MODES[number];

/**
 * この土地の気候の決めごと。観測データの写しではなく、こちらで決めた丸めた値（気温の幅・季節の出やすさなど）。
 * 緯度で決まる日の出・日の入りの時刻（気温が最も下がる時刻）は、ここではなく計算で出す
 */
export interface ClimateProfile {
  id: string;
  label: string;
  /** 1 年を通した日平均気温（℃）と、季節による上下の幅（片側、℃） */
  meanC: number;
  seasonalAmpC: number;
  /** 最も暑い日（1 月 1 日を 1 とした日数） */
  warmestDoy: number;
  /** 晴れた日の 1 日の気温の差（最高 − 最低、℃）。雲が多いほど小さくなる */
  diurnalRangeC: number;
  /** 地上の風の平均（m/s）、冬・夏に吹いてくる方位（度、北 0・東 90） */
  windMS: number;
  winterWindFromDeg: number;
  summerWindFromDeg: number;
  /** 型ごとの出やすさ（1〜12 月）。random のときに使う */
  weights: Record<DayKind, readonly number[]>;
  /** 季節ごとの日〜土曜日の型。weekday のときに使う。月（0〜11）→ 季節の名前 */
  seasonOfMonth: readonly string[];
  weekdays: Record<string, readonly DayKind[]>;
}

/** 日本の太平洋側（関東）の気候を、こちらで丸めて決めたもの。冬は乾いて晴れが多く、6 月は梅雨、夏は蒸し暑く夕立がある */
export const PACIFIC_JAPAN: ClimateProfile = {
  id: 'pacificJapan',
  label: '日本の太平洋側（関東）',
  meanC: 16,
  seasonalAmpC: 10.5,
  warmestDoy: 215,
  diurnalRangeC: 9,
  windMS: 3,
  winterWindFromDeg: 330,
  summerWindFromDeg: 170,
  weights: {
    sunny:           [5, 4, 3, 2, 2, 1, 1, 2, 1, 2, 3, 5],
    fair:            [3, 3, 3, 3, 3, 2, 2, 3, 3, 3, 3, 3],
    afternoonClouds: [1, 1, 2, 3, 3, 2, 3, 3, 2, 2, 1, 1],
    cloudy:          [1, 2, 2, 2, 2, 3, 2, 1, 2, 2, 2, 1],
    rain:            [1, 1, 2, 2, 2, 4, 3, 1, 3, 2, 1, 1],
    shower:          [0, 0, 0, 0, 0.5, 1, 2, 3, 1, 0, 0, 0],
    snow:            [0.4, 0.4, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0.1],
  },
  seasonOfMonth: ['winter', 'winter', 'spring', 'spring', 'spring', 'tsuyu', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter'],
  weekdays: {
    winter: ['sunny', 'fair', 'sunny', 'cloudy', 'sunny', 'afternoonClouds', 'fair'],
    spring: ['fair', 'sunny', 'afternoonClouds', 'rain', 'fair', 'sunny', 'cloudy'],
    tsuyu: ['cloudy', 'rain', 'fair', 'rain', 'cloudy', 'afternoonClouds', 'rain'],
    summer: ['sunny', 'afternoonClouds', 'shower', 'fair', 'sunny', 'shower', 'afternoonClouds'],
    autumn: ['fair', 'sunny', 'cloudy', 'rain', 'fair', 'sunny', 'afternoonClouds'],
  },
};

/** ある時刻の天気。形は気象データサービスから取る値（docs/system.md 4.3 節）と同じ */
export interface Weather {
  /** 雲量（%） */
  cloud: number;
  /** 湿度（%） */
  humidity: number;
  /** 気温（℃） */
  tempC: number;
  /** 地上の風速（m/s）・風が吹いてくる方位（度、北 0・東 90） */
  windMS: number;
  windFromDeg: number;
  /** 1 時間の雨量（mm。雪のときは水にした量） */
  rain1h: number;
  /** その日の型 */
  kind: DayKind;
}

/** 現地の日付・時刻と場所 */
export interface WeatherWhere {
  /** 現地の年・月（0〜11）・日・時刻（0〜1440 分） */
  y: number; mo: number; d: number; min: number;
  latitude: number;
  longitude: number;
  /** 現地時刻の UTC からのずれ（分）。経度と合わせて、太陽の南中の時刻を出す */
  utcOffsetMinutes: number;
}

// ---- 日付から決まる乱数 ----

const dayNumber = (y: number, mo: number, d: number): number => Math.floor(Date.UTC(y, mo, d) / 86400000);

/** 日と用途の番号から 0〜1 の数を決める（同じ日・同じ用途なら必ず同じ数） */
function rand(day: number, salt: number): number {
  let h = Math.imul(day ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(salt + 0x632be5ab, 0xc2b2ae35);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12; h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
const between = (day: number, salt: number, lo: number, hi: number): number => lo + (hi - lo) * rand(day, salt);

const dayOfYear = (day: number): number => {
  const dt = new Date(day * 86400000);
  return day - dayNumber(dt.getUTCFullYear(), 0, 1) + 1;
};

/** その日の日平均気温のもと（季節の上下だけ。日ごとのばらつきは入れない） */
const seasonalMean = (p: ClimateProfile, doy: number): number => p.meanC + p.seasonalAmpC * Math.cos(2 * Math.PI * (doy - p.warmestDoy) / 365.25);
/** 夏らしさ 0（冬）〜1（夏） */
const summerness = (p: ClimateProfile, doy: number): number => (1 + Math.cos(2 * Math.PI * (doy - p.warmestDoy) / 365.25)) / 2;

// ---- 日ごとの型を選ぶ ----

/** random で選ぶ。季節の出やすさで選び、前の日の型は除く。雪は季節の日平均気温が 6℃ 以下の時期だけ */
function pickRandom(p: ClimateProfile, day: number, prev: DayKind | null): DayKind {
  const mo = new Date(day * 86400000).getUTCMonth();
  const cold = seasonalMean(p, dayOfYear(day)) <= 6;
  const ws = DAY_KINDS.map((k) => (k === prev || (k === 'snow' && !cold) ? 0 : p.weights[k][mo] ?? 0));
  const total = ws.reduce((a, b) => a + b, 0);
  let r = rand(day, 1) * total;
  for (let i = 0; i < DAY_KINDS.length; i++) {
    r -= ws[i] ?? 0;
    if (r < 0) return DAY_KINDS[i] ?? 'fair';
  }
  return DAY_KINDS.find((_, i) => (ws[i] ?? 0) > 0) ?? 'fair';
}

/** weekday で選ぶ。季節ごとに曜日で決まった型。季節が変わる境目で前の日と同じになるときは、その季節の次の曜日の型にずらす */
function pickWeekday(p: ClimateProfile, day: number, prev: DayKind | null): DayKind {
  const dt = new Date(day * 86400000);
  const list = p.weekdays[p.seasonOfMonth[dt.getUTCMonth()] ?? ''] ?? ['fair'];
  for (let i = 0; i < list.length; i++) {
    const k = list[(dt.getUTCDay() + i) % list.length] ?? 'fair';
    if (k !== prev) return k;
  }
  return list[0] ?? 'fair';
}

// 「前の日と同じにしない」を確かに守るため、決まった日（2000-01-01）から 1 日ずつ順に選ぶ。選んだ型は覚えておく
const CHAIN_START = dayNumber(2000, 0, 1);
const chains = new Map<string, Map<number, DayKind>>();

function chainKind(p: ClimateProfile, mode: WeatherMode, day: number): DayKind {
  const pick = mode === 'weekday' ? pickWeekday : pickRandom;
  const key = `${p.id}:${mode}`;
  let chain = chains.get(key);
  if (!chain) chains.set(key, (chain = new Map()));
  const hit = chain.get(day);
  if (hit) return hit;
  if (day <= CHAIN_START) return pick(p, day, null);
  // 覚えている日のうち、いちばん近い前の日から続ける（なければ始まりの日から）
  let from = day - 1;
  while (from > CHAIN_START && !chain.has(from)) from--;
  let prev = chain.get(from) ?? pick(p, from, null);
  chain.set(from, prev);
  for (let x = from + 1; x <= day; x++) {
    prev = pick(p, x, prev);
    chain.set(x, prev);
  }
  return prev;
}

/** その日の型（現地の日付で） */
export function dayKind(y: number, mo: number, d: number, mode: WeatherMode = 'random', p: ClimateProfile = PACIFIC_JAPAN): DayKind {
  return chainKind(p, mode, dayNumber(y, mo, d));
}

// ---- 1 日の流れ ----

/** 型ごとの雲量（%）の移り変わり。太陽の時刻（南中 = 720 分）で 0・6・12・15・18・24 時の値。[下限, 上限] から日ごとに選ぶ */
const CLOUD_KEYS = [0, 360, 720, 900, 1080, 1440];
const CLOUD_PLAN: Record<DayKind, readonly (readonly [number, number])[]> = {
  sunny:           [[0, 10], [0, 10], [0, 15], [5, 20], [0, 15], [0, 10]],
  fair:            [[10, 30], [10, 30], [20, 45], [30, 50], [20, 40], [10, 30]],
  afternoonClouds: [[5, 25], [10, 30], [40, 60], [70, 90], [60, 85], [40, 70]],
  cloudy:          [[75, 95], [80, 100], [80, 100], [80, 100], [80, 100], [75, 95]],
  rain:            [[90, 100], [95, 100], [95, 100], [95, 100], [95, 100], [90, 100]],
  shower:          [[5, 20], [5, 25], [30, 50], [80, 100], [60, 90], [20, 40]],
  snow:            [[90, 100], [95, 100], [95, 100], [95, 100], [95, 100], [90, 100]],
};

/** 型ごとの、露点が気温より何℃低いか（小さいほど湿っている） */
const DEW_GAP: Record<DayKind, readonly [number, number]> = {
  sunny: [9, 13], fair: [6, 9], afternoonClouds: [4, 7], cloudy: [2.5, 4], rain: [0.5, 1.5], shower: [3, 5], snow: [0.5, 1.5],
};

/** 型ごとの風の強さの倍率 */
const WIND_FACTOR: Record<DayKind, number> = { sunny: 1, fair: 1, afternoonClouds: 1.1, cloudy: 0.9, rain: 1.5, shower: 1.1, snow: 1.3 };

const smooth = (t: number): number => t * t * (3 - 2 * t);

/** 雲量の移り変わりを、なめらかにつないで読む（m は太陽の時刻、分） */
function cloudAt(kind: DayKind, day: number, m: number): number {
  const vals = CLOUD_PLAN[kind].map(([lo, hi], i) => between(day, 10 + i, lo, hi));
  const t = Math.min(1440, Math.max(0, m));
  let i = 0;
  while (i < CLOUD_KEYS.length - 2 && t > (CLOUD_KEYS[i + 1] ?? 1440)) i++;
  const k0 = CLOUD_KEYS[i] ?? 0, k1 = CLOUD_KEYS[i + 1] ?? 1440;
  const v0 = vals[i] ?? 0, v1 = vals[i + 1] ?? v0;
  return v0 + (v1 - v0) * smooth((t - k0) / (k1 - k0));
}

/** 降る時間（太陽の時刻、分）と強さ（mm/時）。降らない型は null */
function rainPlan(kind: DayKind, day: number): { start: number; end: number; mmH: number } | null {
  if (kind === 'rain' || kind === 'snow') {
    const start = between(day, 30, 0, 900);
    return { start, end: start + between(day, 31, 360, 1080), mmH: between(day, 32, kind === 'snow' ? 0.5 : 1, kind === 'snow' ? 2 : 6) };
  }
  if (kind === 'shower') {
    const start = between(day, 33, 900, 1050);
    return { start, end: start + between(day, 34, 30, 90), mmH: between(day, 35, 10, 30) };
  }
  return null;
}

/** 日の出の時刻（太陽の時刻、分）。緯度と日付から（白夜・極夜は 0 時・12 時に寄せる） */
export function sunriseSolarMinutes(latitude: number, doy: number): number {
  const decl = 23.44 * Math.sin(2 * Math.PI * (284 + doy) / 365) * Math.PI / 180;
  const c = -Math.tan(latitude * Math.PI / 180) * Math.tan(decl);
  const h = Math.acos(Math.min(1, Math.max(-1, c))) * 180 / Math.PI;
  return 720 - h * 4;
}

/** 飽和水蒸気圧（hPa、Magnus の式） */
const satVapor = (c: number): number => 6.112 * Math.exp(17.62 * c / (243.12 + c));

/** その日の型・場所で、太陽の時刻 m（分）の値。m は前後の日にはみ出してよい（夜中のつなぎに使う） */
function dayWeather(p: ClimateProfile, kind: DayKind, day: number, m: number, latitude: number): Weather {
  const doy = dayOfYear(day);
  const sum = summerness(p, doy);
  // 気温：日平均（季節 + 日ごとのばらつき）と、雲が多いほど小さくなる 1 日の差。日の出で最も低く、14 時（太陽の時刻）に最も高い
  const cloudMean = CLOUD_PLAN[kind].reduce((a, [lo, hi]) => a + (lo + hi) / 2, 0) / CLOUD_PLAN[kind].length / 100;
  const wet = kind === 'rain' || kind === 'snow' ? -1.5 : 0;
  const base = seasonalMean(p, doy) + between(day, 2, -2.5, 2.5) + wet;
  // 雪の日は、雪になる寒さ（日平均 1.5℃ 以下）まで下げる
  const mean = kind === 'snow' ? Math.min(base, between(day, 7, -0.5, 1.5)) : base;
  const range = p.diurnalRangeC * (1 - 0.6 * cloudMean) * between(day, 3, 0.85, 1.15);
  const rise = sunriseSolarMinutes(latitude, doy);
  const peak = 840;
  const mm = ((m % 1440) + 1440) % 1440;
  let warm: number; // 0（最低）〜1（最高）
  if (mm >= rise && mm <= peak) warm = (1 - Math.cos(Math.PI * (mm - rise) / (peak - rise))) / 2;
  else warm = (1 + Math.cos(Math.PI * (((mm - peak + 1440) % 1440) / (rise + 1440 - peak)))) / 2;
  let tempC = mean - range / 2 + range * warm;
  // 雨・雪
  const plan = rainPlan(kind, day);
  const raining = plan !== null && m >= plan.start && m < plan.end;
  // 降り始めと降り終わりは 15 分かけて強める・弱める
  const edge = plan ? Math.min(1, (m - plan.start) / 15, (plan.end - m) / 15) : 0;
  const rain1h = raining ? plan.mmH * Math.max(0, edge) : 0;
  if (kind === 'shower' && raining) tempC -= 3 * Math.max(0, edge); // 夕立で気温が下がる
  // 雲：降っている間は空を覆う
  const cloud = raining ? Math.max(cloudAt(kind, day, m), 95) : cloudAt(kind, day, m);
  // 湿度：露点（その日の平均気温 − 型ごとの差。夏は湿りやすい）から計算する
  const gap = between(day, 4, ...DEW_GAP[kind]) * (1 - 0.3 * sum);
  const dew = mean - gap;
  let humidity = 100 * satVapor(dew) / satVapor(tempC);
  if (raining) humidity = Math.max(humidity, 90);
  humidity = Math.min(100, Math.max(15, humidity));
  // 風：冬と夏の向きを季節でまぜ、日ごとに ±30° ずらす。昼過ぎに強まる（海風・日中の対流）
  const toV = (deg: number, w: number): [number, number] => [Math.sin(deg * Math.PI / 180) * w, Math.cos(deg * Math.PI / 180) * w];
  // 冬と夏の向きの間は短い期間で切り替える（まぜる期間が長いと、どちらでもない向きの風が続く）
  const sw = smooth(Math.min(1, Math.max(0, (sum - 0.35) / 0.3)));
  const [wx, wy] = toV(p.winterWindFromDeg, 1 - sw);
  const [sx, sy] = toV(p.summerWindFromDeg, sw);
  const windFromDeg = ((Math.atan2(wx + sx, wy + sy) * 180 / Math.PI + between(day, 5, -30, 30)) % 360 + 360) % 360;
  const afternoon = 1 + 0.5 * Math.exp(-(((mm - 870) / 180) ** 2));
  const gust = kind === 'shower' && raining ? 2 : 1;
  const windMS = p.windMS * WIND_FACTOR[kind] * between(day, 6, 0.7, 1.3) * afternoon * gust;
  return { cloud, humidity, tempC, windMS, windFromDeg, rain1h, kind };
}

/** 夜中の切り替え：前の日の流れから、0〜3 時（現地時刻）の間に、その日の流れへなめらかに移る */
const BLEND_MIN = 180;

/** 現地の日付・時刻・場所での、作った天気 */
export function madeWeather(at: WeatherWhere, mode: WeatherMode = 'random', p: ClimateProfile = PACIFIC_JAPAN): Weather {
  const day = dayNumber(at.y, at.mo, at.d);
  // 太陽の時刻 = 現地時刻 + （経度 × 4 分 − UTC からのずれ）。均時差は入れない
  const solar = at.min + at.longitude * 4 - at.utcOffsetMinutes;
  const kind = dayKind(at.y, at.mo, at.d, mode, p);
  const today = dayWeather(p, kind, day, solar, at.latitude);
  if (at.min >= BLEND_MIN) return today;
  const prevDate = new Date((day - 1) * 86400000);
  const prevKind = dayKind(prevDate.getUTCFullYear(), prevDate.getUTCMonth(), prevDate.getUTCDate(), mode, p);
  const yest = dayWeather(p, prevKind, day - 1, solar + 1440, at.latitude);
  const f = smooth(at.min / BLEND_MIN);
  const mix = (a: number, b: number): number => a + (b - a) * f;
  // 風向きは向きのまま回す（359° と 1° の間で 1 周しないように）
  const dd = ((today.windFromDeg - yest.windFromDeg + 540) % 360) - 180;
  return {
    cloud: mix(yest.cloud, today.cloud),
    humidity: mix(yest.humidity, today.humidity),
    tempC: mix(yest.tempC, today.tempC),
    windMS: mix(yest.windMS, today.windMS),
    windFromDeg: ((yest.windFromDeg + dd * f) % 360 + 360) % 360,
    rain1h: mix(yest.rain1h, today.rain1h),
    kind,
  };
}
