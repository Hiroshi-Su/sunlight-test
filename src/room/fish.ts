// 水盤を泳ぐ魚：3D モデル（glb）の読み込みと、泳ぐ道すじ・はねる動き。
// 体のくねり（尾びれを振る動き）は、頂点を GPU で動かす（Godot の「Animating thousands of fish with MultiMeshInstance3D」の方法。
// 横揺れ・首振り・尾へ伝わる波・ねじれの 4 つを重ねる）。ここでは、魚の位置・向き・尾を振る速さと、はねたときの水しぶきの点を決める。
// 魚は照り返しの計算（重ね合わせ）には入れず、画面に出す段階で描く（動いても照り返しを計算し直さない）

import { type ModelPart, embeddedImages, gltfParts, splitGlb } from './gltf.ts';
import { type LoadedModel, type ModelFile, modelCache } from './model-load.ts';

/** 水盤の魚の設定 */
export interface FishSettings {
  /** 水盤に魚を泳がせる */
  on: boolean;
  /** 使うモデル（src/private/models/ のファイル名。空ならいちばん初めのもの） */
  model: string;
  /** 魚の長さ（m） */
  lengthM: number;
  /** 泳ぐ速さ（m/s） */
  speedMS: number;
  /** はねる間隔（秒） */
  jumpEveryS: number;
  /** はねる高さ（水面から m） */
  jumpHeightM: number;
}

export const FISH_DEFAULTS: FishSettings = { on: false, model: '', lengthM: 0.5, speedMS: 0.35, jumpEveryS: 300, jumpHeightM: 0.35 };

/** 魚の形。長さ 1 にそろえ、頭を +z、背を +y、真ん中を原点に置く */
export type FishMesh = ModelPart;

// ---- glb の読み込み ----

/** glb（glTF のバイナリ）から、初めの材質の形と色の画像を取り出し、向きと大きさをそろえる */
export function parseGlb(buf: ArrayBuffer): FishMesh {
  const { json, bin } = splitGlb(buf);
  const part = gltfParts(json, [bin], embeddedImages(json, [bin]))[0];
  if (!part) throw new Error('glb に形がありません');
  return normalizeFish(part);
}

/**
 * 形の向きと大きさをそろえる：いちばん長い向き（x か z）を長さの向き（z）にし、長さ 1・真ん中を原点にする。
 * 尾びれのある方は、端の 10% の高さ（y の幅）が頭の方より大きいので、そちらを -z（頭を +z）にする。背は +y のまま
 */
export function normalizeFish(m: FishMesh): FishMesh {
  const p = m.positions.slice();
  const n = m.normals.slice();
  const count = p.length / 3;
  const box = (): [number[], number[]] => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k]!, p[i * 3 + k]!); hi[k] = Math.max(hi[k]!, p[i * 3 + k]!); }
    return [lo, hi];
  };
  // x の方が長ければ、y 軸のまわりに 90° 回して z にする（x → z、z → -x）
  let [lo, hi] = box();
  if (hi[0]! - lo[0]! > hi[2]! - lo[2]!) {
    for (const a of [p, n]) for (let i = 0; i < count; i++) { const x = a[i * 3]!, z = a[i * 3 + 2]!; a[i * 3] = -z; a[i * 3 + 2] = x; }
    [lo, hi] = box();
  }
  const len = Math.max(1e-6, hi[2]! - lo[2]!);
  const c = [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2];
  // 両端 10% の高さの幅
  const end = [[Infinity, -Infinity], [Infinity, -Infinity]];
  for (let i = 0; i < count; i++) {
    const t = (p[i * 3 + 2]! - lo[2]!) / len;
    const e = t < 0.1 ? end[0] : t > 0.9 ? end[1] : null;
    if (e) { e[0] = Math.min(e[0]!, p[i * 3 + 1]!); e[1] = Math.max(e[1]!, p[i * 3 + 1]!); }
  }
  const tallLow = end[0]![1]! - end[0]![0]! > end[1]![1]! - end[1]![0]!;
  // 尾が -z 側（低い z の端が高い）ならそのまま。逆なら y 軸のまわりに 180° 回す（x・z の符号を反転）
  const flip = tallLow ? 1 : -1;
  for (let i = 0; i < count; i++) {
    p[i * 3] = (p[i * 3]! - c[0]!) / len * flip;
    p[i * 3 + 1] = (p[i * 3 + 1]! - c[1]!) / len;
    p[i * 3 + 2] = (p[i * 3 + 2]! - c[2]!) / len * flip;
    n[i * 3] = n[i * 3]! * flip;
    n[i * 3 + 2] = n[i * 3 + 2]! * flip;
  }
  return { ...m, positions: p, normals: n };
}

// ---- 泳ぐ道すじとはねる動き ----

/** 魚が泳げる範囲（水盤の水面の四角、床の高さ = 0 から下の深さ） */
export interface FishArea { x0: number; x1: number; z0: number; z1: number; depth: number }

export interface FishPose {
  /** 魚の真ん中の位置（m） */
  pos: [number, number, number];
  /** 頭の向き（長さ 1） */
  fwd: [number, number, number];
  /** 尾を振る位相（rad）と振れ幅の倍率 */
  swimPhase: number;
  beat: number;
  /** 水面より上に出ているか */
  inAir: boolean;
}

/** 水しぶき（水面の波紋の出どころ）。t は起きた時刻（秒） */
export interface Splash { x: number; z: number; t: number; strength: number }

const G = 9.81;
/** はねる前に速さを上げる時間（秒） */
const PREP_S = 0.9;
/** はねた後、もとの速さ・深さに戻す時間（秒） */
const RECOVER_S = 1.6;
/** はねるときの速さの倍率 */
const BURST = 4;

const smooth = (t: number): number => { const x = Math.min(1, Math.max(0, t)); return x * x * (3 - 2 * x); };

/** 水面からの泳ぐ深さの範囲（魚の真ん中の y。上・下） */
export function swimDepthRange(area: FishArea, lengthM: number): [number, number] {
  const top = -(0.22 * lengthM + 0.05);
  const bottom = -(area.depth - 0.25 * lengthM - 0.05);
  if (bottom > top) return [-area.depth / 2, -area.depth / 2];
  return [top, bottom];
}

/** 道すじ：水盤の四角の中の 8 の字（s は道すじの上の位置、rad）。位置と、s での傾き */
export function pathAt(s: number, area: FishArea, lengthM: number): { x: number; z: number; dx: number; dz: number } {
  const margin = Math.max(0.6 * lengthM, 0.25);
  const hx = Math.max(0.02, (area.x1 - area.x0) / 2 - margin);
  const hz = Math.max(0.02, (area.z1 - area.z0) / 2 - margin);
  const cx = (area.x0 + area.x1) / 2, cz = (area.z0 + area.z1) / 2;
  // 長い向きに大きく 8 の字を描く
  if (hx >= hz) return { x: cx + hx * Math.sin(s), z: cz + hz * Math.sin(2 * s), dx: hx * Math.cos(s), dz: 2 * hz * Math.cos(2 * s) };
  return { x: cx + hx * Math.sin(2 * s), z: cz + hz * Math.sin(s), dx: 2 * hx * Math.cos(2 * s), dz: hz * Math.cos(s) };
}

type Phase = 'swim' | 'prep' | 'rise' | 'air' | 'dive' | 'recover';

/**
 * 魚の動き。毎フレーム step で進める（道すじの上の位置・尾の位相・はねる段階を覚えておく）。
 * はねる：決めた間隔ごとに、速さを上げて水面へ上がり、放物線を描いて飛び、また潜る。横の動きはずっと道すじの上なので、水盤の外へは出ない
 */
export class FishMotion {
  private s = 0;
  private phase = 0;
  private t = -1;
  private stage: Phase = 'swim';
  private stageT = 0;
  private nextJump = Infinity;
  private manual = false;
  private y = NaN;
  private vy = 0;
  private vy0 = 0;
  private targetY = 0;
  private pitch = 0;
  private boost = 1;
  /** 最近の水しぶき（新しい順、最大 4） */
  splashes: Splash[] = [];
  /** 最後に求めた姿勢（状態表示に使う） */
  last: FishPose | null = null;

  /** 今すぐはねる（パネルのボタン） */
  jumpNow(): void { this.manual = true; }

  /** 次にはねるまでの秒数（はねている間は 0） */
  secondsToJump(): number { return this.stage === 'swim' ? Math.max(0, this.nextJump - this.t) : 0; }

  step(t: number, area: FishArea, st: FishSettings): FishPose {
    const L = Math.max(0.05, st.lengthM);
    const first = this.t < 0;
    const dt = first ? 0 : Math.min(0.1, Math.max(0, t - this.t));
    this.t = t;
    // はねる時刻：初めは 30 秒後（間隔が短ければその間隔）、そのあとは間隔ごと。間隔を短くしたら、すぐに詰める
    const every = Math.max(5, st.jumpEveryS);
    if (first) this.nextJump = t + Math.min(30, every);
    this.nextJump = Math.min(this.nextJump, t + every);

    const [yTop, yBot] = swimDepthRange(area, L);
    const swimY = (tt: number): number => yTop + (yBot - yTop) * (0.5 + 0.4 * Math.sin(0.19 * tt + 1.0));
    if (Number.isNaN(this.y)) this.y = swimY(t);

    const H = Math.max(0.05, st.jumpHeightM);
    this.stageT += dt;
    const next = (p: Phase): void => { this.stage = p; this.stageT = 0; };
    const P0 = pathAt(this.s, area, L);
    switch (this.stage) {
      case 'swim':
        if (t >= this.nextJump || this.manual) { next('prep'); this.manual = false; this.nextJump = t + every; }
        this.y = swimY(t); this.vy = 0;
        this.boost = 1;
        break;
      case 'prep':
        this.boost = 1 + (BURST - 1) * smooth(this.stageT / PREP_S);
        this.y = swimY(t); this.vy = 0;
        if (this.stageT >= PREP_S) {
          // 水面を出るときの上向きの速さ（はねる高さから）。深さから一定の加速で上がる
          this.vy0 = Math.sqrt(2 * G * H);
          next('rise');
        }
        break;
      case 'rise': {
        this.boost = BURST;
        const d = Math.max(0.01, -this.y);
        const a = this.vy0 * this.vy0 / (2 * d);
        this.vy += a * dt;
        this.y += this.vy * dt;
        if (this.y >= 0 || this.vy >= this.vy0) {
          this.y = 0; this.vy = this.vy0;
          this.splash(P0.x, P0.z, t, 1);
          next('air');
        }
        break;
      }
      case 'air':
        this.boost = BURST;
        this.vy -= G * dt;
        this.y += this.vy * dt;
        if (this.y <= 0 && this.vy < 0) {
          this.y = 0; this.vy = -this.vy0;
          this.targetY = swimY(t + 2);
          this.splash(P0.x, P0.z, t, 1.4);
          next('dive');
        }
        break;
      case 'dive': {
        this.boost = BURST + (1 - BURST) * smooth(this.stageT / 0.8);
        // 潜る深さで止まるように、一定の減速（水の抵抗）
        const d = Math.max(0.01, this.y - this.targetY);
        const dec = this.vy * this.vy / (2 * d);
        this.vy = Math.min(0, this.vy + dec * dt);
        this.y += this.vy * dt;
        if (this.vy > -0.02 || this.y <= this.targetY) { this.vy = 0; next('recover'); }
        break;
      }
      case 'recover':
        this.boost = 1;
        this.y += (swimY(t) - this.y) * Math.min(1, dt / RECOVER_S * 3);
        if (this.stageT >= RECOVER_S) next('swim');
        break;
    }

    // 道すじを一定の速さで進む（s の進み = 速さ / 道すじの傾きの大きさ）
    const speed = Math.max(0.02, st.speedMS) * this.boost;
    const dl = Math.max(1e-3, Math.hypot(P0.dx, P0.dz));
    this.s = (this.s + dt * speed / dl) % (2 * Math.PI * 1000);
    const P = pathAt(this.s, area, L);
    const h = Math.hypot(P.dx, P.dz) || 1;
    // 頭の向き：横は道すじの向き、上下は上下の速さ。上下の傾きは少しなめらかにする（水面を出る瞬間に急に向きが変わらないように）
    const want = Math.atan2(this.vy, speed);
    this.pitch += (want - this.pitch) * (first ? 1 : Math.min(1, dt / 0.08));
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    // 尾を振る速さ：体の長さに対して速いほど速く振る。空中ではあまり振らない
    const inAir = this.stage === 'air';
    const freq = 0.6 + speed / L;
    this.phase = (this.phase + dt * 2 * Math.PI * freq) % (2 * Math.PI * 1000);
    const beat = inAir ? 0.35 : this.boost > 1.01 ? 1.3 : 1;
    return this.last = {
      pos: [P.x, this.y, P.z],
      fwd: [P.dx / h * cp, sp, P.dz / h * cp],
      swimPhase: this.phase,
      beat,
      inAir,
    };
  }

  private splash(x: number, z: number, t: number, strength: number): void {
    this.splashes.unshift({ x, z, t, strength });
    this.splashes.length = Math.min(this.splashes.length, 4);
  }
}

/** 頭の向き・位置・長さから、魚の形（長さ 1、頭 +z・背 +y）を置く行列の列（4×4、列ごと） */
export function fishMatrix(pose: FishPose, lengthM: number): number[] {
  const [fx, fy, fz] = pose.fwd;
  // 形の x = 右 = 上 × 前、形の y = 背、形の z = 前
  let rx = fz, rz = -fx; // (0,1,0) × f = (fz, 0, -fx)
  const rl = Math.hypot(rx, rz) || 1;
  rx /= rl; rz /= rl;
  // 背 = f × r（r の y は 0）
  const bx = fy * rz, by = fz * rx - fx * rz, bz = -fy * rx;
  const L = lengthM;
  return [
    rx * L, 0, rz * L, 0,
    bx * L, by * L, bz * L, 0,
    fx * L, fy * L, fz * L, 0,
    pose.pos[0], pose.pos[1], pose.pos[2], 1,
  ];
}

// ---- モデルの一覧と読み込み ----

/** 読み込めるモデル（fish-files.ts が src/private/models/ の glb を入れる。テストなど、一覧を入れないときは空） */
export const FISH_MODELS: ModelFile[] = [];

const load = modelCache();

/** 読み込んだモデル（形は 1 つにまとめ、向きと大きさをそろえる）。まだなら読み込みを始めて null。id が空か見つからなければ、いちばん初めのモデル */
export function fishModel(id: string, onReady?: () => void): LoadedModel | null {
  return load(FISH_MODELS.find((x) => x.id === id) ?? FISH_MODELS[0], (parts) => parts.slice(0, 1).map(normalizeFish), onReady);
}
