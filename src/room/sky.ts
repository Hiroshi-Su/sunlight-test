import * as THREE from 'three';
import { SKY_LINES, SKY_STARS } from './sky-data.ts';

// 星空の画像（本物の星の並び・星座の線・天の川）。起動時に 1 回だけ作り、シェーダーは光線の向きで読むだけ。
// 1 枚の画像（rgba16float）に 2 つの表を入れる：
//   上の SKY_MAP_H 行：赤経・赤緯の地図（横が赤経 0〜360°、縦が赤緯 −90〜+90°）。R = 天の川の明るさ、G = いちばん近い星座の線までの角度（度）
//   下の行：星の表。天球を立方体の 6 面に分け、1 面を SKY_N × SKY_N に区切る。区切り 1 つに星 1 つ（明るい方）。
//           RG = 区切りの真ん中からのずれ（区切りの幅で −0.5〜0.5）、B = 明るさ（0 = 星なし）、A = 色指数 B−V
// 向きの軸はシェーダーの starField と同じ（x = 赤経 0°、y = 赤経 90°、z = 天の北極）

export const SKY_W = 2048;
export const SKY_MAP_H = 1024;
export const SKY_N = 128;
export const SKY_H = SKY_MAP_H + (6 * SKY_N * SKY_N) / SKY_W;
/** 線までの角度をここで打ち切る（度） */
const LINE_MAX = 1.5;

const RAD = Math.PI / 180;

/** 赤経・赤緯（度）の向き */
function eqDir(ra: number, dec: number): [number, number, number] {
  const c = Math.cos(dec * RAD);
  return [c * Math.cos(ra * RAD), c * Math.sin(ra * RAD), Math.sin(dec * RAD)];
}

/** シェーダーと同じ立方体の面・面の上の位置（−1〜1） */
export function cubeCell(e: [number, number, number]): { face: number; u: number; v: number } {
  const [x, y, z] = e;
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax >= ay && ax >= az) return { face: x > 0 ? 0 : 1, u: y / ax, v: z / ax };
  if (ay >= az) return { face: y > 0 ? 2 : 3, u: x / ay, v: z / ay };
  return { face: z > 0 ? 4 : 5, u: x / az, v: y / az };
}

/** 等級から明るさ（−1 等で 1。差を少し縮めて、暗い星も見えるようにする） */
export function starBrightness(mag: number): number {
  return Math.min(2.5, Math.pow(10, -0.3 * (mag + 1)));
}

// 天の川の模様に使う、なめらかなでたらめ（値ノイズ）
function hash3(x: number, y: number, z: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function noise3(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy), sz = fz * fz * (3 - 2 * fz);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number) => hash3(ix + dx, iy + dy, iz + dz);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), sx), l(c(0, 1, 0), c(1, 1, 0), sx), sy),
    l(l(c(0, 0, 1), c(1, 0, 1), sx), l(c(0, 1, 1), c(1, 1, 1), sx), sy),
    sz,
  );
}
function fbm(x: number, y: number, z: number): number {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < 4; i++) { s += a * noise3(x * f, y * f, z * f); f *= 2.03; a *= 0.5; }
  return s / 0.9375;
}

/**
 * 天の川の明るさ（0〜1.5 くらい）。銀河座標（銀経 l・銀緯 b）で、銀河面に沿った帯・いて座の方の膨らみ・
 * はくちょう座からいて座へ続く暗い筋（グレートリフト）を、でたらめな濃淡で崩して作る（観測した画像ではない）
 */
export function milkyWay(e: [number, number, number]): number {
  // 赤道座標（J2000）から銀河座標へ
  const gx = -0.0548755604 * e[0] - 0.8734370902 * e[1] - 0.4838350155 * e[2];
  const gy = 0.4941094279 * e[0] - 0.44482963 * e[1] + 0.7469822445 * e[2];
  const gz = -0.867666149 * e[0] - 0.1980763734 * e[1] + 0.4559837762 * e[2];
  const l = Math.atan2(gy, gx) / RAD; // −180〜180（0 = 銀河の中心、いて座）
  const b = Math.asin(Math.max(-1, Math.min(1, gz))) / RAD;
  const bulge = Math.exp(-((l / 35) ** 2));
  const w = 5 + 6 * bulge;
  let m = Math.exp(-((b / w) ** 2)) * (0.3 + 0.7 * Math.exp(-((l / 80) ** 2)));
  const n = fbm(gx * 7 + 11, gy * 7, gz * 7);
  m *= 0.35 + 1.2 * n;
  const rift = Math.exp(-(((b - 1.5) / 2.5) ** 2)) * Math.exp(-(((l - 40) / 42) ** 2));
  m *= 1 - 0.75 * rift * (0.5 + n);
  return Math.max(0, m);
}

function cross(a: number[], b: number[]): [number, number, number] {
  return [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
}
const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const angle = (a: number[], b: number[]) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) / RAD;

/** 向き p から、大円の弧 a–b までの角度（度） */
function arcDistance(p: number[], a: number[], b: number[], n: number[]): number {
  const s = dot(p, n);
  const q = [p[0]! - s * n[0]!, p[1]! - s * n[1]!, p[2]! - s * n[2]!];
  if (dot(cross(a, q), n) >= 0 && dot(cross(q, b), n) >= 0) return Math.asin(Math.min(1, Math.abs(s))) / RAD;
  return Math.min(angle(p, a), angle(p, b));
}

/** 星空の画像の中身（half float、RGBA） */
export function buildSkyData(): Uint16Array<ArrayBuffer> {
  const f = new Float32Array(SKY_W * SKY_H * 4);
  const dirs = new Float32Array(SKY_W * SKY_MAP_H * 3);
  for (let y = 0; y < SKY_MAP_H; y++) {
    const dec = ((y + 0.5) / SKY_MAP_H) * 180 - 90;
    for (let x = 0; x < SKY_W; x++) {
      const e = eqDir(((x + 0.5) / SKY_W) * 360, dec);
      const i = y * SKY_W + x;
      dirs.set(e, i * 3);
      f[i * 4 + 1] = LINE_MAX;
    }
  }
  // 天の川はなめらかなので、半分の細かさで求めて間を埋める（作る時間を 1/4 に）
  const MW = SKY_W / 2, MH = SKY_MAP_H / 2;
  const mw = new Float32Array(MW * MH);
  for (let y = 0; y < MH; y++) {
    const dec = ((y + 0.5) / MH) * 180 - 90;
    for (let x = 0; x < MW; x++) mw[y * MW + x] = milkyWay(eqDir(((x + 0.5) / MW) * 360, dec));
  }
  for (let y = 0; y < SKY_MAP_H; y++) {
    const ty = Math.min(MH - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
    const y0 = Math.floor(ty), y1 = Math.min(MH - 1, y0 + 1), wy = ty - y0;
    for (let x = 0; x < SKY_W; x++) {
      const tx = (x + 0.5) / 2 - 0.5;
      const x0 = (Math.floor(tx) + MW) % MW, x1 = (x0 + 1) % MW, wx = tx - Math.floor(tx);
      const a = mw[y0 * MW + x0]! * (1 - wx) + mw[y0 * MW + x1]! * wx;
      const b = mw[y1 * MW + x0]! * (1 - wx) + mw[y1 * MW + x1]! * wx;
      f[(y * SKY_W + x) * 4] = a * (1 - wy) + b * wy;
    }
  }

  // 星座の線：線分ごとに、まわりの画素だけ角度を測る
  for (const pl of SKY_LINES) {
    for (let k = 0; k + 3 < pl.length; k += 2) {
      const ra0 = pl[k]! / 100, de0 = pl[k + 1]! / 100, ra1 = pl[k + 2]! / 100, de1 = pl[k + 3]! / 100;
      const a = eqDir(ra0, de0), b = eqDir(ra1, de1);
      const c = cross(a, b);
      const len = Math.hypot(...c);
      if (len < 1e-9) continue;
      const n = [c[0] / len, c[1] / len, c[2] / len];
      // 弧の上の点を並べて、赤緯・赤経の範囲を決める
      let dMin = 90, dMax = -90;
      const ras: number[] = [];
      for (let t = 0; t <= 16; t++) {
        const s = t / 16;
        const v = [a[0] * (1 - s) + b[0] * s, a[1] * (1 - s) + b[1] * s, a[2] * (1 - s) + b[2] * s];
        const r = Math.hypot(v[0]!, v[1]!, v[2]!);
        const dec = Math.asin(v[2]! / r) / RAD;
        dMin = Math.min(dMin, dec); dMax = Math.max(dMax, dec);
        ras.push(Math.atan2(v[1]!, v[0]!) / RAD);
      }
      dMin -= LINE_MAX; dMax += LINE_MAX;
      const y0 = Math.max(0, Math.floor(((dMin + 90) / 180) * SKY_MAP_H));
      const y1 = Math.min(SKY_MAP_H - 1, Math.ceil(((dMax + 90) / 180) * SKY_MAP_H));
      let xs: number[];
      const polar = Math.max(Math.abs(dMin), Math.abs(dMax)) > 80;
      if (polar) xs = Array.from({ length: SKY_W }, (_, i) => i);
      else {
        // 赤経は 0° をまたぐことがあるので、最初の点からの差で範囲を出す
        const r0 = ras[0]!;
        let lo = 0, hi = 0;
        for (const r of ras) { const d = ((r - r0 + 540) % 360) - 180; lo = Math.min(lo, d); hi = Math.max(hi, d); }
        const m = LINE_MAX / Math.cos(Math.max(Math.abs(dMin), Math.abs(dMax)) * RAD);
        const xa = Math.floor(((r0 + lo - m) / 360) * SKY_W), xb = Math.ceil(((r0 + hi + m) / 360) * SKY_W);
        xs = [];
        for (let x = xa; x <= xb; x++) xs.push(((x % SKY_W) + SKY_W) % SKY_W);
      }
      for (let y = y0; y <= y1; y++) {
        for (const x of xs) {
          const i = y * SKY_W + x;
          const p = [dirs[i * 3]!, dirs[i * 3 + 1]!, dirs[i * 3 + 2]!];
          const d = arcDistance(p, a, b, n);
          if (d < f[i * 4 + 1]!) f[i * 4 + 1] = d;
        }
      }
    }
  }

  // 星の表（明るい順に入れるので、同じ区切りに 2 つ来たら明るい方が残る）
  for (let k = 0; k < SKY_STARS.length; k += 4) {
    const e = eqDir(SKY_STARS[k]! / 100, SKY_STARS[k + 1]! / 100);
    const { face, u, v } = cubeCell(e);
    const gx = (u * 0.5 + 0.5) * SKY_N, gy = (v * 0.5 + 0.5) * SKY_N;
    const cx = Math.min(SKY_N - 1, Math.floor(gx)), cy = Math.min(SKY_N - 1, Math.floor(gy));
    const idx = face * SKY_N * SKY_N + cy * SKY_N + cx;
    const t = (SKY_MAP_H * SKY_W + idx) * 4;
    if (f[t + 2]! > 0) continue;
    f[t] = gx - cx - 0.5;
    f[t + 1] = gy - cy - 0.5;
    f[t + 2] = starBrightness(SKY_STARS[k + 2]! / 100);
    f[t + 3] = SKY_STARS[k + 3]! / 100;
  }

  const out = new Uint16Array(f.length);
  for (let i = 0; i < f.length; i++) out[i] = THREE.DataUtils.toHalfFloat(f[i]!);
  return out;
}

let cached: Uint16Array<ArrayBuffer> | null = null;
/** 星空の画像の中身（1 回だけ作る） */
export function skyData(): Uint16Array<ArrayBuffer> {
  return (cached ??= buildSkyData());
}
