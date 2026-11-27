// MET Norway の予報を、メイン側で取りに行く（描画側はネットに触れない。docs/system.md 4.1 節）。
// 呼び方・答えの読み方・守ること（User-Agent・Expires・If-Modified-Since・3 時間の間隔・時刻のずらし）は src/met-norway.ts と docs/met-norway.md
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  EMPTY_CACHE, type MetCache, handleMetResponse, metHeaders, metReadingAt, metRetryDelayMs, metUrl, nextFetchAt, parseMetCache,
} from '../src/met-norway.ts';

/** 1 回の問い合わせの時間切れ */
export const MET_TIMEOUT_MS = 10_000;

export interface MetFetcherOptions {
  userAgent: string;
  latitude: number;
  longitude: number;
  /** 保存した答え（weather-cache.json）の置き場所 */
  cacheFile: string;
  log: (type: string, data?: Record<string, unknown>) => void;
  /** 答えが新しくなった・前の値のままと確かめたとき（起動して保存した答えを読んだときも） */
  onUpdate: (cache: MetCache) => void;
  // テストで差し替える
  fetchImpl?: typeof fetch;
  now?: () => number;
  rand?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface MetFetcher {
  /** 今の保存した答え */
  cache(): MetCache;
  /** 次に取りに行く時刻（ms。止まっているときは null） */
  nextAt(): number | null;
  stop(): void;
  /** 次の問い合わせをすぐ行う（テスト用。待っている時刻を無視するので、展示では使わない） */
  tickNow(): Promise<void>;
}

function loadCache(file: string): MetCache {
  try {
    return parseMetCache(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return EMPTY_CACHE;
  }
}

function saveCache(file: string, cache: MetCache): void {
  mkdirSync(dirname(file), { recursive: true });
  // 書き込み途中で落ちても壊れたファイルが残らないよう、一時ファイルから置き換える
  writeFileSync(`${file}.tmp`, JSON.stringify(cache));
  renameSync(`${file}.tmp`, file);
}

/**
 * 取りに行き続ける。保存した答えがあれば、その Expires と「前に取ってから 3 時間」を守る（起動し直しても）。
 * - 取れた（200・203・304）：保存して onUpdate。次は nextFetchAt（Expires と 3 時間の遅い方＋0〜10 分ずらす）
 * - 取り直す（429・5xx・ネットが切れた・時間切れ・読めない答え）：保存した答えはそのまま。10 → 20 → 40 → 60 分後（429 は 1 時間から倍に）
 * - 止める（400・403・404・422）：設定を直して起動し直すまで取りに行かない
 */
export function startMetFetcher(o: MetFetcherOptions): MetFetcher {
  const now = o.now ?? Date.now;
  const rand = o.rand ?? Math.random;
  const fetchImpl = o.fetchImpl ?? fetch;
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  const url = metUrl(o.latitude, o.longitude);
  let cache = loadCache(o.cacheFile);
  let failures = 0;
  let timer: unknown = null;
  let next: number | null = null;
  let stopped = false;
  let lastState = '';
  // 失敗が続くときは、状態が変わったときだけログに書く（ログを埋めない）
  const logState = (state: string, type: string, data: Record<string, unknown>): void => {
    if (state === lastState && state !== 'ok') return;
    lastState = state;
    o.log(type, data);
  };

  const schedule = (at: number): void => {
    if (stopped) return;
    next = at;
    timer = setTimer(() => { void tick(); }, Math.max(0, at - now()));
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const t = now();
    let status: number;
    let headers: { get(name: string): string | null };
    let body = '';
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), MET_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, { headers: metHeaders(o.userAgent, cache), signal: ctrl.signal });
      status = res.status;
      headers = res.headers;
      if (status === 200 || status === 203) body = await res.text();
    } catch (e) {
      failures++;
      const wait = metRetryDelayMs(failures, null);
      logState('net', 'weather-retry', { source: 'met', message: e instanceof Error ? e.message : String(e), failures, retryInMin: wait / 60_000 });
      schedule(t + wait);
      return;
    } finally {
      clearTimeout(to);
    }
    const r = handleMetResponse(status, headers, body, cache, t);
    if (r.outcome === 'stop') {
      next = null;
      o.log('weather-stop', { source: 'met', status, message: r.message, hint: '設定（.env の MET_NORWAY_USER_AGENT・場所）を直して起動し直すまで取りに行かない' });
      return;
    }
    if (r.outcome === 'retry') {
      failures++;
      const wait = metRetryDelayMs(failures, status);
      logState(`http-${status}`, 'weather-retry', { source: 'met', status, message: r.message, failures, retryInMin: wait / 60_000 });
      schedule(t + wait);
      return;
    }
    failures = 0;
    cache = r.cache;
    try {
      saveCache(o.cacheFile, cache);
    } catch (e) {
      o.log('weather-cache-error', { message: e instanceof Error ? e.message : String(e) });
    }
    if (r.outcome === 'deprecated') o.log('weather-deprecated', { source: 'met', message: r.message });
    const reading = metReadingAt(cache.forecast, t);
    logState('ok', 'weather-updated', {
      source: 'met', outcome: r.outcome, expires: new Date(cache.expires).toISOString(),
      modelUpdated: reading?.modelUpdated ? new Date(reading.modelUpdated).toISOString() : null,
      cloudPct: reading?.cloudPct, tempC: reading?.tempC, windMS: reading?.windMS,
    });
    o.onUpdate(cache);
    schedule(nextFetchAt(cache, rand()));
  };

  if (cache.forecast) {
    o.log('weather-cache-loaded', { source: 'met', fetchedAt: new Date(cache.fetchedAt).toISOString() });
    o.onUpdate(cache);
  }
  schedule(Math.max(now(), nextFetchAt(cache, rand())));

  return {
    cache: () => cache,
    nextAt: () => next,
    stop: () => { stopped = true; next = null; if (timer !== null) clearTimer(timer); },
    tickNow: async () => { if (timer !== null) clearTimer(timer); await tick(); },
  };
}
