// room モードの UI：時刻操作・窓の位置と大きさの切り替えパネルと、太陽・lit の状態表示
import type { MoonPosition } from '../moon.ts';
import GUI from 'lil-gui';
import { mountKiosk } from './kiosk.ts';
import { wrapText } from './gui-text.ts';
import type { Clock } from '../clock.ts';
import { mountCalibMode } from './calib-mode.ts';
import { WINDOW_SIDES, WINDOW_SIDE_LABEL, type WindowSide } from '../config.ts';
import { PALETTE_KELVIN_ALTS, PALETTE_SKY_ALTS, type PaletteTable, defaultPalette, kelvinAt, setPalette } from '../palette.ts';
import { EXHIBIT_SIZE, type GuideOptions, LIGHT_KINDS, type LightKind, MAX_BLOBS, MAX_SHIM_COLORS, MAX_SHIM_PALETTE, MAX_SPOTS, MAX_PRISMS, type MoonSettings, type OrganicLook, PRISM_MOTIONS, PRISM_PATTERNS, type Openings, WINDOW_TOPS, type WindowTop, ROUND_OPENS, GLASS_FACES, GLASS_KINDS, GLASS_SURFACES, type GlassFace, TEX_SURFACES, type TexSurface, type SurfaceTexture, MAX_TEX_PARTS, CLOUD_METHODS, type CloudMethod, type GlassKind, type GlassSpec, type GlassSurface, LIGHTHOUSE_DEFAULTS, LIGHTHOUSE_MODES, STAR_DEFAULTS, starWeight, SKY_LOOKS, type SkyLook, POOL_FLOORS, SEA_HORIZONS, type SeaHorizon, POOL_SEAS, type PoolSea, PERF_DEFAULTS, type PerfSettings, LIGHT_GAIN_DEFAULT, type LighthouseMode, lighthouseWeight, MOON_MODES, MOON_PHASE_PREVIEWS, SEA_WAVES, type SeaWaves, SHIMMER_ANCHORS, SHIMMER_COLOR_MODES, CURTAIN_FUSES, CURTAIN_SOURCES, CURTAIN_SHAPES, DEBUG_VIEWS, type DebugView, type PrismMotion, type PrismPattern, type PrismSettings, SPOT_MODES, TRAIL_COLOR_MODES, type TrailSettings, type RoomGeometry, type RoomOutput, type RoomRenderSettings, type RoomResolution, type SpotLight, type SpotMode, type SpotSettings, type ViewCalibration, type WindowGeometry, type RoomView, defaultCalibration } from '../room/scene.ts';
import { SCENES, findScene } from '../scenes/index.ts';
import type { SceneDef } from '../scenes/types.ts';
import type { SolarState } from '../solar.ts';
import type { Backend } from '../stage.ts';
import { BACKEND_LABEL } from './perf.ts';
import { el, ignoreSliderWheel } from './dom.ts';
import { type WarpCorners, warpCss } from './warp.ts';
import { type RoomSettingsFile, mergeKnown, oneOf } from '../room/settings-file.ts';
import { shareRoomSettings } from '../room/live-share.ts';
import { ROOM_MODELS, roomMesh } from '../room/room-models.ts';
import { ROOM_TEXTURES } from '../room/texture-files.ts';
import { FISH_DEFAULTS } from '../room/fish.ts';
import { FISH_MODELS } from '../room/fish-files.ts';
import { defaultPlants } from '../room/plants.ts';
import { PLANT_MODELS } from '../room/plant-files.ts';
import { mountTimeControls } from './time-controls.ts';
import { Vector3 } from 'three';
import { DAY_KIND_LABEL, WEATHER_MODES, type Weather, type WeatherMode, madeWeather } from '../weather.ts';
import { type LiveWeather, metAsWeather } from '../met-norway.ts';
import { metStateText, mountWeatherHud, watchLiveWeather, weatherTableHtml } from './weather-values.ts';

/**
 * room モードを開いたときの既定値（URL で上書きできる）。時刻は現在時刻、窓の位置は天窓（src/main.ts）
 * - 水盤はオン、波の強さは 0.3。水盤で跳ね返った光（壁・天井の揺らぎ）はオフ（窓の外の水面の反射と見分けやすいように、別に出し消しする）
 * - 雲が日差しをさえぎる（雲の影）はオフ
 * - 天窓の大きさは天井いっぱい（天井の面が消える大きさ）。URL の ?winW= ?winH= を指定したときはその値
 */
export const ROOM_DEFAULTS = { pool: true, poolReflect: false, seaView: true, waveAmp: 0.3, cloudShadow: false } as const;

/**
 * スポットライト 1 台の既定（鑑賞者の頭上：手前の端から 0.6m、天井から 0.15m。真下から奥へ 35° 傾ける）。
 * 2 台目以降は左右に並べ、4 台目は少し奥に置く
 */
const SPOT_LIGHT_BASE: SpotLight = {
  strength: 1, beamDeg: 60, softness: 0.35, tiltDeg: 35, panDeg: 0,
  fromFrontM: 0.6, belowCeilingM: 0.15, xM: 0, colorMode: 'kelvin', kelvin: 9000, color: '#ffd9a8',
};
const SPOT_LIGHT_PLACES: Partial<SpotLight>[] = [{}, { xM: -2.5 }, { xM: 2.5 }, { fromFrontM: 2.0, tiltDeg: 20 }];
export const spotLightDefault = (i: number): SpotLight => ({ ...SPOT_LIGHT_BASE, ...SPOT_LIGHT_PLACES[i % SPOT_LIGHT_PLACES.length] });
export const SPOT_DEFAULTS: SpotSettings = {
  mode: 'auto', kind: 'ambient', ambient: { strength: 1, marginM: 0.5, kelvin: 4000, showPanel: false }, count: 3, onAltDeg: 5, fullAltDeg: -4, showLamp: false,
  lights: Array.from({ length: MAX_SPOTS }, (_, i) => spotLightDefault(i)),
};
/** 光の軌跡の既定（部屋の中央・目の高さのあたりに、半径 1.2m で 1,024 本）。既定では出さない（?trails=1 か、パネルで出す） */
export const TRAIL_DEFAULTS: TrailSettings = {
  on: false, count: 1024, points: 48, widthPx: 3, speed: 1.2, turbulence: 0.6, spread: 0.2,
  radiusM: 1.2, centerHeightM: 1.6, centerFromFrontM: 0, brightness: 1,
  colorMode: 'scene', color: '#66ccff', hueSpread: 1,
};
/** プリズムの既定（既定では出さない。?prism=1（吊るプリズム）・?prism=streaks / hung / panel / beams / none か、パネルで出す。
 * E・F・G は ?waves=1・?organic=1・?blobs=1 で重ね、?prism=waves / organic / blobs はそれだけ）。虹の広がりは、見えやすいように本物のガラスより大きくしている */
export const PRISM_DEFAULTS: PrismSettings = {
  on: false, pattern: 'hung', vividness: 0.7, speed: 0.15, motion: 'spin', swayDeg: 35, causticSpreadM: 0.04,
  streaks: { strength: 1, amount: 0.8, lengthM: 1.2, angleDeg: 20 },
  hung: { count: 10, facets: 3, strength: 2.5, sizeM: 0.2, deviationDeg: 30, dispersionDeg: 12, dropM: 0.6 },
  panel: { strength: 0.9, deviationDeg: 15, dispersionDeg: 8, ridgeAngleDeg: 0 },
  waves: {
    on: false, wobbleM: 0.12, waveLengthM: 1.2, speed: 0.15,
    fringe: 0.3, soft: 0.05, halo: 0.4, haloWidth: 0.6, haloHue: 0.62, saturation: 1.6,
  },
  organic: {
    on: false, wobbleM: 0.08, scaleM: 0.25, speed: 0.15, pastel: 0.12,
    fringe: 0.12, soft: 0.02, halo: 0.35, haloWidth: 0.3, haloHue: 0.83, saturation: 1.6,
  },
  blobs: {
    on: false, count: 5, strength: 8, sizeM: 0.4, grow: 0.12, deviationDeg: 12, wobble: 0.3, speed: 0.15, pastel: 0.5,
    fringe: 0.35, soft: 0.08, halo: 0.5, haloWidth: 0.6, haloHue: 1, saturation: 1.6,
  },
  shimmer: {
    on: false, amount: 1, anchor: 'surface', scaleM: 0.6, lineWidth: 0.05, warp: 1.2, speed: 0.3, base: 0.6, gain: 2, dispersion: 0.04, iridescence: 0.6,
    colorMode: 'spectrum', colorCount: 3, hueStart: 0, hueEnd: 1,
    // 選んだ色の既定は、参考の水底の写真の色（水色・ラベンダー・ピンク・淡い黄・白）
    palette: ['#7fe3ff', '#c9a8ff', '#ff9ad5', '#fff1a8', '#ffffff'], paletteCount: 4,
    lineColor: '#ffffff', baseColor: '#ffffff', saturation: 1,
  },
  beams: { count: 8, strength: 2.5, widthM: 0.3, blur: 0.06, deviationDeg: 10, dispersionDeg: 8, ridgeAngleDeg: 0 },
  curtain: { on: false, amount: 0.35, sizeM: 1.2, stretch: 3, soft: 0.35, shade: 0.05, speed: 0.05, air: 2.5, forward: 0.5, fuse: 'off', source: 'sun', aboveStrength: 0.12, aboveColor: '#fff6e8', aboveAngleDeg: 0, aboveThrough: true, aboveShape: 'shimmer', swayM: 0.35, swaySpeed: 0.5, topM: 0, crossOn: false, crossColor: 0.6, crossSparkle: 0.5 },
};
const PRISM_PATTERN_LABEL: Record<PrismPattern, string> = {
  streaks: 'A：日だまりの中に虹の筋（演出寄り）',
  hung: 'B：窓に吊るプリズム（本物寄り）',
  panel: 'C：窓をプリズムの板で覆う',
  beams: 'D：日差しの先に虹の筋（窓ガラスのプリズム）',
  none: '出さない（E〜H だけにするとき）',
};
const PRISM_MOTION_LABEL: Record<PrismMotion, string> = {
  spin: '一方向に回り続ける',
  sway: '左右にねじれては戻る',
  wind: '風の強さで揺れる',
  still: '止まったまま',
};
/** 月明かりの既定（南の空、高度 50° の月。太陽が 0° を切ると点き始め、−8° で最大） */
export const MOON_DEFAULTS: MoonSettings = {
  on: true, strength: 0.5, skyStrength: 0.7, color: '#a9bfff', azimuthDeg: 180, altitudeDeg: 50, onAltDeg: 0, fullAltDeg: -8,
  mode: 'realFull', seaRoadStrength: 1.5, seaRoadOffsetDeg: 0, seaRoadAltDeg: 6, diskScale: 1,
  skyCurve: { d30: 0.69, d60: 0.43, floor: 0.35 }, lightCurve: { d30: 0.77, d60: 0.6, d90: 0.51, d120: 0.47, floor: 0.35 }, phasePreview: 'real',
};
const SPOT_MODE_LABEL: Record<SpotMode, string> = { auto: '自動（太陽が沈むと点く）', on: '常に点ける', off: '消す' };
const LIGHT_KIND_LABEL: Record<LightKind, string> = { spot: 'スポットライト（頭上から丸く照らす）', ambient: '全体照明（天井全体がやわらかく光る）' };

/** URL の ?lighthouse：1・night は夜に点ける、always はいつも、0・off は消す。ほかは指定なし */
function lighthouseParam(v: string | null): LighthouseMode | null {
  if (v === null) return null;
  if (v === '1' || v === 'night') return 'night';
  if (v === 'always') return 'always';
  if (v === '0' || v === 'off') return 'off';
  return null;
}

/** パネルの操作を、部屋の表示へ伝える */
export interface RoomUiHooks {
  /** 窓の位置を切り替えたとき。room モードの表示と光の計算だけに効き、設定ファイルは変えない */
  onWindowSide(side: WindowSide): void;
  /** 部屋の寸法を変えたとき（部屋を作り直す） */
  onRoomSize(): void;
  /** 今の設定で重さを測る */
  benchmark(): Promise<number | null>;
  /** 計算の解像度・出す大きさを変えたとき */
  onResolution(res: RoomResolution): void;
  /** パース合わせの視点を変えたとき */
  onCalibration(c: ViewCalibration): void;
  /** 合わせるための線の出し方を変えたとき */
  onGuides(g: GuideOptions): void;
  /** 部屋の設定を保存する（config/room.json） */
  save(file: RoomSettingsFile): Promise<void>;
  /** 窓越しに見える空の雲の描き方を変えたとき（シェーダーを作り直すので、部屋を作り直す） */
  onCloudMethod?(): void;
  /** kiosk（展示）で room の絵を出す。絵だけを画面いっぱいに出し、P・F・W でパネル・FPS・気象データを重ねる（src/ui/kiosk.ts） */
  kiosk?: boolean;
  /** kiosk でディスプレイの横幅に合わせて出すとき。計算は展示の 3840×1080 を基準にし（縮めて見る）、ウィンドウに縮めて出す */
  kioskFit?: boolean;
  /** 今のマウスで動かした視点（保存に入れる。部屋がまだないときは undefined） */
  currentView?(): RoomView | undefined;
  /** 「会場の値を入れる」で入れる値（非公開の会場のデータがあるときだけ。src/main.ts） */
  venuePreset?: VenuePreset | null;
  /** 選べる場所（緯度経度）。.env の緯度経度（設置場所）と config/site.json の場所 */
  locations?: RoomLocation[];
  /** 場所を変えたとき */
  onLocation?(loc: RoomLocation): void;
  /** 水盤の魚を今すぐはねさせる */
  onFishJump?(): void;
  /** 水盤の魚の、次にはねるまでの秒数（魚がいなければ null） */
  fishToJump?(): number | null;
  /** 水盤の魚の真ん中の位置（m。y は水面から。魚がいなければ null） */
  fishPos?(): [number, number, number] | null;
}

/** room モードで選べる場所（太陽と月の計算に使う緯度経度） */
export interface RoomLocation {
  id: string;
  label: string;
  latitude: number;
  longitude: number;
}

/** 現地（会場）に合わせた部屋の寸法と視点。パース調整の出発点にする */
export interface VenuePreset {
  label: string;
  room: { widthM: number; heightM: number };
  calibration: ViewCalibration;
  windowSide?: WindowSide;
}

/**
 * @param configRoom config/site.json の部屋の寸法（初期値。パネルで変えられる）
 * @param configWindow config/site.json の窓の大きさ（初期値）
 * @param configSide config/site.json の窓の位置（初期値）
 * @param saved 保存した room の設定（config/room.json の中身。なければ null）。コードの既定に重ね、URL の指定がさらに優先する
 */
/** ?perf= の値（カンマ区切り：default / sub1 / sunN / smoothN / half / cloudHalf / cloud75 / cloud50 / cloud33 / cloudFew / groupSkip）を、軽くする方法の切り替えに当てる。default は保存した切り替えを捨てて既定に戻す（比べる用） */
function perfFromUrl(v: string | null, base: PerfSettings): PerfSettings {
  let out = { ...base };
  for (const t of (v ?? '').split(',')) {
    if (t === 'default') out = { ...PERF_DEFAULTS };
    else if (t === 'sub1') out.subsample4 = false;
    else if (t === 'half') out.traceHalf = true;
    else if (t === 'cloudHalf') out.cloudHalf = true;
    else if (/^cloud(75|50|33)$/.test(t)) { out.cloudHalf = true; out.cloudRes = t === 'cloud75' ? 0.75 : t === 'cloud50' ? 0.5 : 1 / 3; }
    else if (t === 'cloudFew') out.cloudFewSteps = true;
    else if (t === 'groupSkip') out.cloudGroupSkip = true;
    else if (/^sun\d+$/.test(t)) out.sunPoints = Math.min(12, Math.max(1, Number(t.slice(3))));
    else if (/^smooth[123]$/.test(t)) out.smoothRadius = Number(t.slice(6));
  }
  return out;
}

export function mountRoomUi(
  clock: Clock,
  configRoom: RoomGeometry,
  configWindow: WindowGeometry,
  configSide: WindowSide,
  saved: unknown,
  hooks: RoomUiHooks,
) {
  const { onWindowSide, benchmark, onResolution } = hooks;
  const q = new URLSearchParams(location.search);
  // コードの既定 → 保存した値。URL の指定は、下でそれぞれの値を決めるときに優先する
  const base = mergeKnown(codeDefaults(configRoom, configWindow), saved);
  // 部屋の寸法。設定ファイル（config/site.json）は変えない。パネルで変えたものは「部屋の設定を保存」で config/room.json に残せる
  const room: RoomGeometry = { ...base.room };
  // 部屋の形：四角い部屋（box）か、読み込んだ STEP（src/private/rooms/ のファイル名。?model= でも選べる）。STEP のときは、部屋の寸法をその形の大きさにする
  const shape = { id: roomMesh(q.get('model') ?? base.render.roomModel) ? (q.get('model') ?? base.render.roomModel) : 'box' };
  const fitShape = (): void => { const m = roomMesh(shape.id); if (m) Object.assign(room, m.size); };
  fitShape();
  const gui = new GUI({ container: el('room-panel', HTMLElement), width: 380, title: 'room' });
  const kioskHud = hooks.kiosk ? mountKiosk(el('room-panel', HTMLElement)) : null;
  // W キーで重ねる天気の値（展示モードは kioskHud の枠、room モードはここで作る枠）
  const wxHud = kioskHud?.weather ?? mountWeatherHud();
  ignoreSliderWheel(gui.domElement);

  // 今のマウスで動かした視点（保存する形：位置と見ている点の [x, y, z]）
  const viewNow = (): { camera: number[]; target: number[] } | undefined => {
    const v = hooks.currentView?.();
    return v ? { camera: v.camera.toArray(), target: v.target.toArray() } : undefined;
  };
  // 保存（パネルのいちばん上）。現地で合わせた値と、マウスで動かした視点を config/room.json に書き、次に開いたときにその設定・視点から始める
  const saveState = { text: saved ? '保存した設定（config/room.json）を読み込んだ' : '保存した設定はない（既定の値）' };
  const doSave = async (): Promise<string> => {
    saveState.text = '保存中…';
    try {
      await hooks.save(collect());
      saveState.text = `保存した（${new Date().toLocaleTimeString()}）`;
    } catch (err) {
      saveState.text = `保存できなかった：${err instanceof Error ? err.message : String(err)}`;
    }
    return saveState.text;
  };
  gui.add({ run: doSave }, 'run').name('今の設定を既定にする（視点も保存。config/room.json）');
  wrapText(gui.add(saveState, 'text').name('保存').disable().listen());


  // 窓：左の壁・右の壁（どちらも壁いっぱい）はそれぞれあり・なし、天井はなし・天井いっぱい・天窓（天井の一部）のどれか。いくつでも組み合わせられる。
  // 計算の上では、1 つ目の窓（左 > 右）と天井の窓で表し、残りの壁の窓は面ぜんたいを開ける（core.ts の uOpenMask）。
  // 奥の壁（正面）は、外す（ガラスも壁もない開口）かどうかだけ選べる（壁いっぱい）。
  // URL：?open=left,right,back,skylight（left・right・back と、full か skylight を並べる）。前の ?window=left / right / ceiling / skylight / ceiling-left も使える
  const openings: Openings = openingsOf(saved, base);
  const urlChoice = WINDOW_CHOICES.find((w) => w === q.get('window'));
  if (urlChoice) Object.assign(openings, openingsFromChoice(urlChoice, openings));
  if (q.has('open')) {
    const list = (q.get('open') ?? '').split(',');
    Object.assign(openings, { left: list.includes('left'), right: list.includes('right'), back: list.includes('back'), top: list.includes('skylight') ? 'skylight' : list.includes('full') ? 'full' : 'none' });
  }
  // ?rounds=either / both / all / keep：R の部分（式で描く角の丸み）を窓にするか
  if (q.has('rounds')) {
    openings.rounds = oneOf(q.get('rounds') ?? '', ROUND_OPENS, openings.rounds);
  }
  const state = { side: openingsLayout(openings, room, configWindow.sillHeightM).side };
  // 場所（太陽と月の計算に使う緯度経度）。?location=venue / verification などで最初の場所を指定できる
  const locs = hooks.locations ?? [];
  const pickLoc = (id: string): RoomLocation | undefined => locs.find((l) => l.id === id);
  const locState = { id: (pickLoc(q.get('location') ?? '') ?? pickLoc(base.render.location) ?? locs[0])?.id ?? '' };
  if (locs.length > 1) {
    gui.add(locState, 'id', Object.fromEntries(locs.map((l) => [`${l.label}（北緯 ${l.latitude.toFixed(4)}°・東経 ${l.longitude.toFixed(4)}°）`, l.id])))
      .name('場所（太陽と月の緯度経度）').onChange((id: string) => { settings.location = id; const l = pickLoc(id); if (l) hooks.onLocation?.(l); });
  }
  const fr = gui.addFolder('部屋');
  // 部屋の形（読み込める STEP があるときだけ出す）。変えたら部屋を作り直す
  const shapeInfo = { text: '' };
  let applyPit = (): void => {};
  // R の部分の壁の項目は、式で描く角の丸みがある部屋のときだけ出す（項目は下の「天井の窓」の後で作る）
  const roundsCtl: { c?: { show(v: boolean): unknown } } = {};
  // 窓枠の項目は、窓の帯のある部屋のときだけ出す（項目は下の「天井の窓」の後で作る）
  const bandCtl: { c?: { show(v: boolean): unknown } } = {};
  // 奥の壁を外す項目は、窓の帯のない部屋・曲面でない部屋のときだけ出す
  const backCtl: { c?: { show(v: boolean): unknown } } = {};
  // 部品ごとの画像の項目は、選んでいる部屋の形のものだけ出す（項目は下の「面の画像」で作る）
  const partFoldersShow: { fn?: () => void } = {};
  const showShape = (): void => {
    const m = roomMesh(shape.id);
    roundsCtl.c?.show(!!m && m.fillets.length > 0 && !m.band);
    bandCtl.c?.show(!!m?.band);
    backCtl.c?.show(!m?.band && !m?.shell);
    partFoldersShow.fn?.();
    shapeInfo.text = !m ? '四角い部屋（寸法は下の値）' : m.shell ? `曲面の部屋（式で描く：平面の形・天井の曲面・天井の穴 ${m.shell.holes.length} つ・奥の窓・横の柱 ${m.shell.columns.length} 本）・幅 ${m.size.widthM.toFixed(3)} × 奥行き ${m.size.depthM.toFixed(3)} × 高さ ${m.size.heightM.toFixed(3)} m${m.pitDepthM ? `。床は水盤（深さ ${m.pitDepthM.toFixed(3)} m）` : ''}${m.warnings.length ? `。${m.warnings.join('。')}` : ''}` : `面 ${m.prims.length} 枚${m.fillets.length || m.frame ? `（ほかに式で描く丸み：${[m.fillets.length ? `角 ${m.fillets.length} か所` : '', m.frame ? '窓枠' : ''].filter(Boolean).join('・')}）` : ''}・幅 ${m.size.widthM.toFixed(3)} × 奥行き ${m.size.depthM.toFixed(3)} × 高さ ${m.size.heightM.toFixed(3)} m${m.pitDepthM ? `。床の穴（深さ ${m.pitDepthM.toFixed(3)} m）は水盤として描く` : ''}${m.warnings.length ? `。${m.warnings.join('。')}` : ''}`;
    for (const c of dimControls) c.show(!m).updateDisplay();
  };
  const dimControls: { show(v: boolean): { updateDisplay(): void } }[] = [];
  if (ROOM_MODELS.length > 0) {
    const options: Record<string, string> = { '四角い部屋（箱）': 'box' };
    for (const m of ROOM_MODELS) options[m.mesh ? m.id : `${m.id}（読めません：${m.error}）`] = m.id;
    fr.add(shape, 'id', options).name('部屋の形').onChange(() => {
      if (!roomMesh(shape.id)) shape.id = 'box';
      settings.roomModel = shape.id;
      // 床に穴（くぼみ）のある形を選んだら、水盤をオンにする（深さは applyPit でくぼみの深さにする）
      if (roomMesh(shape.id)?.pitDepthM) settings.pool = true;
      applyPit();
      for (const c of gui.controllersRecursive()) c.updateDisplay();
      fitShape();
      showShape();
      roomChanged();
    });
    wrapText(fr.add(shapeInfo, 'text').name('形').disable().listen());
    // STEP を読んだままの面（くぼみ・壁の厚みの外側も）を、光の計算なしで見る別のページ（room-structure.html）
    fr.add({ open: () => window.open(`./room-structure.html?model=${encodeURIComponent(shape.id === 'box' ? '' : shape.id)}`, '_blank') }, 'open').name('部屋の形だけを別のタブで見る');
  }

  // 画面の設定。照り返しを 0 にすると、窓から直接届く光だけになる（照り返しの効果を見比べられる）
  // 水は ?sea=1（海）・?ripples=1（水面の反射の揺らぎ）・?pool=1（水盤）で最初からオンにできる
  // 窓の大きさは ?winW=（幅）・?winH=（高さ）・?sill=（床から窓の下端まで）で最初の値を指定できる（m）
  // 雲は ?clouds=1、スクリーンの映像は ?screen=1（光の雲）か ?screen=映像の ID で最初からオンにできる
  const on = (k: string, fallback = false): boolean => (q.has(k) ? q.get(k) === '1' : fallback);
  const num = (k: string, fallback: number): number => {
    const v = Number(q.get(k));
    return q.has(k) && Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  const r0 = base.render;
  // 窓の大きさは窓の組み合わせから決まる（壁は壁いっぱい、天井は天井いっぱいか天窓の大きさ）
  const winBase = openingsLayout(openings, room, configWindow.sillHeightM).window;
  const settings: RoomRenderSettings = {
    ...r0,
    // ?seaWaves=sines で前の正弦波の海
    seaWaves: oneOf(q.get('seaWaves') ?? r0.seaWaves, SEA_WAVES, 'fft'),
    seaCompare: on('seaCompare', r0.seaCompare),
    seaView: on('sea', r0.seaView), seaRipples: on('ripples', r0.seaRipples), pool: on('pool', r0.pool), poolReflect: on('poolReflect', r0.poolReflect),
    waveAmp: num('wave', r0.waveAmp),
    // ?seaHaze=10000 で、海がかすむ距離（m）を変えて開く
    seaHazeM: num('seaHaze', r0.seaHazeM),
    // ?seaHorizon=real で、地球の丸みと遠くの波の傾きを入れた水平線にして開く
    seaHorizon: oneOf(q.get('seaHorizon') ?? r0.seaHorizon, SEA_HORIZONS, 'flat'),
    // ?poolSea=glass / open で、床の水盤をガラスの壁の所で窓の外の海とつないで開く（?poolSeaReach=3 で海の波が入る距離）
    poolSea: oneOf(q.get('poolSea') ?? r0.poolSea, POOL_SEAS, 'off'),
    poolSeaReachM: num('poolSeaReach', r0.poolSeaReachM),
    // ?spp=1 で、1 フレームに 1 画素あたり追う光線の本数を変えて開く（パネルの「軽くする方法を試す」でも変えられる）
    // ?perf=sub1,sun4,smooth2,half で、軽くする方法を最初から切り替えて開く（1 点・太陽の点 4・ならし 5×5・1 フレームおき）
    perf: ((p) => ({ ...p, spp: q.has('spp') ? Math.min(8, Math.max(1, Math.round(num('spp', p.spp)))) : p.spp }))(perfFromUrl(q.get('perf'), r0.perf)),
    // ?bounces=0 で、照り返しの回数を変えて開く（0〜6。0 は窓から入る空の光だけ）
    bounces: q.has('bounces') ? Math.min(6, Math.max(0, Math.round(num('bounces', r0.bounces)))) : r0.bounces,
    window: { ...winBase },
    openings,
    location: locState.id,
    roomModel: shape.id,
    clouds: on('clouds', r0.clouds), cloudShadow: on('cloudShadow', r0.cloudShadow),
    // ?cloudMethod=volume などで、窓越しに見える空の雲の描き方を選んで開く（flat・lit・puffs・volume・volumeMS）
    cloudMethod: oneOf(q.get('cloudMethod') ?? r0.cloudMethod ?? 'flat', CLOUD_METHODS, 'flat'),
    // ?cloudPatchy=0.8・?cloudClump=0.8 などで、雲のまだらさ・かたまりを選んで開く（0〜1）
    ...(q.has('cloudPatchy') ? { cloudPatchy: Math.min(1, Math.max(0, Number(q.get('cloudPatchy')) || 0)) } : {}),
    ...(q.has('cloudClump') ? { cloudClump: Math.min(1, Math.max(0, Number(q.get('cloudClump')) || 0)) } : {}),
    // ?cirrusWidth=0.1 などで、高い所の筋雲の筋の太さを選んで開く（0 = 細い・1 = 太い）
    ...(q.has('cirrusWidth') ? { cloudCirrusWidth: Math.min(1, Math.max(0, Number(q.get('cirrusWidth')) || 0)) } : {}),
    // ?glintCloud=0 で、海・水盤に映るきらめきを雲で弱めない。?glintCloud=0.5 で弱まり方を半分に
    // ?debug=reflect（ガラスに映る視線の行き先）・?debug=through（窓・ガラスを通る視線の行き先）で、構造を見る塗り分けで開く
    debugView: oneOf(q.get('debug') ?? 'off', DEBUG_VIEWS, 'off'),
    // ?debugSky=1 で、太陽と月の通り道・高度と方位の目盛りを重ねて開く
    debugSky: q.get('debugSky') === '1',
    glintCloud: q.has('glintCloud') ? q.get('glintCloud') !== '0' : r0.glintCloud,
    glintCloudK: q.has('glintCloud') && Number(q.get('glintCloud')) > 0 && Number(q.get('glintCloud')) < 1 ? Number(q.get('glintCloud')) : r0.glintCloudK,
    screen: q.has('screen') ? q.get('screen') !== '0' : r0.screen,
    // ?moon=0 で月明かりを消して開く
    // ?moonPhase=180（位相角）/ none（月が出ていない）/ full・new / real で満ち欠けを試す。?moonMode がなければ、試せる置き方（realSky）にする
    moon: {
      ...r0.moon,
      on: on('moon', r0.moon.on),
      mode: oneOf(q.get('moonMode') ?? (moonPhaseParam(q) ? 'realSky' : r0.moon.mode), MOON_MODES, 'realFull'),
      phasePreview: moonPhaseParam(q) ?? oneOf(r0.moon.phasePreview, MOON_PHASE_PREVIEWS, 'real'),
    },
    // ?skyLook=picked で、見える空を選んだ色のまま出して開く（real で部屋と同じ露出で写す）
    skyLook: oneOf(q.get('skyLook') ?? r0.skyLook, SKY_LOOKS, 'real'),
    // ?poolFloor=flat で、窓の帯のある部屋（room-20261130 など）の床を、R の部屋などと同じ床いっぱいの浅い水盤にして開く（step で STEP のまま）
    poolFloor: oneOf(q.get('poolFloor') ?? r0.poolFloor ?? 'step', POOL_FLOORS, 'step'),
    // ?skyGradient=0 で、空を 1 色にして開く（上と地平線の近くの色の差をなくす）
    skyGradient: q.has('skyGradient') ? q.get('skyGradient') !== '0' : r0.skyGradient ?? true,
    // ?lighthouse=1（または night）で夜に灯台の光を点けて開く。always でいつも、0 で消す
    lighthouse: { ...r0.lighthouse, mode: lighthouseParam(q.get('lighthouse')) ?? oneOf(r0.lighthouse.mode, LIGHTHOUSE_MODES, 'off') },
    // ?stars=1 で夜空に星を描いて開く（0 で描かない）
    // ?constellations=0 で計算で作った星だけ（星座の線・天の川なし）
    stars: { ...r0.stars, on: on('stars', r0.stars.on), catalog: on('constellations', r0.stars.catalog) },
    // ?fish=1 で水盤に魚を泳がせて開く（?fishJump=20 ではねる間隔（秒）を変える）
    fish: { ...r0.fish, on: on('fish', r0.fish.on), jumpEveryS: num('fishJump', r0.fish.jumpEveryS) },
    // ?plant=1 で 1 つ目の植物を置いて開く
    plants: r0.plants.map((p, i) => ({ ...p, on: i === 0 ? on('plant', p.on) : p.on })),
    // ?glass=right,back のように、ガラスの壁にする面を並べる（?glass=0 ですべて壁）
    // ガラスの仕様は面ごと。面ごとに保存する前のファイル（render.glassSpec が 1 つ）なら、その値を全部の面に使う。
    // URL：?glassSurface=swell（全部の面）・?glassSurface.right=swell（右の壁だけ）、?glassPrism=1・?glassPrism.back=1 も同じ
    glassSpecs: Object.fromEntries(GLASS_FACES.map((f) => {
      const src = glassSpecsOf(saved, base)[f];
      return [f, {
        ...src,
        kind: oneOf(q.get(`glassKind.${f}`) ?? src.kind, GLASS_KINDS, 'lowIron'),
        surface: oneOf(q.get(`glassSurface.${f}`) ?? q.get('glassSurface') ?? src.surface, GLASS_SURFACES, 'flat'),
        prism: q.has(`glassPrism.${f}`) ? q.get(`glassPrism.${f}`) === '1' : on('glassPrism', src.prism),
      }];
    })) as Record<GlassFace, GlassSpec>,
    // 面に貼る画像：保存した画像がこの PC の src/private/textures/ にないときは「なし」
    textures: Object.fromEntries(TEX_SURFACES.map((g) => {
      const t = r0.textures[g];
      return [g, { ...t, image: ROOM_TEXTURES.some((x) => x.id === t.image) ? t.image : 'none' }];
    })) as Record<TexSurface, SurfaceTexture>,
    // STEP の部品ごとの画像（部屋の形 → 部品の名前 → 画像）。この PC にない画像は「なし」（向きの画像のまま）
    // 既定が空なので、保存した値は mergeKnown を通さずに読む（通すと、既定にない部屋の形・部品の名前が全部捨てられる）
    partTextures: Object.fromEntries(Object.entries(savedPartTextures(saved)).map(([model, parts]) => [model, Object.fromEntries(Object.entries(parts).map(([name, t]) =>
      [name, { ...t, sizeM: t.sizeM ?? 1, gain: t.gain ?? 1, image: ROOM_TEXTURES.some((x) => x.id === t.image) ? t.image : 'none' }]))])),
    glass: Object.fromEntries(GLASS_FACES.map((f) => [f, q.has('glass') ? (q.get('glass') ?? '').split(',').includes(f) : !!r0.glass[f]])) as Record<GlassFace, boolean>,
    // プリズム：保存した値の出し方・動き方が選択肢になければ既定にする
    prism: {
      ...r0.prism,
      pattern: oneOf(r0.prism.pattern, PRISM_PATTERNS, PRISM_DEFAULTS.pattern),
      motion: oneOf(r0.prism.motion, PRISM_MOTIONS, PRISM_DEFAULTS.motion),
      shimmer: {
        ...r0.prism.shimmer,
        anchor: oneOf(r0.prism.shimmer.anchor, SHIMMER_ANCHORS, PRISM_DEFAULTS.shimmer.anchor),
        colorMode: oneOf(r0.prism.shimmer.colorMode, SHIMMER_COLOR_MODES, PRISM_DEFAULTS.shimmer.colorMode),
      },
      // I は後から足した項目なので、保存した設定にないときは既定
      curtain: {
        ...PRISM_DEFAULTS.curtain, ...r0.prism.curtain,
        // 前は融合するかを true / false で保存していた（true はカーテン主体）
        fuse: (r0.prism.curtain?.fuse as unknown) === true ? 'curtain' : oneOf(r0.prism.curtain?.fuse ?? 'off', CURTAIN_FUSES, 'off'),
        source: oneOf(r0.prism.curtain?.source ?? 'sun', CURTAIN_SOURCES, 'sun'),
        aboveShape: oneOf(r0.prism.curtain?.aboveShape ?? 'shimmer', CURTAIN_SHAPES, 'shimmer'),
      },
    },
    // ?trails=1 で光の軌跡を出して開く（既定は出さない）
    trails: { ...r0.trails, on: on('trails', r0.trails.on), colorMode: oneOf(r0.trails.colorMode, TRAIL_COLOR_MODES, 'scene') },
    // ?spot=on / off / auto でスポットライトの点け方、?spotCount=2 で台数を指定できる
    // ?light=ambient で全体照明、?light=spot でスポットライト
    spot: {
      ...base.spot,
      mode: oneOf(q.get('spot') ?? base.spot.mode, SPOT_MODES, SPOT_DEFAULTS.mode),
      kind: oneOf(q.get('light') ?? base.spot.kind, LIGHT_KINDS, SPOT_DEFAULTS.kind),
      ambient: { ...base.spot.ambient },
      count: Math.min(MAX_SPOTS, Math.max(1, Math.round(num('spotCount', base.spot.count)))),
      lights: base.spot.lights.map((l) => ({ ...l, colorMode: oneOf(l.colorMode, ['kelvin', 'color'] as const, 'kelvin') })),
    },
  };
  const screenParam = q.get('screen') ?? base.screenScene;
  const screen = { id: SCENES.some((d) => d.id === screenParam) ? screenParam : 'light-clouds' };

  // 窓のあり・なし（全部なしもできる。窓がないと日差し・月明かり・空の光は入らず、夜のライトだけになる）。変えたら窓の大きさを決め直し、1 つ目の窓の位置が変わったら部屋を作り直す
  const win = settings.window;
  const applyOpenings = (): void => {
    openings.skyWidthM = Math.min(openings.skyWidthM, room.widthM);
    openings.skyDepthM = Math.min(openings.skyDepthM, room.depthM);
    const lay = openingsLayout(openings, room, configWindow.sillHeightM);
    Object.assign(win, lay.window);
    cSkyW.max(room.widthM).show(openings.top === 'skylight').updateDisplay();
    cSkyD.max(room.depthM).show(openings.top === 'skylight').updateDisplay();
    if (lay.side !== state.side) { state.side = lay.side; onWindowSide(state.side); }
  };
  fr.add(openings, 'left').name('左の壁を窓に（壁いっぱい）').onChange(applyOpenings);
  fr.add(openings, 'right').name('右の壁を窓に（壁いっぱい）').onChange(applyOpenings);
  // 奥の壁（正面）を外す。「ガラスの壁」の「奥」を外したときに出る壁も、これで消せる。窓の帯のある部屋は「窓枠を描く」で切り替えるので出さない
  openings.back ??= false;
  backCtl.c = fr.add(openings, 'back').name('奥の壁（正面）を外す（壁いっぱいの開口）').onChange(applyOpenings);
  backCtl.c.show(!roomMesh(shape.id)?.band && !roomMesh(shape.id)?.shell);
  fr.add(openings, 'top', { 'なし': 'none', '天井いっぱい': 'full', '天窓（天井の一部）': 'skylight' }).name('天井の窓').onChange(applyOpenings);
  const cRounds = fr.add(openings, 'rounds', { '残す': 'keep', 'となりの壁・天井のどちらかが窓なら取る': 'either', 'となりの壁・天井が両方とも窓なら取る': 'both', 'いつも取る': 'all' }).name('R の部分（角の丸み）の壁').onChange(applyOpenings);
  roundsCtl.c = cRounds;
  cRounds.show((roomMesh(shape.id)?.fillets.length ?? 0) > 0 && !roomMesh(shape.id)?.band);
  // 窓の帯のある部屋：窓枠（ガラスのまわりの枠）を描くか。オフで、開口の端までガラス（ガラスを外していれば、何もない開口）。?frame=0 でも外せる
  if (q.has('frame')) settings.bandFrame = q.get('frame') !== '0';
  settings.bandFrame ??= true;
  bandCtl.c = fr.add(settings, 'bandFrame').name('窓枠を描く（ガラスのまわりの枠）');
  bandCtl.c.show(!!roomMesh(shape.id)?.band);
  const cSkyW = fr.add(openings, 'skyWidthM', 0.2, room.widthM, 0.05).name('天窓の幅（左右、m）').onChange(applyOpenings);
  const cSkyD = fr.add(openings, 'skyDepthM', 0.2, room.depthM, 0.05).name('天窓の奥行き（m）').onChange(applyOpenings);
  const fit = applyOpenings;
  // 部屋の寸法（現地の空間に合わせる）。動かし終えたときに部屋を作り直す
  // 読み込んだ部屋の形のときは、寸法はその形の大きさのまま（パース調整モードのキーで変えても戻す）
  const roomChanged = (): void => { fitShape(); fit(); hooks.onRoomSize(); };
  dimControls.push(
    fr.add(room, 'widthM', 2, 40, 0.05).name('部屋の幅（m）').onFinishChange(roomChanged),
    fr.add(room, 'depthM', 2, 40, 0.05).name('部屋の奥行き（m）').onFinishChange(roomChanged),
    fr.add(room, 'heightM', 2, 15, 0.05).name('部屋の高さ（m）').onFinishChange(roomChanged),
    fr.add({ run: (): void => { Object.assign(room, configRoom); fr.controllers.forEach((c) => c.updateDisplay()); roomChanged(); } }, 'run').name('部屋の寸法を設定どおりに戻す'),
  );
  showShape();
  fit();
  // 構造を見る（デバッグ）：視線が最後にどこへ行くかを色で塗り分ける（光の計算はしない。保存しない）。?debug=reflect / through
  const fdbg = gui.addFolder('構造を見る（デバッグ）');
  const dbgLegend = { text: '' };
  const DEBUG_LEGEND: Record<DebugView, string> = {
    off: '',
    reflect: 'ガラスの所に、ガラスで跳ね返った視線の行き先を塗る（ほかの面は灰色）。空：水色／太陽・月の向き（1° 以内）：黄（雲の影の模様で隠れるなら橙）／海：青緑（太陽・月の真下の方位から左右 3° の、光の道ができる帯は黄緑）／窓枠の開口の内側（厚み）：赤／窓枠の板：茶／角の丸み：紫／壁・天井：灰／床：濃い灰／部屋の中の物：緑',
    through: '窓・ガラスの所に、通り抜けた視線の行き先を塗る（ほかの面は灰色）。空：水色／太陽・月の向き（1° 以内）：黄（雲の影の模様で隠れるなら橙）／海：青緑（太陽・月の真下の方位から左右 3° の、光の道ができる帯は黄緑）',
  };
  const showLegend = (): void => { dbgLegend.text = DEBUG_LEGEND[settings.debugView ?? 'off']; };
  fdbg.add(settings, 'debugView', { 使わない: 'off', ガラスに映る視線の行き先: 'reflect', '窓・ガラスを通る視線の行き先': 'through' }).name('塗り分け').onChange(showLegend);
  wrapText(fdbg.add(dbgLegend, 'text').name('色').disable().listen());
  fdbg.add(settings, 'debugSky').name('太陽と月の通り道・高度と方位の目盛りを重ねる（点線はガラスに映る通り道）');
  showLegend();
  if (settings.debugView === 'off' && !settings.debugSky) fdbg.close();
  const fv = gui.addFolder('光の計算');
  // 「軽くする方法を試す」にも同じ値を並べるので、どちらで動かしても両方の表示が付いてくるようにする
  fv.add(settings, 'bounces', 0, 6, 1).name('照り返しの回数').listen();
  fv.add(settings, 'smooth').name('照り返しのざらつきをならす');
  fv.add(settings, 'exposure', 0.1, 8, 0.05).name('露出（明るさ）');
  // 反射する光の明るさ：面・日だまり・照り返し・水面ごとの倍率（既定はどれも 1。露出は全体、こちらは部分ごと）
  const lg = settings.lightGain = { ...LIGHT_GAIN_DEFAULT, ...settings.lightGain };
  // ?lightColor=0.3 で、色のついた光の色の濃さを変えて開く
  if (q.has('lightColor')) lg.color = Math.max(0, Number(q.get('lightColor')) || 0);
  const flg = fv.addFolder('反射する光の明るさ（倍率。既定 1）');
  flg.add(lg, 'wall', 0, 2, 0.01).name('壁の明るさ（光を返す割合）');
  flg.add(lg, 'floor', 0, 2, 0.01).name('床の明るさ（光を返す割合）');
  flg.add(lg, 'ceiling', 0, 2, 0.01).name('天井の明るさ（光を返す割合）');
  flg.add(lg, 'sun', 0, 3, 0.01).name('日だまりの明るさ（壁・床に当たる直射日光）');
  flg.add(lg, 'bounce', 0, 3, 0.01).name('照り返しの明るさ（跳ね返って照らす光）');
  flg.add(lg, 'waterReflect', 0, 2, 0.01).name('水面の映り込みの明るさ');
  flg.add(lg, 'waterBottom', 0, 3, 0.01).name('水を通して見える底の明るさ');
  flg.add(lg, 'color', 0, 3, 0.01).name('色のついた光の色の濃さ（プリズムの虹・光のカーテン・きらめきの色。0 で色なし。日差しの色は変えない）');
  flg.add({ reset: (): void => { Object.assign(lg, LIGHT_GAIN_DEFAULT); flg.controllersRecursive().forEach((c) => c.updateDisplay()); } }, 'reset').name('すべて 1 に戻す');
  flg.close();
  // 重さ：今の設定で 60 フレーム続けて描き、GPU の処理が終わるまで待って 1 フレームの時間を測る（その間は描画が止まる）
  const bench = { text: '' };
  fv.add({ run: async () => {
    bench.text = '計測中…';
    const ms = await benchmark();
    bench.text = ms === null ? '' : `1 フレーム ${ms.toFixed(1)} ms（最大 ${Math.floor(1000 / ms)} fps 相当）`;
  } }, 'run').name('重さを測る（60 フレーム）');
  wrapText(fv.add(bench, 'text').name('結果').disable().listen());
  // 軽くする方法を試す（docs/hardware.md 5.7 節）。既定は今までの計算。切り替えて「重さを測る」で比べる
  const fperf = fv.addFolder('軽くする方法を試す');
  fperf.add(settings.perf, 'subsample4').name('1 画素を 4 点に分けて計算する（オフで 1 点）');
  fperf.add(settings.perf, 'sunPoints', 1, 12, 1).name('直射日光を確かめる太陽の点の数（既定 12）');
  fperf.add(settings.perf, 'smoothRadius', { '7×7（既定）': 3, '5×5': 2, '3×3': 1 }).name('照り返しをならす範囲');
  fperf.add(settings.perf, 'traceHalf').name('光をたどる計算を 1 フレームおきにする');
  settings.perf.cloudHalf ??= false;
  settings.perf.cloudRes ??= 0.5;
  settings.perf.cloudFewSteps ??= false;
  settings.perf.cloudGroupSkip ??= false;
  fperf.add(settings.perf, 'cloudHalf').name('窓越しの雲を小さい解像度で求める（光のふり・立体の雲。縁が少しやわらかくなる）');
  fperf.add(settings.perf, 'cloudRes', { '3/4（計算 約 56%）': 0.75, '1/2（計算 約 1/4、既定）': 0.5, '1/3（計算 約 1/9）': 1 / 3 }).name('その解像度（画面の縦横の何倍か）');
  fperf.add(settings.perf, 'cloudFewSteps').name('「簡単な立体」の雲を調べる回数を 12 から 8 に減らす');
  fperf.add(settings.perf, 'cloudGroupSkip').name('雲の群れ方のうち 0 にした方の計算を飛ばす（見た目は変わらない）');
  fperf.add(settings.perf, 'spp', 1, 8, 1).name('1 フレームに追う光線の本数（1 画素あたり、既定 2）');
  fperf.add(settings, 'bounces', 0, 6, 1).name('照り返しの回数（既定 3。1〜2 でもほぼ同じ見た目）').listen();
  fperf.close();

  // 解像度：小さく計算して引き伸ばす。展示の投影で細かいざらつき（グレイン）がどこまで見えるかを確かめる
  // URL の ?scale=0.5（計算の倍率）・?out=exhibit / actual（出し方）・?upscale=pixel（画素のまま引き伸ばす）でも最初の値を指定できる
  const view = el('roomView', HTMLElement);
  const scaleParam = Number(q.get('scale'));
  const outParam = q.get('out');
  const OUTPUT_KINDS = ['view', 'exhibit', 'actual'] as const;
  const resolution: RoomResolution = {
    scale: q.has('scale') && scaleParam >= 0.1 && scaleParam <= 1 ? scaleParam : Math.min(1, Math.max(0.1, base.resolution.scale)),
    // kiosk ではウィンドウ（展示の 3840×1080）いっぱいに出すので、画面の枠の大きさにする
    output: hooks.kioskFit ? 'exhibit' : hooks.kiosk ? 'view' : oneOf(outParam ?? base.resolution.output, OUTPUT_KINDS, 'view'),
  };
  const look = { upscale: oneOf(q.get('upscale') ?? base.resolution.upscale, ['smooth', 'pixel'] as const, 'smooth') };
  // フレームの速さ：0 = 画面の更新ごと（多くは 60fps）、30 = 30fps に固定。?fps=30 でも指定できる
  const pace = { fps: (q.get('fps') ?? String(base.resolution.fps)) === '30' ? 30 : 0 };
  const fq = gui.addFolder('解像度');
  const actualBar = mountActualBar(
    (sc) => { resolution.scale = sc; changed(); },
    () => { resolution.output = 'exhibit'; changed(); },
    () => { look.upscale = look.upscale === 'pixel' ? 'smooth' : 'pixel'; changed(); },
  );
  const changed = (): void => {
    view.classList.toggle('exhibit', resolution.output === 'exhibit');
    view.classList.toggle('actual', resolution.output === 'actual');
    view.classList.toggle('pixelated', look.upscale === 'pixel');
    // 原寸：出す 1 画素 = 画面の 1 画素（高解像度ディスプレイでは CSS の大きさを 1/devicePixelRatio にする）
    view.style.setProperty('--actual-w', `${EXHIBIT_SIZE.width / devicePixelRatio}px`);
    view.style.setProperty('--actual-h', `${EXHIBIT_SIZE.height / devicePixelRatio}px`);
    actualBar.update(resolution, look.upscale === 'pixel');
    fq.controllers.forEach((c) => c.updateDisplay());
    onResolution({ ...resolution });
  };
  const OUTPUTS: Record<string, RoomOutput> = {
    '画面の枠の大きさ': 'view',
    [`${EXHIBIT_SIZE.width}×${EXHIBIT_SIZE.height} を縮めて見る（シミュレーション）`]: 'exhibit',
    [`${EXHIBIT_SIZE.width}×${EXHIBIT_SIZE.height} を原寸で見る（はみ出す分はスクロール）`]: 'actual',
  };
  fq.add(resolution, 'output', OUTPUTS).name('見え方').onChange(changed);
  fq.add(resolution, 'scale', 0.1, 1, 0.05).name('計算の解像度（倍）').onChange(changed);
  for (const sc of SCALE_PRESETS) {
    fq.add({ [`p${sc}`]: () => { resolution.scale = sc; changed(); } }, `p${sc}`).name(`計算の解像度 ${Math.round(sc * 100)}%`);
  }
  fq.add(look, 'upscale', { 'なめらか（線形補間）': 'smooth', '画素のまま（ドット）': 'pixel' }).name('引き伸ばし方').onChange(changed);
  fq.add(pace, 'fps', { '画面の更新ごと（多くは 60fps）': 0, '30fps に固定': 30 }).name('フレームの速さ');
  fq.add({ run: () => { void view.requestFullscreen?.(); } }, 'run').name('全画面で見る（Esc で戻る）');
  changed();

  // 視点・パース合わせ：現地で投影するとき、見る人の位置から見て、映像の部屋が実際の空間とつながって見えるように合わせる。
  // 投影面（映像が映る面）と目の位置を実寸で入れると、画角とレンズシフトが決まる。最後に四隅の位置合わせで、投影のずれを直す
  // ?view=fixed で、最初から現地に合わせた視点で見る
  const calib: ViewCalibration = { ...base.calibration, mode: oneOf(q.get('view') ?? base.calibration.mode, ['free', 'fixed'] as const, 'free') };
  const calibChanged = (): void => hooks.onCalibration({ ...calib });
  const fp = gui.addFolder('視点・パース合わせ');
  // パース調整モード：現地で投影を見ながら合わせる画面（src/ui/calib-mode.ts）。?calib=1 で最初から入る
  let calibMode: ReturnType<typeof mountCalibMode> | null = null;
  fp.add({ run: () => calibMode?.toggle() }, 'run').name('パース調整モード（入る・終わる。キー C で終わる）');
  const preset = hooks.venuePreset;
  if (preset) {
    fp.add({ run: () => {
      Object.assign(room, preset.room);
      Object.assign(calib, { ...preset.calibration, mode: 'fixed' });
      if (preset.windowSide) { Object.assign(openings, openingsFromChoice(preset.windowSide, openings)); fr.controllersRecursive().forEach((c) => c.updateDisplay()); applyOpenings(); }
      gui.controllersRecursive().forEach((c) => c.updateDisplay());
      roomChanged();
      calibChanged();
    } }, 'run').name(`会場の値を入れる（${preset.label}）`);
  }
  fp.add(calib, 'mode', { 'マウスで自由に動かす': 'free', '現地に合わせた視点（固定）': 'fixed' }).name('視点').onChange((m: string) => { cHorizon.show(m === 'free'); calibChanged(); });
  // 水平線の高さ（マウスで動かす視点のとき）。?horizon=0.75 でも決められる
  if (q.has('horizon') && Number.isFinite(Number(q.get('horizon')))) calib.horizonPos = Number(q.get('horizon'));
  const cHorizon = fp.add(calib, 'horizonPos', 0.05, 0.95, 0.01).name('水平線の高さ（画面の上 0 〜 下 1。0.5 が真ん中）').onChange(calibChanged);
  cHorizon.show(calib.mode === 'free');
  const calibCtl = [
    fp.add(calib, 'planeWidthM', 0.5, 40, 0.01).name('投影面：幅（m）'),
    fp.add(calib, 'planeHeightM', 0, 20, 0.01).name('投影面：高さ（m、0 で画面の縦横比から）'),
    fp.add(calib, 'planeBottomM', -3, 10, 0.01).name('投影面：下端の高さ（床から m）'),
    fp.add(calib, 'planeDepthM', -10, 40, 0.01).name('投影面：位置（部屋の手前の端から奥へ m）'),
    fp.add(calib, 'planeXM', -20, 20, 0.01).name('投影面：左右のずれ（m、右が正）'),
    fp.add(calib, 'planeYawDeg', -45, 45, 0.1).name('投影面の向き：左右（度）'),
    fp.add(calib, 'planePitchDeg', -45, 45, 0.1).name('投影面の向き：上下（度）'),
    fp.add(calib, 'planeRollDeg', -45, 45, 0.1).name('投影面の向き：回転（度）'),
    fp.add(calib, 'eyeDistM', 0.3, 40, 0.01).name('目の位置：投影面からの距離（m）'),
    fp.add(calib, 'eyeHeightM', 0, 6, 0.01).name('目の位置：高さ（床から m）'),
    fp.add(calib, 'eyeXM', -20, 20, 0.01).name('目の位置：左右（m、右が正）'),
  ];
  calibCtl.forEach((c) => c.onChange(calibChanged));
  fp.add({ run: () => { Object.assign(calib, { ...defaultCalibration(room), mode: calib.mode, horizonPos: calib.horizonPos }); calibCtl.forEach((c) => c.updateDisplay()); calibChanged(); } }, 'run').name('投影面と目の位置を初期値に戻す');

  // 合わせるための線：部屋の辺（白）・床の格子（青）・窓（緑）・スクリーン（黄）・ライト（橙）
  const guides: GuideOptions = { ...base.guides, show: on('guides', base.guides.show) };
  const guidesChanged = (): void => hooks.onGuides({ ...guides });
  fp.add(guides, 'show').name('合わせるための線を出す').onChange(guidesChanged);
  fp.add(guides, 'gridM', 0, 5, 0.25).name('床の格子の間隔（m、0 で消す）').onChange(guidesChanged);

  // 四隅の位置合わせ（台形補正）：映像の四隅を、幅・高さの % でずらす。投影面の形にぴったり合わせる最後の調整
  const stage = el('roomStage', HTMLElement);
  const warpPct = { ...base.warp };
  const corners = (): WarpCorners => {
    const w = warpPct;
    return [[w.tlx / 100, w.tly / 100], [w.trx / 100, w.try / 100], [w.brx / 100, w.bry / 100], [w.blx / 100, w.bly / 100]];
  };
  const applyWarp = (): void => { stage.style.transform = warpCss(stage.clientWidth, stage.clientHeight, corners()); };
  new ResizeObserver(applyWarp).observe(stage);
  const fw4 = fp.addFolder('四隅の位置合わせ（台形補正、%）');
  const warpNames: [keyof typeof warpPct, string][] = [
    ['tlx', '左上：横'], ['tly', '左上：縦'], ['trx', '右上：横'], ['try', '右上：縦'],
    ['brx', '右下：横'], ['bry', '右下：縦'], ['blx', '左下：横'], ['bly', '左下：縦'],
  ];
  for (const [k, label] of warpNames) fw4.add(warpPct, k, -25, 25, 0.05).name(label).onChange(applyWarp);
  fw4.add({ run: () => { for (const [k] of warpNames) warpPct[k] = 0; fw4.controllers.forEach((c) => c.updateDisplay()); applyWarp(); } }, 'run').name('四隅を元に戻す');
  fw4.close();

  // ガラスの壁：面ごとに、枠なしの一枚ガラスにする（外は空と海。光も景色も通り、部屋の中が映り込む）。窓（穴）の所は窓のまま
  const fgl = gui.addFolder('ガラスの壁（窓の所は穴のまま、残りを一枚ガラスに）');
  const GLASS_LABEL: Record<GlassFace, string> = { right: '右の壁', left: '左の壁', ceiling: '天井（天窓のときは、天窓のまわりの天井）', front: '手前の壁（見る人の側）', back: '奥の壁（スクリーンの側）' };
  // 面ごとのフォルダ：ガラスにするか、ガラスの種類・色・透過率、表面の形・大きさ・深さ、虹
  const glassFolders = GLASS_FACES.map((f) => {
    const gf = fgl.addFolder(GLASS_LABEL[f]);
    const gsp = settings.glassSpecs[f];
    gf.add(settings.glass, f).name('ガラスにする').onChange(() => show());
    const cKind = gf.add(gsp, 'kind', { '高透過ガラス（低鉄。ほぼ無色）': 'lowIron', '普通の板ガラス（わずかに緑）': 'float', '色付きガラス': 'tinted' }).name('ガラスの種類').onChange(() => show());
    const cColor = gf.addColor(gsp, 'color').name('ガラスの色（色付きのとき）');
    const cTrans = gf.add(gsp, 'transmission', 0, 1, 0.01).name('透過率の倍率');
    const cSurf = gf.add(gsp, 'surface', { '平ら': 'flat', '波打ち（水面のような細かい波）': 'wave', 'うねり（大きくゆるやかな波）': 'swell', 'リブ（縦の筋）': 'reeded' }).name('表面の形').onChange(() => show());
    const cScale = gf.add(gsp, 'scaleM', 0.02, 1.5, 0.01).name('模様の大きさ（m）');
    const cDepth = gf.add(gsp, 'depthMM', 0, 5, 0.05).name('表面の深さ（mm。深いほどゆがみと光の網目が強い）');
    const cPrism = gf.add(gsp, 'prism').name('通る光にプリズム（虹）を出す').onChange(() => show());
    const cPrismK = gf.add(gsp, 'prismStrength', 1, 60, 1).name('虹の強さ（本物の何倍か）');
    const cCopy = gf.add({ run: () => {
      for (const o of GLASS_FACES) if (o !== f) Object.assign(settings.glassSpecs[o], gsp);
      glassFolders.forEach((g) => { g.folder.controllersRecursive().forEach((c) => c.updateDisplay()); g.show(); });
    } }, 'run').name('ほかの面も、この面と同じガラスにする（ガラスにするかどうかは変えない）');
    const show = (): void => {
      const on = settings.glass[f];
      const wavy = gsp.surface !== 'flat';
      for (const c of [cKind, cTrans, cSurf, cCopy]) c.show(on);
      cColor.show(on && gsp.kind === 'tinted');
      cScale.show(on && wavy);
      cDepth.show(on && wavy);
      cPrism.show(on && wavy);
      cPrismK.show(on && wavy && gsp.prism);
    };
    show();
    if (!settings.glass[f]) gf.close();
    return { folder: gf, show };
  });

  // 面に貼る画像（テクスチャ）：面のまとまりごとに、src/private/textures/ の画像を選ぶ（なし = 白い壁・床のまま）。
  // 画像は幅 sizeM ごとに繰り返して貼り、画像の色 × 明るさの倍率が光を返す割合になる
  const ftx = gui.addFolder('面の画像（テクスチャ）');
  const TEX_LABEL: Record<TexSurface, string> = {
    right: '右の壁', left: '左の壁', ceiling: '天井', floor: '床（水盤の底も）', front: '手前の壁（見る人の側）',
    back: '奥の壁（スクリーンの目印の所は除く）', objects: '部屋の中の物（柱・縁など。読み込んだ部屋の形のとき）',
  };
  const texOptions: Record<string, string> = { 'なし': 'none', ...Object.fromEntries(ROOM_TEXTURES.map((t) => [t.id, t.id])) };
  if (ROOM_TEXTURES.length === 0) wrapText(ftx.add({ text: 'src/private/textures/ に画像（png・jpg・webp）を置くと選べます' }, 'text').name('画像').disable());
  // 壁 4 面（右・左・手前・奥）にまとめて同じ画像を貼る・外す。面ごとの設定は下の各面で変えられる
  const WALLS = ['right', 'left', 'front', 'back'] as const;
  const wallsAll = { image: WALLS.every((g) => settings.textures[g].image === settings.textures.right.image) ? settings.textures.right.image : 'none' };
  if (ROOM_TEXTURES.length > 0) {
    ftx.add(wallsAll, 'image', texOptions).name('壁 4 面にまとめて貼る').onChange((id: string) => {
      for (const g of WALLS) settings.textures[g].image = id;
      ftx.controllersRecursive().forEach((c) => c.updateDisplay());
      texShows.forEach((s) => s());
    });
  }
  const texShows: (() => void)[] = [];
  for (const g of TEX_SURFACES) {
    const tf = ftx.addFolder(TEX_LABEL[g]);
    const t = settings.textures[g];
    const show = (): void => { cSize.show(t.image !== 'none'); cGain.show(t.image !== 'none'); };
    texShows.push(() => { show(); if (t.image !== 'none') tf.open(); });
    tf.add(t, 'image', texOptions).name('画像').onChange(show);
    const cSize = tf.add(t, 'sizeM', 0.05, 10, 0.05).name('画像 1 枚の幅（m。この幅ごとに繰り返す）');
    const cGain = tf.add(t, 'gain', 0, 2, 0.01).name('明るさの倍率');
    show();
    if (t.image === 'none') tf.close();
  }
  // STEP の部品ごとの画像：部品ごとの STEP の部屋（フォルダの部屋）だけ。部品の画像を選ぶと、その部品の面は上の向きの画像より先にこの画像になる。
  // 「なし」の部品は、上の向きの画像のまま。項目は、その部屋の形を選んでいるときだけ出す
  const partFolders: { id: string; folder: { show(v: boolean): unknown } }[] = [];
  // ?partTex=0:wood.jpg,2:plaster.jpg で、選んでいる部屋の形の、部品の番号（ファイル名の順、0 から）ごとに画像を選んで開く（保存はしない）
  const partTexParam = new Map((q.get('partTex') ?? '').split(',').filter(Boolean).map((e) => [Number(e.split(':')[0]), e.split(':').slice(1).join(':')] as const));
  for (const m of ROOM_MODELS) {
    const names = (m.mesh?.parts ?? []).slice(0, MAX_TEX_PARTS);
    if (names.length < 2) continue;
    const pf = ftx.addFolder(`STEP の部品ごとの画像（${m.id}）`);
    partFolders.push({ id: m.id, folder: pf });
    const byPart = (settings.partTextures ??= {})[m.id] ??= {};
    for (const name of names) {
      const t = byPart[name] ??= { image: 'none', sizeM: 1, gain: 1 };
      const fromUrl = m.id === shape.id ? partTexParam.get(names.indexOf(name)) : undefined;
      if (fromUrl && ROOM_TEXTURES.some((x) => x.id === fromUrl)) t.image = fromUrl;
      const tf = pf.addFolder(name);
      const show = (): void => { cSize.show(t.image !== 'none'); cGain.show(t.image !== 'none'); };
      tf.add(t, 'image', { '向きの画像のまま': 'none', ...Object.fromEntries(ROOM_TEXTURES.map((x) => [x.id, x.id])) }).name('画像').onChange(show);
      const cSize = tf.add(t, 'sizeM', 0.05, 10, 0.05).name('画像 1 枚の幅（m。この幅ごとに繰り返す）');
      const cGain = tf.add(t, 'gain', 0, 2, 0.01).name('明るさの倍率');
      show();
    }
  }
  const showPartFolders = (): void => { for (const p of partFolders) p.folder.show(p.id === shape.id); };
  showPartFolders();
  partFoldersShow.fn = showPartFolders;
  ftx.close();

  // 水：3 つはそれぞれ独立に出し消しできる（窓の外の 2 つは、壁の窓のときだけ効く）
  const fw = gui.addFolder('水');
  fw.add(settings, 'seaView').name('窓の外の海').onChange(() => showSeaSplit());
  fw.add(settings, 'seaRipples').name('窓の外の水面の反射（天井・壁の揺らぎ）');
  fw.add(settings, 'pool').name('床の水盤');
  fw.add(settings, 'poolReflect').name('床の水盤で跳ね返った光（壁・天井の揺らぎ）');
  fw.add(settings, 'waveAmp', 0, 3, 0.05).name('波の強さ');
  const depthCtl = fw.add(settings, 'poolDepthM', 0.02, 1.5, 0.001).name('水盤の深さ（m）');
  // 床に穴（くぼみ）のある形（STEP）では、水盤の深さはくぼみの深さ（データのまま）にして、スライダーでは変えない
  // 窓の帯のある部屋（くぼみを式で描く）だけ、床を STEP のまま（深いくぼみ＋床の板）と、R の部屋などと同じ浅い水盤とで切り替えられる
  const floorCtl = fw.add(settings, 'poolFloor', { 'STEP のまま（奥の深いくぼみと、手前の床の板）': 'step', '浅い水盤（R の部屋などと同じ。床いっぱい、深さはスライダー）': 'flat' }).name('床の水盤の形').onChange(() => applyPit());
  applyPit = (): void => {
    const m = roomMesh(shape.id);
    const pit = m?.pitDepthM ?? 0;
    const flat = !!m?.band && settings.poolFloor === 'flat';
    floorCtl.show(!!m?.band && pit > 0);
    // 浅い水盤にしたときは、くぼみの深さのままなら、ほかの部屋の既定の深さ（0.3 m）にする
    if (flat) { if (Math.abs(settings.poolDepthM - pit) < 1e-6) settings.poolDepthM = 0.3; }
    else if (pit > 0) settings.poolDepthM = pit;
    const fixed = pit > 0 && !flat;
    depthCtl.enable(!fixed).name(fixed ? '水盤の深さ（m、STEP のくぼみのまま）' : '水盤の深さ（m）').updateDisplay();
  };
  applyPit();
  fw.add(settings, 'seaLevelM', -5, 0, 0.05).name('窓の外の水面の高さ（床から m）');
  // 水盤と海をつなぐ：ガラスにした壁（右・左・手前・奥）の所でつながる。つなぐ間は、窓の外の水面の高さは床（水盤の水面）にそろう
  fw.add(settings, 'poolSea', { 'つながない': 'off', 'ガラスで仕切る（高さと水の色がつながる）': 'glass', '壁の下が開いている（海の波も入る）': 'open' }).name('水盤と窓の外の海をつなぐ（ガラスの壁の所）');
  fw.add(settings, 'poolSeaReachM', 0.2, 10, 0.1).name('海の波が部屋に入る距離（m、壁の下が開いているとき）');
  fw.add(settings, 'seaWaves', { 'FFT（海の波の統計から。WebGPU のとき）': 'fft', '正弦波 20 本（前の作り方）': 'sines' }).name('海の波の作り方').onChange(() => showSeaSplit());
  // 水盤の魚：泳ぐ深さが変わり、ときどき水面からはねるので、水盤の深さが分かりやすい（src/private/models/ の glb。ないときは出ない）
  const ffish = fw.addFolder('水盤の魚');
  ffish.add(settings.fish, 'on').name(FISH_MODELS.length ? '水盤に魚を泳がせる（床の水盤がオンのとき）' : '水盤に魚を泳がせる（src/private/models/ に glb がない）');
  if (FISH_MODELS.length > 1) ffish.add(settings.fish, 'model', ['', ...FISH_MODELS.map((m) => m.id)]).name('モデル（空 = いちばん初めのもの）');
  ffish.add(settings.fish, 'lengthM', 0.1, 1.5, 0.01).name('魚の長さ（m）');
  ffish.add(settings.fish, 'speedMS', 0.05, 1.5, 0.01).name('泳ぐ速さ（m/s）');
  ffish.add(settings.fish, 'jumpEveryS', 5, 900, 1).name('はねる間隔（秒）');
  ffish.add(settings.fish, 'jumpHeightM', 0.05, 1.2, 0.01).name('はねる高さ（水面から m）');
  ffish.add({ jump: () => hooks.onFishJump?.() }, 'jump').name('今はねる');
  // 水盤に置く植物（src/private/plants/<名前>/ の glTF。ないときは出ない）。水盤の中なら底、外なら床に置く
  const fplant = fw.addFolder('水盤の植物');
  if (!PLANT_MODELS.length) wrapText(fplant.add({ note: 'src/private/plants/<名前>/ に .gltf か .glb を置くと選べる' }, 'note').name('モデルがない').disable());
  settings.plants.forEach((p, i) => {
    const f = fplant.addFolder(`植物 ${i + 1}`);
    f.add(p, 'on').name('置く');
    if (PLANT_MODELS.length > 1) f.add(p, 'model', ['', ...PLANT_MODELS.map((m) => m.id)]).name('モデル（空 = いちばん初めのもの）');
    f.add(p, 'x', -room.widthM / 2, room.widthM / 2, 0.01).name('左右の位置（m、真ん中 0・右が正）');
    f.add(p, 'z', -room.depthM, 0, 0.01).name('奥行きの位置（m、手前の壁 0・奥が負）');
    f.add(p, 'heightM', 0.1, 3, 0.01).name('高さ（m）');
    f.add(p, 'rotDeg', 0, 360, 1).name('向き（度）');
    f.add(p, 'liftM', 0, 2, 0.01).name('底（水盤の外では床）からの高さ（m、台に載せるとき）');
    if (i > 0) f.close();
  });
  fw.add(settings, 'seaCompare').name('正弦波の海と FFT の海を比べる（手前側：正弦波・奥側：FFT）').onChange(() => showSeaSplit());
  fw.add(settings, 'seaWindMS', 0.5, 20, 0.1).name('海の上の風速（m/s、FFT のとき）');
  fw.add(settings, 'seaWaveScale', 0, 3, 0.01).name('海の波の高さの倍率（FFT のとき）');
  // 比べるときは、映像の左上に札を出す（海を窓の奥行きの真ん中で分け、手前側が正弦波・奥側が FFT。WebGPU のときだけ分かれる）
  const seaSplit = document.createElement('div');
  seaSplit.style.cssText = 'position:absolute;top:8px;left:8px;pointer-events:none;z-index:5;font:12px sans-serif;color:#fff;background:rgba(0,0,0,.55);padding:3px 8px;border-radius:4px;';
  seaSplit.textContent = '海を比べている：手前側（見る人の側）＝正弦波の海（前）／奥側（スクリーンの側）＝FFT の海（今）';
  document.getElementById('roomStage')?.append(seaSplit);
  const showSeaSplit = (): void => { seaSplit.style.display = settings.seaCompare && settings.seaView && settings.seaWaves === 'fft' ? '' : 'none'; };
  showSeaSplit();
  fw.add(settings, 'seaRoughness', 0.0005, 0.03, 0.0005).name('海面の細かい粗さ（大きいほど太陽のきらめきが広い帯に）');
  fw.add(settings, 'seaScatter', 0, 3, 0.05).name('海の波の山が透ける強さ');
  // 遠くの海が空の色に溶ける距離。短いほど水平線がぼやけ、長いほどくっきりする（晴れた日に見通せる距離は 10〜30km）
  fw.add(settings, 'seaHorizon', { '平らな海（水平線が空に溶ける）': 'flat', '地球の丸みと遠くの波の傾き（くっきり）': 'real' }).name('水平線の作り方');
  fw.add(settings, 'seaHazeM', 100, 30000, 100).name('海がかすむ距離（m。長いほど水平線がくっきり）');

  // 空・雲：窓から見える空に雲が流れ、太陽を横切ると日差しが弱まる（雲の影が部屋を通り過ぎる）
  const fc = gui.addFolder('空・雲');
  fc.add(settings, 'clouds').name('窓の外の空に雲');
  fc.add(settings, 'cloudShadow').name('雲が日差しをさえぎる（雲の影）');
  fc.add(settings, 'cloudAmount', 0, 1, 0.01).name('雲の量');
  fc.add(settings, 'cloudOpacity', 0, 1, 0.01).name('雲の厚さ（さえぎる割合）');
  settings.sunDisk ??= true;
  fc.add(settings, 'sunDisk').name('窓から見える太陽の円盤を描く');
  fc.add(settings, 'glintCloud').name('海・水盤に映るきらめきを雲で弱める');
  fc.add(settings, 'glintCloudK', 0, 1, 0.05).name('きらめきを弱める度合い（1 で雲のとおり）');
  fc.add(settings, 'cloudSizeM', 100, 5000, 10).name('雲のかたまりの大きさ（m）');
  fc.add(settings, 'cloudHeightM', 300, 6000, 50).name('雲の高さ（m）');
  fc.add(settings, 'cloudPatchy', 0, 1, 0.01).name('雲のまだらさ（雲の多い所・晴れ間の多い所。0 で一様）');
  fc.add(settings, 'cloudClump', 0, 1, 0.01).name('雲のかたまり（1 つずつ分かれた塊。0 で前の模様）');
  // 窓越しに直接見える空の雲の描き方（照り返し・映り込み・雲の影は、どれでも 2D の軽い計算。docs/clouds.md）
  const cloudLook = (): void => {
    const m = settings.cloudMethod;
    const v = m === 'volume' || m === 'volumeMS';
    cThick.show(v || m === 'relief'); cSteps.show(v); cDetail.show(v); cCirrus.show(m !== 'flat'); cCirrusW.show(m !== 'flat');
  };
  fc.add(settings, 'cloudMethod', {
    '1：2D の模様（いちばん軽い）': 'flat',
    '2：2D の雲＋光のふり（もこもこの輪郭・明暗・筋雲）': 'lit',
    '3：簡単な立体（12 歩）': 'relief',
    '4：立体（ゲームの作り方。細かい塊）': 'volume',
    '5：立体＋多重散乱（中まで白い）': 'volumeMS',
  }).name('雲の描き方（窓越しに見える空）').onChange(() => { cloudLook(); hooks.onCloudMethod?.(); });
  const cThick = fc.add(settings, 'cloudThickM', 100, 3000, 10).name('雲の層の厚さ（m）');
  const cSteps = fc.add(settings, 'cloudSteps', 4, 64, 1).name('ボリュームの歩数（多いほど細かく重い）');
  const cDetail = fc.add(settings, 'cloudDetail', 0, 1, 0.01).name('細かい模様の強さ（縁の崩れ）');
  const cCirrus = fc.add(settings, 'cloudCirrus', 0, 1, 0.01).name('高い所の筋雲（巻雲）の濃さ');
  const cCirrusW = fc.add(settings, 'cloudCirrusWidth', 0, 1, 0.01).name('筋雲の筋の太さ（0 で細く薄い）');
  cloudLook();
  fc.add(settings, 'windMS', 0, 200, 1).name('雲の流れる速さ（m/s）');
  fc.add(settings, 'windFromDeg', 0, 360, 1).name('風が吹いてくる方位（度、北 0・東 90）');

  // 作った天気（試作）：観測データを使わず、日付・場所から計算した天気で、雲の量・厚さ・風を動かす（src/weather.ts。?weather=made、?weatherMode=weekday）
  // ?weather=met で、メイン側が MET Norway から取った今の天気を使う（取れていない・古すぎる・日時を動かしているときは作った天気）。
  // 保存した値（「今の設定を既定にする」）から始め、URL の指定があればそちらを使う（?weather=0 でオフ）
  const wq = q.get('weather');
  const made = {
    on: wq === null ? base.weather.on : wq === 'made' || wq === 'met',
    mode: oneOf(q.get('weatherMode') ?? base.weather.mode, WEATHER_MODES, 'random') as WeatherMode,
    src: (wq === 'met' || wq === 'made' ? wq : base.weather.src === 'met' ? 'met' : 'made') as 'made' | 'met',
  };
  // メイン側から届く今の天気（アプリのときだけ。開発サーバーのブラウザでは届かない）
  const live: { w: LiveWeather | null } = { w: null };
  live.w = watchLiveWeather((w) => { live.w = w; });
  let madeSource = '';
  const fwx = gui.addFolder('作った天気（試作）・MET Norway');
  // オンにしたときだけ、雲と雲の影をオンにする（そのあとは、雲の影などをパネルで切り替えられる）。
  // オンにする前の雲・風の値を覚えておき、オフにしたら戻す（戻さないと、作った天気の値が残ってオン・オフで見た目が変わらない）
  const MADE_KEYS = ['clouds', 'cloudShadow', 'cloudAmount', 'cloudOpacity', 'windMS', 'windFromDeg'] as const;
  let madeBefore: Pick<typeof settings, (typeof MADE_KEYS)[number]> | null = null;
  const madeStart = (): void => {
    if (made.on) {
      madeBefore ??= Object.fromEntries(MADE_KEYS.map((k) => [k, settings[k]])) as NonNullable<typeof madeBefore>;
      settings.clouds = true;
      settings.cloudShadow = true;
      madeAt = -Infinity;
    } else if (madeBefore) {
      Object.assign(settings, madeBefore);
      madeBefore = null;
      madeNow = null;
    }
    fc.controllers.forEach((c) => c.updateDisplay());
  };
  fwx.add(made, 'on').name('天気で雲・風を動かす').onChange(madeStart);
  fwx.add(made, 'src', { '作った天気（計算した天気）': 'made', 'MET Norway（今の天気。取れなければ作った天気）': 'met' }).name('天気の出どころ').onChange(() => { madeAt = -Infinity; eased = null; });
  fwx.add(made, 'mode', { '日ごとにランダム（前の日と同じ型にしない）': 'random', '季節ごとに曜日で決める': 'weekday' }).name('日ごとの天気の選び方');
  let madeNow: Weather | null = null;
  let madeAt = -Infinity;
  // MET Norway の値と作った天気を切り替えるとき・新しい予報を取れたときに、雲が急に変わらないよう、数分かけて近づける
  let eased: Weather | null = null;
  const EASE_S = 120;
  madeStart();
  // 今の日時・場所の、作った天気
  const madeWeatherNow = (): Weather => {
    const lc = clock.local();
    const offset = Math.round((Date.UTC(lc.y, lc.mo, lc.d, 0, lc.min) - Math.floor(clock.utcMs / 60000) * 60000) / 60000);
    const loc = pickLoc(locState.id);
    return madeWeather({ ...lc, latitude: loc?.latitude ?? 35.69, longitude: loc?.longitude ?? 139.78, utcOffsetMinutes: offset }, made.mode);
  };
  // MET Norway の値は「今」の値なので、日時を動かしているとき（1 時間より離れている）は使わない
  const metUsable = (): boolean => !!live.w && Math.abs(clock.utcMs - Date.now()) < 3600_000;
  // 地上の天気を、雲の設定に移す。雲の高さの風は地上より強いので、地上の風速を 4 倍して 10 m/s 足す
  const applyMade = (): void => {
    const t = performance.now();
    if (!made.on) { madeNow = null; eased = null; return; }
    if (t - madeAt < 500) return;
    const dtS = Number.isFinite(madeAt) ? (t - madeAt) / 1000 : Infinity;
    madeAt = t;
    const mw = madeWeatherNow();
    const lw = made.src === 'met' && metUsable() ? live.w : null;
    let w = lw ? metAsWeather(lw.reading, mw) : mw;
    if (made.src === 'met') {
      // 指数的に近づける（風向きは角度の近い方へ）。作った天気だけのときは、日時を動かしてもすぐ追うよう、近づけない
      if (eased && Number.isFinite(dtS)) {
        const k = 1 - Math.exp(-dtS / EASE_S);
        const mix = (a: number, b: number): number => a + (b - a) * k;
        const dd = ((w.windFromDeg - eased.windFromDeg + 540) % 360) - 180;
        w = { ...w, cloud: mix(eased.cloud, w.cloud), humidity: mix(eased.humidity, w.humidity), tempC: mix(eased.tempC, w.tempC), windMS: mix(eased.windMS, w.windMS), windFromDeg: (eased.windFromDeg + dd * k + 360) % 360, rain1h: mix(eased.rain1h, w.rain1h) };
      }
      eased = w;
    }
    madeSource = lw ? `MET Norway（${lw.stage === 'fresh' ? '最新' : '保存した値'}・${new Date(lw.fetchedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} に取得）` : made.src === 'met' ? '作った天気（MET Norway の値がない）' : '作った天気';
    madeNow = w;
    // 雲の量 1（パネルの上限）でも雲の切れ間が少し残るので、雲量 90% から上は量を 1 より大きくして空を覆い切る
    const c = w.cloud / 100;
    // 細かく刻んで、値が少し変わるたびに照り返しの計算を追い直さないようにする
    const q2 = (v: number): number => Math.round(v * 200) / 200;
    settings.cloudAmount = q2(c < 0.9 ? c : c + (c - 0.9) * 4);
    settings.cloudOpacity = q2(Math.min(0.98, 0.45 + 0.4 * Math.max(0, (w.cloud - 40) / 60) + (w.rain1h > 0 ? 0.13 : 0)));
    settings.windMS = Math.min(200, Math.round(w.windMS * 4 + 10));
    settings.windFromDeg = Math.round(w.windFromDeg);
    fc.controllers.forEach((c) => c.updateDisplay());
  };

  // 天気の値を見る：MET Norway の値・作った天気・画面に使っている値を並べる（「天気で雲・風を動かす」がオフでも出す）
  const fwv = fwx.addFolder('天気の値を見る');
  const wxBox = document.createElement('div');
  wxBox.className = 'wx-values';
  wxBox.style.cssText = 'padding:6px 8px;font-size:11px;line-height:1.5;overflow-x:auto';
  // 列の見出し：MET = MET Norway の値、使用中 = 画面（雲・風）に使っている値
  (fwv as unknown as { $children: HTMLElement }).$children.appendChild(wxBox);
  let wxShownAt = -Infinity;
  const showWeatherValues = (): void => {
    const t = performance.now();
    const hudOn = !wxHud.hidden;
    if ((fwv._closed && !hudOn) || t - wxShownAt < 500) return;
    wxShownAt = t;
    const mw = madeWeatherNow();
    const use = madeNow;
    // 0〜3 時は、前の日の値からその日の型の値へ移っている途中（src/weather.ts の BLEND_MIN）。型はその日のものなので、値と食い違って見える
    const blending = clock.local().min < 180;
    const blendNote = blending ? '作った天気：0〜3 時は、前の日の値からその日の型の値へ移っている途中（型はその日のもの）' : '';
    const useState = !made.on ? '画面に使っている値：なし（「天気で雲・風を動かす」がオフ）' : `画面に使っている値：${madeSource}${made.src === 'met' ? '。切り替え・新しい予報のときは約 2 分かけて近づける' : ''}`;
    const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const html = weatherTableHtml({ live: live.w, made: mw, nowMs: clock.utcMs, use, notes: [metStateText(live.w, metUsable()), useState, blendNote] })
      + (use ? `<div style="margin-top:4px">${esc(`雲の設定に移した値：雲の量 ${settings.cloudAmount.toFixed(2)}・雲の濃さ ${settings.cloudOpacity.toFixed(2)}・雲の流れる速さ ${settings.windMS} m/s・風の方位 ${settings.windFromDeg}°`)}</div>` : '');
    if (!fwv._closed) wxBox.innerHTML = html;
    if (hudOn) wxHud.innerHTML = `<div><b>気象データ</b>（W で閉じる）</div>${html}`;
  };
  fwv.close();

  // スクリーン：visuals の映像を、奥の壁のスクリーンに投影したように映す（調整値は config/visuals.json の保存値）
  const fs = gui.addFolder('スクリーン');
  fs.add(settings, 'screenArea').name('奥の壁に投影する場所を示す');
  fs.add(settings, 'screen').name('スクリーンに映像を映す');
  fs.add(screen, 'id', Object.fromEntries(SCENES.map((d) => [d.label, d.id]))).name('映す映像');
  fs.add(settings, 'screenGain', 0, 3, 0.01).name('プロジェクターの明るさ');

  // プリズム：窓に吊ったプリズムが日差しを虹に分ける。水の光の揺らぎの縁も虹色ににじむ（?prism=1 で最初からオン）
  const pr = settings.prism;
  const prismParam = q.get('prism');
  if (prismParam !== null) {
    pr.on = prismParam !== '0';
    if ((PRISM_PATTERNS as readonly string[]).includes(prismParam)) pr.pattern = prismParam as PrismPattern;
    if (prismParam === 'waves' || prismParam === 'organic' || prismParam === 'blobs' || prismParam === 'shimmer') { pr.pattern = 'none'; pr[prismParam].on = true; }
  }
  for (const k of ['waves', 'organic', 'blobs', 'shimmer'] as const) {
    const v = q.get(k);
    if (v === null) continue;
    pr[k].on = v !== '0';
    if (pr[k].on) pr.on = true;
  }
  // ?curtain=1 で I（光のカーテン）を出す。カーテンの先にきらめきが出るように、H（水のきらめき）も一緒にオンにする。
  // ?curtain=fuse なら H とカーテン主体で融合させる（網目をカーテンと一緒に動かし、筋の中にも網目を通す）。?curtain=fuse-h なら H 主体で融合（影を出さない）
  const curtainParam = q.get('curtain');
  if (curtainParam !== null) {
    pr.curtain.on = curtainParam !== '0';
    if (pr.curtain.on) { pr.on = true; pr.shimmer.on = true; }
    if (curtainParam === 'fuse') pr.curtain.fuse = 'curtain';
    if (curtainParam === 'fuse-h') pr.curtain.fuse = 'shimmer';
  }
  // ?curtainSource=above で、光のカーテンを日差しとは別の、真上から降りる光にする（sun で日差し）
  // ?curtainTop=12（上端の高さ m）・?curtainSway=0.6（左右の揺れ幅 m）・?curtainShape=noise で、真上の光のカーテンを試す
  // ?curtainCross=1 で、真上の光のカーテンが日差しと交わる所を強める
  if (q.has('curtainCross')) pr.curtain.crossOn = q.get('curtainCross') !== '0';
  if (q.has('curtainTop')) pr.curtain.topM = Math.max(0, Number(q.get('curtainTop')) || 0);
  if (q.has('curtainSway')) pr.curtain.swayM = Math.max(0, Number(q.get('curtainSway')) || 0);
  if (q.has('curtainShape')) pr.curtain.aboveShape = oneOf(q.get('curtainShape') ?? '', CURTAIN_SHAPES, 'shimmer');
  if (q.has('curtainSource')) {
    pr.curtain.source = oneOf(q.get('curtainSource') ?? '', CURTAIN_SOURCES, pr.curtain.source);
  }
  const fpz = gui.addFolder('プリズム（虹色の光）');
  fpz.add(pr, 'on').name('虹を出す');
  fpz.add(pr, 'pattern', Object.fromEntries(PRISM_PATTERNS.map((k) => [PRISM_PATTERN_LABEL[k], k]))).name('出し方').onChange(() => showPrism());
  const pzA = fpz.addFolder('A：日だまりの中に虹の筋');
  pzA.add(pr.streaks, 'strength', 0, 3, 0.01).name('明るさ');
  pzA.add(pr.streaks, 'amount', 0, 1, 0.01).name('筋の多さ');
  pzA.add(pr.streaks, 'lengthM', 0.1, 3, 0.05).name('筋の長さ（m）');
  pzA.add(pr.streaks, 'angleDeg', -180, 180, 1).name('筋の向き（度）');
  const pzB = fpz.addFolder('B：窓に吊るプリズム');
  pzB.add(pr.hung, 'count', 1, MAX_PRISMS, 1).name('プリズムの数');
  pzB.add(pr.hung, 'facets', 1, 4, 1).name('1 つのプリズムから出る虹の数（面の数）');
  pzB.add(pr.hung, 'strength', 0, 5, 0.01).name('虹の明るさ');
  pzB.add(pr.hung, 'sizeM', 0.02, 0.4, 0.005).name('プリズムの大きさ（m）');
  pzB.add(pr.hung, 'deviationDeg', 5, 70, 0.5).name('光が曲がる角度（度）');
  pzB.add(pr.hung, 'dispersionDeg', 0.5, 30, 0.1).name('虹の広がり（赤と紫の差、度）');
  pzB.add(pr.hung, 'dropM', 0, 3, 0.05).name('吊る位置：窓の上の端から下へ（m）');
  const pzC = fpz.addFolder('C：窓をプリズムの板で覆う');
  pzC.add(pr.panel, 'strength', 0, 2, 0.01).name('明るさ（板を通る割合）');
  pzC.add(pr.panel, 'deviationDeg', 0, 45, 0.5).name('光が曲がる角度（度）');
  pzC.add(pr.panel, 'dispersionDeg', 0.5, 30, 0.1).name('虹の広がり（赤と紫の差、度）');
  pzC.add(pr.panel, 'ridgeAngleDeg', -180, 180, 1).name('曲がる向き（板の稜の向き、度）');
  const pzD = fpz.addFolder('D：日差しの先に虹の筋');
  pzD.add(pr.beams, 'count', 1, MAX_PRISMS, 1).name('光の束の数');
  pzD.add(pr.beams, 'strength', 0, 5, 0.01).name('虹の明るさ');
  pzD.add(pr.beams, 'widthM', 0.02, 0.4, 0.005).name('束の太さ（m）');
  pzD.add(pr.beams, 'blur', 0, 0.15, 0.001).name('進むにつれてぼける割合');
  pzD.add(pr.beams, 'deviationDeg', 0, 45, 0.5).name('光が曲がる角度（度）');
  pzD.add(pr.beams, 'dispersionDeg', 0.5, 20, 0.1).name('虹の広がり（赤と紫の差、度）');
  pzD.add(pr.beams, 'ridgeAngleDeg', -180, 180, 1).name('虹の色が並ぶ向き（稜の向き、度）');
  // E・F・G 共通の、縁の見え方の項目（unit は長さの単位の書き方、max は長さの上限）
  const addLook = (f: GUI, o: OrganicLook, unit: string, max: number): void => {
    f.add(o, 'fringe', -max / 2, max / 2, max / 400).name(`縁の色の帯の幅（${unit}、負で色の並びが逆）`);
    f.add(o, 'soft', 0.001, max / 4, max / 1000).name(`縁のぼかし（${unit}）`);
    f.add(o, 'saturation', 0, 3, 0.01).name('色の濃さ');
    f.add(o, 'halo', 0, 2, 0.01).name('外へ広がる光の明るさ');
    f.add(o, 'haloWidth', 0.01, max * 2, max / 200).name(`外へ広がる幅（${unit}）`);
    f.add(o, 'haloHue', 0, 1, 0.01).name('外へ広がる光の色合い（赤 0 → 黄 → 緑 → 水色 → 青 → 紫 1）');
  };
  const pzE = fpz.addFolder('E：波のプリズム（水盤の日だまりの縁が波で揺れる。A〜D と重ねられる）');
  pzE.add(pr.waves, 'on').name('波のプリズムを重ねる');
  pzE.add(pr.waves, 'wobbleM', 0, 0.5, 0.005).name('波で縁が揺れる大きさ（m）');
  pzE.add(pr.waves, 'waveLengthM', 0.2, 4, 0.05).name('波の長さ（m）');
  pzE.add(pr.waves, 'speed', 0, 1, 0.01).name('波の進む速さ（m/秒）');
  addLook(pzE, pr.waves, 'm', 0.6);
  const pzF = fpz.addFolder('F：有機的な日だまりの縁（A〜D と重ねられる）');
  pzF.add(pr.organic, 'on').name('有機的な縁を重ねる');
  pzF.add(pr.organic, 'wobbleM', 0, 0.3, 0.005).name('縁が揺れる大きさ（m）');
  pzF.add(pr.organic, 'scaleM', 0.03, 1.5, 0.01).name('揺らぎの模様の大きさ（m）');
  pzF.add(pr.organic, 'speed', 0, 1, 0.01).name('形が変わる速さ');
  pzF.add(pr.organic, 'pastel', 0, 1, 0.01).name('内側の淡い色');
  addLook(pzF, pr.organic, 'm', 0.4);
  const pzG = fpz.addFolder('G：虹のしみ（A〜D と重ねられる）');
  pzG.add(pr.blobs, 'on').name('虹のしみを重ねる');
  pzG.add(pr.blobs, 'count', 1, MAX_BLOBS, 1).name('しみの数');
  pzG.add(pr.blobs, 'strength', 0, 10, 0.05).name('明るさ');
  pzG.add(pr.blobs, 'sizeM', 0.05, 1, 0.01).name('しみの大きさ（m、窓の所で）');
  pzG.add(pr.blobs, 'grow', 0, 0.4, 0.005).name('進むにつれて大きくなる割合');
  pzG.add(pr.blobs, 'deviationDeg', 0, 45, 0.5).name('光が曲がる角度（度）');
  pzG.add(pr.blobs, 'wobble', 0, 0.8, 0.01).name('形の崩れ方');
  pzG.add(pr.blobs, 'speed', 0, 1, 0.01).name('形が変わる速さ');
  pzG.add(pr.blobs, 'pastel', 0, 1, 0.01).name('内側の淡い色');
  addLook(pzG, pr.blobs, '半径に対する割合', 1);
  const pzI = fpz.addFolder('I：光のカーテン（雲のすき間から差す日差しの筋。落ちた所だけが日なた。H と重ねるとカーテンの先がきらめく）');
  pzI.add(pr.curtain, 'on').name('光のカーテンを出す');
  // 光の出どころ：日差し（太陽・月の向き）か、日差しとは別の真上の光。真上の光の項目は、選んだときだけ出す
  const aboveCtls: { show(v: boolean): unknown }[] = [];
  const showAbove = (): void => { for (const c of aboveCtls) c.show(pr.curtain.source === 'above'); };
  pzI.add(pr.curtain, 'source', { '日差し（昼は太陽、夜は月の向きから。日なたをカーテンで切り抜く）': 'sun', '真上の別の光（日差しとは別に、真上から降りる）': 'above' }).name('光の出どころ').onChange(showAbove);
  aboveCtls.push(
    pzI.add(pr.curtain, 'aboveStrength', 0, 1.5, 0.01).name('真上の光の明るさ（日差しに対する割合）'),
    pzI.addColor(pr.curtain, 'aboveColor').name('真上の光の色'),
    pzI.add(pr.curtain, 'aboveShape', { 'H の網目に沿った光の幕（H と同じ大きさ・動き）': 'shimmer', '細長いすき間（カーテンの向きに伸ばす）': 'noise' }).name('真上の光の形'),
    pzI.add(pr.curtain, 'swayM', 0, 2, 0.01).name('左右の揺れ幅（m。上端を支点に、下ほど大きく揺れる）'),
    pzI.add(pr.curtain, 'swaySpeed', 0, 3, 0.01).name('揺れの速さ'),
    pzI.add(pr.curtain, 'topM', 0, 40, 0.1).name('カーテンの上端の高さ（m、床から。0 で天井まで。天井より高くすると天井の上まで伸びる）'),
    pzI.add(pr.curtain, 'aboveAngleDeg', 0, 180, 1).name('カーテンの向き（度。0 = 奥行き、90 = 左右。細長いすき間のとき）'),
    pzI.add(pr.curtain, 'aboveThrough').name('天井・壁をすり抜ける（オフで窓・ガラスを通る所だけ）'),
    pzI.add(pr.curtain, 'crossOn').name('日差しと交わる所を強める（空気の中の筋が日差しの中を通る所・床でカーテンと日だまりが重なる所。夜は月明かり）'),
    pzI.add(pr.curtain, 'crossColor', 0, 1, 0.01).name('交わる所の色の鮮やかさ'),
    pzI.add(pr.curtain, 'crossSparkle', 0, 1, 0.01).name('交わる所で瞬く光の点の量'),
  );
  showAbove();
  const cFuse = pzI.add(pr.curtain, 'fuse', {
    'しない': 'off',
    'カーテン主体（カーテンの先だけ日なた・きらめき。ほかは影）': 'curtain',
    'H 主体（影を出さない。日なたぜんたいがきらめき）': 'shimmer',
  }).name('H と融合（網目をカーテンと一緒に動かし、筋の中にも網目を通す。H をオンにして使う）');
  // 名前と選んだ文言が長いので、名前を上・選ぶ欄を下に分けて、どちらも折り返す（lil-gui の選ぶ欄は 1 行の高さに固定されている）
  {
    const el = cFuse.domElement;
    const name = el.querySelector<HTMLElement>('.name');
    const widget = el.querySelector<HTMLElement>('.widget');
    const display = el.querySelector<HTMLElement>('.display');
    const select = el.querySelector<HTMLElement>('select');
    Object.assign(el.style, { height: 'auto', flexDirection: 'column', alignItems: 'stretch', paddingTop: '3px', paddingBottom: '3px' });
    if (name) Object.assign(name.style, { whiteSpace: 'normal', lineHeight: '1.35', minWidth: '0', width: 'auto', maxWidth: 'none', flex: 'none', paddingRight: '0', paddingBottom: '3px' });
    if (widget) Object.assign(widget.style, { width: '100%', height: 'auto', position: 'relative' });
    if (display) Object.assign(display.style, { height: 'auto', lineHeight: '1.35', whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'anywhere', paddingTop: '3px', paddingBottom: '3px' });
    if (select) Object.assign(select.style, { top: '0', bottom: '0', height: 'auto' });
  }
  pzI.add(pr.curtain, 'amount', 0.02, 1, 0.01).name('日が差す所の割合（雲のすき間の多さ）');
  pzI.add(pr.curtain, 'sizeM', 0.2, 5, 0.05).name('すき間の幅（m）');
  pzI.add(pr.curtain, 'stretch', 1, 8, 0.1).name('すき間の細長さ（大きいほどカーテンらしく伸びる）');
  pzI.add(pr.curtain, 'soft', 0.02, 1, 0.01).name('縁のやわらかさ');
  pzI.add(pr.curtain, 'shade', 0, 1, 0.01).name('カーテンの外に残る日差し');
  pzI.add(pr.curtain, 'speed', 0, 0.5, 0.005).name('形が変わる速さ');
  pzI.add(pr.curtain, 'air', 0, 4, 0.05).name('空気の中の光の筋の濃さ（0 で筋は見えない）');
  pzI.add(pr.curtain, 'forward', 0, 0.9, 0.01).name('太陽の側から見たときの明るさ（前に散る度合い）');
  const pzH = fpz.addFolder('H：水のきらめき（日なたに水底のような光の網目。A〜G と重ねられる）');
  pzH.add(pr.shimmer, 'on').name('水のきらめきを重ねる');
  pzH.add(pr.shimmer, 'amount', 0, 1, 0.01).name('重ねる強さ');
  pzH.add(pr.shimmer, 'anchor', { '日差しと一緒に動く（斜めの面では伸びる）': 'light', '面に固定（どこでも大きさが変わらない）': 'surface' }).name('網目の置き方');
  pzH.add(pr.shimmer, 'scaleM', 0.05, 1.5, 0.01).name('網目の大きさ（m）');
  pzH.add(pr.shimmer, 'lineWidth', 0.01, 0.3, 0.005).name('線の太さ（網目に対する割合）');
  pzH.add(pr.shimmer, 'warp', 0, 2, 0.01).name('網目のゆがみ（大きいほど丸く流れる）');
  pzH.add(pr.shimmer, 'speed', 0, 2, 0.01).name('形が変わる速さ');
  pzH.add(pr.shimmer, 'base', 0, 1.5, 0.01).name('線のない所の明るさ');
  pzH.add(pr.shimmer, 'gain', 0, 6, 0.05).name('線の明るさ');
  pzH.add(pr.shimmer, 'dispersion', -0.2, 0.2, 0.002).name('線の縁の虹のずれ（網目に対する割合）');
  pzH.add(pr.shimmer, 'iridescence', 0, 1, 0.01).name('線のまわりの膜のような虹色');
  // 色：虹の色の範囲から取るか、選んだ色を並べるか。線の縁の色の数、線と地の色合い、色の濃さ
  pzH.add(pr.shimmer, 'colorMode', { '虹の色の範囲から': 'spectrum', '選んだ色を並べる': 'palette' }).name('色の決め方').onChange(() => showShimColor());
  pzH.add(pr.shimmer, 'colorCount', 3, MAX_SHIM_COLORS, 1).name('線の縁に並べる色の数');
  const cHue0 = pzH.add(pr.shimmer, 'hueStart', 0, 1, 0.01).name('虹の色の範囲：始め（赤 0 → 黄 → 緑 → 水色 → 青 → 紫 1）');
  const cHue1 = pzH.add(pr.shimmer, 'hueEnd', 0, 1, 0.01).name('虹の色の範囲：終わり');
  const cPalN = pzH.add(pr.shimmer, 'paletteCount', 2, MAX_SHIM_PALETTE, 1).name('使う色の数').onChange(() => showShimColor());
  const cPal = Array.from({ length: MAX_SHIM_PALETTE }, (_, i) => pzH.addColor(pr.shimmer.palette, i).name(`色 ${i + 1}`));
  pzH.addColor(pr.shimmer, 'lineColor').name('線の色合い');
  pzH.addColor(pr.shimmer, 'baseColor').name('線のない所の色合い');
  pzH.add(pr.shimmer, 'saturation', 0, 2, 0.01).name('色の濃さ（0 で白黒）');
  const showShimColor = (): void => {
    const pal = pr.shimmer.colorMode === 'palette';
    cHue0.show(!pal);
    cHue1.show(!pal);
    cPalN.show(pal);
    cPal.forEach((c, i) => c.show(pal && i < Math.round(pr.shimmer.paletteCount)));
  };
  showShimColor();
  const cViv = fpz.add(pr, 'vividness', 0, 1, 0.01).name('日なたの虹の色を際立たせる（A・B・D）');
  const cMotion = fpz.add(pr, 'motion', Object.fromEntries(PRISM_MOTIONS.map((k) => [PRISM_MOTION_LABEL[k], k]))).name('プリズムの動き方（B・D）').onChange(() => showPrism());
  const cSway = fpz.add(pr, 'swayDeg', 0, 90, 1).name('揺れの大きさ（度）');
  const cSpeed = fpz.add(pr, 'speed', 0, 1, 0.01).name('動く速さ（A：筋の揺れ、B・D：プリズムの動き）');
  fpz.add(pr, 'causticSpreadM', 0, 0.2, 0.005).name('水の光の揺らぎのにじみ（m）');
  const showPrism = (): void => {
    pzA.show(pr.pattern === 'streaks');
    pzB.show(pr.pattern === 'hung');
    pzC.show(pr.pattern === 'panel');
    pzD.show(pr.pattern === 'beams');
    cViv.show(pr.pattern !== 'panel' && pr.pattern !== 'none');
    cSpeed.show(pr.pattern !== 'panel' && pr.pattern !== 'none');
    const moving = pr.pattern === 'hung' || pr.pattern === 'beams';
    cMotion.show(moving);
    cSway.show(moving && (pr.motion === 'sway' || pr.motion === 'wind'));
  };
  showPrism();
  fpz.add({ run: () => {
    // 中の項目のまとまり（streaks など）は、パネルがつながっている同じものに値だけ写す
    const { streaks, hung, panel, beams, waves, organic, blobs, shimmer, curtain } = pr;
    Object.assign(pr, { ...PRISM_DEFAULTS, on: pr.on, pattern: pr.pattern, streaks, hung, panel, beams, waves, organic, blobs, shimmer, curtain });
    Object.assign(curtain, PRISM_DEFAULTS.curtain);
    Object.assign(streaks, PRISM_DEFAULTS.streaks);
    Object.assign(hung, PRISM_DEFAULTS.hung);
    Object.assign(panel, PRISM_DEFAULTS.panel);
    Object.assign(beams, PRISM_DEFAULTS.beams);
    Object.assign(waves, PRISM_DEFAULTS.waves);
    Object.assign(organic, PRISM_DEFAULTS.organic);
    Object.assign(blobs, PRISM_DEFAULTS.blobs);
    const { palette } = shimmer;
    Object.assign(shimmer, PRISM_DEFAULTS.shimmer, { palette });
    palette.splice(0, palette.length, ...PRISM_DEFAULTS.shimmer.palette);
    fpz.controllersRecursive().forEach((c) => c.updateDisplay());
    showPrism();
    showShimColor();
  } }, 'run').name('プリズムの設定を既定に戻す（出し方はそのまま）');
  // 保存はパネルのいちばん上の「部屋の設定を保存」と同じ（プリズムだけでなく、パネルの今の値をまとめて config/room.json に書く）
  fpz.add({ run: doSave }, 'run').name('プリズムの設定を保存（部屋の設定と一緒に config/room.json へ）');
  wrapText(fpz.add(saveState, 'text').name('保存').disable().listen());

  // 光の軌跡：部屋の中央の空間を、たくさんの光の線が漂う（three-line-trails と同じ考え方の演出を書き直したもの）
  const tr = settings.trails;
  const ft = gui.addFolder('光の軌跡');
  ft.add(tr, 'on').name('部屋の中央に光の軌跡を出す');
  ft.add(tr, 'count', 16, 4096, 1).name('線の本数');
  ft.add(tr, 'points', 4, 128, 1).name('軌跡の長さ（点の数）');
  ft.add(tr, 'widthPx', 0.5, 20, 0.1).name('太さ（3840 幅での画素）');
  ft.add(tr, 'brightness', 0, 3, 0.01).name('明るさ');
  ft.add(tr, 'speed', 0.05, 5, 0.01).name('速さ（m/s）');
  ft.add(tr, 'turbulence', 0.05, 4, 0.01).name('流れの細かさ');
  ft.add(tr, 'spread', 0, 4, 0.01).name('線ごとのばらつき');
  ft.add(tr, 'radiusM', 0.2, 5, 0.05).name('漂う範囲（半径 m）');
  ft.add(tr, 'centerHeightM', 0.2, 10, 0.05).name('中心の高さ（床から m）');
  ft.add(tr, 'centerFromFrontM', 0, 40, 0.05).name('中心の位置（手前の端から奥へ m、0 = 部屋の中央）');
  ft.add(tr, 'colorMode', { '日差し・ライトの色に合わせる': 'scene', '線ごとに色相をずらす（元の演出に近い）': 'hue', '色を選ぶ': 'color' }).name('色の決め方').onChange(() => showTrailColor());
  const cTc = ft.addColor(tr, 'color').name('色（基準の色）');
  const cTh = ft.add(tr, 'hueSpread', 0, 1, 0.01).name('色相をずらす幅');
  const showTrailColor = (): void => { cTc.show(tr.colorMode !== 'scene'); cTh.show(tr.colorMode === 'hue'); };
  showTrailColor();
  ft.add({ run: () => { Object.assign(tr, { ...TRAIL_DEFAULTS, on: tr.on }); ft.controllers.forEach((c) => c.updateDisplay()); showTrailColor(); } }, 'run').name('光の軌跡の設定を既定に戻す');

  // ライト（夜）：鑑賞者の頭上のスポットライト。太陽が沈んで窓から光が入らなくなると、代わりに部屋を照らす。
  // 点け方と自動で点く高度は全部のライトで共通。明るさ・形・向き・位置・色はライトごと
  const spot = settings.spot;
  const fl = gui.addFolder('ライト（夜）');
  fl.add(spot, 'mode', Object.fromEntries(SPOT_MODES.map((m) => [SPOT_MODE_LABEL[m], m]))).name('点け方');
  fl.add(spot, 'kind', Object.fromEntries(LIGHT_KINDS.map((k) => [LIGHT_KIND_LABEL[k], k]))).name('照明の種類').onChange(() => showLights());
  fl.add(spot, 'onAltDeg', -18, 20, 0.5).name('自動：点き始める太陽の高度（度）');
  fl.add(spot, 'fullAltDeg', -18, 20, 0.5).name('自動：最大になる太陽の高度（度）');
  // 全体照明
  const fa = fl.addFolder('全体照明');
  fa.add(spot.ambient, 'strength', 0, 5, 0.01).name('明るさ');
  fa.add(spot.ambient, 'marginM', 0, Math.min(room.widthM, room.depthM) / 2 - 0.1, 0.05).name('光る面：天井の端から内側へ（m）');
  fa.add(spot.ambient, 'kelvin', 1800, 10000, 50).name('色温度（K）');
  spot.ambient.showPanel ??= false;
  fa.add(spot.ambient, 'showPanel').name('光る面を描く（照らす光は変わらない）');
  // スポットライト
  const cCount = fl.add(spot, 'count', 1, MAX_SPOTS, 1).name('台数').onChange(() => showLights());
  const cLamp = fl.add(spot, 'showLamp').name('ライトの器具を描く（照らす光は変わらない）');
  const lightFolders = spot.lights.map((light, i) => {
    const f = fl.addFolder(`ライト ${i + 1}`);
    f.add(light, 'strength', 0, 5, 0.01).name('明るさ');
    f.add(light, 'beamDeg', 5, 160, 1).name('光の広がり（度）');
    f.add(light, 'softness', 0, 1, 0.01).name('縁のぼけ');
    f.add(light, 'tiltDeg', 0, 90, 1).name('傾き（真下 0°・奥へ倒す）');
    f.add(light, 'panDeg', -90, 90, 1).name('左右の向き（度、右が正）');
    f.add(light, 'fromFrontM', 0.05, room.depthM - 0.05, 0.05).name('位置：手前の端から（m）');
    f.add(light, 'belowCeilingM', 0, room.heightM - 0.1, 0.05).name('位置：天井から（m）');
    f.add(light, 'xM', -room.widthM / 2 + 0.05, room.widthM / 2 - 0.05, 0.05).name('位置：左右（m、右が正）');
    f.add(light, 'colorMode', { '色温度で決める': 'kelvin', '色を選ぶ': 'color' }).name('色の決め方').onChange(() => showColor());
    const cK = f.add(light, 'kelvin', 1800, 10000, 50).name('色温度（K）');
    const cC = f.addColor(light, 'color').name('色');
    const showColor = (): void => { cK.show(light.colorMode === 'kelvin'); cC.show(light.colorMode === 'color'); };
    showColor();
    f.add({ run: () => { Object.assign(light, spotLightDefault(i)); f.controllers.forEach((c) => c.updateDisplay()); showColor(); } }, 'run').name('このライトを既定に戻す');
    if (i > 0) f.close();
    return f;
  });
  const showLights = (): void => {
    const isSpot = spot.kind === 'spot';
    fa.show(!isSpot);
    cCount.show(isSpot);
    cLamp.show(isSpot);
    lightFolders.forEach((f, i) => f.show(isSpot && i < spot.count));
  };
  showLights();

  // 日差しと空の色：太陽の高度ごとの日差しの色温度と、空の色の表（src/palette.ts の目安の値）を変える。
  // 現地の光に合わせて追い込むため。間の高度は、前後の値をなめらかにつなぐ。room モードの表示と光の計算に効く
  const pal: PaletteTable = { kelvin: [...base.palette.kelvin], sky: base.palette.sky.map((c) => ({ ...c })) };
  setPalette(pal);
  const palChanged = (): void => setPalette(pal);
  const fpal = gui.addFolder('日差しと空の色（太陽の高度ごと）');
  const altLabel = (alts: readonly number[], i: number): string =>
    i === 0 ? `太陽 ${alts[i]}° 以下` : i === alts.length - 1 ? `太陽 ${alts[i]}° 以上` : `太陽 ${alts[i]}°`;
  // 空の見え方：リアル（部屋と同じ露出で写すので、選んだ色より暗くくすむ）か、見える空だけ選んだ色のまま
  fpal.add(settings, 'skyLook', { 'リアル（部屋と同じ露出で写す）': 'real', '選んだ色のまま（見える空だけ）': 'picked' }).name('空の見え方');
  fpal.add(settings, 'skyGradient').name('空の上と地平線の近くの色の差（グラデーション。オフで 1 色）');
  const fk = fpal.addFolder('日差しの色温度（K）');
  PALETTE_KELVIN_ALTS.forEach((_, i) => fk.add(pal.kelvin as unknown as Record<string, number>, String(i), 1000, 12000, 50).name(altLabel(PALETTE_KELVIN_ALTS, i)).onChange(palChanged));
  const fsk = fpal.addFolder('空の色（上・地平線の近く）');
  PALETTE_SKY_ALTS.forEach((_, i) => {
    fsk.addColor(pal.sky[i]!, 'top').name(`${altLabel(PALETTE_SKY_ALTS, i)}：上`).onChange(palChanged);
    fsk.addColor(pal.sky[i]!, 'bottom').name(`${altLabel(PALETTE_SKY_ALTS, i)}：地平線の近く`).onChange(palChanged);
  });
  fpal.add({ run: () => {
    const d = defaultPalette();
    d.kelvin.forEach((k, i) => { pal.kelvin[i] = k; });
    d.sky.forEach((c, i) => Object.assign(pal.sky[i]!, c));
    [...fk.controllers, ...fsk.controllers].forEach((c) => c.updateDisplay());
    palChanged();
  } }, 'run').name('日差しと空の色を既定に戻す');
  fpal.close();

  // 月明かり（夜）：太陽が沈むと、太陽の代わりに月が窓から光を差し込み、夜空も明るくなる
  const mn = settings.moon;
  const fm = gui.addFolder('月明かり（夜）');
  fm.add(mn, 'on').name('月明かりを点ける（太陽が沈むと点く）');
  fm.add(mn, 'strength', 0, 5, 0.01).name('月の光の明るさ');
  fm.add(mn, 'skyStrength', 0, 5, 0.01).name('夜空の明るさ');
  fm.addColor(mn, 'color').name('色');
  fm.add(mn, 'azimuthDeg', 0, 360, 1).name('月の方位（度、北 0・東 90）');
  fm.add(mn, 'altitudeDeg', 1, 89, 1).name('月の高度（度）');
  fm.add(mn, 'onAltDeg', -18, 10, 0.5).name('点き始める太陽の高度（度）');
  fm.add(mn, 'fullAltDeg', -18, 10, 0.5).name('最大になる太陽の高度（度）');
  fm.add(mn, 'mode', {
    'A：部屋も海も、窓の真ん中の向きの低い月（向きがそろう）': 'low',
    'B：部屋も海も、方位・高度で決めた月（本物どおり）': 'set',
    '前の作り方：部屋は決めた月、海だけ低い月（向きがそろわない）': 'split',
    '本物の月（日時から位置と満ち欠け。月が出ていない・新月の夜は暗い）': 'real',
    '本物の月の位置で、いつも満月の明るさ（月が出ていない間は、決めた方位・高度から）': 'realFull',
    '本物の月（夜空は満ち欠けに合わせてゆるやかに暗く。下限あり）': 'realSky',
    '本物の月（月の光と夜空に下限あり。月が出ていないときは月の光なし）': 'realFloor',
  }).name('月の置き方').onChange(() => showSky());
  // realFloor：月の光の明るさ（満月 = 1）。満ち欠けの段階ごとの値を直線でつなぐ
  const cLight = [
    fm.add(mn.lightCurve, 'd30', 0, 1, 0.01).name('月の光：満月の 2〜3 日前後（位相角 30°）'),
    fm.add(mn.lightCurve, 'd60', 0, 1, 0.01).name('月の光：満月の約 5 日前後（位相角 60°）'),
    fm.add(mn.lightCurve, 'd90', 0, 1, 0.01).name('月の光：半月（位相角 90°）'),
    fm.add(mn.lightCurve, 'd120', 0, 1, 0.01).name('月の光：三日月くらい（位相角 120°）'),
    fm.add(mn.lightCurve, 'floor', 0, 1, 0.01).name('月の光：細い月・新月（下限）'),
  ];
  // realSky：夜空の明るさの割合（満月 = 1）と、満ち欠けを試す
  const cSky30 = fm.add(mn.skyCurve, 'd30', 0, 1, 0.01).name('夜空：満月の 2〜3 日前後（位相角 30°）');
  const cSky60 = fm.add(mn.skyCurve, 'd60', 0, 1, 0.01).name('夜空：満月の約 5 日前後（位相角 60°）');
  const cSkyMin = fm.add(mn.skyCurve, 'floor', 0, 1, 0.01).name('夜空：半月以降・月が出ていないとき（下限）');
  const cPreview = fm.add(mn, 'phasePreview', {
    '日時どおり': 'real', '満月': '0', '満月の 2〜3 日前後': '30', '満月の約 5 日前後': '60', '半月': '90',
    '三日月くらい': '120', '細い月': '150', '新月': '180', '月が出ていない': 'none',
  }).name('満ち欠けを試す（日時によらず）');
  const showSky = (): void => {
    const curve = mn.mode === 'realSky' || mn.mode === 'realFloor';
    for (const c of [cSky30, cSky60, cSkyMin, cPreview]) c.show(curve);
    for (const c of cLight) c.show(mn.mode === 'realFloor');
  };
  showSky();
  fm.add(mn, 'diskScale', 0, 10, 0.1).name('窓から見える月の大きさ（本物の何倍か。0 で描かない）');
  fm.add(mn, 'seaRoadStrength', 0, 20, 0.1).name('海に映す月の光の明るさ（0 で海に光の道を出さない）');
  fm.add(mn, 'seaRoadOffsetDeg', -80, 80, 1).name('低い月の向き：窓の真ん中から奥へ（度、A と前の作り方）');
  fm.add(mn, 'seaRoadAltDeg', 1, 60, 0.5).name('低い月の高度（度。低いほど光の道が長く、部屋の奥まで差し込む）');
  // 星空（夜）：窓・ガラス越しに見える空だけに描く。部屋を照らす光には入れないので、重さはほぼ変わらない
  const stc = settings.stars;
  const fst = gui.addFolder('星空（夜）');
  fst.add(stc, 'on').name('星を描く');
  fst.add(stc, 'catalog').name('本物の星の並び（星座）');
  fst.add(stc, 'lines', 0, 2, 0.05).name('星座の線（0 で描かない）');
  fst.add(stc, 'milkyWay', 0, 4, 0.05).name('天の川（0 で描かない）');
  fst.add(stc, 'strength', 0, 5, 0.05).name('星の明るさ');
  fst.add(stc, 'faint', 0, 1, 0.05).name('暗い星を足す（本物の並びのとき）');
  fst.add(stc, 'density', 10, 120, 1).name('計算で作る星の多さ（立方体の 1 面の区切りの数）');
  fst.add(stc, 'twinkle', 0, 1, 0.05).name('またたき（0 でまたたかない）');
  fst.add(stc, 'onAltDeg', -18, 0, 0.5).name('見え始める太陽の高度（度）');
  fst.add(stc, 'fullAltDeg', -18, 0, 0.5).name('いちばんよく見える太陽の高度（度）');
  fst.add({ run: () => { Object.assign(stc, { ...STAR_DEFAULTS, on: stc.on }); fst.controllers.forEach((c) => c.updateDisplay()); } }, 'run').name('星空の設定を既定に戻す');
  // 灯台の光（夜）
  const lh = settings.lighthouse;
  const flh = gui.addFolder('灯台の光（夜）');
  flh.add(lh, 'mode', { '出さない': 'off', '太陽が沈むと点く': 'night', 'いつも点ける（昼に確かめる用）': 'always' } satisfies Record<string, LighthouseMode>).name('灯台の光');
  flh.add(lh, 'periodS', 2, 60, 0.5).name('1 周にかかる時間（秒）');
  flh.add(lh, 'beams', 1, 4, 1).name('光の帯の本数');
  flh.add(lh, 'beamDeg', 1, 30, 0.5).name('光の帯の広がり（度）');
  flh.add(lh, 'strength', 0, 10, 0.05).name('明るさ（1 で、向いた瞬間に月の光の約 3 倍）');
  flh.add(lh, 'haze', 0, 10, 0.05).name('光の帯の見え方（空気のもや。0 で帯は見えない）');
  flh.add(lh, 'glare', 0, 10, 0.05).name('灯火のまぶしさ（にじみ）');
  flh.addColor(lh, 'color').name('色');
  flh.add(lh, 'distanceM', 100, 20000, 10).name('灯台までの距離（m、奥の壁から）');
  flh.add(lh, 'offsetDeg', -80, 80, 1).name('灯台の向き：奥の壁の正面から右へ（度）');
  flh.add(lh, 'heightM', 2, 200, 1).name('灯火の高さ（海面から m）');
  flh.add({ run: () => { Object.assign(lh, { ...LIGHTHOUSE_DEFAULTS, mode: lh.mode }); flh.controllers.forEach((c) => c.updateDisplay()); } }, 'run').name('灯台の光の設定を既定に戻す');

  fm.add({ run: () => { Object.assign(mn, { ...MOON_DEFAULTS, on: mn.on, skyCurve: mn.skyCurve, lightCurve: mn.lightCurve }); Object.assign(mn.skyCurve, MOON_DEFAULTS.skyCurve); Object.assign(mn.lightCurve, MOON_DEFAULTS.lightCurve); showSky(); fm.controllers.forEach((c) => c.updateDisplay()); } }, 'run').name('月明かりの設定を既定に戻す');

  mountTimeControls(gui, clock);

  // 保存する中身（パネルの今の値）
  const collect = (): RoomSettingsFile => {
    const { window: _w, spot: _s, debugView: _d, debugSky: _k, ...now } = settings;
    // 天気で雲・風を動かしているときは、雲・風の値は天気が決めたものなので、オンにする前の値（自分で合わせた値）を保存する
    const render = { ...now, ...(made.on ? madeBefore ?? {} : {}) };
    return {
      version: 1, windowSide: state.side, room: { ...room }, window: { ...win }, render, screenScene: screen.id,
      weather: { on: made.on, src: made.src, mode: made.mode },
      spot: { ...spot, lights: spot.lights.map((l) => ({ ...l })) },
      resolution: { ...resolution, upscale: look.upscale, fps: pace.fps }, palette: { kelvin: [...pal.kelvin], sky: pal.sky.map((c) => ({ ...c })) }, calibration: { ...calib }, guides: { ...guides }, warp: { ...warpPct },
      // マウスで動かした視点（次に開いたとき、この視点から始める）
      ...(viewNow() ? { view: viewNow() } : {}),
    };
  };

  // パネルの今の値を、同じブラウザ（アプリ）の他の画面と分け合う（site モードの「映すもの」がこの値で描く。src/room/live-share.ts）
  shareRoomSettings(collect);

  // パース調整モード（パネルの「視点・パース合わせ」のボタン・キー C・?calib=1）
  calibMode = mountCalibMode({
    gui, keep: [fr, fp], view, calib, room, warp: warpPct, guides,
    onCalibration: calibChanged,
    onRoomSize: roomChanged,
    onWarp: applyWarp,
    onGuides: guidesChanged,
    save: doSave,
  });
  if (q.get('calib') === '1') calibMode.enter();

  const statusEl = el('room-status', HTMLElement);
  const sameAsConfig = (): boolean =>
    win.widthM === configWindow.widthM && win.heightM === configWindow.heightM && win.sillHeightM === configWindow.sillHeightM;
  const windowSizeText = (): string => openingsText(openings, room);
  return {
    settings,
    /** スクリーンに映す映像 */
    get screenScene(): SceneDef { return findScene(screen.id); },
    /** 窓の位置（URL・保存した値・既定から決めたもの。切り替えると onWindowSide） */
    get side(): WindowSide { return state.side; },
    /** 選んでいる場所（緯度経度） */
    get location(): RoomLocation | undefined { return pickLoc(locState.id); },
    /** 計算の解像度・出す大きさ */
    get resolution(): RoomResolution { return { ...resolution }; },
    /** フレームの速さの上限（0 = 画面の更新ごと、30 = 30fps に固定） */
    get frameRate(): number { return pace.fps; },
    /** 部屋の寸法（パネルで変えたもの） */
    get room(): RoomGeometry { return { ...room }; },
    /** パース合わせの視点 */
    get calibration(): ViewCalibration { return { ...calib }; },
    /** 保存した視点（マウスで動かした視点。保存していなければ undefined） */
    savedView: savedViewOf(saved),
    /** 合わせるための線 */
    get guides(): GuideOptions { return { ...guides }; },
    /** 四隅の位置合わせ */
    get warp(): WarpCorners { return corners(); },
    /** @param fps 画面の更新の速さ（毎フレームの間隔をならしたもの。画面の上限、多くは 60 で頭打ちになる） */
    updateStatus(s: SolarState, lit: number, samples: number, backend: Backend, size: { width: number; height: number }, spotOn: number, fps: number, fpsLimit: number, moonOn: number, moonPos: MoonPosition | null = null): void {
      const realMoon = mn.mode === 'real' || mn.mode === 'realFull' || mn.mode === 'realSky' || mn.mode === 'realFloor';
      const { sun, light } = s;
      applyMade();
      showWeatherValues();
      const windowText = openingsText(openings, room);
      // FPS の行は色を付ける：60 以上は緑、50〜60 は黄、50 未満は赤（画面の更新が 60 で頭打ちのとき、59.6 などになるので四捨五入でくらべる）
      const fpsRound = Math.round(fps);
      const fpsLine = document.createElement('span');
      fpsLine.className = fpsRound >= 60 ? 'fps-ok' : fpsRound >= 50 ? 'fps-mid' : 'fps-low';
      fpsLine.textContent = `FPS ${fps.toFixed(1)}（1 フレーム ${(1000 / Math.max(1, fps)).toFixed(1)} ms）${fpsLimit > 0 ? `  上限 ${fpsLimit}fps${fps < fpsLimit - 3 ? '  ※ 上限に届いていない' : ''}` : fps < 55 ? '  ※ 60fps に届いていない' : ''}`;
      if (kioskHud && !kioskHud.fps.hidden) kioskHud.fps.textContent = `${fpsLine.textContent}\n描画 ${BACKEND_LABEL[backend]}  計算 ${size.width}×${size.height}（${Math.round(resolution.scale * 100)}%）\n${clock.format()}`;
      const rest = [
        clock.format(),
        `太陽  方位 ${sun.azimuth.toFixed(1)}°  高度 ${sun.altitude.toFixed(1)}°`,
        `窓から ${light.entersWindow ? '入る' : '入らない'}  lit ${lit.toFixed(2)}  ${Math.round(kelvinAt(sun.altitude))}K`,
        `視点  正面＝スクリーン（奥の壁）  窓＝${windowText}`,
        `窓の大きさ  ${windowSizeText()}`,
        ...(state.side === configSide ? [] : [`※ 窓の位置は room モードだけの切り替え（設定は${WINDOW_SIDE_LABEL[configSide]}）`]),
        ...(sameAsConfig() || state.side === 'ceiling-left' ? [] : ['※ 窓の大きさは room モードだけの変更（設定ファイルは変わらない）']),
        ...(state.side === 'ceiling' && !openings.right && (settings.seaView || settings.seaRipples) ? ['※ 窓の外の海・水面の反射は、壁の窓のときだけ効く'] : []),
        ...(madeNow ? [`${madeSource}  ${DAY_KIND_LABEL[madeNow.kind]}  ${madeNow.tempC.toFixed(1)}℃  湿度 ${Math.round(madeNow.humidity)}%  雲量 ${Math.round(madeNow.cloud)}%  風 ${madeNow.windMS.toFixed(1)} m/s（${Math.round(madeNow.windFromDeg)}° から）  雨 ${madeNow.rain1h.toFixed(1)} mm/時`] : []),
        ...(settings.screen ? [`スクリーン  ${findScene(screen.id).label}`] : []),
        ...((): string[] => {
          if (!settings.fish.on) return [];
          const sec = hooks.fishToJump?.() ?? null;
          if (sec === null) return [settings.pool ? '水盤の魚  読み込み中（または src/private/models/ に glb がない）' : '水盤の魚  床の水盤がオフなので出ない'];
          const y = hooks.fishPos?.()?.[1] ?? 0;
          return [`水盤の魚  ${y > 0 ? `水面から ${y.toFixed(2)} m 上` : `深さ ${(-y).toFixed(2)} m`}（水盤の深さ ${settings.poolDepthM.toFixed(2)} m）  ${sec <= 0 ? 'はねている' : `次にはねるまで ${Math.floor(sec / 60)} 分 ${Math.floor(sec % 60)} 秒`}`];
        })(),
        `ライト  ${spot.mode === 'off' ? '消す' : spotOn <= 0 ? '消えている（太陽が出ている）' : `点いている ${Math.round(spotOn * 100)}%`}`,
        `月明かり  ${!mn.on ? '消す' : moonOn > 0 ? `点いている ${Math.round(moonOn * 100)}%` : realMoon && moonPos && moonPos.altitude <= 0 && s.sun.altitude <= 0 ? '消えている（月が出ていない）' : '消えている（太陽が出ている）'}`,
        ...(settings.stars.on ? [`星空  ${starWeight(settings.stars, s.sun.altitude) > 0 ? `見えている ${Math.round(starWeight(settings.stars, s.sun.altitude) * 100)}%` : '見えない（空が明るい）'}`] : []),
        ...(settings.lighthouse.mode === 'off' ? [] : [`灯台の光  ${lighthouseWeight(settings.lighthouse, s.sun.altitude) > 0 ? `点いている ${Math.round(lighthouseWeight(settings.lighthouse, s.sun.altitude) * 100)}%（1 周 ${settings.lighthouse.periodS} 秒）` : '消えている（太陽が出ている）'}`]),
        ...(realMoon && moonPos ? [`本物の月  方位 ${moonPos.azimuth.toFixed(0)}°・高度 ${moonPos.altitude.toFixed(0)}°・照らされている割合 ${Math.round(moonPos.illumination * 100)}%（明るさ 満月の ${Math.round(moonPos.brightness * 100)}%${mn.mode === 'realFull' ? (moonPos.altitude > 0 ? '。いつも満月の明るさで出す' : '。月が出ていないので、決めた方位・高度から満月の明るさで出す') : ''}）`]
          .concat((mn.mode === 'realSky' || mn.mode === 'realFloor') && mn.phasePreview !== 'real' ? [`※ 満ち欠けを試している（${mn.phasePreview === 'none' ? '月が出ていない' : `位相角 ${mn.phasePreview}°`}）。窓から見える月の形は日時どおり`] : []) : []),
        `1 画素あたりの光線 ${samples} 本${samples < 256 ? '（止めておくと増えて、ざらつきが減る）' : ''}`,
        `計算 ${size.width}×${size.height}（${resolution.output === 'view' ? '画面の枠' : `展示の ${EXHIBIT_SIZE.width}×${EXHIBIT_SIZE.height}`} の ${Math.round(resolution.scale * 100)}%、画素数 ${Math.round(resolution.scale * resolution.scale * 100)}%）`,
        `描画 ${BACKEND_LABEL[backend]}  倍率 ${devicePixelRatio}`,
        '',
        resolution.output === 'actual'
          ? 'ドラッグ：視点回転／ホイール：はみ出した分のスクロール／右ドラッグ：平行移動'
          : 'ドラッグ：視点回転／ホイール：ズーム／右ドラッグ：平行移動',
      ].join('\n');
      statusEl.replaceChildren(fpsLine, `\n${rest}`);
    },
  };
}

const SCALE_PRESETS = [1, 0.75, 0.5, 1 / 3, 0.25];

/**
 * 原寸で見ている間だけ画面の上に出す帯。パネルが隠れるので、倍率の切り替えと戻るボタンをここに置く。
 * 数字キー 1〜5 で倍率（100%・75%・50%・33%・25%）、I で引き伸ばし方、Esc で「縮めて見る」に戻る
 */
function mountActualBar(onScale: (s: number) => void, onBack: () => void, onTogglePixel: () => void) {
  const bar = document.createElement('div');
  bar.id = 'room-actual-bar';
  bar.hidden = true;
  const label = document.createElement('span');
  const buttons = SCALE_PRESETS.map((sc, i) => {
    const b = document.createElement('button');
    b.textContent = `${Math.round(sc * 100)}%`;
    b.title = `計算の解像度 ${Math.round(sc * 100)}%（キー ${i + 1}）`;
    b.onclick = () => onScale(sc);
    return b;
  });
  const pixel = document.createElement('button');
  pixel.title = '引き伸ばし方（キー I）';
  pixel.onclick = onTogglePixel;
  const back = document.createElement('button');
  back.textContent = '戻る（Esc）';
  back.onclick = onBack;
  bar.append(label, ...buttons, pixel, back);
  document.body.appendChild(bar);
  addEventListener('keydown', (e) => {
    if (bar.hidden || e.metaKey || e.ctrlKey || e.altKey || e.target instanceof HTMLInputElement) return;
    const i = Number(e.key) - 1;
    if (Number.isInteger(i) && i >= 0 && i < SCALE_PRESETS.length) onScale(SCALE_PRESETS[i]!);
    else if (e.key === 'i' || e.key === 'I') onTogglePixel();
    else if (e.key === 'Escape' && !document.fullscreenElement) onBack();
  });
  return {
    update(res: RoomResolution, pixelated: boolean): void {
      bar.hidden = res.output !== 'actual';
      const w = Math.round(EXHIBIT_SIZE.width * res.scale), h = Math.round(EXHIBIT_SIZE.height * res.scale);
      label.textContent = `原寸 ${EXHIBIT_SIZE.width}×${EXHIBIT_SIZE.height}（出す 1 画素 = 画面の 1 画素）  計算 ${w}×${h}`;
      buttons.forEach((b, i) => b.classList.toggle('on', Math.abs(SCALE_PRESETS[i]! - res.scale) < 1e-3));
      pixel.textContent = pixelated ? '画素のまま' : 'なめらか';
    },
  };
}

/** パネルの窓の位置の選択肢。天井 = 天井いっぱいの窓、天窓 = 天井の一部の窓（どちらも side は ceiling）、天井＋左 = 天井いっぱい＋左の壁いっぱい */
export const WINDOW_CHOICES = ['left', 'right', 'ceiling', 'skylight', 'ceiling-left'] as const;
export type WindowChoice = (typeof WINDOW_CHOICES)[number];
export const WINDOW_CHOICE_LABEL: Record<WindowChoice, string> = { left: '左', right: '右', ceiling: '天井（天井いっぱい）', skylight: '天窓（天井の一部）', 'ceiling-left': '天井＋左' };
export const choiceSide = (c: WindowChoice): WindowSide => (c === 'skylight' ? 'ceiling' : c);
/** 窓の位置と大きさから、パネルの選択肢を決める（天井の窓は、天井いっぱいなら「天井」、そうでなければ「天窓」） */
export function choiceOf(side: WindowSide, win: WindowGeometry, room: RoomGeometry): WindowChoice {
  if (side !== 'ceiling') return side;
  return win.widthM >= room.widthM - 1e-6 && win.heightM >= room.depthM - 1e-6 ? 'ceiling' : 'skylight';
}

/** URL の ?moonPhase=（満ち欠けを試す）。0〜180 の位相角は近い選択肢にまとめる。full = 満月、new = 新月。なければ null */
export function moonPhaseParam(q: URLSearchParams): string | null {
  const v = q.get('moonPhase');
  if (v === null) return null;
  if (v === 'full') return '0';
  if (v === 'new') return '180';
  if (v === 'real' || v === 'none') return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const opts = MOON_PHASE_PREVIEWS.filter((o) => o !== 'real' && o !== 'none').map(Number);
  return String(opts.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a)));
}

/** ガラスの仕様の既定（面ごとに同じ値から始める） */
const GLASS_SPEC_DEFAULT: GlassSpec = { kind: 'lowIron', color: '#9ec9d6', transmission: 1, surface: 'flat', scaleM: 0.15, depthMM: 0.8, prism: false, prismStrength: 15 };

/** 保存した設定のガラスの仕様（面ごと）。面ごとに保存する前のファイル（render.glassSpec が 1 つ）なら、その値を全部の面に使う */
export function glassSpecsOf(saved: unknown, base: ReturnType<typeof codeDefaults>): Record<GlassFace, GlassSpec> {
  const r = (saved as { render?: { glassSpec?: unknown; glassSpecs?: unknown } } | null)?.render;
  const one = r?.glassSpec && !r.glassSpecs ? mergeKnown(GLASS_SPEC_DEFAULT, r.glassSpec) : null;
  return Object.fromEntries(GLASS_FACES.map((f) => {
    const g = one ?? base.render.glassSpecs[f];
    return [f, { ...g, kind: oneOf(g.kind, GLASS_KINDS, 'lowIron'), surface: oneOf(g.surface, GLASS_SURFACES, 'flat') }];
  })) as Record<GlassFace, GlassSpec>;
}

/** 窓の組み合わせから、計算の上の 1 つ目の窓の位置と大きさを決める（天井の窓があれば天井（左もあれば天井＋左）、なければ左 > 右。壁は壁いっぱい） */
export function openingsLayout(o: Openings, room: RoomGeometry, sill: number): { side: WindowSide; window: WindowGeometry } {
  if (o.top !== 'none') {
    const window = o.top === 'full' ? { widthM: room.widthM, heightM: room.depthM, sillHeightM: sill } : { widthM: o.skyWidthM, heightM: o.skyDepthM, sillHeightM: sill };
    return { side: o.left ? 'ceiling-left' : 'ceiling', window };
  }
  // 窓がひとつもないときは、大きさ 0 の左の窓（光は入らない）
  if (!o.left && !o.right) return { side: 'left', window: { widthM: 0, heightM: 0, sillHeightM: 0 } };
  return { side: o.left ? 'left' : 'right', window: { widthM: room.depthM, heightM: room.heightM, sillHeightM: 0 } };
}
/** 前の窓の位置の選択肢（?window= や保存した窓の位置）を、窓の組み合わせにする（天窓の大きさは、天窓なら窓の大きさ、そうでなければ base のまま） */
export function openingsFromChoice(c: WindowChoice, base: Openings, win?: WindowGeometry): Openings {
  const o: Openings = { ...base, left: c === 'left' || c === 'ceiling-left', right: c === 'right', top: c === 'ceiling' || c === 'ceiling-left' ? 'full' : c === 'skylight' ? 'skylight' : 'none' };
  if (c === 'skylight' && win) { o.skyWidthM = win.widthM; o.skyDepthM = win.heightM; }
  return o;
}
/** 保存した設定の窓の組み合わせ（窓の組み合わせを保存する前のファイルなら、保存した窓の位置と大きさから決める） */
export function openingsOf(saved: unknown, base: ReturnType<typeof codeDefaults>): Openings {
  const has = !!(saved as { render?: { openings?: unknown } } | null)?.render?.openings;
  // 保存した設定がないときは既定（窓なし）。窓の組み合わせを保存する前のファイルだけ、窓の位置から決める
  if (has || !saved) return { ...base.render.openings, top: oneOf(base.render.openings.top, WINDOW_TOPS, 'none'), rounds: oneOf(base.render.openings.rounds, ROUND_OPENS, 'keep') };
  const side = oneOf(base.windowSide, WINDOW_SIDES, 'left');
  return openingsFromChoice(choiceOf(side, base.window, base.room), base.render.openings, base.window);
}
/** 窓の組み合わせの説明（状態表示） */
export function openingsText(o: Openings, room: RoomGeometry): string {
  const parts = [
    ...(o.left ? ['左の壁いっぱい'] : []),
    ...(o.right ? ['右の壁いっぱい'] : []),
    ...(o.back ? ['奥の壁なし'] : []),
    ...(o.top === 'full' ? [`天井いっぱい（${room.widthM.toFixed(2)}m × ${room.depthM.toFixed(2)}m）`] : o.top === 'skylight' ? [`天窓 幅 ${o.skyWidthM.toFixed(2)}m × 奥行き ${o.skyDepthM.toFixed(2)}m`] : []),
  ];
  return parts.join(' ＋ ') || 'なし';
}

/** 窓の位置ごとの既定の大きさ。壁の窓は壁いっぱい（壁がない）、天井は天井いっぱい、天窓は天井の一部（幅 40%・奥行き 50%） */
export function defaultWindow(c: WindowChoice, room: RoomGeometry, configWindow: WindowGeometry): WindowGeometry {
  if (c === 'left' || c === 'right' || c === 'ceiling-left') return { widthM: room.depthM, heightM: room.heightM, sillHeightM: 0 };
  if (c === 'ceiling') return { widthM: room.widthM, heightM: room.depthM, sillHeightM: configWindow.sillHeightM };
  return { widthM: Math.round(room.widthM * 0.4 * 20) / 20, heightM: Math.round(room.depthM * 0.5 * 20) / 20, sillHeightM: configWindow.sillHeightM };
}

/**
 * room モードのパネルの既定値（保存したファイルと同じ形）。開いたときの既定：窓なし（左右の壁・天井とも白い壁）、
 * 水盤はオン（水盤で跳ね返った光はオフ）、波の強さ 0.3、雲の影はオフ（ROOM_DEFAULTS）
 */
/** 保存した視点（view: { camera: [x, y, z], target: [x, y, z] }）。ない・形が違うときは undefined */
export function savedViewOf(saved: unknown): RoomView | undefined {
  const v = (saved as { view?: { camera?: unknown; target?: unknown } } | null)?.view;
  const vec = (a: unknown): Vector3 | null => (Array.isArray(a) && a.length === 3 && a.every((x) => typeof x === 'number' && Number.isFinite(x)) ? new Vector3(a[0], a[1], a[2]) : null);
  const camera = vec(v?.camera), target = vec(v?.target);
  return camera && target ? { camera, target } : undefined;
}

/** 保存した部品ごとの画像（render.partTextures：部屋の形の id → 部品の名前 → 画像）。形の違う所は捨てる */
export function savedPartTextures(saved: unknown): Record<string, Record<string, SurfaceTexture>> {
  const raw = (saved as { render?: { partTextures?: unknown } } | null)?.render?.partTextures;
  const out: Record<string, Record<string, SurfaceTexture>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [model, parts] of Object.entries(raw as Record<string, unknown>)) {
    if (!parts || typeof parts !== 'object') continue;
    for (const [name, t] of Object.entries(parts as Record<string, unknown>)) {
      const o = t as Partial<SurfaceTexture> | null;
      if (!o || typeof o.image !== 'string') continue;
      (out[model] ??= {})[name] = { image: o.image, sizeM: typeof o.sizeM === 'number' && o.sizeM > 0 ? o.sizeM : 1, gain: typeof o.gain === 'number' && o.gain >= 0 ? o.gain : 1 };
    }
  }
  return out;
}

export function codeDefaults(room: RoomGeometry, configWindow: WindowGeometry) {
  return {
    version: 1 as const,
    windowSide: 'left' as string,
    room: { ...room },
    // 既定は窓なし（左右の壁・天井とも白い壁）。窓の位置と大きさは、窓を開けたときのためのもの
    window: defaultWindow('left', room, configWindow),
    render: {
      exposure: 2.5, skyLook: 'real' as SkyLook, skyGradient: true, poolFloor: 'step' as const, bounces: 3, smooth: true,
      seaView: ROOM_DEFAULTS.seaView as boolean, seaRipples: false, pool: ROOM_DEFAULTS.pool as boolean, poolReflect: ROOM_DEFAULTS.poolReflect as boolean,
      waveAmp: ROOM_DEFAULTS.waveAmp as number, poolDepthM: 0.3, seaLevelM: -1, seaWaves: 'fft' as SeaWaves, seaCompare: false, location: 'venue', roomModel: 'box',
      openings: { left: false, right: false, top: 'none' as WindowTop, skyWidthM: Math.round(room.widthM * 0.4 * 20) / 20, skyDepthM: Math.round(room.depthM * 0.5 * 20) / 20, rounds: 'keep' as Openings['rounds'], back: false },
      bandFrame: true, lightGain: { ...LIGHT_GAIN_DEFAULT },
      glass: { right: false, left: false, ceiling: false, front: false, back: false },
      glassSpecs: Object.fromEntries(GLASS_FACES.map((f) => [f, { ...GLASS_SPEC_DEFAULT }])) as Record<GlassFace, GlassSpec>,
      // 面に貼る画像：既定はどの面も貼らない
      textures: Object.fromEntries(TEX_SURFACES.map((g) => [g, { image: 'none', sizeM: 1, gain: 1 }])) as Record<TexSurface, SurfaceTexture>,
      partTextures: {} as Record<string, Record<string, SurfaceTexture>>,
      seaWindMS: 6, seaWaveScale: 1, seaRoughness: 0.004, seaScatter: 0.6, seaHazeM: 600, seaHorizon: 'flat' as SeaHorizon, poolSea: 'off' as PoolSea, poolSeaReachM: 2,
      clouds: false, cloudShadow: ROOM_DEFAULTS.cloudShadow as boolean, cloudAmount: 0.45, cloudOpacity: 0.8, glintCloud: true, glintCloudK: 1,
      cloudSizeM: 1500, cloudHeightM: 1500, windMS: 30, windFromDeg: 270,
      cloudMethod: 'flat' as CloudMethod, cloudThickM: 800, cloudSteps: 24, cloudDetail: 0.5, cloudCirrus: 0.5, cloudCirrusWidth: 0.5, cloudPatchy: 0.5, cloudClump: 0.5,
      screenArea: false, screen: false, screenGain: 0.6,
      prism: { ...PRISM_DEFAULTS, curtain: { ...PRISM_DEFAULTS.curtain }, streaks: { ...PRISM_DEFAULTS.streaks }, hung: { ...PRISM_DEFAULTS.hung }, panel: { ...PRISM_DEFAULTS.panel }, beams: { ...PRISM_DEFAULTS.beams }, waves: { ...PRISM_DEFAULTS.waves }, organic: { ...PRISM_DEFAULTS.organic }, blobs: { ...PRISM_DEFAULTS.blobs }, shimmer: { ...PRISM_DEFAULTS.shimmer, palette: [...PRISM_DEFAULTS.shimmer.palette] } },
      trails: { ...TRAIL_DEFAULTS },
      perf: { ...PERF_DEFAULTS },
      moon: { ...MOON_DEFAULTS, skyCurve: { ...MOON_DEFAULTS.skyCurve }, lightCurve: { ...MOON_DEFAULTS.lightCurve } },
      lighthouse: { ...LIGHTHOUSE_DEFAULTS },
      stars: { ...STAR_DEFAULTS },
      fish: { ...FISH_DEFAULTS },
      plants: defaultPlants(room.widthM, room.depthM),
    },
    screenScene: 'light-clouds',
    // 作った天気・MET Norway：天気で雲・風を動かすか・出どころ（made / met）・日ごとの天気の選び方（random / weekday）
    weather: { on: false, src: 'made' as string, mode: 'random' as string },
    palette: defaultPalette() as PaletteTable,
    spot: { ...SPOT_DEFAULTS, lights: SPOT_DEFAULTS.lights.map((l) => ({ ...l })) } as SpotSettings,
    // 計算の解像度は 75%（展示 PC の Mac mini（M5 Pro）で 3840×1080・60fps に収まる見込みの倍率。docs/hardware.md 5.6 節）
    resolution: { scale: 0.75, output: 'view' as string, upscale: 'smooth' as string, fps: 0 },
    calibration: defaultCalibration(room) as ViewCalibration,
    guides: { show: false, gridM: 1 } as GuideOptions,
    warp: { tlx: 0, tly: 0, trx: 0, try: 0, brx: 0, bry: 0, blx: 0, bly: 0 },
  };
}
