// room モード：仮想のホワイトボックスの部屋に、計算した日差しをパストレーシングで再現する。
//
// 光を 3 つに分けて計算する：
// - 直射日光：太陽の円盤（0.53°）の各点から窓を通って届くかを、画面に出す段階で毎フレーム確かめる（乱数を使わないので縁がくっきり）
// - 水面で反射・屈折した日差し（光の揺らぎ＝コースティクス）：水面の細かい網目ごとに、日差しが跳ね返って（曲がって）
//   どこに届くかを求め、網目の面積が届いた先でどれだけ縮んだか（光が集まったか）から明るさを出す。毎フレーム計算する
// - 空の光と照り返し：画素ごとに光の経路を追い（床・壁・天井で何度か跳ね返る）、フレームを重ねて平均する。
//   なだらかに変わる成分なので、同じ面の近くの画素どうしでならして、少ない枚数でも見やすくする
//
// 部屋の向きは src/solar.ts の light.{x,y,z}（screen 座標：x = 鑑賞者から見て右、y = 上、z = スクリーンの奥）に合わせる。
// ただし screen 座標は左手系、three.js は右手系なので、three.js 側では「スクリーンの奥 = -z」とし、
// z の符号だけ反転して使う（toThree）。窓の位置・緯度経度が変わっても、この対応は変わらない。
//
// 構成：値の計算は src/room/core.ts（描く方式によらない）、描くのは src/room/gl.ts（WebGL2・GLSL）か src/room/gpu.ts（WebGPU・WGSL）
import type { RoomMesh } from './step.ts';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { WindowSide } from '../config.ts';
import type { Gpu } from '../gpu/webgpu.ts';
import type { Backend } from '../stage.ts';
import { moonPosition } from '../moon.ts';
import { sunPosition } from '../solar.ts';
import { RoomCore } from './core.ts';
import { GlRoomRenderer, type RoomRenderer } from './gl.ts';
import { GpuRoomRenderer } from './gpu.ts';
import { type CloudMethod, DEFAULT_HORIZON_POS, type RoomGeometry, type RoomInput, type RoomRenderSettings, type RoomView, type ViewCalibration, calibratedCamera, spotPose } from './model.ts';
import { type TrailLayer, trailSceneColor } from './trails.ts';

export * from './model.ts';

/** マウスで動かす視点の、縦の見える角度（度） */
const FREE_FOV = 60;

/** 展示で映す大きさ（プロジェクター 2 台ぶん、32:9） */
export const EXHIBIT_SIZE = { width: 3840, height: 1080 } as const;

/**
 * 計算の解像度。パストレーシングは画素数がそのまま計算量になるので、小さく計算して画面に引き伸ばせば軽くなる
 * - scale：出す大きさに対する、計算する大きさの倍率（0.5 なら縦横半分、画素数は 1/4）
 * - output：'view' は画面の枠の大きさ。'exhibit'（縮めて見る）と 'actual'（原寸で見る）は、展示と同じ 3840×1080 を基準に計算する。
 *   2 つの違いは画面への出し方だけ（src/ui/room.ts）
 */
export type RoomOutput = 'view' | 'exhibit' | 'actual';
export interface RoomResolution {
  scale: number;
  output: RoomOutput;
}

export interface RoomSceneOptions {
  /** 作り直す前の視点（マウスで動かしていたとき） */
  view?: RoomView;
  /** WebGPU で描くとき（null・省略なら WebGL2） */
  gpu?: Gpu | null;
  resolution?: RoomResolution;
  /** パース合わせの視点（mode が fixed のとき、この値で見る） */
  calibration?: ViewCalibration;
  /** 合わせるための線を描く画面（部屋の画面に重ねる canvas） */
  guide?: HTMLCanvasElement | null;
  /** 部屋の中央の光の軌跡（部屋を作り直しても動きが続くよう、外で 1 つだけ作って渡す） */
  trails?: TrailLayer | null;
  /** 読み込んだ部屋の形（STEP。src/room/step.ts）。null・省略なら四角い部屋。room の寸法はこの形の大きさに合わせておく */
  mesh?: RoomMesh | null;
  /** 窓越しに見える空の雲の描き方（シェーダーに入れる描き方のコード。変えるときは部屋を作り直す） */
  cloudMethod?: CloudMethod;
  /** 展示で映す大きさ（output が 'exhibit'・'actual' のときの基準）。省くと EXHIBIT_SIZE（3840×1080）。kiosk の tri では 5760×1080 */
  exhibitSize?: { width: number; height: number };
  /** kiosk の tri：横に 3 つに分けた面を、左・正面・右に 90° ずつ回した 3 台のカメラで撮る（3 つの壁にそれぞれ向けたカメラ。各面は横 90°。WebGPU だけ） */
  triCameras?: boolean;
}

/** 合わせるための線に描くもの */
export interface GuideOptions {
  show: boolean;
  /** 床の格子の間隔（m、0 で描かない） */
  gridM: number;
}

/**
 * @param facingAzimuth 鑑賞者がスクリーンを見る向き（真北基準）。風の方位を部屋の向きに直すのに使う
 */
export function createRoomScene(
  container: HTMLElement,
  windowSide: WindowSide,
  room: RoomGeometry,
  facingAzimuth: number,
  opts: RoomSceneOptions = {},
) {
  const { view, gpu = null, resolution = { scale: 1, output: 'view' }, guide = null, trails = null, mesh = null } = opts;
  const { widthM: W, depthM: D, heightM: H } = room;
  const core = new RoomCore(windowSide, room, facingAzimuth);
  core.setMesh(mesh);
  core.cloudMethod = opts.cloudMethod ?? 'flat';
  const renderer: RoomRenderer = gpu ? new GpuRoomRenderer(gpu, core) : new GlRoomRenderer(core);
  const backend: Backend = gpu ? 'webgpu' : 'webgl';
  container.appendChild(renderer.canvas);

  // 鑑賞者の位置（部屋の幅の中央・目の高さ）から、スクリーン（奥の壁、-z）を正面に見る。画面の右 = 鑑賞者の右
  const eyeY = Math.min(1.5, H * 0.5);
  const camera = new THREE.PerspectiveCamera(FREE_FOV, 1, 0.05, 200);
  camera.position.copy(view?.camera ?? new THREE.Vector3(0, eyeY, D * 0.4));

  const controls = new OrbitControls(camera, renderer.canvas);
  controls.target.copy(view?.target ?? new THREE.Vector3(0, eyeY, -D));
  controls.maxPolarAngle = Math.PI * 0.6;
  controls.minDistance = 1;
  controls.maxDistance = Math.max(W, D, H) * 4;
  controls.update();

  let res: RoomResolution = { ...resolution };
  const exhibitSize = opts.exhibitSize ?? EXHIBIT_SIZE;
  const triCameras = !!opts.triCameras && !!gpu;
  let size = { width: 1, height: 1 };
  function resize(): void {
    // 出す大きさ。画面の枠のときは、高解像度ディスプレイでも 1 倍（CSS の画素）で数える
    const out = res.output !== 'view'
      ? exhibitSize
      : { width: Math.max(1, container.clientWidth), height: Math.max(1, container.clientHeight) };
    // 計算する大きさ。canvas はこの大きさで描き、CSS で枠いっぱいに引き伸ばす
    const w = Math.max(1, Math.round(out.width * res.scale));
    const h = Math.max(1, Math.round(out.height * res.scale));
    if (w !== size.width || h !== size.height) {
      renderer.resize(w, h);
      core.resize(w, h);
      size = { width: w, height: h };
    }
    aspect = out.width / out.height;
    // tri の 3 台のカメラ：1 台ぶんの縦横比（1 面ぶん）で、横の画角を 90° にする（縦は 16:9 で約 59°）
    const tri = triCameras && res.output !== 'view';
    core.shared.uTri.value.set(tri ? 1 : 0, Math.PI / 2, 0, 0);
    if (tri) aspect /= 3;
    // 展示と違う縦横比で描くとき（kiosk の tri の 48:9）は、マウスで動かす視点の横の見える範囲を、展示（32:9）と同じにする
    // （縦の見える角度 60° のままだと横に広く見えすぎ、部屋の手前の端より外まで写る）。そのぶん縦の見える範囲が狭くなる
    const exhibitAspect = EXHIBIT_SIZE.width / EXHIBIT_SIZE.height;
    camera.fov = tri
      ? 2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(Math.PI / 4) / aspect))
      : res.output !== 'view' && aspect > exhibitAspect
      ? 2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(THREE.MathUtils.degToRad(FREE_FOV / 2)) * exhibitAspect / aspect))
      : FREE_FOV;
    // 光の軌跡は、計算の解像度によらず出す大きさで描く（画面の枠のときは、高解像度ディスプレイの画素で）
    const k = res.output === 'view' ? devicePixelRatio : 1;
    trails?.setSize(out.width * k, out.height * k);
    camera.aspect = aspect;
    if (calib.mode === 'fixed') applyCalibration();
    else applyFreeProjection();
  }
  let aspect = 1;
  let calib: ViewCalibration = opts.calibration ? { ...opts.calibration } : ({ mode: 'free' } as ViewCalibration);
  // パース合わせの視点：投影面と目の位置からカメラの位置・向きと、見える範囲（軸外し）を決める
  function applyCalibration(): void {
    const c = calibratedCamera(calib, aspect, camera.near);
    camera.position.copy(c.position);
    camera.quaternion.copy(c.quaternion);
    camera.updateMatrixWorld();
    camera.projectionMatrix.makePerspective(c.left, c.right, c.top, c.bottom, camera.near, camera.far);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }
  // マウスで動かす視点：レンズを上下にずらして、まっすぐ前を見たときの水平線を画面の horizonPos の高さにする（視点は傾けない）。
  // 投影の行列の (1, 2) の成分が、画面の中心を上下にずらす量（正規化した画面の座標で、水平線の高さは −この値）
  function applyFreeProjection(): void {
    camera.updateProjectionMatrix();
    const h = Math.min(0.98, Math.max(0.02, Number.isFinite(calib.horizonPos) ? calib.horizonPos! : DEFAULT_HORIZON_POS));
    camera.projectionMatrix.elements[9] = 2 * h - 1;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }
  resize();
  // 枠の大きさが変わったら合わせる（ウィンドウの大きさだけでなく、スクロールバーが出た・見え方を切り替えた、なども含む）
  const observer = new ResizeObserver(() => resize());
  observer.observe(container);

  /** 計算の解像度を変える（重ね合わせはやり直しになる） */
  function setResolution(next: RoomResolution): void {
    res = { ...next };
    // 原寸で見るときは、はみ出した分をホイールでスクロールできるように、ホイールでのズームを止める
    controls.enableZoom = res.output !== 'actual';
    resize();
  }
  setResolution(res);

  // マウスで動かしていた視点（パース合わせから戻すときに使う）
  const freeView: RoomView = { camera: camera.position.clone(), target: controls.target.clone() };
  /** パース合わせの値を変える。fixed ならその視点、free ならマウスで動かす（free に戻すと、元の視点に戻る） */
  function setCalibration(next: ViewCalibration): void {
    const wasFixed = calib.mode === 'fixed';
    calib = { ...next };
    controls.enabled = calib.mode === 'free';
    if (calib.mode === 'fixed') applyCalibration();
    else {
      if (wasFixed) {
        camera.position.copy(freeView.camera);
        controls.target.copy(freeView.target);
        controls.update();
      }
      applyFreeProjection();
    }
  }
  setCalibration(calib);

  let last: { input: RoomInput; settings: RoomRenderSettings } | null = null;
  let guideOpts: GuideOptions = { show: false, gridM: 1 };
  let guideDrawn = false;
  let profiling = false;
  const cpuSamples: { update: number; submit: number }[] = [];
  function setProfiling(on: boolean): void {
    if (profiling === on) return;
    profiling = on;
    cpuSamples.length = 0;
    renderer.setProfiling(on);
  }
  function perf() {
    const n = cpuSamples.length || 1;
    return { gpu: renderer.perf(), cpuUpdate: cpuSamples.reduce((s, v) => s + v.update, 0) / n,
      cpuSubmit: cpuSamples.reduce((s, v) => s + v.submit, 0) / n };
  }
  function render(input: RoomInput, settings: RoomRenderSettings): void {
    let lowered = 0;
    if (calib.mode === 'fixed') applyCalibration();
    else {
      controls.update();
      freeView.camera.copy(camera.position);
      freeView.target.copy(controls.target);
      lowered = horizonDrop();
      camera.position.y -= lowered;
    }
    // 3 台のカメラ（tri の cams）：見る人を部屋の真ん中に立たせ、正面（奥の壁）を向かせる（左右の面は、そこから左・右の壁を見る）。
    // 描いた後にマウスで動かす視点へ戻す
    const triOn = triCameras && res.output !== 'view';
    const saved = triOn ? { p: camera.position.clone(), q: camera.quaternion.clone() } : null;
    if (triOn) {
      camera.position.set(0, camera.position.y, -D / 2);
      camera.quaternion.identity();
    }
    camera.updateMatrixWorld();
    const t0 = profiling ? performance.now() : 0;
    const frame = core.frame(input, settings, camera);
    const t1 = profiling ? performance.now() : 0;
    renderer.render(frame);
    if (profiling) {
      cpuSamples.push({ update: t1 - t0, submit: performance.now() - t1 });
      if (cpuSamples.length > 120) cpuSamples.shift();
    }
    last = { input, settings };
    trails?.render(camera, settings.trails, room,
      trailSceneColor(input.lightColor, input.solar.sun.altitude, settings.spot, core.spotOn));
    drawGuides(settings, input);
    if (saved) { camera.position.copy(saved.p); camera.quaternion.copy(saved.q); camera.updateMatrixWorld(); }
    // マウスで動かす視点の位置は、下げる前に戻す（下げる量は毎フレーム、視点の位置から決め直す）
    if (lowered) { camera.position.y += lowered; camera.updateMatrixWorld(); }
  }

  // 水平線を下げた分（レンズを上にずらした分）、描くときだけ目を下げる量（m）。部屋の手前の面での画面の枠が、ずらす前と同じになるようにする
  // （レンズだけずらすと、手前の面の上の縁より上の、部屋の外が写る）。部屋の中にいるとき（手前の面より奥）は、どこを見ても部屋の面が写るので下げない
  function horizonDrop(): number {
    const shift = camera.projectionMatrix.elements[9]; // 2 × 水平線の高さ − 1
    if (shift <= 0) return 0;
    const ahead = camera.position.z; // 部屋の手前の面（z = 0）までの距離。z が正なら部屋の外（手前）にいる
    if (ahead <= 0) return 0;
    const tanHalf = 1 / Math.max(1e-6, camera.projectionMatrix.elements[5]);
    return Math.min(camera.position.y - 0.05, ahead * shift * tanHalf);
  }

  // ---- 合わせるための線：部屋の辺・床の格子・窓・スクリーン・ライトの位置を、カメラから見た位置に描く ----
  // 太陽と月の 1 日の通り道（現地の日付・場所ごとに 10 分おきに求めて覚えておく）
  let skyPaths: { key: string; dayStart: number; sun: [number, number][]; moon: [number, number][] } | null = null;
  function pathsFor(w: NonNullable<RoomInput['where']>): NonNullable<typeof skyPaths> {
    const off = w.utcOffsetMinutes * 60_000;
    const dayStart = Math.floor((w.date.getTime() + off) / 86_400_000) * 86_400_000 - off;
    const key = `${dayStart}|${w.latitude}|${w.longitude}`;
    if (skyPaths?.key === key) return skyPaths;
    const sun: [number, number][] = [], moon: [number, number][] = [];
    for (let m = 0; m <= 1440; m += 10) {
      const d = new Date(dayStart + m * 60_000);
      const sp = sunPosition(d, w.latitude, w.longitude);
      const mp = moonPosition(d, w.latitude, w.longitude);
      sun.push([sp.azimuth, sp.altitude]);
      moon.push([mp.azimuth, mp.altitude]);
    }
    return (skyPaths = { key, dayStart, sun, moon });
  }

  function drawGuides(settings: RoomRenderSettings, input?: RoomInput): void {
    if (!guide) return;
    const sky = !!settings.debugSky && !!input?.where;
    if (!guideOpts.show && !sky) {
      if (guideDrawn) { guide.getContext('2d')?.clearRect(0, 0, guide.width, guide.height); guideDrawn = false; }
      return;
    }
    const dpr = devicePixelRatio;
    const cw = Math.max(1, Math.round(guide.clientWidth * dpr)), ch = Math.max(1, Math.round(guide.clientHeight * dpr));
    if (guide.width !== cw || guide.height !== ch) { guide.width = cw; guide.height = ch; }
    const g = guide.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, cw, ch);
    guideDrawn = true;
    const inv = camera.matrixWorldInverse, proj = camera.projectionMatrix, near = camera.near;
    const toView = (p: THREE.Vector3): THREE.Vector3 => p.clone().applyMatrix4(inv);
    const toPx = (v: THREE.Vector3): [number, number] => {
      const c = v.clone().applyMatrix4(proj);
      return [(c.x * 0.5 + 0.5) * cw, (0.5 - c.y * 0.5) * ch];
    };
    // 目の後ろに回る部分は、近い面で切ってから描く
    const line = (a: THREE.Vector3, b: THREE.Vector3): void => {
      let va = toView(a), vb = toView(b);
      const za = -va.z - near, zb = -vb.z - near;
      if (za < 0 && zb < 0) return;
      if (za < 0) va = va.clone().lerp(vb, za / (za - zb));
      else if (zb < 0) vb = vb.clone().lerp(va, zb / (zb - za));
      const [px0, py0] = toPx(va), [px1, py1] = toPx(vb);
      g.moveTo(px0, py0);
      g.lineTo(px1, py1);
    };
    const V = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);
    const stroke = (color: string, width: number, draw: () => void): void => {
      g.beginPath();
      draw();
      g.strokeStyle = color;
      g.lineWidth = width * dpr;
      g.stroke();
    };
    if (sky) drawSky(g, cw, ch, dpr, settings, input!);
    if (!guideOpts.show) return;
    const x0 = -W / 2, x1 = W / 2, z0 = 0, z1 = -D;
    // 床の格子
    const step = guideOpts.gridM;
    if (step > 0) {
      stroke('rgba(120, 200, 255, 0.45)', 1, () => {
        for (let x = Math.ceil(x0 / step) * step; x <= x1 + 1e-6; x += step) line(V(x, 0, z0), V(x, 0, z1));
        for (let z = 0; z >= z1 - 1e-6; z -= step) line(V(x0, 0, z), V(x1, 0, z));
      });
    }
    // 部屋の辺（12 本）
    stroke('rgba(255, 255, 255, 0.9)', 2, () => {
      for (const y of [0, H]) {
        line(V(x0, y, z0), V(x1, y, z0)); line(V(x0, y, z1), V(x1, y, z1));
        line(V(x0, y, z0), V(x0, y, z1)); line(V(x1, y, z0), V(x1, y, z1));
      }
      for (const [x, z] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]] as const) line(V(x, 0, z), V(x, H, z));
    });
    // 窓
    const wr = core.shared.uWinRect.value, face = core.shared.uWinFace.value;
    stroke('rgba(80, 255, 200, 0.9)', 2, () => {
      const pt = (u: number, v: number): THREE.Vector3 => face === 2 ? V(u, H, v) : V(face === 0 ? x1 : x0, v, u);
      const c = [pt(wr.x, wr.z), pt(wr.y, wr.z), pt(wr.y, wr.w), pt(wr.x, wr.w)];
      for (let i = 0; i < 4; i++) line(c[i]!, c[(i + 1) % 4]!);
    });
    // 2 つ目の窓（天窓＋左の窓のときの天窓）
    if (core.shared.uWin2On.value > 0.5) {
      const r2 = core.shared.uWin2Rect.value;
      stroke('rgba(80, 255, 200, 0.9)', 2, () => {
        const c = [V(r2.x, H, r2.z), V(r2.y, H, r2.z), V(r2.y, H, r2.w), V(r2.x, H, r2.w)];
        for (let i = 0; i < 4; i++) line(c[i]!, c[(i + 1) % 4]!);
      });
    }
    // スクリーン（奥の壁）
    const sr = core.shared.uScreenRect.value;
    stroke('rgba(255, 220, 80, 0.9)', 2, () => {
      const c = [V(sr.x, sr.z, z1), V(sr.y, sr.z, z1), V(sr.y, sr.w, z1), V(sr.x, sr.w, z1)];
      for (let i = 0; i < 4; i++) line(c[i]!, c[(i + 1) % 4]!);
    });
    // ライトの位置（真下の床までの線と、照らす向き）
    const sp = settings.spot;
    stroke('rgba(255, 160, 60, 0.95)', 2, () => {
      for (const light of sp.lights.slice(0, sp.count)) {
        const { pos, dir } = spotPose(light, room);
        line(pos, V(pos.x, 0, pos.z));
        line(pos, pos.clone().addScaledVector(dir, 0.8));
      }
    });
  }

  // 構造を見る（デバッグ）：太陽と月の通り道を、目から見た向き（無限に遠い所）として画面に重ねる。
  // 高度・方位の目盛り、1 日の通り道（1 時間ごとの時刻）、今の位置（方位・高度）、ガラスの面で跳ね返して見える通り道（点線）
  function drawSky(g: CanvasRenderingContext2D, cw: number, ch: number, dpr: number, settings: RoomRenderSettings, input: RoomInput): void {
    const w = input.where!;
    const paths = pathsFor(w);
    const eye = camera.position;
    const inv = camera.matrixWorldInverse, proj = camera.projectionMatrix;
    const dirOf = (az: number, alt: number): THREE.Vector3 => {
      const r = Math.PI / 180, d = (az - facingAzimuth) * r, a = alt * r;
      return new THREE.Vector3(Math.cos(a) * Math.sin(d), Math.sin(a), -Math.cos(a) * Math.cos(d));
    };
    // 向き → 画面の画素（目の後ろなら null）
    const px = (dir: THREE.Vector3): [number, number] | null => {
      const v = eye.clone().addScaledVector(dir, 1000).applyMatrix4(inv);
      if (-v.z < camera.near) return null;
      const c = v.applyMatrix4(proj);
      return [(c.x * 0.5 + 0.5) * cw, (0.5 - c.y * 0.5) * ch];
    };
    const poly = (dirs: (THREE.Vector3 | null)[], color: string, width: number, dash: number[] = []): void => {
      g.beginPath();
      let pen = false;
      for (const d of dirs) {
        const p = d && px(d);
        // 画面の外へ大きく飛ぶ所（目の真横を回る所）はつながない
        if (!p || Math.abs(p[0]) > 4 * cw || Math.abs(p[1]) > 4 * ch) { pen = false; continue; }
        if (pen) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]);
        pen = true;
      }
      g.setLineDash(dash.map((x) => x * dpr));
      g.strokeStyle = color;
      g.lineWidth = width * dpr;
      g.stroke();
      g.setLineDash([]);
    };
    const label = (p: [number, number] | null, text: string, color: string, dx = 6, dy = -6): void => {
      if (!p || p[0] < -50 || p[0] > cw + 50 || p[1] < -20 || p[1] > ch + 20) return;
      g.font = `${12 * dpr}px sans-serif`;
      g.lineWidth = 3 * dpr;
      g.strokeStyle = 'rgba(0, 0, 0, 0.75)';
      g.strokeText(text, p[0] + dx * dpr, p[1] + dy * dpr);
      g.fillStyle = color;
      g.fillText(text, p[0] + dx * dpr, p[1] + dy * dpr);
    };
    const dot = (p: [number, number] | null, color: string, r: number): void => {
      if (!p) return;
      g.beginPath();
      g.arc(p[0], p[1], r * dpr, 0, 2 * Math.PI);
      g.fillStyle = color;
      g.fill();
      g.lineWidth = 1.5 * dpr;
      g.strokeStyle = 'rgba(0, 0, 0, 0.8)';
      g.stroke();
    };
    // 高度・方位の目盛り：地平線（高度 0°）と 10° ごとの高度の線、15° ごとの方位の線（北・東・南・西は名前も）
    const azs: number[] = [];
    for (let a = 0; a <= 360; a += 2) azs.push(a);
    for (let alt = 0; alt <= 80; alt += 10) {
      poly(azs.map((a) => dirOf(a, alt)), alt === 0 ? 'rgba(255, 255, 255, 0.8)' : 'rgba(255, 255, 255, 0.25)', alt === 0 ? 1.5 : 1);
      if (alt > 0) label(px(dirOf(facingAzimuth, alt)), `高度 ${alt}°`, 'rgba(255, 255, 255, 0.8)', 4, -3);
    }
    const NAMES: Record<number, string> = { 0: '北', 90: '東', 180: '南', 270: '西' };
    for (let a = 0; a < 360; a += 15) {
      const alts: number[] = [];
      for (let t = 0; t <= 85; t += 5) alts.push(t);
      poly(alts.map((t) => dirOf(a, t)), 'rgba(255, 255, 255, 0.18)', 1);
      label(px(dirOf(a, 0)), `${NAMES[a] ? NAMES[a] + ' ' : ''}${a}°`, 'rgba(255, 255, 255, 0.85)', 3, 14);
    }
    // 1 日の通り道。地平線より上は実線、下は細い点線。1 時間ごとに点と時刻
    const draw = (pts: [number, number][], color: string, name: string, now: { azimuth: number; altitude: number } | undefined, mirror: number | null): void => {
      const flip = (d: THREE.Vector3): THREE.Vector3 => {
        if (mirror === null) return d;
        const m = d.clone();
        m.setComponent(mirror, -m.getComponent(mirror));
        return m;
      };
      const above = pts.map(([a, h]) => (h >= 0 ? flip(dirOf(a, h)) : null));
      const below = pts.map(([a, h]) => (h < 0 && h > -20 ? flip(dirOf(a, h)) : null));
      poly(above, color, mirror === null ? 2.5 : 1.5, mirror === null ? [] : [6, 4]);
      if (mirror === null) poly(below, color, 1, [2, 4]);
      for (let i = 0; i < pts.length; i += 6) {
        const [a, h] = pts[i]!;
        if (h < 0) continue;
        const p = px(flip(dirOf(a, h)));
        dot(p, color, mirror === null ? 3 : 2);
        if (mirror === null) label(p, `${i / 6}時`, color);
      }
      if (now && now.altitude > -20) {
        const p = px(flip(dirOf(now.azimuth, now.altitude)));
        dot(p, color, mirror === null ? 7 : 5);
        label(p, mirror === null
          ? `${name} 方位 ${now.azimuth.toFixed(0)}°・高度 ${now.altitude.toFixed(1)}°`
          : `ガラスに映る${name}`, color, 10, mirror === null ? 18 : -10);
      }
    };
    // ガラスの面で跳ね返して見える通り道（ガラスにしている面ごと。面に垂直な成分を反転した向き）
    const GLASS_AXIS: Record<string, number> = { right: 0, left: 0, ceiling: 1, front: 2, back: 2 };
    const mirrors = [...new Set(Object.entries(settings.glass).filter(([, on]) => on).map(([f]) => GLASS_AXIS[f]!))];
    for (const m of mirrors) {
      draw(paths.sun, 'rgba(255, 210, 60, 0.75)', '太陽', input.solar.sun, m);
      draw(paths.moon, 'rgba(170, 200, 255, 0.75)', '月', input.moon, m);
    }
    draw(paths.sun, 'rgb(255, 210, 60)', '太陽', input.solar.sun, null);
    draw(paths.moon, 'rgb(170, 200, 255)', '月', input.moon, null);
    // 左上の説明：今の太陽・月の方位と高度、画面のどこにあるか（画面の外なら、正面から見てどちらか）、カメラの向き
    const where = (p: { azimuth: number; altitude: number } | undefined): string => {
      if (!p) return '';
      const rel = ((p.azimuth - facingAzimuth + 540) % 360) - 180; // 正面から右回りに測った角度（−180〜180）
      const q = px(dirOf(p.azimuth, p.altitude));
      const side = Math.abs(rel) > 135 ? '後ろ' : Math.abs(rel) > 45 ? (rel > 0 ? '右' : '左') : '正面';
      const on = q && q[0] >= 0 && q[0] <= cw && q[1] >= 0 && q[1] <= ch;
      return `方位 ${p.azimuth.toFixed(0)}°・高度 ${p.altitude.toFixed(1)}°（正面から${rel >= 0 ? '右' : '左'}へ ${Math.abs(rel).toFixed(0)}°・${side}${on ? '・画面の中' : '・画面の外'}${p.altitude < 0 ? '・地平線の下' : ''}）`;
    };
    const c = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const caz = ((facingAzimuth + (Math.atan2(c.x, -c.z) * 180) / Math.PI) % 360 + 360) % 360;
    const calt = (Math.asin(Math.max(-1, Math.min(1, c.y))) * 180) / Math.PI;
    const lines: [string, string][] = [
      [`太陽：${where(input.solar.sun)}`, 'rgb(255, 210, 60)'],
      [`月：${where(input.moon)}`, 'rgb(170, 200, 255)'],
      [`正面（スクリーンの向き）：方位 ${facingAzimuth}°　カメラの向き：方位 ${caz.toFixed(0)}°・高度 ${calt.toFixed(0)}°`, 'rgb(255, 255, 255)'],
      ['実線＝本物の通り道（点は 1 時間ごと）／点線＝ガラスに映る通り道', 'rgba(255, 255, 255, 0.8)'],
    ];
    lines.forEach(([t, col], i) => label([4 * dpr, (18 + 17 * i) * dpr], t, col, 4, 0));
  }

  /** 合わせるための線の出し方を変える */
  function setGuides(next: GuideOptions): void {
    guideOpts = { ...next };
    if (last) drawGuides(last.settings, last.input);
  }

  /** 今の設定で続けて描き、GPU の処理が終わるまで待って 1 フレームあたりの時間（ms）を測る（その間は描画が止まる） */
  async function benchmark(frames = 60): Promise<number | null> {
    if (!last) return null;
    const { input, settings } = last;
    render(input, settings);
    await renderer.finish();
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) render(input, settings);
    await renderer.finish();
    return (performance.now() - t0) / frames;
  }

  /** マウスで動かしていた視点（パース合わせで見ているときも、その前の視点を返す） */
  function currentView(): RoomView {
    return { camera: freeView.camera.clone(), target: freeView.target.clone() };
  }

  function dispose(): void {
    observer.disconnect();
    controls.dispose();
    renderer.dispose();
    container.removeChild(renderer.canvas);
    guide?.getContext('2d')?.clearRect(0, 0, guide.width, guide.height);
  }

  return {
    camera,
    controls,
    backend,
    setProfiling,
    perf,
    render,
    benchmark,
    resize,
    setResolution,
    setCalibration,
    setGuides,
    /** 絵を描いている canvas（kiosk の tri で、3 つに切って写すのに使う） */
    canvas: renderer.canvas,
    /** 今の計算の大きさ（画素） */
    get renderSize(): { width: number; height: number } { return size; },
    currentView,
    dispose,
    /** 1 画素あたり、これまでに追った光線の本数 */
    get samples(): number { return core.raysPerPixel; },
    /** スポットライトの今の点き具合（0〜1） */
    get spotOn(): number { return core.spotOn; },
    /** 月明かりの今の点き具合（0〜1） */
    get moonOn(): number { return core.moonOn; },
    /** 灯台の光の帯が部屋を向いている度合い（0〜1） */
    get lighthouseFacing(): number { return core.lighthouseFacing; },
    /** 水盤の魚を今すぐはねさせる */
    fishJump(): void { core.fishMotion.jumpNow(); },
    /** 水盤の魚の、次にはねるまでの秒数（魚がいなければ null） */
    get fishToJump(): number | null { return core.fish ? core.fishMotion.secondsToJump() : null; },
    /** 水盤の魚の真ん中の位置（m。y は水面から。魚がいなければ null） */
    get fishPos(): [number, number, number] | null { return core.fish ? core.fishMotion.last?.pos ?? null : null; },
  };
}
