import { BrowserWindow, Menu, app, dialog, ipcMain, net, powerSaveBlocker, protocol, screen } from 'electron';
import type { BrowserWindowConstructorOptions } from 'electron';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Bootstrap, type Heartbeat, IPC, type ReportData } from '../src/bridge.ts';
import {
  APP_MODES, type AppConfig, type AppMode, ConfigError, type SiteConfig, type VisualsConfig,
  applyEnvToSiteConfig, parseAppConfig, parseSiteConfig, parseVisualsConfig,
} from '../src/config.ts';
import { EXIT_CONFIG_ERROR } from './exit-codes.ts';
import { checkUserAgent, liveWeather } from '../src/met-norway.ts';
import { type MetFetcher, startMetFetcher } from './weather.ts';

// ビルド後は dist-electron/main.js から実行される
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
// .env（Git に上げない、PC ごとの値。.env.example を参照）を読む。なければ何もしない。すでに環境変数にある値は上書きしない
try { process.loadEnvFile(join(ROOT, '.env')); } catch { /* .env がない */ }
const CONFIG_DIR = process.env['SORACITY_CONFIG_DIR'] ?? join(ROOT, 'config');

// ---- 設定の読み込みと検証 ----
function loadConfigs(): { appConfig: AppConfig; siteConfig: SiteConfig; visualsConfig: VisualsConfig } {
  const read = (name: string): unknown => {
    const file = join(CONFIG_DIR, name);
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new ConfigError(file, [`読み込めません: ${(err as Error).message}`]);
    }
  };
  return {
    appConfig: parseAppConfig(read('app.json'), join(CONFIG_DIR, 'app.json')),
    siteConfig: applyEnvToSiteConfig(parseSiteConfig(read('site.json'), join(CONFIG_DIR, 'site.json')), process.env, join(ROOT, '.env')),
    visualsConfig: parseVisualsConfig(read('visuals.json'), join(CONFIG_DIR, 'visuals.json')),
  };
}

let configs: ReturnType<typeof loadConfigs>;
try {
  configs = loadConfigs();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  const fallbackDir = join(ROOT, 'logs');
  mkdirSync(fallbackDir, { recursive: true });
  appendFileSync(join(fallbackDir, 'config-error.log'), JSON.stringify({ t: new Date().toISOString(), type: 'config-error', message }) + '\n');
  console.error(message);
  dialog.showErrorBox('設定ファイルのエラー', message);
  process.exit(EXIT_CONFIG_ERROR); // 監視スクリプトはこのコードでは再起動しない
}
const { appConfig, siteConfig } = configs;
let visualsConfig = configs.visualsConfig;
const site = siteConfig.sites[siteConfig.activeSite]!;

const argMode = process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1];
const isMode = (m: string): m is AppMode => (APP_MODES as readonly string[]).includes(m);
if (argMode !== undefined && !isMode(argMode)) {
  console.error(`--mode は ${APP_MODES.join(' / ')} のいずれかです: ${argMode}`);
  process.exit(EXIT_CONFIG_ERROR);
}
let mode: AppMode = argMode ?? appConfig.mode;
// kiosk のウィンドウの大きさ（--kiosk-size=fit で config/app.json の kioskSize を上書き）
const argKioskSize = process.argv.find((a) => a.startsWith('--kiosk-size='))?.split('=')[1];
const kioskFit = (argKioskSize ?? appConfig.kioskSize) === 'fit';
// kiosk の絵の並べ方（--kiosk-layout=tri で config/app.json の kioskLayout を上書き）。tri はウィンドウを 3840×2160（16:9）にする
const argKioskLayout = process.argv.find((a) => a.startsWith('--kiosk-layout='))?.split('=')[1];
// tri・tri-wide・tri-cams・tri-center（tri の出し方。src/main.ts の TRI_MODES）
const kioskLayout = argKioskLayout ?? appConfig.kioskLayout;
const kioskTri = kioskLayout.startsWith('tri');

// ---- ログ（1 日 1 ファイルの JSON Lines。日付は現地時刻）----
const logDir = isAbsolute(appConfig.logDir) ? appConfig.logDir : join(ROOT, appConfig.logDir);
mkdirSync(logDir, { recursive: true });
const localNow = (): Date => new Date(Date.now() + site.utcOffsetMinutes * 60000);
function log(type: string, data: ReportData = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), type, ...data });
  appendFileSync(join(logDir, `${localNow().toISOString().slice(0, 10)}.log`), line + '\n');
  if (type !== 'stats') console.log(line);
}

process.on('uncaughtException', (err) => {
  log('main-error', { message: err.message, stack: err.stack });
  app.exit(1); // 監視スクリプトに再起動させる
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => { log('signal', { sig }); app.quit(); });
}

// ---- 長時間稼働向けのスイッチ（app ready 前に設定する必要がある）----
// 表示の倍率。macOS では、ここで足しても効かない（画面の倍率がもう決まっている）。
// そのため scripts/launch.ts・scripts/supervise.ts が、起動するときのスイッチとして付ける。ここでは、それ以外の起動のしかた
// （electron . を直接など）でも効く環境（Windows など）のために、付いていなければ足しておく。
// 実際に効いたかは、描画側の倍率で確かめてログに出す（checkScale）
const scaleFromLaunch = app.commandLine.getSwitchValue('force-device-scale-factor');
if (appConfig.forceDeviceScaleFactor != null && !scaleFromLaunch) {
  app.commandLine.appendSwitch('force-device-scale-factor', String(appConfig.forceDeviceScaleFactor));
}
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (!app.requestSingleInstanceLock()) app.quit();

// ---- ウィンドウ ----
let win: BrowserWindow | null = null;
const startedAt = Date.now();
let loadedAt = Date.now();
let lastBeat = Date.now();
let latest: Heartbeat | null = null;
let recoveries = 0;
let lastRecoverAt = 0;
let failuresSinceBeat = 0;
let crashRequested = false;
let unresponsiveTimer: NodeJS.Timeout | undefined;
let beatSeen = false;
// 読み込みの直後の猶予。room モードを Windows の WebGPU で初めて開くと、シェーダーの組み立てに約 40 秒かかって描画が止まる
// （2 回目からは保存されて一瞬）。その間に復帰処理を走らせると、組み立てがやり直しになって終わらない
const GRACE_MS = appConfig.startupGraceSec * 1000;
const pageUrl = (): string => `app://soracity/index.html?mode=${mode}${mode === 'kiosk' ? `&kiosk=${appConfig.kioskContent}${kioskFit ? '&kioskSize=fit' : ''}${kioskTri ? `&layout=${kioskLayout}` : ''}` : ''}`;

// kiosk のウィンドウの位置と大きさ。fit のときは、window の位置にあるディスプレイの横幅に合わせ、縦は展示と同じ 32:9 にして上下の真ん中に置く
function kioskBounds(): { x: number; y: number; width: number; height: number } {
  const w = appConfig.window;
  // tri（FHD 3 面を 4K の 4 分割に入れる）は 3840×2160
  if (!kioskFit) return kioskTri ? { x: w.x, y: w.y, width: 3840, height: 2160 } : { x: w.x, y: w.y, width: w.width, height: w.height };
  const b = screen.getDisplayNearestPoint({ x: w.x, y: w.y }).bounds;
  const height = Math.min(b.height, Math.round(b.width * (kioskTri ? 2160 : 1080) / 3840));
  return { x: b.x, y: b.y + Math.round((b.height - height) / 2), width: b.width, height };
}

function createWindow(): void {
  const common: BrowserWindowConstructorOptions = {
    backgroundColor: '#000000',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(ROOT, 'dist-electron', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  };
  const w = appConfig.window;
  const kb = kioskBounds();
  const created = mode === 'kiosk'
    ? new BrowserWindow({
      ...common,
      ...kb,
      // 枠がないので、ふだんはつかむ所がなく動かない。M キーで出す「移動」の帯（src/ui/kiosk.ts）をドラッグしたときだけ動く
      frame: false, resizable: false, movable: true, fullscreenable: false,
      enableLargerThanScreen: true, hasShadow: false,
    })
    : new BrowserWindow({ ...common, width: 1600, height: mode === 'visuals' || mode === 'room' || mode === 'site' ? 1100 : 1000 });
  win = created;

  created.once('ready-to-show', () => {
    if (mode === 'kiosk') {
      created.setBounds(kb);
      if (w.alwaysOnTop) created.setAlwaysOnTop(true, 'screen-saver');
    }
    created.show();
  });

  const wc = created.webContents;
  const isCurrent = (): boolean => win === created && !created.isDestroyed();
  wc.on('did-finish-load', () => {
    loadedAt = Date.now();
    lastBeat = Date.now() + GRACE_MS;
    beatSeen = false;
  });
  // 描画プロセスが終わった後に読み込み直す（終了処理中の reload は無視されることがある）
  wc.on('render-process-gone', (_e, details) => {
    if (!isCurrent()) return;
    log('render-process-gone', { ...details, requested: crashRequested });
    if (!crashRequested) recoveries++;
    crashRequested = false;
    setTimeout(() => {
      if (!isCurrent()) return;
      lastBeat = Date.now() + GRACE_MS;
      void created.loadURL(pageUrl());
    }, 1000);
  });
  wc.on('unresponsive', () => {
    if (!isCurrent()) return;
    const graceLeftSec = Math.max(0, Math.round((lastBeat - Date.now()) / 1000));
    log('unresponsive', { graceLeftSec });
    clearTimeout(unresponsiveTimer);
    // 猶予の間は待つ。猶予が終わっても止まったままなら、これまでどおり 10 秒後に復帰処理に入る
    unresponsiveTimer = setTimeout(() => recover('unresponsive', { hard: true }), 10000 + graceLeftSec * 1000);
  });
  wc.on('responsive', () => {
    clearTimeout(unresponsiveTimer);
    log('responsive');
  });

  const recentConsole = new Map<string, number>();
  wc.on('console-message', (e) => {
    const { level, message } = e;
    if (level !== 'warning' && level !== 'error') return;
    const now = Date.now();
    if (now - (recentConsole.get(message) ?? 0) < 60000) return;
    recentConsole.set(message, now);
    log('renderer-console', { level, message: message.slice(0, 500) });
  });

  // 新しいウィンドウは、パネルを別に出すもの（src/ui/kiosk.ts、Ctrl / ⌘ + Shift + P）だけを開く。
  // 展示のウィンドウはいちばん上（screen-saver）に置くので、パネルはそのさらに上に置く（操作用のモニターがないときも見えるように）
  wc.setWindowOpenHandler(({ frameName }) => (frameName === 'soracity-panel'
    ? { action: 'allow', overrideBrowserWindowOptions: { width: 440, height: 1000, autoHideMenuBar: true, backgroundColor: '#17171c', title: 'Soracity パネル' } }
    : { action: 'deny' }));
  wc.on('did-create-window', (child) => {
    if (mode === 'kiosk' && w.alwaysOnTop) child.setAlwaysOnTop(true, 'screen-saver', 1);
  });

  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || !input.shift) return;
    const key = input.key.toLowerCase();
    if (key === 'q') { e.preventDefault(); log('quit-by-key'); app.quit(); }
    if (key === 'i') { e.preventDefault(); wc.toggleDevTools(); }
    if (key === 'm') {
      e.preventDefault();
      mode = APP_MODES[(APP_MODES.indexOf(mode) + 1) % APP_MODES.length]!;
      log('mode-switch', { mode });
      recreateWindow();
    }
  });

  void created.loadURL(pageUrl());
}

function recreateWindow(): void {
  const old = win;
  createWindow();
  old?.destroy();
}

// 段階的に強める：1回目は描画プロセスを落として読み込み直し、復帰しなければウィンドウごと作り直す
function recover(reason: string, { hard = false }: { hard?: boolean } = {}): void {
  if (!win || win.isDestroyed()) return;
  if (Date.now() - lastRecoverAt < 10000) return;
  lastRecoverAt = Date.now();
  recoveries++;
  failuresSinceBeat++;
  lastBeat = Date.now() + GRACE_MS;
  if (failuresSinceBeat >= 2) {
    log('recover', { reason, action: 'recreate-window', recoveries });
    recreateWindow();
    return;
  }
  log('recover', { reason, action: hard ? 'crash-and-reload' : 'reload', recoveries });
  if (hard) {
    crashRequested = true;
    win.webContents.forcefullyCrashRenderer();
  } else {
    void win.loadURL(pageUrl());
  }
}

// ---- 描画側からの通知 ----
const fromCurrent = (sender: Electron.WebContents): boolean => !!win && !win.isDestroyed() && sender === win.webContents;

// room モードの設定（config/room.json）。なくても、壊れていても起動は止めない（描画側が既定の値で動く）
function readRoomSettings(): unknown {
  const file = join(CONFIG_DIR, 'room.json');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log('room-settings-error', { message: (err as Error).message });
    return null;
  }
}

ipcMain.on(IPC.bootstrap, (e) => {
  const boot: Bootstrap = { mode, site: siteConfig, visuals: visualsConfig, room: readRoomSettings(), weather: currentWeather() };
  e.returnValue = boot;
});
ipcMain.handle(IPC.saveRoom, (e, file: unknown) => {
  if (!fromCurrent(e.sender)) throw new Error('現在のウィンドウ以外からの保存要求');
  const text = JSON.stringify(file, null, 2);
  if (typeof file !== 'object' || file === null || Array.isArray(file) || text.length > 1_000_000) throw new Error('room の設定の形が違います');
  const out = join(CONFIG_DIR, 'room.json');
  writeFileSync(`${out}.tmp`, text + '\n');
  renameSync(`${out}.tmp`, out);
  log('room-saved');
});
ipcMain.handle(IPC.saveVisuals, (e, raw: unknown) => {
  if (!fromCurrent(e.sender)) throw new Error('現在のウィンドウ以外からの保存要求');
  const cfg = parseVisualsConfig(raw);
  const file = join(CONFIG_DIR, 'visuals.json');
  // 書き込み途中で落ちても壊れたファイルが残らないよう、一時ファイルから置き換える
  writeFileSync(`${file}.tmp`, JSON.stringify(cfg, null, 2) + '\n');
  renameSync(`${file}.tmp`, file);
  visualsConfig = cfg;
  log('visuals-saved', { activeScene: cfg.activeScene });
});
ipcMain.on(IPC.setMode, (e, next: unknown) => {
  if (!fromCurrent(e.sender) || typeof next !== 'string' || !isMode(next) || next === mode) return;
  mode = next;
  log('mode-switch', { mode, by: 'switch' });
  setImmediate(recreateWindow); // 送ってきたウィンドウの処理が終わってから作り直す
});
ipcMain.on(IPC.heartbeat, (e, data: Heartbeat) => {
  if (!fromCurrent(e.sender)) return;
  if (!beatSeen) {
    beatSeen = true;
    log('first-heartbeat', { afterLoadSec: Math.round((Date.now() - loadedAt) / 1000) }); // 初回の組み立てにかかった時間の目安
  }
  lastBeat = Date.now();
  failuresSinceBeat = 0;
  latest = data;
});
ipcMain.on(IPC.report, (e, { type, ...data }: { type: string } & ReportData) => {
  log(type, data);
  if (type === 'renderer-ready' && fromCurrent(e.sender)) checkScale(data['dpr']);
  if ((type === 'webgl-context-lost' || type === 'gpu-device-lost') && fromCurrent(e.sender)) recover(type);
});

// ---- 監視・定期処理 ----
function startTimers(): void {
  setInterval(() => {
    if (Date.now() - lastBeat > appConfig.heartbeatTimeoutSec * 1000) {
      recover('heartbeat-timeout', { hard: true });
    }
  }, 5000);

  const writeStats = (): void => {
    const mem: Record<string, number> = {};
    for (const m of app.getAppMetrics()) {
      mem[m.type] = (mem[m.type] ?? 0) + Math.round(m.memory.workingSetSize / 1024);
    }
    log('stats', {
      uptimeMin: Math.round((Date.now() - startedAt) / 60000),
      sinceLoadMin: Math.round((Date.now() - loadedAt) / 60000),
      recoveries,
      mode,
      renderer: latest,
      memMB: mem,
    });
  };
  setTimeout(writeStats, 60000);
  setInterval(writeStats, appConfig.statsIntervalSec * 1000);

  let lastDaily: string | null = null;
  setInterval(() => {
    if (!appConfig.dailyReloadAt || !win || win.isDestroyed()) return;
    const now = localNow().toISOString();
    const day = now.slice(0, 10);
    if (now.slice(11, 16) === appConfig.dailyReloadAt && lastDaily !== day) {
      lastDaily = day;
      lastBeat = Date.now() + GRACE_MS;
      log('daily-reload');
      win.webContents.reloadIgnoringCache();
    }
  }, 20000);
}

app.on('child-process-gone', (_e, details) => log('child-process-gone', { ...details }));
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => log('quit'));

void app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const file = normalize(join(DIST, decodeURIComponent(new URL(req.url).pathname)));
    const rel = relative(DIST, file);
    if (rel.startsWith('..') || isAbsolute(rel)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  Menu.setApplicationMenu(null);
  powerSaveBlocker.start('prevent-display-sleep');
  log('start', {
    mode,
    site: siteConfig.activeSite,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: `${process.platform} ${process.arch}`,
    window: appConfig.window,
  });
  logDisplays();
  screen.on('display-added', () => logDisplays('display-added'));
  screen.on('display-removed', () => logDisplays('display-removed'));
  screen.on('display-metrics-changed', () => logDisplays('display-metrics-changed'));
  createWindow();
  startTimers();
  startWeather();
});

// ---- 気象データ（MET Norway の予報。config/app.json の weatherSource が met のときだけ取りに行く）----
// 取れた予報は data/weather-cache.json に保存し、起動し直しても Expires と 3 時間の間隔を守る。
// 描画側へは、今の時刻の値（予報を前後の時刻の間でつないだもの）を 1 分ごとと、新しい予報を取れたときに送る
const WEATHER_CACHE = join(ROOT, 'data', 'weather-cache.json');
let metFetcher: MetFetcher | null = null;
function currentWeather(): ReturnType<typeof liveWeather> {
  return metFetcher ? liveWeather(metFetcher.cache(), Date.now()) : null;
}
function sendWeather(): void {
  if (win && !win.isDestroyed()) win.webContents.send(IPC.weather, currentWeather());
}
function startWeather(): void {
  if (appConfig.weatherSource !== 'met') return;
  const ua = process.env['MET_NORWAY_USER_AGENT'];
  const bad = checkUserAgent(ua);
  if (bad) {
    log('weather-disabled', { source: 'met', reason: bad });
    return;
  }
  metFetcher = startMetFetcher({
    userAgent: ua!.trim(),
    latitude: site.latitude,
    longitude: site.longitude,
    cacheFile: WEATHER_CACHE,
    log,
    onUpdate: () => sendWeather(),
  });
  setInterval(sendWeather, 60_000);
}

// ---- 表示の倍率 ----
// つながっている画面と、それぞれの倍率（1 = 1 画素 = 1 画素、Retina や Windows の 200% なら 2）。
// 倍率を強制しているとき（起動のスイッチ）は、どの画面も強制した倍率として報告される。
// プロジェクターの抜き差しや、OS の表示の設定を変えたときにも書く
function logDisplays(reason = 'start'): void {
  const primary = screen.getPrimaryDisplay().id;
  log('displays', {
    reason,
    forceDeviceScaleFactor: appConfig.forceDeviceScaleFactor,
    switch: app.commandLine.getSwitchValue('force-device-scale-factor') || null,
    displays: screen.getAllDisplays().map((d) => ({
      id: d.id, primary: d.id === primary, label: d.label, bounds: d.bounds, scaleFactor: d.scaleFactor,
    })),
  });
}

// 描画側が報告した実際の倍率（devicePixelRatio）を、設定と比べる。違えば警告（npm run logs の「異常・復帰」に出る）
function checkScale(dpr: unknown): void {
  if (typeof dpr !== 'number' || !win || win.isDestroyed()) return;
  const display = screen.getDisplayMatching(win.getBounds());
  const want = appConfig.forceDeviceScaleFactor;
  const info = { dpr, want, display: { id: display.id, label: display.label, scaleFactor: display.scaleFactor }, mode };
  if (want != null && Math.abs(dpr - want) > 1e-3) {
    log('scale-mismatch', {
      ...info,
      hint: 'config/app.json の forceDeviceScaleFactor が効いていない。npm run app 系か npm run app:forever で起動しているか、OS の表示の拡大率を確かめる',
    });
  } else {
    log('scale', info);
  }
}
