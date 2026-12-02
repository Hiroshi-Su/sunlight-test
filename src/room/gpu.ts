// room モードを WebGPU で描く。シェーダーは WGSL で、計算は WebGL2 版（src/room/gl.ts の GLSL）と同じ。
// 値は src/room/core.ts が決めたものを、1 つの storage バッファにまとめて渡す（並べ方は src/gpu/layout.ts が自動で決める）。
//
// 座標の向きの違い：WebGL の gl_FragCoord は左下が原点、WebGPU の画素の位置は左上が原点。
// 計算は WebGL と同じ向き（下から上）で行い、画像を読み書きするところだけ上下を入れ替える（accumAt・causTex・screenLight）
import { EmptyTargetCache, ROOM_PASSES, type RoomPerfReport, specFlagValues, specializeFlags } from './perf.ts';
import { GpuTimestamps } from '../gpu/webgpu.ts';
import * as THREE from 'three';
import { type Layout, buildLayout, writeLayout } from '../gpu/layout.ts';
import { FULLSCREEN_VS, FullscreenPipeline, type Gpu, MipGenerator, configureCanvas, textureCache } from '../gpu/webgpu.ts';
import { WGSL_SIMPLEX3 } from '../scenes/shader.ts';
import { MAX_DRAW_OBJECTS, CAUSTIC_FACES, CAUSTIC_SIZE, FLOOR_ALBEDO, POOL_ALBEDO, SCREEN_ALBEDO, SCREEN_IMAGE, WALL_ALBEDO, type CausticPass, type RoomCore, type RoomFrame, CURTAIN_DIV, shapeVariant } from './core.ts';
import type { RoomRenderer } from './gl.ts';
import { MAX_BLOBS, MAX_PRISMS, MAX_SHIM_COLORS, MAX_SHIM_PALETTE, MAX_SPOTS, MAX_TEX_PARTS, TEX_SURFACES, type RoomScreenImage } from './model.ts';
import { MAX_FILLETS, MAX_ROOM_PRIMS } from './step.ts';
import { MAX_SHELL_COLUMNS, MAX_SHELL_HOLES } from './step-shell.ts';
import { SKY_H, SKY_W, skyData } from './sky.ts';
import { TEX_LEVELS, TEX_SIZE } from './textures.ts';
import { MODEL_TEX_SIZE } from './model-load.ts';
import { GpuOcean, OCEAN_LODS, OCEAN_N } from './ocean.ts';
import { WATER_ABSORPTION, WATER_IOR, WATER_WGSL } from './water.ts';

const f3 = (n: number): string => n.toFixed(4);
const ACCUM: GPUTextureFormat = 'rgba32float';
const CAUSTIC: GPUTextureFormat = 'r16float';
const SCREEN: GPUTextureFormat = 'rgba8unorm';
const CURTAIN: GPUTextureFormat = 'rgba16float';
/** 描く物ごとの値（置く行列 16 ＋ 4）の大きさと、動的なずらしの単位 */
const OBJ_BYTES = 80;
const OBJ_STRIDE = 256;
/** 水盤の魚・植物の影の画像の大きさ（画素、水盤の四角を覆う） */
export const FISH_SHADOW_SIZE = 1024;

// ---- 全段階で共通の部分：部屋・窓・太陽・空・雲・水面、カメラの光線 ----
const common = /* wgsl */ `
const PI = 3.14159265358979;
const EARTH_R = 6371000.0; // 地球の半径（m）
const EPS = 1e-4;
const IOR = ${WATER_IOR.toFixed(3)};
const WATER_ABS = vec3f(${WATER_ABSORPTION.map(f3).join(', ')});
const OUTSIDE = vec3f(0.02); // 部屋の外（カメラが外にあり、部屋に当たらない方向）
const MAX_SPOTS = ${MAX_SPOTS};
const MAX_PRISMS = ${MAX_PRISMS};
const MAX_BLOBS = ${MAX_BLOBS};
const MAX_SHIM_COLORS = ${MAX_SHIM_COLORS};
const MAX_SHIM_PALETTE = ${MAX_SHIM_PALETTE};
const MAX_ROOM_PRIMS = ${MAX_ROOM_PRIMS};
const MAX_FILLETS = ${MAX_FILLETS};

${WATER_WGSL}

// ---- 水盤と窓の外の海をつなぐ（src/room/gl.ts と同じ）----
// 壁の下が開いているとき（uPoolSea = 2）：海とつながる面までの距離から、海の波が入る割合（0〜1）。遠いほど静まる
fn poolSeaInflow(p: vec2f) -> f32 {
  if (u.uPoolSea < 1.5) { return 0.0; }
  let m = u32(u.uPoolSeaMask + 0.5);
  var dm = 1e9;
  // 窓の帯の部屋（64）：横は帯の手前の端（z = uBand.y）より奥だけがつながるので、手前ではその端までの距離も足す
  let dz = select(0.0, max(p.y - u.uBand.y, 0.0), (m & 64u) != 0u);
  if ((m & 1u) != 0u) { dm = min(dm, length(vec2f(u.uRoomMax.x - p.x, dz))); }
  if ((m & 2u) != 0u) { dm = min(dm, length(vec2f(p.x - u.uRoomMin.x, dz))); }
  if ((m & 16u) != 0u) { dm = min(dm, u.uRoomMax.z - p.y); }
  if ((m & 32u) != 0u) { dm = min(dm, p.y - u.uRoomMin.z); }
  return exp(-max(dm, 0.0) / u.uPoolSeaReach);
}
// 水盤の波（高さ・x・z の傾き）。壁の下が開いているときは、つながる面に近いほど海の波（正弦波）にする
fn poolSurface(p: vec2f) -> vec3f {
  let k = poolSeaInflow(p);
  if (k < 1e-3) { return poolWave(p) + fishRipple(p); }
  return mix(poolWave(p), seaSurface(p, 0.0).xyz, k) + fishRipple(p);
}
// 魚がはねた所から広がる波紋（src/room/gl.ts と同じ）。vec3f(高さ, dh/dx, dh/dz)。輪は広がりながら弱まる
fn fishRippleOne(p: vec2f, r: vec4f) -> vec3f {
  if (r.z < 0.0 || r.w <= 0.0) { return vec3f(0.0); }
  let d = p - r.xy;
  let dist = length(d);
  let R = 0.1 + 0.32 * r.z;  // 輪の半径（m）
  let w = 0.05 + 0.04 * r.z; // 輪の幅（m）
  let x = dist - R;
  let env = exp(-x * x / (w * w));
  if (env < 1e-4) { return vec3f(0.0); }
  let k = 6.2832 / 0.06;     // 波長 6cm
  let a = 0.004 * r.w * exp(-0.5 * r.z) / (1.0 + 4.0 * R);
  let dh = a * env * (-2.0 * x / (w * w) * cos(k * x) - k * sin(k * x));
  let dir = d / max(dist, 1e-4);
  return vec3f(a * env * cos(k * x), dh * dir.x, dh * dir.y);
}
fn fishRipple(p: vec2f) -> vec3f {
  if (u.uFishOn < 0.5) { return vec3f(0.0); }
  return fishRippleOne(p, u.uFishRip0) + fishRippleOne(p, u.uFishRip1);
}
// 水の中を o から向き d に進む光線が、海とつながる面を抜けるまでの距離と、その面（抜けなければ距離 1e9）
fn poolSeaWall(o: vec3f, d: vec3f) -> vec2f {
  let m = u32(u.uPoolSeaMask + 0.5);
  var r = vec2f(1e9, -1.0);
  if (u.uPoolSea < 0.5) { return r; }
  // 窓の帯の部屋（64）：横は帯の手前の端より奥で抜けるときだけ。ガラスの色は帯（奥）のもの
  let bz = select(1e9, u.uBand.y, (m & 64u) != 0u);
  let bf = select(0.0, 5.0, (m & 64u) != 0u);
  if ((m & 1u) != 0u && d.x > 1e-6) { let t = (u.uRoomMax.x - o.x) / d.x; if (t < r.x && o.z + d.z * t < bz) { r = vec2f(t, max(bf, 0.0)); } }
  if ((m & 2u) != 0u && d.x < -1e-6) { let t = (u.uRoomMin.x - o.x) / d.x; if (t < r.x && o.z + d.z * t < bz) { r = vec2f(t, max(bf, 1.0)); } }
  if ((m & 16u) != 0u && d.z > 1e-6) { let t = (u.uRoomMax.z - o.z) / d.z; if (t < r.x) { r = vec2f(t, 4.0); } }
  if ((m & 32u) != 0u && d.z < -1e-6) { let t = (u.uRoomMin.z - o.z) / d.z; if (t < r.x) { r = vec2f(t, 5.0); } }
  return r;
}

// n を軸にした正規直交基底
struct Basis { t: vec3f, b: vec3f }
fn basis(n: vec3f) -> Basis {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let c = n.x * n.y * a;
  return Basis(vec3f(1.0 + s * n.x * n.x * a, s * c, -s * n.x), vec3f(c, s + n.y * n.y * a, -n.y));
}

fn safeDir(d: vec3f) -> vec3f { return select(d, vec3f(1e-8), abs(d) < vec3f(1e-8)); }

// 部屋の内側から出る点（光線が最初に当たる面）。面：0 = +x, 1 = -x, 2 = +y（天井）, 3 = -y（床）, 4 = +z（手前）, 5 = -z（奥・スクリーン）。
// 読み込んだ部屋の形（STEP。uPrimCount > 0）のときは、その面（部屋の中の物は 8 + 向き）。形の面がない所は、外枠の直方体の面（src/room/gl.ts と同じ）
struct Exit { t: f32, face: i32 }
fn meshExit(o: vec3f, d: vec3f, e0: Exit) -> Exit {
  var e = e0;
  // 面をまとめて囲む直方体を、光線が距離 e.t までに通らなければ、どの面にも当たらない
  let id = 1.0 / safeDir(d);
  let t0 = (u.uPrimBoxMin - o) * id;
  let t1 = (u.uPrimBoxMax - o) * id;
  let tn = min(t0, t1);
  let tf = max(t0, t1);
  if (max(max(tn.x, tn.y), max(tn.z, 0.0)) > min(min(tf.x, tf.y), min(tf.z, e.t))) { return e; }
  for (var i = 0; i < MAX_ROOM_PRIMS; i++) {
    if (f32(i) >= u.uPrimCount) { break; }
    let info = u.uPrimInfo[i];
    if (info.z > 0.5) {
      // 軸にそった長方形：厚さ 0 の直方体（uPrimO・uPrimU が両端の角）に入る所
      let a0 = (u.uPrimO[i] - o) * id;
      let a1 = (u.uPrimU[i] - o) * id;
      let n0 = min(a0, a1);
      let f0 = max(a0, a1);
      let ta = max(max(n0.x, n0.y), n0.z);
      if (ta <= min(min(f0.x, f0.y), f0.z) && ta > 1e-5 && ta < e.t) { e = Exit(ta, i32(info.x + 0.5)); }
      continue;
    }
    let e1 = u.uPrimU[i];
    let e2 = u.uPrimV[i];
    let pv = cross(d, e2);
    let det = dot(e1, pv);
    if (abs(det) < 1e-12) { continue; }
    let inv = 1.0 / det;
    let s = o - u.uPrimO[i];
    let a = dot(s, pv) * inv;
    if (a < 0.0 || a > 1.0) { continue; }
    let qv = cross(s, e1);
    let b = dot(d, qv) * inv;
    if (b < 0.0 || b > 1.0 || ((i32(info.y + 0.5) & 1) == 1 && a + b > 1.0)) { continue; }
    let ti = dot(e2, qv) * inv;
    if (ti > 1e-5 && ti < e.t) { e = Exit(ti, i32(info.x + 0.5)); }
  }
  return e;
}
// ---- 式で描く丸み（src/room/gl.ts と同じ）。面の番号は、角の丸み 1024 + 8j + 向き、窓枠の板 1056 + 向き、窓枠の開口の内側 1064 + 向き ----
struct Corner { ok: bool, c: vec2f, r: f32 }
// 窓枠の開口（角の丸い四角）の、点 q（u, v）がある角の丸みの中心と半径
fn rrCorner(q: vec2f) -> Corner {
  let R = u.uFrameRect;
  let hu = q.x > (R.x + R.y) * 0.5;
  let rt = select(u.uFrameRad.z, u.uFrameRad.w, hu);
  let rb = select(u.uFrameRad.x, u.uFrameRad.y, hu);
  var r: f32;
  var cv: f32;
  if (q.y > R.w - rt) { r = rt; cv = R.w - rt; }
  else if (q.y < R.z + rb) { r = rb; cv = R.z + rb; }
  else { return Corner(false, vec2f(0.0), 0.0); }
  let c = vec2f(select(R.x + r, R.y - r, hu), cv);
  return Corner(r > 0.0 && select((q.x < c.x), (q.x > c.x), hu), c, r);
}
fn inRR(q: vec2f) -> bool {
  let R = u.uFrameRect;
  if (q.x < R.x || q.x > R.y || q.y < R.z || q.y > R.w) { return false; }
  let k = rrCorner(q);
  return !k.ok || length(q - k.c) <= k.r;
}
// 開口の中の点 p から向き d に進んで、開口の縁に出るまでの距離
fn rrExit(p: vec2f, d: vec2f) -> f32 {
  let R = u.uFrameRect;
  var tu = 1e9;
  var tv = 1e9;
  if (d.x > 1e-9) { tu = (R.y - p.x) / d.x; } else if (d.x < -1e-9) { tu = (R.x - p.x) / d.x; }
  if (d.y > 1e-9) { tv = (R.w - p.y) / d.y; } else if (d.y < -1e-9) { tv = (R.z - p.y) / d.y; }
  let t = min(tu, tv);
  if (t >= 1e9) { return 1e9; }
  let k = rrCorner(p + d * t);
  if (!k.ok) { return t; }
  let m = p - k.c;
  let a = dot(d, d);
  let b = dot(m, d);
  let disc = b * b - a * (dot(m, m) - k.r * k.r);
  if (disc < 0.0) { return t; }
  return (-b + sqrt(disc)) / a;
}
fn analyticExit(o: vec3f, d: vec3f, e0: Exit) -> Exit {
  var e = e0;
  for (var j = 0; j < MAX_FILLETS; j++) {
    if (f32(j) >= u.uFilletCount) { break; }
    let RR = u.uFilletR[j];
    let eb = u.uFilletB[j];
    let ec = u.uFilletD[j];
    let oc = o - u.uFilletC[j];
    // 軸に垂直な面に写した、円の中心から見た位置と向き（丸みのある側が +）
    let m = vec2f(dot(oc, eb), dot(oc, ec));
    let dd = vec2f(dot(d, eb), dot(d, ec));
    let A = dot(dd, dd);
    if (A < 1e-12) { continue; }
    let B = dot(m, dd);
    let disc = B * B - A * (dot(m, m) - RR.x * RR.x);
    if (disc < 0.0) { continue; }
    // 部屋は円柱の内側なので、円から出る所（大きい方の解）
    let th = (-B + sqrt(disc)) / A;
    if (th <= 1e-5 || th >= e.t) { continue; }
    let h = m + dd * th;
    let ha = dot(o + d * th, u.uFilletA[j]);
    if (h.x <= 0.0 || h.y <= 0.0 || ha < RR.y || ha > RR.z) { continue; }
    e = Exit(th, 1024 + 8 * j + i32(u.uFilletS[j].z + 0.5));
  }
  if (u.uFrameOn > 0.5) {
    let sg = u.uFrameAx.y;
    let zf = u.uFrameZ.x;
    let zb = u.uFrameZ.y;
    let fdir = i32(u.uFrameAx.z + 0.5);
    var pk = dot(o, u.uFrameK);
    let dk = dot(d, u.uFrameK);
    var pq = vec2f(dot(o, u.uFrameU), dot(o, u.uFrameV));
    let dq = vec2f(dot(d, u.uFrameU), dot(d, u.uFrameV));
    var t0 = 0.0;
    if ((pk - zf) * sg > 0.0) {
      // 部屋の側から：板の面に着いた所が開口の外なら板、中なら開口の中を進む
      if (dk * sg >= 0.0) { return e; }
      let tf = (zf - pk) / dk;
      if (tf >= e.t) { return e; }
      let q = pq + dq * tf;
      if (!inRR(q)) {
        if (tf > 1e-5) { e = Exit(tf, 1056 + fdir); }
        return e;
      }
      pq = q;
      pk = zf;
      t0 = tf;
    }
    let te = rrExit(pq, dq);
    let zz = pk + dk * te;
    if ((zz - zb) * sg > 0.0 && (zz - zf) * sg <= 0.0 && t0 + te > 1e-5 && t0 + te < e.t) { e = Exit(t0 + te, 1064 + fdir); }
  }
  return e;
}

// ---- 曲面の部屋（式で描く。src/room/gl.ts と同じ）----
// 面の番号：壁は 1088 + 向き（奥の壁 5・横は +x 側 0 / −x 側 1）、天井は 1098（向き 2）。部材の厚みに当たったときは、それに 16 を足す
// #shell
fn shellSe(q: vec2f) -> f32 {
  let r = max(abs(q) / u.uShellP.xy, vec2f(1e-6));
  return pow(r.x, u.uShellP.z) + pow(r.y, u.uShellP.z) - 1.0;
}
struct ShellH { h: f32, g: vec2f }
fn shellCeil(q: vec2f) -> ShellH {
  let xa = q.x / u.uShellP.x;
  let zb = max(-q.y, 0.0) / u.uShellP.y;
  let zj = vec4f(1.0, zb, zb * zb, zb * zb * zb);
  let dz = vec4f(0.0, 1.0, 2.0 * zb, 3.0 * zb * zb) / -u.uShellP.y;
  let x2 = xa * xa;
  let xi = vec3f(1.0, x2, x2 * x2);
  let dx = vec3f(0.0, 2.0 * xa, 4.0 * x2 * xa) / u.uShellP.x;
  var r = ShellH(0.0, vec2f(0.0));
  for (var i = 0; i < 3; i++) {
    let c = u.uShellC[i];
    r.h += xi[i] * dot(c, zj);
    r.g += vec2f(dx[i] * dot(c, zj), xi[i] * dot(c, dz));
  }
  return r;
}
fn shellPt(which: i32, k: i32) -> f32 {
  if (which == 0) { return u.uShellHole[k >> 2u][k & 3]; }
  return u.uShellWin[k >> 2u][k & 3];
}
// 輪郭（16 か所の値。base は何番目の値から）を |x| = u で読む
fn shellProfile(which: i32, base: i32, uu: f32, hw: f32) -> f32 {
  let s = asin(clamp(uu / hw, 0.0, 1.0)) * (30.0 / PI);
  let i = min(i32(s), 14);
  let f = s - f32(i);
  return mix(shellPt(which, base + i), shellPt(which, base + i + 1), f);
}
// 柱 k の内側の面の s（高さ y で。柱は外へ弓なりに曲がる）
fn shellBow(k: i32, y: f32) -> f32 {
  let c = u.uShellColS[k];
  return max(1.0, c.x + y * (c.y + y * c.z));
}
// p（平面の形の大きさ s の所）が柱の中か。中なら柱の番号、外なら −1
fn shellColumnAt(p: vec3f, s: f32) -> i32 {
  let side = select(-1.0, 1.0, p.x > 0.0);
  let th = atan2(-p.z / u.uShellP.y, abs(p.x) / u.uShellP.x);
  for (var k = 0; k < i32(u.uShellHW.w); k++) {
    let c = u.uShellCol[k];
    if (c.x != side || th < c.y || th > c.z) { continue; }
    let si = shellBow(k, p.y);
    if (s >= si - 1e-3 && s <= si + u.uShellColS[k].w) { return k; }
  }
  return -1;
}
// 天井の穴の中か（正で穴の中）・奥の壁の窓の中か（q = (x, y)）
fn shellHoleF(q: vec2f) -> f32 {
  let uu = abs(q.x);
  var f = -1e3;
  for (var k = 0; k < ${MAX_SHELL_HOLES}; k++) {
    if (f32(k) >= u.uShellQ.w) { break; }
    let hw = u.uShellHW[k];
    if (uu > hw) { f = max(f, hw - uu); continue; }
    f = max(f, min(hw - uu, min(q.y - shellProfile(0, 32 * k, uu, hw), shellProfile(0, 32 * k + 16, uu, hw) - q.y)));
  }
  return f;
}
fn shellWinF(q: vec2f) -> f32 {
  let uu = abs(q.x);
  let hw = u.uShellQ.y;
  if (hw < 0.0) { return -1e3; }
  return min(hw - uu, min(q.y - u.uShellQ.z, shellProfile(1, 0, min(uu, hw), hw) - q.y));
}
fn shellS(q: vec2f) -> f32 { return pow(max(shellSe(q) + 1.0, 0.0), 1.0 / u.uShellP.z); }
fn shellSGrad(q: vec2f, s: f32) -> vec2f {
  let r = abs(q) / u.uShellP.xy;
  let n1 = u.uShellP.z - 1.0;
  return vec2f(pow(r.x, n1) / u.uShellP.x, pow(r.y, n1) / u.uShellP.y) * sign(q) * pow(max(s, 1e-3), -n1);
}
fn shellOpen(face: i32, p: vec3f) -> bool {
  if (face >= 1104) { return false; }
  if (face >= 1096) { return shellHoleF(p.xz) >= 0.0; }
  if (abs(p.x) <= u.uShellP.w) { return shellWinF(p.xy) >= 0.0; }
  if (p.y >= u.uShellQ.x) { return false; }
  return shellColumnAt(p, 1.0) < 0;
}
fn shellNormal(face: i32, p: vec3f) -> vec3f {
  if (face >= 1120) {
    let dr = face & 7;
    if (dr == 2) { let c = shellCeil(p.xz); return normalize(vec3f(-c.g.x, 1.0, -c.g.y)); }
    if (dr == 4) { return vec3f(0.0, 0.0, 1.0); }
    let r = max(abs(p.xz) / u.uShellP.xy, vec2f(1e-6));
    let n1 = u.uShellP.z - 1.0;
    return normalize(vec3f(pow(r.x, n1) / u.uShellP.x * sign(p.x), 0.0, pow(r.y, n1) / u.uShellP.y * sign(p.z)));
  }
  if (face >= 1104) {
    let dr = face & 7;
    let E = 0.005;
    if (dr == 2) {
      let g = vec2f(shellHoleF(p.xz + vec2f(E, 0.0)) - shellHoleF(p.xz - vec2f(E, 0.0)), shellHoleF(p.xz + vec2f(0.0, E)) - shellHoleF(p.xz - vec2f(0.0, E)));
      return normalize(vec3f(g.x, 1e-6, g.y));
    }
    if (dr == 5) {
      let g = vec2f(shellWinF(p.xy + vec2f(E, 0.0)) - shellWinF(p.xy - vec2f(E, 0.0)), shellWinF(p.xy + vec2f(0.0, E)) - shellWinF(p.xy - vec2f(0.0, E)));
      return normalize(vec3f(g, 1e-6));
    }
    if (abs(p.y - u.uShellQ.x) < 2e-3) { return vec3f(0.0, -1.0, 0.0); }
    let side = select(-1.0, 1.0, p.x > 0.0);
    let X = abs(p.x) / u.uShellP.x;
    let Z = -p.z / u.uShellP.y;
    let th = atan2(Z, X);
    let s = shellS(p.xz);
    let rr = length(p.xz);
    let gth = normalize(vec3f(-side * Z / u.uShellP.x, 0.0, -X / u.uShellP.y));
    var best = 1e9;
    var n = vec3f(0.0, 1.0, 0.0);
    for (var k = 0; k < i32(u.uShellHW.w); k++) {
      let c = u.uShellCol[k];
      if (c.x != side) { continue; }
      if (abs(th - c.y) * rr < best) { best = abs(th - c.y) * rr; n = -gth; }
      if (abs(th - c.z) * rr < best) { best = abs(th - c.z) * rr; n = gth; }
      if (th >= c.y && th <= c.z) {
        let w = u.uShellColS[k];
        let dIn = abs(s - shellBow(k, p.y)) * u.uShellP.x;
        if (dIn < best) {
          best = dIn;
          let gs = shellSGrad(p.xz, s);
          n = -normalize(vec3f(gs.x, -(w.y + 2.0 * w.z * p.y), gs.y));
        }
      }
    }
    return n;
  }
  if (face >= 1096) {
    let c = shellCeil(p.xz);
    return normalize(vec3f(c.g.x, -1.0, c.g.y));
  }
  let r = abs(p.xz) / u.uShellP.xy;
  let n1 = u.uShellP.z - 1.0;
  let gr = vec2f(pow(r.x, n1) / u.uShellP.x, pow(r.y, n1) / u.uShellP.y) * sign(p.xz);
  return -normalize(vec3f(gr.x, 0.0, gr.y));
}
// 部材の立体（src/room/gl.ts の shellMember・shellSolid と同じ）
fn shellMember(p: vec3f, d: vec3f, ds: f32, sp: f32) -> f32 {
  let side = select(-1.0, 1.0, p.x > 0.0);
  var best = -1.0;
  if (d.y > 1e-5) {
    let tb = (u.uShellQ.x - p.y) / d.y;
    if (shellS((p + d * tb).xz) <= u.uShellBeam.y) { best = tb; }
  }
  for (var k = 0; k < i32(u.uShellHW.w); k++) {
    let c = u.uShellCol[k];
    let w = u.uShellColS[k];
    if (c.x != side) { continue; }
    for (var j = 0; j < 2; j++) {
      let th = select(c.z, c.y, j == 0);
      let n = vec3f(side * sin(th) / u.uShellP.x, 0.0, cos(th) / u.uShellP.y);
      let dn = dot(n, d);
      if (abs(dn) < 1e-7) { continue; }
      let tp = -dot(n, p) / dn;
      if (tp <= 1e-5 || (best >= 0.0 && tp >= best)) { continue; }
      let q = p + d * tp;
      if (q.x * side <= 0.0 || q.z > 0.0 || q.y < 0.0 || q.y > u.uShellQ.x) { continue; }
      let sq = shellS(q.xz);
      let si = shellBow(k, q.y);
      if (sq < si - 1e-3 || sq > si + w.w) { continue; }
      best = tp;
    }
    let A = -w.z * d.y * d.y;
    let B = ds - d.y * (w.y + 2.0 * w.z * p.y);
    let C = sp - (w.x + p.y * (w.y + p.y * w.z));
    if (C >= 0.0) { continue; }
    var ti: f32;
    if (abs(A) < 1e-8) { ti = -C / B; } else {
      let disc = B * B - 4.0 * A * C;
      if (disc < 0.0) { continue; }
      let sq = sqrt(disc);
      let r1 = (-B - sq) / (2.0 * A);
      let r2 = (-B + sq) / (2.0 * A);
      ti = select(max(r1, r2), min(r1, r2), min(r1, r2) > 0.0);
    }
    if (ti <= 1e-5 || (best >= 0.0 && ti >= best)) { continue; }
    var q = p + d * ti;
    ti -= (shellS(q.xz) - shellBow(k, q.y)) / max(ds - d.y * (w.y + 2.0 * w.z * q.y), 1e-4);
    q = p + d * ti;
    let th = atan2(-q.z / u.uShellP.y, abs(q.x) / u.uShellP.x);
    if (ti <= 1e-5 || th < c.y || th > c.z || q.y < 0.0 || q.y > u.uShellQ.x) { continue; }
    best = ti;
  }
  return best;
}
// 窓の縁（which = 1）・床の穴の縁（which = 0）までの符号付きの距離。select は両方を計算するので、if で片方だけ求める
fn shellEdgeF(p: vec3f, which: i32) -> f32 {
  if (which == 0) { return shellHoleF(p.xz); }
  return shellWinF(p.xy);
}
fn shellSolid(o: vec3f, d: vec3f, e0: Exit) -> Exit {
  let p = o + d * e0.t;
  let which = select(select(2, 1, abs(p.x) <= u.uShellP.w), 0, e0.face >= 1096);
  var L: f32;
  var ds = 0.0;
  var sp = 1.0;
  if (which == 0) {
    let c = shellCeil(p.xz);
    L = max(c.h + u.uShellT.x - p.y, 0.0) / max(d.y - dot(c.g, d.xz), 1e-3);
  } else {
    let r = abs(p.xz) / u.uShellP.xy;
    let n1 = u.uShellP.z - 1.0;
    ds = dot(vec2f(pow(r.x, n1) / u.uShellP.x, pow(r.y, n1) / u.uShellP.y) * sign(p.xz), d.xz);
    if (ds <= 1e-4) { return e0; }
    sp = max(shellS(p.xz), 1.0);
    L = max(u.uShellT.w - sp, 0.0) / ds;
  }
  var e = -1.0;
  if (which < 2) {
    // 縁から十分遠ければ確かめない。確かめる所の数は、厚みの中で横に進む長さ 6cm ごとに 1 つ（src/room/gl.ts と同じ）
    var a = 0.0;
    let f0 = shellEdgeF(p, which);
    if (f0 < 0.0) { return e0; }
    let travel = L * length(select(d.xy, d.xz, which == 0));
    if (f0 <= 2.0 * travel + 0.01) {
      let N = clamp(i32(ceil(travel / 0.06)), 1, i32(u.uShellIt.z));
      for (var k = 1; k <= N; k++) {
        let tk = L * f32(k) / f32(N);
        let q = p + d * tk;
        if (shellEdgeF(q, which) < 0.0) {
          var b = tk;
          // カメラの光線だけ縁を詰める
          for (var j = 0; j < select(0, i32(u.uShellIt.w), gPrecise); j++) {
            let m = 0.5 * (a + b);
            let qm = p + d * m;
            if (shellEdgeF(qm, which) < 0.0) { b = m; } else { a = m; }
          }
          e = max(b, 1e-4);
          break;
        }
        a = tk;
      }
    }
  } else if (shellOpen(e0.face, p)) { e = shellMember(p, d, ds, sp); }
  if (e > 0.0) { return Exit(e0.t + e, e0.face + 16); }
  return e0;
}
// ---- 部屋の外から見る（src/room/gl.ts の shellInterior・shellSolidF・shellOuterFace と同じ）----
fn shellInterior(p: vec3f) -> bool {
  return shellSe(p.xz) < 0.0 && p.z < 0.0 && p.y > u.uRoomMin.y && p.y < shellCeil(p.xz).h;
}
struct SolidF { f: f32, k: i32 }
fn shellSolidF(p: vec3f) -> SolidF {
  let c = shellCeil(p.xz).h;
  let s = shellS(p.xz);
  let A = u.uShellP.x;
  let uu = abs(p.x);
  let top = c + u.uShellT.x - p.y;
  let fz = -p.z;
  var best = min(min(min((1.0 - s) * A, p.y - c), min(top, -shellHoleF(p.xz))), fz);
  var k = 0;
  var f = min(min(min((s - 1.0) * A, (u.uShellT.w - s) * A), min(p.y, top)), min(u.uShellP.w + 0.08 - uu, -shellWinF(p.xy)));
  if (f > best) { best = f; k = 1; }
  f = min(min(min((s - 1.0) * A, (u.uShellBeam.y - s) * A), min(p.y - u.uShellQ.x, top)), min(uu - u.uShellP.w, fz));
  if (f > best) { best = f; k = 3; }
  let side = select(-1.0, 1.0, p.x > 0.0);
  let th = atan2(-p.z / u.uShellP.y, uu / u.uShellP.x);
  let rr = length(p.xz);
  for (var i = 0; i < i32(u.uShellHW.w); i++) {
    let cc = u.uShellCol[i];
    if (cc.x != side) { continue; }
    let si = shellBow(i, p.y);
    f = min(min(min((th - cc.y) * rr, (cc.z - th) * rr), min((s - si) * A, (si + u.uShellColS[i].w - s) * A)), min(min(p.y, top), fz));
    if (f > best) { best = f; k = 2 + 4 * i; }
  }
  return SolidF(best, k);
}
fn shellOuterFace(q: vec3f, k: i32) -> i32 {
  let c = shellCeil(q.xz).h;
  let s = shellS(q.xz);
  let A = u.uShellP.x;
  let uu = abs(q.x);
  let top = c + u.uShellT.x - q.y;
  let fz = -q.z;
  let wall = 1088 + select(select(1, 0, q.x > 0.0), 5, uu <= u.uShellP.w);
  if (k == 0) {
    let h = -shellHoleF(q.xz);
    let bot = q.y - c;
    let m = min(min(min((1.0 - s) * A, bot), min(top, h)), fz);
    if (m == top) { return 1122; }
    if (m == fz) { return 1124; }
    if (m == h) { return 1114; }
    if (m == bot) { return 1098; }
    return wall + 32;
  }
  if (k == 1) {
    let w = -shellWinF(q.xy);
    let inn = (s - 1.0) * A;
    let m = min(min((u.uShellT.w - s) * A, w), min(top, inn));
    if (m == top) { return 1122; }
    if (m == w) { return 1109; }
    if (m == inn) { return 1093; }
    return 1125;
  }
  if (k == 3) {
    let bot = q.y - u.uShellQ.x;
    let m = min(min((u.uShellBeam.y - s) * A, bot), min(top, fz));
    if (m == top) { return 1122; }
    if (m == fz) { return 1124; }
    if (m == bot) { return wall + 16; }
    return wall + 32;
  }
  let i = (k - 2) >> 2u;
  let outS = shellBow(i, q.y) + u.uShellColS[i].w - s;
  if (outS * A < 0.01) { return wall + 32; }
  if (top < 0.01) { return 1122; }
  return wall + 16;
}
fn shellWallFace(p: vec3f) -> i32 { return 1088 + select(select(1, 0, p.x > 0.0), 5, abs(p.x) <= u.uShellP.w); }
fn shellExit(o: vec3f, d: vec3f, e0: Exit) -> Exit {
  var e = e0;
  if (shellSe(o.xz) >= 0.0) { return Exit(1e-5, shellWallFace(o)); }
  // 奥の壁のいちばん奥は外枠の奥の面に接するので、壁の面の上（わずかに内側）も壁に当たったとする（src/room/gl.ts と同じ）
  if (shellSe(o.xz + d.xz * e.t) > -1e-4) {
    let n = u.uShellP.z;
    let n1 = n - 1.0;
    var tw = e.t;
    // 超楕円を囲む楕円から始めて 4 回（src/room/gl.ts と同じ）
    let ea = u.uShellP.xy * exp2(0.5 - 1.0 / n);
    let eo = o.xz / ea;
    let ed = d.xz / ea;
    let qa = dot(ed, ed);
    let qb = dot(eo, ed);
    let qd = qb * qb - qa * (dot(eo, eo) - 1.0);
    if (qd > 0.0 && qa > 1e-12) { tw = min(tw, (-qb + sqrt(qd)) / qa); }
    for (var k = 0; k < 4; k++) {
      let q = o.xz + d.xz * tw;
      let r = max(abs(q) / u.uShellP.xy, vec2f(1e-6));
      let rn1 = vec2f(pow(r.x, n1), pow(r.y, n1));
      let f = dot(rn1, r) - 1.0;
      let df = n * dot(rn1 / u.uShellP.xy * sign(q), d.xz);
      if (df <= 1e-9) { break; }
      tw -= f / df;
    }
    e = Exit(tw, shellWallFace(o + d * tw));
  }
  let pe = o + d * e.t;
  let he = pe.y - shellCeil(pe.xz).h;
  if (he > 0.0) {
    var a = 0.0;
    var fa = o.y - shellCeil(o.xz).h;
    var b = e.t;
    var fb = he;
    if (fa >= 0.0) { return Exit(1e-5, 1098); }
    for (var k = 1; k < 3; k++) {
      let tk = e.t * f32(k) / 3.0;
      let pk = o + d * tk;
      let fk = pk.y - shellCeil(pk.xz).h;
      if (fk > 0.0) { b = tk; fb = fk; break; }
      a = tk;
      fa = fk;
    }
    var tc = a - fa * (b - a) / (fb - fa);
    for (var k = 0; k < 3; k++) {
      let pm = o + d * tc;
      let c = shellCeil(pm.xz);
      let fm = pm.y - c.h;
      let df = d.y - dot(c.g, d.xz);
      if (fm > 0.0) { b = tc; } else { a = tc; }
      let tn = tc - fm / df;
      tc = select(0.5 * (a + b), tn, abs(df) > 1e-9 && tn >= a && tn <= b);
    }
    e = Exit(tc, 1098);
  }
  return e;
}
// #end

fn exitRoom(o: vec3f, d: vec3f) -> Exit {
  let dd = safeDir(d);
  let bound = mix(u.uRoomMin, u.uRoomMax, step(vec3f(0.0), dd));
  let t = (bound - o) / dd;
  var e: Exit;
  if (t.x <= t.y && t.x <= t.z) { e = Exit(t.x, select(1, 0, dd.x > 0.0)); }
  else if (t.y <= t.z) { e = Exit(t.y, select(3, 2, dd.y > 0.0)); }
  else { e = Exit(t.z, select(5, 4, dd.z > 0.0)); }
  // #shapes
  if (u.uFilletCount + u.uFrameOn > 0.5) { e = analyticExit(o, d, e); }
  // #end
  // #shell
  e = shellExit(o, d, e);
  // #end
  if (u.uPrimCount > 0.5) { return meshExit(o, d, e); }
  return e;
}
// 面の向き（部屋の中の物 8〜13、向きを面ごとに持つ面 16 + 8i + 向き、式で描く丸み 1024〜 は、いちばん近い向きの番号 0〜5 に）。
// どの面の番号も、8 で割った余りが向きの番号（src/room/gl.ts と同じ）
fn dirOf(face: i32) -> i32 { return face & 7; }

// 面の平面（面の外側まで広げたもの）との交点までの距離
fn planeT(face: i32, o: vec3f, d: vec3f) -> f32 {
  let dd = safeDir(d);
  if (face == 0) { return (u.uRoomMax.x - o.x) / dd.x; }
  if (face == 1) { return (u.uRoomMin.x - o.x) / dd.x; }
  if (face == 2) { return (u.uRoomMax.y - o.y) / dd.y; }
  if (face == 3) { return (u.uRoomMin.y - o.y) / dd.y; }
  if (face == 4) { return (u.uRoomMax.z - o.z) / dd.z; }
  return (u.uRoomMin.z - o.z) / dd.z;
}

// 面の上の位置を 0〜1 の座標に（光の揺らぎの画像を読み書きするため。v は下が 0）
fn faceUV(face0: i32, p: vec3f) -> vec2f {
  let face = dirOf(face0);
  let q = (p - u.uRoomMin) / (u.uRoomMax - u.uRoomMin);
  if (face == 0 || face == 1) { return vec2f(q.z, q.y); }
  if (face == 2 || face == 3) { return vec2f(q.x, q.z); }
  return vec2f(q.x, q.y);
}

// 面の点 p での、部屋の内側を向く向き。向きを面ごとに持つ面（16 + i）は、斜めの面なら 2 辺の外積、丸みの面なら丸みの中心から出す（src/room/gl.ts と同じ）
fn inwardNormal(face: i32, p: vec3f) -> vec3f {
  // #shell
  if (face >= 1088) { return shellNormal(face, p); }
  // #end
  // #noshapes
  return axisNormal(dirOf(face));
  // #end
  // #shapes
  if (face < 16) { return axisNormal(dirOf(face)); }
  if (face >= 1064) {
    // 開口の内側：角の丸みなら中心へ、まっすぐな縁なら開口の中へ向く
    let q = vec2f(dot(p, u.uFrameU), dot(p, u.uFrameV));
    let k = rrCorner(q);
    var n2: vec2f;
    if (k.ok) { n2 = normalize(k.c - q); }
    else {
      let R = u.uFrameRect;
      let dist = vec4f(q.x - R.x, R.y - q.x, q.y - R.z, R.w - q.y);
      let mn = min(min(dist.x, dist.y), min(dist.z, dist.w));
      if (mn == dist.x) { n2 = vec2f(1.0, 0.0); } else if (mn == dist.y) { n2 = vec2f(-1.0, 0.0); } else if (mn == dist.z) { n2 = vec2f(0.0, 1.0); } else { n2 = vec2f(0.0, -1.0); }
    }
    return n2.x * u.uFrameU + n2.y * u.uFrameV;
  }
  if (face >= 1056) { return axisNormal(dirOf(face)); }
  if (face >= 1024) {
    // 角の丸み：円柱の軸へ向く
    let j = (face - 1024) >> 3u;
    var n = u.uFilletC[j] - p;
    n -= u.uFilletA[j] * dot(n, u.uFilletA[j]);
    return normalize(n);
  }
  let i = (face - 16) >> 3u;
  let code = i32(u.uPrimInfo[i].y + 0.5) >> 1u;
  var n = normalize(cross(u.uPrimU[i], u.uPrimV[i]));
  if (dot(n, axisNormal(code & 7)) < 0.0) { n = -n; }
  let kind = (code >> 3u) & 7;
  if (kind < 2) { return n; }
  var r = p - u.uPrimN[i];
  if (kind == 2) { r.x = 0.0; } else if (kind == 3) { r.y = 0.0; } else if (kind == 4) { r.z = 0.0; }
  let c = normalize(r) * select(1.0, -1.0, (code >> 6u) == 1);
  return select(n, c, dot(c, n) > 0.2);
  // #end
}

fn axisNormal(face: i32) -> vec3f {
  if (face == 0) { return vec3f(-1.0, 0.0, 0.0); }
  if (face == 1) { return vec3f(1.0, 0.0, 0.0); }
  if (face == 2) { return vec3f(0.0, -1.0, 0.0); }
  if (face == 3) { return vec3f(0.0, 1.0, 0.0); }
  if (face == 4) { return vec3f(0.0, 0.0, -1.0); }
  return vec3f(0.0, 0.0, 1.0);
}

fn inWindow1(face: i32, p: vec3f) -> bool {
  if (face != i32(u.uWinFace)) { return false; }
  let uv = select(p.zy, p.xz, face == 2);
  return uv.x > u.uWinRect.x && uv.x < u.uWinRect.y && uv.y > u.uWinRect.z && uv.y < u.uWinRect.w;
}

// 2 つ目の窓（天窓＋左の窓のときの天窓）
fn inWindow2(face: i32, p: vec3f) -> bool {
  return u.uWin2On > 0.5 && face == 2 && p.x > u.uWin2Rect.x && p.x < u.uWin2Rect.y && p.z > u.uWin2Rect.z && p.z < u.uWin2Rect.w;
}

// ガラスの壁（src/room/gl.ts と同じ）
// R の部分（式で描く角の丸み 1024 + 8j + 向き）を窓にするときも、穴として扱う
fn isOpen(face: i32) -> bool {
  if (face < 8) { return (u32(u.uOpenMask + 0.5) & (1u << u32(face))) != 0u; }
  return face >= 1024 && face < 1056 && (u32(u.uFilletOpen + 0.5) & (1u << u32((face - 1024) >> 3u))) != 0u;
}
// 窓の帯の中か（src/room/gl.ts と同じ）
fn inBand(face: i32, p: vec3f) -> bool {
  let wall = face == 0 || face == 1 || face == 5 || (face >= 1024 && face < 1056);
  if (!wall || p.z >= u.uBand.y || p.y <= u.uBand.z || p.y >= u.uBand.w) { return false; }
  let r = select(u.uBandR.y, u.uBandR.x, p.y > 0.5 * (u.uBand.z + u.uBand.w));
  let c = vec2f(u.uBand.y - r, clamp(p.y, u.uBand.z + r, u.uBand.w - r));
  return p.z <= c.x || distance(vec2f(p.z, p.y), c) <= r;
}
// 窓の帯のうち、窓枠の穴の中（ガラスの入る所）
fn inBandHole(face: i32, p: vec3f) -> bool { return inBand(face, p) && p.z < u.uBandF.x && p.y > u.uBandF.y && p.y < u.uBandF.z; }
fn isGlass(face: i32, p: vec3f) -> bool {
  // #shell
  if (face >= 1088) { return (u32(u.uGlassMask + 0.5) & (1u << u32(dirOf(face)))) != 0u && shellOpen(face, p); }
  // #end
  // #band
  // 窓の帯のある部屋：帯だけがガラス（src/room/gl.ts と同じ。先頭で抜ける形にしない）
  // 開口のうち、窓枠の穴の中がガラス。パネルの「ガラスの壁」の「奥」で帯全体を切り替える（src/room/gl.ts と同じ）
  return (u32(u.uGlassMask + 0.5) & 32u) != 0u && inBandHole(face, p);
  // #end
  // #noband
  return face < 8 && (u32(u.uGlassMask + 0.5) & (1u << u32(face))) != 0u && !isOpen(face) && !inWindow1(face, p) && !inWindow2(face, p);
  // #end
}

fn inWindow(face: i32, p: vec3f) -> bool {
  // #shell
  if (face >= 1088) { return shellOpen(face, p); }
  // #end
  // #band
  // 窓の帯の窓枠の穴は、ガラスがあってもなくても外へ抜ける（src/room/gl.ts と同じ）
  return inWindow1(face, p) || inWindow2(face, p) || isOpen(face) || inBandHole(face, p);
  // #end
  // #noband
  return inWindow1(face, p) || inWindow2(face, p) || isOpen(face) || isGlass(face, p);
  // #end
}
fn windowIndex(face: i32, p: vec3f) -> i32 {
  if (inWindow2(face, p)) { return 2; }
  if (inWindow1(face, p)) { return 1; }
  return 0;
}

// ---- ガラスの表面の形とプリズム（src/room/gl.ts と同じ）----
var<private> GLASS_W: array<vec3f, 6> = array<vec3f, 6>(vec3f(0.3, 1.0, 0.0), vec3f(1.4, 0.73, 1.7), vec3f(2.5, 1.31, 3.1), vec3f(3.6, 0.58, 4.4), vec3f(4.7, 1.12, 0.9), vec3f(5.6, 0.87, 2.6));
// #band
// 窓の帯のガラスの模様は、帯に沿って測った長さで貼る（src/room/gl.ts の bandArc と同じ）
struct BandArc { u: f32, tu: vec3f }
fn bandArc(p: vec3f) -> BandArc {
  let c = u.uFilletC[0];
  let R = u.uFilletR[0].x;
  let cx = abs(c.x);
  let ax = abs(p.x);
  var r = BandArc(0.0, vec3f(0.0));
  if (p.z >= c.z) { r = BandArc(cx + R * 1.5707963 + (p.z - c.z), vec3f(0.0, 0.0, 1.0)); }
  else if (ax <= cx) { r = BandArc(ax, vec3f(1.0, 0.0, 0.0)); }
  else { let th = atan2(ax - cx, c.z - p.z); r = BandArc(cx + R * th, vec3f(cos(th), 0.0, sin(th))); }
  if (p.x < 0.0) { r.u = -r.u; r.tu.z = -r.tu.z; }
  return r;
}
fn glassUV(f: i32, p: vec3f) -> vec2f { return vec2f(bandArc(p).u, p.y); }
fn glassTu(f: i32, p: vec3f) -> vec3f { return bandArc(p).tu; }
fn glassTv(f: i32, p: vec3f) -> vec3f { return vec3f(0.0, 1.0, 0.0); }
// #end
// #noband
fn glassUV(f: i32, p: vec3f) -> vec2f { return select(select(p.xy, p.xz, f == 2), p.zy, f == 0 || f == 1); }
fn glassTu(f: i32, p: vec3f) -> vec3f { return select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), f == 0 || f == 1); }
fn glassTv(f: i32, p: vec3f) -> vec3f { return select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0), f == 2); }
// #end
struct GlassWave { g: vec2f, H: vec3f }
fn glassWaves(f: i32, q: vec2f) -> GlassWave {
  var r = GlassWave(vec2f(0.0), vec3f(0.0));
  let gw = u.uGlassWaveA[f];
  let kind = gw.x;
  if (kind < 0.5) { return r; }
  let swell = kind > 1.5 && kind < 2.5;
  let m = select(1.0, 3.0, swell);
  for (var i = 0; i < 6; i++) {
    var w = GLASS_W[i];
    if (kind > 2.5) { if (i > 0) { break; } w = vec3f(0.0, 1.0, 0.0); }
    if (swell && i > 2) { break; }
    let k = 6.2832 / (gw.y * w.y * m);
    let kv = k * vec2f(cos(w.x), sin(w.x));
    let a = gw.z * m * select(0.45, 1.0, kind > 2.5);
    let ph = dot(kv, q) + w.z;
    r.g += a * cos(ph) * kv;
    r.H -= a * sin(ph) * vec3f(kv.x * kv.x, kv.y * kv.y, kv.x * kv.y);
  }
  return r;
}
fn glassHue(s: f32) -> vec3f { return clamp(abs(fract(s * 0.8 + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0)); }
fn glassSunFactor(p: vec3f, l: vec3f, caustic: bool) -> vec3f {
  if (u.uGlassMask < 0.5) { return vec3f(1.0); }
  let e = exitRoom(p, l);
  let q = p + l * e.t;
  if (!isGlass(e.face, q)) { return vec3f(1.0); }
  let f = dirOf(e.face); // 曲面の部屋のガラスは、向きの番号の設定を使う
  if (!caustic || u.uGlassWaveA[f].x < 0.5) { return u.uGlassTintF[f]; }
  let uv = glassUV(f, q);
  let prism = u.uGlassWaveB[f].x;
  let ns = select(1, 7, prism > 0.0);
  var sum = vec3f(0.0);
  var wsum = vec3f(0.0);
  for (var j = 0; j < 7; j++) {
    if (j >= ns) { break; }
    let s = select((f32(j) + 0.5) / 7.0, 0.5, ns == 1);
    let dn = 0.5 + 0.012 * prism * (s - 0.5);
    let w0 = glassWaves(f, uv);
    let w1 = glassWaves(f, uv - e.t * dn * w0.g);
    let a = min(e.t, u.uGlassWaveB[f].y / 0.5) * dn;
    let det = (1.0 + a * w1.H.x) * (1.0 + a * w1.H.y) - a * a * w1.H.z * w1.H.z;
    let blur = 3.1416 * e.t * 0.0093 / max(u.uGlassWaveA[f].y, 1e-3);
    let I = mix(1.0, min(1.0 / max(abs(det), 0.06), 8.0), exp(-blur * blur));
    var c = vec3f(1.0);
    if (ns != 1) { c = glassHue(s); }
    sum += c * I;
    wsum += c;
  }
  return u.uGlassTintF[f] * sum / wsum;
}

fn windowPoint(r1: f32, r2: f32) -> vec3f {
  let a = mix(u.uWinRect.x, u.uWinRect.y, r1);
  let b = mix(u.uWinRect.z, u.uWinRect.w, r2);
  let wf = i32(u.uWinFace);
  if (wf == 0) { return vec3f(u.uRoomMax.x, b, a); }
  if (wf == 1) { return vec3f(u.uRoomMin.x, b, a); }
  return vec3f(a, u.uRoomMax.y, b);
}

fn windowOutward() -> vec3f {
  let wf = i32(u.uWinFace);
  if (wf == 0) { return vec3f(1.0, 0.0, 0.0); }
  if (wf == 1) { return vec3f(-1.0, 0.0, 0.0); }
  return vec3f(0.0, 1.0, 0.0);
}

fn onScreen(face: i32, p: vec3f) -> bool {
  return u.uScreenArea > 0.5 && face == 5 && p.x > u.uScreenRect.x && p.x < u.uScreenRect.y && p.y > u.uScreenRect.z && p.y < u.uScreenRect.w;
}

// 面に貼る画像の束（面のまとまりごと：0〜5 = 面の向き、6 = 部屋の中の物。src/room/textures.ts）
@group(0) @binding(14) var texArr: texture_2d_array<f32>;
@group(0) @binding(15) var texS: sampler;

// 面に貼った画像の色（光を返す割合）。貼っていない面は base。画像は部屋の中から見て正しい向き（上が上）になるように貼る。
// lod < 0 なら、見ている所からの距離と面の傾きで縮小の段（ミップマップ）を決める（照り返しの計算では大きな値を渡して平均の色を使う）
// 面がどの STEP の部品のものか（−1 = 部品なし・わからない。src/room/gl.ts と同じ）
fn partOf(face: i32) -> i32 {
  var t = 0.0;
  if (face < 4) { t = u.uPartA[face]; }
  else if (face < 8) { t = select(u.uPartB.y, u.uPartB.x, face == 4); }
  else if (face < 16) { t = u.uPartB.z; }
  else if (face >= 1088) { t = 0.0; }
  else if (face >= 1056) { t = u.uPartB.w; }
  else if (face >= 1024) { t = u.uPartF[(face - 1024) >> 3u]; }
  else { let z = u.uPrimInfo[(face - 16) >> 3u].z; t = select(0.0, -z, z < -0.5); }
  return i32(t + 0.5) - 1;
}
fn texAlbedo(face: i32, p: vec3f, base: vec3f, lod0: f32) -> vec3f {
  if (u.uTexOn < 0.5) { return base; }
  var g = select(select(face, 6, face >= 8), dirOf(face), face >= 1088); // 曲面の部屋の壁・天井は、向きの面の画像
  // STEP の部品ごとの画像があれば、そちらを使う
  let pt = partOf(face);
  if (pt >= 0 && u.uTexA[${TEX_SURFACES.length} + pt].x >= 0.0) { g = ${TEX_SURFACES.length} + pt; }
  let a = u.uTexA[g];
  if (a.x < 0.0) { return base; }
  let d = dirOf(face);
  var uv: vec2f;
  if (d == 0) { uv = vec2f(p.z, -p.y); }
  else if (d == 1) { uv = vec2f(-p.z, -p.y); }
  else if (d == 2) { uv = vec2f(-p.x, p.z); }
  else if (d == 3) { uv = vec2f(p.x, p.z); }
  else if (d == 4) { uv = vec2f(-p.x, -p.y); }
  else { uv = vec2f(p.x, -p.y); }
  // 角の丸み（R）は、曲がりに沿って貼る（横は軸の向きの位置、縦は円弧の長さ）
  if (face >= 1024 && face < 1056) {
    let j = (face - 1024) >> 3u;
    let r = p - u.uFilletC[j];
    uv = vec2f(dot(p, u.uFilletA[j]), u.uFilletR[j].x * atan2(dot(r, u.uFilletD[j]), dot(r, u.uFilletB[j])));
  }
  uv *= a.yz;
  var lod = lod0;
  if (lod < 0.0) {
    let v = p - u.uCamPos;
    let dist = max(length(v), 1e-4);
    let c = max(abs(dot(v / dist, inwardNormal(face, p))), 0.15);
    lod = log2(max(dist * u.uPixAngle / c * max(a.y, a.z) * ${TEX_SIZE}.0, 1e-6));
  }
  lod = clamp(lod, 0.0, ${TEX_LEVELS - 1}.0);
  return min(textureSampleLevel(texArr, texS, uv, i32(a.x), lod).rgb * u.uTexB[g].x, vec3f(0.95));
}

// 面が光を返す割合（反射率）に、パネルの「壁・床・天井の明るさ」を掛ける（src/room/gl.ts と同じ）
fn albedoLod(face: i32, p: vec3f, lod: f32) -> vec3f {
  let d = select(face & 7, face, face < 8);
  let k = select(select(u.uSurfGain.x, u.uSurfGain.z, d == 2), u.uSurfGain.y, d == 3);
  return min(albedoLod0(face, p, lod) * k, vec3f(0.95));
}
fn albedoLod0(face: i32, p: vec3f, lod: f32) -> vec3f {
  // #band
  if (inBand(face, p)) { return vec3f(0.560, 0.600, 0.660); } // 窓枠（src/room/gl.ts と同じ）
  // #end
  if (face == 3) { return texAlbedo(3, p, vec3f(${FLOOR_ALBEDO.toFixed(3)}), lod); }
  if (onScreen(face, p)) { return vec3f(${SCREEN_ALBEDO.toFixed(3)}) * vec3f(0.92, 0.96, 1.05); }
  return texAlbedo(face, p, vec3f(${WALL_ALBEDO.toFixed(3)}), lod);
}
fn albedo(face: i32, p: vec3f) -> vec3f { return albedoLod(face, p, -1.0); }

// 画面に出す段階（見える空）だけ true。「選んだ色のまま」のときは、見える空だけ uViewSky*（部屋を照らす空の光は uSky* のまま）
var<private> gView: bool = false;
// カメラの光線を追っている間だけ true（部材の縁を細かく求める）
var<private> gPrecise: bool = false;
// カメラの光線が、部屋の外から部材の外側の面に当たったとき true（src/room/gl.ts と同じ）
var<private> gExterior: bool = false;
fn skyRadiance(d: vec3f) -> vec3f {
  let t = sqrt(max(d.y, 0.0));
  if (gView) { return mix(u.uViewSkyBottom, u.uViewSkyTop, t); }
  return mix(u.uSkyBottom, u.uSkyTop, t);
}

${WGSL_SIMPLEX3}
// 雲の濃さ（0〜1）。visuals の「光の雲」と同じ作り方を、空の水平な面の上に置く
fn cloudSum(q: vec2f, off: vec3f, octaves: i32) -> f32 {
  var s = 0.0;
  var a = 0.55;
  var f = 1.0;
  for (var i = 0; i < 5; i++) {
    if (i >= octaves) { break; }
    s += a * snoise(vec3f((q + off.xy) * f + vec2f(17.3, -9.1) * f32(i), off.z * (1.0 + 0.35 * f32(i))));
    f *= 2.03;
    a *= 0.5;
  }
  return s;
}
fn cloudCellHash(c: vec2f) -> vec2f { return fract(sin(vec2f(dot(c, vec2f(127.1, 311.7)), dot(c, vec2f(269.5, 183.3)))) * 43758.5453); }
// 雲の群れ方の模様：x = まだら、y = かたまり（src/room/gl.ts と同じ）
fn cloudGroups(q: vec2f, off: vec3f) -> vec2f {
  let p = q + off.xy;
  // 使わない群れ方を飛ばすときは、0 にした方を求めない（src/room/gl.ts と同じ）
  let skip = u.uCloudPerf.z > 0.5;
  var g = 0.0;
  if (!skip || u.uCloudGroup.x > 0.0) { g = snoise(vec3f(p * 0.22 + vec2f(31.7, 5.3), off.z * 0.25)); }
  let c = p * 0.8;
  let i = floor(c);
  let f = c - i;
  var k = 0.0;
  if (skip && u.uCloudGroup.y <= 0.0) { return vec2f(g, k); }
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let o = vec2f(f32(x), f32(y));
      let h = cloudCellHash(i + o);
      let pt = o + 0.2 + 0.6 * h + 0.12 * sin(off.z * 3.0 + 6.2832 * h.yx);
      let r = 0.22 + 0.45 * fract(h.x * 7.31 + h.y * 3.17);
      let a = 0.55 + 0.45 * fract(h.x * 13.7 + h.y * 5.93);
      let dd = length(f - pt) / r;
      k = max(k, a * (1.0 - dd * dd));
    }
  }
  return vec2f(g, k);
}
// 雲の模様（雲の量で切り抜く前の値。0.5 前後）
fn cloudField(q: vec2f, octaves: i32) -> f32 {
  var s = cloudSum(q, u.uCloudOffA, octaves);
  let w = u.uCloudBlend;
  if (w > 0.0) { s = (s * (1.0 - w) + cloudSum(q, u.uCloudOffB, octaves) * w) / sqrt((1.0 - w) * (1.0 - w) + w * w); }
  var d = 0.5 + 0.5 * s * u.uCloudContrast * (1.0 - 0.35 * u.uCloudGroup.y);
  if (u.uCloudGroup.x + u.uCloudGroup.y > 0.0) {
    var e = cloudGroups(q, u.uCloudOffA);
    if (w > 0.0) { e = mix(e, cloudGroups(q, u.uCloudOffB), w); }
    d += 0.45 * u.uCloudGroup.x * e.x + 0.55 * u.uCloudGroup.y * (e.y - 0.24);
  }
  return d;
}
fn cloudDensity(xz: vec2f, octaves: i32) -> f32 {
  // 雲の量でしきい値を決め、それより濃い所を雲にする（量 0 で快晴、1 で全天の雲）。境目は少しぼかす
  let d = cloudField(xz * u.uCloudScale, octaves);
  let th = 0.8 - 0.6 * u.uCloudAmount;
  return smoothstep(th - 0.12, th + 0.12, d);
}
// 日差しが雲を通り抜ける割合
// ---- I：光のカーテン（src/room/gl.ts と同じ）----
// 光の出どころを真上の別の光にしたときは、筋は真下へ降り、すき間を伸ばす向きはパネルの「カーテンの向き」。日差し（太陽・月）は I の影響を受けない
// E・F・G・H・I で使う揺らぎと網目（src/room/gl.ts と同じ。I の真上の光の形にも使う）
fn orgNoise(q: vec2f, t: f32) -> f32 {
  let w = q + 0.6 * vec2f(sin(q.y * 1.7 + t * 0.9), sin(q.x * 1.3 - t * 0.7));
  return 0.5 * sin(w.x * 2.1 + t) + 0.35 * sin(w.y * 2.7 - 1.3 * t + 1.1) + 0.15 * sin((w.x + w.y) * 4.3 + 0.7 * t);
}
fn shimHash(c: vec2f) -> vec2f {
  return fract(sin(vec2f(dot(c, vec2f(127.1, 311.7)), dot(c, vec2f(269.5, 183.3)))) * 43758.5453);
}
fn shimCell(x: vec2f, t: f32) -> f32 {
  let i = floor(x);
  let f = fract(x);
  var d1 = 8.0;
  var d2 = 8.0;
  for (var b = -1; b <= 1; b++) {
    for (var a = -1; a <= 1; a++) {
      let g = vec2f(f32(a), f32(b));
      let r = g + 0.5 + 0.4 * sin(t + 6.2832 * shimHash(i + g)) - f;
      let d = dot(r, r);
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
    }
  }
  return sqrt(d2) - sqrt(d1);
}
// 同じ点のIとHは、ゆがめた座標と網目を共有。フラグメントごとに初期化される。
var<private> gShimValid: bool = false;
var<private> gShimQ: vec2f;
var<private> gShimBase: vec3f;
fn shimBase(q: vec2f) -> vec3f {
  if (gShimValid && all(q == gShimQ)) { return gShimBase; }
  let t = u.uShimShape.w;
  var x = q / u.uShimShape.x;
  if (u.uShimShape.z != 0.0) {
    x += u.uShimShape.z * vec2f(orgNoise(x * 0.5, t), orgNoise(x * 0.5 + 7.3, 1.1 * t));
  }
  gShimQ = q;
  gShimBase = vec3f(x, shimCell(x, t));
  gShimValid = true;
  return gShimBase;
}
fn curtAbove() -> bool { return u.uCurtSrc.x > 0.5; }
// H の網目に沿った幕のぼかし・厚み・平均の明るさ（src/room/gl.ts と同じ）
var<private> gCurtBlur: f32 = 0.0;
fn curtSheetW() -> vec2f { return vec2f(0.01 + 0.12 * (0.75 - u.uCurtShape.z) / 1.5, 0.03 + 0.4 * u.uCurtShape.w); }
fn curtSheetAvg() -> f32 {
  let sw = curtSheetW();
  return mix(u.uCurtLook.z, 1.0, 0.5 * min(1.0, 2.0 * (sw.x + 0.5 * sw.y)));
}
fn curtTop() -> f32 { return u.uCurtTop.x; }
fn curtSway(p: vec3f) -> f32 {
  if (!curtAbove() || u.uCurtTop.y <= 0.0) { return 0.0; }
  let hang = clamp((curtTop() - p.y) / max(curtTop() - u.uRoomMin.y, 0.1), 0.0, 1.0);
  let ph = u.uCurtTop.z;
  return u.uCurtTop.y * hang * (0.65 * sin(ph + 0.45 * p.z) + 0.35 * sin(1.63 * ph + 0.9 * p.z + 1.7));
}
fn curtL() -> vec3f { return select(u.uSunDir, vec3f(0.0, 1.0, 0.0), curtAbove()); }
fn curtAz() -> vec2f { return select(normalize(u.uSunDir.xz + vec2f(1e-5, 0.0)), u.uCurtSrc.zw, curtAbove()); }
fn curtainPlane(p: vec3f) -> vec2f {
  let L = curtL();
  let az = curtAz();
  var q = p.xz + L.xz * ((u.uRoomMax.y + 20.0 - p.y) / max(L.y, 0.02));
  q.x += curtSway(p);
  return q - vec2f(-az.y, az.x) * (1.5 * u.uCurtLook.w * u.uCurtShape.x * u.uCurtShape.y);
}
fn curtainMask(p: vec3f) -> f32 {
  if (u.uCurtOn < 0.5 || (!curtAbove() && u.uSunDir.y <= 0.02)) { return 1.0; }
  if (p.x < u.uRoomMin.x - 0.1 || p.x > u.uRoomMax.x + 0.1 || p.z < u.uRoomMin.z - 0.1 || p.z > u.uRoomMax.z + 0.1 || p.y > max(u.uRoomMax.y, select(0.0, curtTop(), curtAbove())) + 0.1 || p.y < u.uRoomMin.y - 3.0) { return 1.0; }
  let q = curtainPlane(p);
  if (curtAbove() && u.uCurtTop.w > 0.5) {
    let ts = u.uShimShape.w;
    let e = shimBase(q).z;
    let sw = curtSheetW();
    let b = gCurtBlur;
    let wE = sw.x + 0.5 * sw.y;
    let sheetOn = smoothstep(-0.15, 0.35, snoise(vec3f(q / (3.0 * u.uShimShape.x), 0.15 * ts)));
    return mix(u.uCurtLook.z, 1.0, sheetOn * (1.0 - smoothstep(sw.x, sw.x + sw.y + b, e)) * wE / (wE + 0.5 * b));
  }
  let az = curtAz();
  let uv = vec2f(dot(q, vec2f(-az.y, az.x)) / u.uCurtShape.y, dot(q, az)) / u.uCurtShape.x;
  let t = u.uCurtLook.w;
  let n = snoise(vec3f(uv, t));
  return mix(u.uCurtLook.z, 1.0, smoothstep(u.uCurtShape.z - u.uCurtShape.w, u.uCurtShape.z + u.uCurtShape.w, n));
}
// 点 p に届く日差しの、雲を通り抜ける割合（I の光のカーテンを除く）
fn cloudOnly(p: vec3f) -> f32 {
  if (u.uCloudOn < 0.5 || u.uCloudShadow < 0.5 || u.uSunDir.y <= 0.0) { return 1.0; }
  let t = (u.uCloudY - p.y) / max(u.uSunDir.y, 0.02);
  return 1.0 - u.uCloudOpacity * cloudDensity(p.xz + u.uSunDir.xz * t, 3);
}
// 点 p（面の上）に届く日差しの、雲と I の光のカーテンを通り抜ける割合。H 主体で融合するときは、面にカーテンの影を出さない
fn cloudTrans(p: vec3f) -> f32 {
  // select は両方を計算するので、if で使う方だけ求める（src/room/gl.ts の ? : と同じ）
  var m = 1.0;
  if (!(u.uCurtFuse > 1.5 || curtAbove())) { m = curtainMask(p); }
  return m * cloudOnly(p);
}
// 海・水盤に映るきらめきに掛ける、雲の通り抜け（uGlintCloud で弱め方を変える。0 で雲があっても弱めない）
fn glintTrans(p: vec3f) -> f32 { return mix(1.0, cloudTrans(p), u.uGlintCloud); }
// 雲のある空：点 o から向き d（上向き）に見える空の明るさ
// ---- 灯台の光（夜。GLSL 版の説明を参照） ----
fn lhProfile(w: vec3f) -> f32 {
  let seg = 2.0 * PI / u.uLhAxis.y;
  let x = atan2(-w.x, w.z) - u.uLhAxis.x + 0.5 * seg;
  let da = x - seg * floor(x / seg) - 0.5 * seg;
  let e = asin(clamp(w.y, -1.0, 1.0));
  let a2 = da * da * (1.0 - w.y * w.y) + e * e;
  return exp(-a2 / (u.uLhAxis.w * u.uLhAxis.w));
}
fn lighthouseSky(o: vec3f, d: vec3f, tMax: f32) -> vec3f {
  if (u.uLhOn <= 0.0) { return vec3f(0.0); }
  var col = vec3f(0.0);
  let w0 = o - u.uLhPos;
  let r0 = length(w0);
  let a0 = w0 / r0;
  let perp = d - a0 * dot(a0, d);
  let pl = length(perp);
  let h = max(r0 * pl, 0.5);
  if (pl > 1e-6) {
    let e2 = perp / pl;
    let m = cross(a0, e2);
    let aEnd = normalize(w0 + d * min(tMax, 1e6));
    let psiEnd = atan2(dot(aEnd, e2), dot(aEnd, a0));
    let sb2 = u.uLhAxis.w * u.uLhAxis.w;
    let seg = 2.0 * PI / u.uLhAxis.y;
    for (var k = 0; k < 4; k++) {
      if (f32(k) >= u.uLhAxis.y) { break; }
      let a = u.uLhAxis.x + seg * f32(k);
      let b = vec3f(-sin(a), 0.0, cos(a));
      let mb = dot(m, b);
      let psiB = atan2(dot(b, e2), dot(b, a0));
      let x0 = clamp(-psiB / u.uLhAxis.w, -4.0, 4.0);
      let x1 = clamp((psiEnd - psiB) / u.uLhAxis.w, -4.0, 4.0);
      let frac = 0.5 * (tanh(1.2 * x1) - tanh(1.2 * x0));
      if (frac <= 1e-4) { continue; }
      let c = dot(b, a0);
      let sn = dot(b, e2);
      let den = dot(d, e2) * c - dot(d, a0) * sn;
      var sB = 0.0;
      if (den > 1e-6) { sB = clamp(r0 * sn / den, 0.0, tMax); }
      let ph = 0.4 + 3.0 * pow(max(-dot(d, b), 0.0), 12.0);
      col += u.uLhI * (u.uLhLook.x * ph / h * exp(-mb * mb / sb2) * 1.772 * u.uLhAxis.w * frac * exp(-sB / u.uLhLook.z));
    }
  }
  let tl = u.uLhPos - o;
  let dl2 = dot(tl, tl);
  let wl = tl * inverseSqrt(dl2);
  let ang = length(d - wl);
  let core = max(1.5 * u.uPixAngle, 3e-4);
  let lamp = exp(-ang * ang / (core * core)) / (PI * core * core) + u.uLhLook.y * exp(-ang * ang / 4e-4) / (PI * 4e-4);
  return col + u.uLhI / dl2 * (0.02 + lhProfile(-wl)) * lamp;
}
fn lighthouseIrr(p: vec3f, n: vec3f) -> vec3f {
  if (u.uLhOn <= 0.0) { return vec3f(0.0); }
  let v = p - u.uLhPos;
  let d2 = dot(v, v);
  let w = v * inverseSqrt(d2);
  let k = lhProfile(w);
  let c = -dot(n, w);
  if (k < 1e-4 || c <= 0.0) { return vec3f(0.0); }
  if (!seesOutside(p, -w)) { return vec3f(0.0); }
  return u.uLhI * (k * c / d2) * glassSunFactor(p, -w, false);
}
// ---- 窓越しに直接見える空の雲（描き方を選べる。src/room/gl.ts と同じ）----
var<private> gCloudHQ: bool = false;
var<private> gCloudDone: bool = false;
var<private> gCloudVal: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);
var<private> gJit: f32 = 0.5;
// #cloudany
fn cloudAmbient() -> vec3f { return 0.5 * (u.uSkyTop + u.uSkyBottom); }
fn cloudHG(c: f32, g: f32) -> f32 { let g2 = g * g; return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5)); }
fn cloudPhase(c: f32) -> f32 { return min(3.0, 4.0 * PI * (0.7 * cloudHG(c, 0.6) + 0.3 * cloudHG(c, -0.25))); }
// 雲の塊の模様（ビロウ。src/room/gl.ts と同じ）
fn cloudLumps(q: vec2f, off: vec3f, cheap: bool) -> f32 {
  let qq = q + off.xy;
  var w = vec2f(0.0);
  if (!cheap) { w = 0.3 * vec2f(snoise(vec3f(qq * 1.7, off.z)), snoise(vec3f(qq * 1.7 + 5.2, off.z))); }
  var b = 0.0;
  var a = 0.5;
  var f = 3.0;
  var n = 0.0;
  for (var i = 0; i < 3; i++) {
    if (cheap && i > 0) { break; }
    b += a * (1.0 - abs(snoise(vec3f((qq + w) * f, off.z * 1.5 + f32(i) * 3.1))));
    n += a;
    f *= 2.1;
    a *= 0.5;
  }
  return b / n;
}
// 雲の厚み（0〜1。段階 2）
fn cloudThick(xz: vec2f, cheap: bool) -> f32 {
  let q = xz * u.uCloudScale;
  var oct = 4;
  if (cheap) { oct = 2; }
  let d = cloudField(q, oct);
  var b = cloudLumps(q, u.uCloudOffA, cheap);
  if (u.uCloudBlend > 0.0) { b = mix(b, cloudLumps(q, u.uCloudOffB, cheap), u.uCloudBlend); }
  let th = 0.8 - 0.6 * u.uCloudAmount;
  return clamp((d + 0.28 * (b - 0.65) - th) / 0.3, 0.0, 1.0);
}
fn cloudLight(d: vec3f, sunlit: f32, thick: f32) -> vec3f {
  return u.uSunE * (0.35 * sunlit * cloudPhase(dot(d, u.uSunDir))) + cloudAmbient() * mix(1.05, 0.55, thick);
}
// 高い所の筋雲（巻雲）
fn cloudCirrus(o: vec3f, d: vec3f) -> vec4f {
  if (u.uCloudVol.w <= 0.0) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let fade = smoothstep(0.02, 0.25, d.y);
  let xz = o.xz + d.xz * ((u.uCloudY * 4.0 - o.y) / max(d.y, 1e-3));
  let q = xz * u.uCloudScale * 0.35 + u.uCloudOffA.xy * 0.5;
  let z = u.uCloudOffA.z * 0.4;
  let cirPatch = smoothstep(0.35, 0.8, 0.5 + 0.5 * snoise(vec3f(q * 0.4 + 9.1, z)));
  if (cirPatch <= 0.0) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let w = 0.9 * vec2f(snoise(vec3f(q * 0.6, z)), snoise(vec3f(q * 0.6 + 3.3, z)));
  let r = (q + w) * vec2f(0.7, 4.5);
  let f = 0.6 * snoise(vec3f(r, z)) + 0.3 * snoise(vec3f(r * vec2f(2.0, 2.5) + 1.7, z)) + 0.1 * snoise(vec3f(r * vec2f(4.0, 6.0) + 3.1, z));
  let lo = 0.1 + (0.5 - u.uCirrusW) * 0.8;
  let fib = smoothstep(lo, lo + 0.6 * (0.4 + 1.2 * u.uCirrusW), f) * (0.75 + 0.25 * (1.0 - abs(snoise(vec3f(r * vec2f(1.0, 4.0) + 7.7, z)))));
  let a = 0.45 * u.uCloudVol.w * cirPatch * fib * fade;
  let c = max(dot(d, u.uSunDir), 0.0);
  return vec4f((u.uSunE * (0.25 + 0.6 * pow(c, 4.0)) + 1.1 * cloudAmbient()) * a, 1.0 - a);
}
fn cloudOver(front: vec4f, back: vec4f) -> vec4f { return vec4f(back.rgb * front.a + front.rgb, back.a * front.a); }
// #end

// #cloudlit
// 段階 2：2D の雲＋光のふり
fn cloudLit(o: vec3f, d: vec3f) -> vec4f {
  let fade = smoothstep(0.02, 0.2, d.y);
  let xz = o.xz + d.xz * ((u.uCloudY - o.y) / max(d.y, 1e-3));
  let th0 = cloudThick(xz, false);
  let a = u.uCloudOpacity * smoothstep(0.0, 0.45, th0) * fade;
  let sd = u.uSunDir.xz / max(length(u.uSunDir.xz), 1e-3);
  let e = (0.04 + 0.06 * length(u.uSunDir.xz)) / u.uCloudScale;
  let od = 0.6 * th0 + cloudThick(xz + sd * e, true) + 0.5 * cloudThick(xz + sd * (2.0 * e), true);
  let low = vec4f(cloudLight(d, exp(-2.0 * od), th0) * a, 1.0 - a);
  return cloudOver(low, cloudCirrus(o, d));
}
// #end

// #cloudvol
// 段階 3〜5：立体の雲（src/room/gl.ts と同じ。ゲームの作り方：天気の地図 → 種類ごとの高さの形 → Perlin-Worley → 広がりで削る → 細かい模様で縁を崩す）
fn cloudRemap(v: f32, lo: f32, hi: f32, a: f32, b: f32) -> f32 { return a + (v - lo) / max(hi - lo, 1e-4) * (b - a); }
fn cloudDen(p: vec3f, cheap: bool, detail: bool) -> f32 {
  let h = (p.y - u.uCloudY) / u.uCloudVol.x;
  if (h <= 0.0 || h >= 1.0) { return 0.0; }
  let q = p.xz * u.uCloudScale;
  var oct = 3;
  if (cheap) { oct = 2; }
  let th = 0.8 - 0.6 * u.uCloudAmount;
  let cov = smoothstep(th - 0.12, th + 0.15, cloudField(q, oct));
  if (cov <= 0.001) { return 0.0; }
  let ctype = smoothstep(-0.5, 0.5, snoise(vec3f(q * 0.35 + u.uCloudOffA.xy * 0.35 + 11.3, u.uCloudOffA.z * 0.3)));
  let strat = smoothstep(0.0, 0.05, h) * (1.0 - smoothstep(0.12, 0.3, h));
  let cumu = smoothstep(0.0, 0.07, h) * (1.0 - smoothstep(0.4, 0.95, h));
  let hg = mix(strat, cumu, ctype);
  let worley = cloudLumps(q * 1.3, u.uCloudOffA, cheap);
  var poct = 2;
  if (cheap) { poct = 1; }
  let perlin = 0.5 + 0.5 * cloudSum(q * 2.0 + 3.7, u.uCloudOffA, poct);
  let shape = clamp(cloudRemap(perlin, worley - 1.0, 1.0, 0.0, 1.0), 0.0, 1.0);
  var den = clamp(cloudRemap(shape * hg, 1.0 - cov, 1.0, 0.0, 1.0), 0.0, 1.0) * cov;
  if (detail && den > 0.0) {
    let f = vec3f(q * 7.0 + u.uCloudOffA.xy * 7.0, h * 4.0 + u.uCloudOffA.z * 2.0);
    var hf = 0.65 * (1.0 - abs(snoise(f))) + 0.35 * (1.0 - abs(snoise(f * 2.3 + 1.7)));
    hf = mix(1.0 - hf, hf, clamp(h * 6.0, 0.0, 1.0));
    den = clamp(cloudRemap(den, hf * 0.55 * u.uCloudVol.z, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  return den;
}
fn cloudVolume(o: vec3f, d: vec3f) -> vec4f {
  let mode = i32(u.uCloudMode + 0.5);
  let fade = smoothstep(0.02, 0.2, d.y) * u.uCloudOpacity;
  let ta = max((u.uCloudY - o.y) / d.y, 0.0);
  let tb = (u.uCloudY + u.uCloudVol.x - o.y) / d.y;
  let cir = cloudCirrus(o, d);
  if (tb <= ta) { return cir; }
  let len = min(tb - ta, u.uCloudVol.x * 4.0);
  var n = i32(u.uCloudVol.y + 0.5);
  var nl = 4;
  var lmul = 0.18;
  if (mode == 2) { n = select(12, 8, u.uCloudPerf.y > 0.5); nl = 2; lmul = 0.3; }
  let detail = mode >= 3;
  let dt = len / f32(n);
  let K = 0.035;
  let cosT = dot(d, u.uSunDir);
  let lstep = u.uCloudVol.x * lmul;
  let pw = 0.5 * (1.0 - max(cosT, 0.0));
  var L = vec3f(0.0);
  var T = 1.0;
  for (var i = 0; i < 64; i++) {
    if (i >= n) { break; }
    let p = o + d * (ta + (f32(i) + gJit) * dt);
    let den = cloudDen(p, false, detail);
    if (den < 0.003) { continue; }
    var od = 0.0;
    for (var k = 0; k < 4; k++) {
      if (k >= nl) { break; }
      od += cloudDen(p + u.uSunDir * ((f32(k) + 0.5) * lstep), true, false);
    }
    od *= K * lstep;
    let hgt = (p.y - u.uCloudY) / u.uCloudVol.x;
    let powder = 1.0 - exp(-2.0 * od - den * 0.5);
    var Ls: vec3f;
    if (mode == 4) {
      var sum = 0.0;
      var a = 1.0;
      var b = 1.0;
      var c = 1.0;
      for (var j = 0; j < 3; j++) {
        sum += a * exp(-od * b) * cloudPhase(cosT * c);
        a *= 0.5; b *= 0.4; c *= 0.6;
      }
      Ls = u.uSunE * (0.35 * sum * mix(1.0, powder, pw)) + cloudAmbient() * (0.55 + 0.5 * hgt);
    } else {
      Ls = u.uSunE * (0.35 * exp(-od) * cloudPhase(cosT) * mix(1.0, powder, pw)) + cloudAmbient() * (0.5 + 0.5 * hgt);
    }
    let dT = exp(-K * den * dt);
    L += T * Ls * (1.0 - dT);
    T *= dT;
    if (T < 0.02) { break; }
  }
  return cloudOver(vec4f(L * fade, mix(1.0, T, fade)), cir);
}
// #end

// 選んだ描き方（光のふり・立体）で求めた雲：rgb = 雲が足す光、a = 雲を通り抜ける割合
fn cloudChosen(o: vec3f, d: vec3f) -> vec4f {
  var v = vec4f(0.0, 0.0, 0.0, 1.0);
  if (u.uCloudOn < 0.5 || d.y <= 0.0) { return v; }
  // #cloudlit
  v = cloudLit(o, d);
  // #end
  // #cloudvol
  v = cloudVolume(o, d);
  // #end
  return v;
}

fn cloudySky(o: vec3f, d: vec3f) -> vec3f {
  let sky = skyRadiance(d) + lighthouseSky(o, d, 1e9);
  if (u.uCloudOn < 0.5 || d.y <= 0.0) { return sky; }
  // 窓越しに直接見える空：選んだ描き方（1 画素に 1 回だけ求める）
  if (gCloudHQ && u.uCloudMode > 0.5) {
    // 選んだ描き方のコードだけをシェーダーに入れる（src/room/gl.ts と同じ）
    if (!gCloudDone) {
      gCloudVal = cloudChosen(o, d);
      gCloudDone = true;
    }
    return sky * gCloudVal.a + gCloudVal.rgb;
  }
  let t = (u.uCloudY - o.y) / max(d.y, 1e-3);
  let dens = cloudDensity(o.xz + d.xz * t, 5);
  let alpha = u.uCloudOpacity * dens * smoothstep(0.02, 0.2, d.y);
  let fwd = pow(max(dot(d, u.uSunDir), 0.0), 6.0);
  let lit = u.uSunE * (0.16 + 0.6 * fwd) * (1.0 - 0.45 * dens) + 0.5 * (u.uSkyTop + u.uSkyBottom);
  return mix(sky, lit, alpha);
}

// 太陽の円盤に向かう向きほど強い、鋭い山（水面に映る太陽のきらめき）
fn sunLobe(r: vec3f) -> f32 {
  return pow(max(dot(r, u.uSunDir), 0.0), 3000.0) * (3002.0 / (2.0 * PI));
}

// 窓から見える月（夜）。本物の見かけの大きさ（× 倍率）の円盤で、本物の月のときは太陽の向きから満ち欠けの形を決める
// （月の球の、太陽を向いた半分が光る）。表面の暗い所（海）は月の球の上のノイズで薄く描き、影の側は地球照でかすかに見える。
// 明るさは本物どおりだと白く飛ぶので、露出に合わせて模様が見える値にしている（core.ts）。雲がかかると隠れる
fn moonDisk(o: vec3f, d: vec3f) -> vec3f {
  if (u.uMoonDisk.x < 0.5) { return vec3f(0.0); }
  let m = u.uSunDir;
  let c = dot(d, m);
  if (c <= 0.0) { return vec3f(0.0); }
  let sr = u.uMoonDisk.y;
  let q = (d - m * c) / sr; // 円盤の上の位置（縁が 1）
  let r = length(q);
  let aa = max(u.uPixAngle / sr, 0.03);
  let edge = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
  if (edge <= 0.0) { return vec3f(0.0); }
  let n = q - m * sqrt(max(0.0, 1.0 - r * r)); // 月の球の、こちらを向いた面の向き
  var lit = 1.0;
  if (u.uMoonDisk.z > 0.5) { lit = smoothstep(-0.04, 0.04, dot(n, u.uMoonSunDir)); }
  var up = vec3f(0.0, 1.0, 0.0) - m * m.y;
  up = select(vec3f(0.0, 0.0, -1.0), normalize(up), dot(up, up) > 1e-6);
  let s = vec3f(dot(n, cross(m, up)), dot(n, up), -dot(n, m)); // 月の球の上の座標（上 = 空の上の向き）
  let mare = smoothstep(0.05, 0.45, snoise(s * 1.7 + vec3f(3.1, 1.7, 0.4)));
  let tex = (1.0 - 0.4 * mare) * (0.93 + 0.07 * snoise(s * 9.0));
  return u.uMoonDiskL * (edge * mix(0.002, tex, lit) * cloudTrans(o));
}

// 星空（夜）。src/room/gl.ts の starField と同じ
@group(0) @binding(16) var skyTex: texture_2d<f32>;
const SKY_N = 128;
const SKY_WI = 2048;
const SKY_W = 2048.0;
const SKY_MAP_H = 1024.0;
fn starMix(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn starColor(bv: f32) -> vec3f {
  if (bv < 0.6) { return mix(vec3f(0.72, 0.82, 1.0), vec3f(1.0, 0.97, 0.92), clamp((bv + 0.3) / 0.9, 0.0, 1.0)); }
  return mix(vec3f(1.0, 0.97, 0.92), vec3f(1.0, 0.72, 0.48), clamp((bv - 0.6) / 1.0, 0.0, 1.0));
}
fn catalogStar(c: vec2i, face: i32, g: vec2f, ang: f32, sz: f32) -> vec3f {
  if (any(c < vec2i(0)) || any(c >= vec2i(SKY_N))) { return vec3f(0.0); }
  let i = (face * SKY_N + c.y) * SKY_N + c.x;
  let t = textureLoad(skyTex, vec2i(i % SKY_WI, i32(SKY_MAP_H) + i / SKY_WI), 0);
  if (t.z <= 0.0) { return vec3f(0.0); }
  let q = (g - vec2f(c) - 0.5 - t.xy) * ang;
  let spot = exp(-dot(q, q) / (sz * sz));
  let r = f32(starMix(u32(i)) & 65535u) / 65535.0;
  let tw = max(0.0, 1.0 + u.uStars.z * sin(u.uStars.w * (5.0 + 9.0 * r) + 40.0 * r));
  return starColor(t.w) * (t.z * spot * tw);
}
fn starField(o: vec3f, d: vec3f) -> vec3f {
  if (u.uStars.x <= 0.0 || d.y <= 0.0) { return vec3f(0.0); }
  let e = vec3f(dot(d, u.uStarX), dot(d, u.uStarY), dot(d, u.uStarZ));
  let a = abs(e);
  var uv: vec2f;
  var face: u32;
  if (a.x >= a.y && a.x >= a.z) { uv = e.yz / a.x; face = select(1u, 0u, e.x > 0.0); }
  else if (a.y >= a.z) { uv = e.xz / a.y; face = select(3u, 2u, e.y > 0.0); }
  else { uv = e.xy / a.z; face = select(5u, 4u, e.z > 0.0); }
  let sz = max(u.uPixAngle, 2e-4) * 0.75;
  let tw = 1.5 - d.y;
  var sum = vec3f(0.0);
  if (u.uStarC.w > 0.0) {
    let N = u.uStars.y;
    let g = (uv * 0.5 + 0.5) * N;
    let c = min(floor(g), vec2f(N - 1.0));
    let h = starMix(u32(c.x) + 4096u * (u32(c.y) + 4096u * face));
    let h2 = starMix(h);
    let h3 = starMix(h2);
    let sp = 0.2 + 0.6 * vec2f(f32(h & 65535u), f32(h >> 16u)) / 65535.0;
    let r1 = f32(h2 & 65535u) / 65535.0;
    let r2 = f32(h2 >> 16u) / 65535.0;
    let r3 = f32(h3 & 65535u) / 65535.0;
    let ang = 2.0 / (N * (1.0 + dot(uv, uv)));
    let q = (g - c - sp) * ang;
    let spot = exp(-dot(q, q) / (sz * sz));
    var b = pow(r1, 16.0);
    b *= max(0.0, 1.0 + u.uStars.z * tw * sin(u.uStars.w * (5.0 + 9.0 * r2) + 40.0 * r3));
    let col = mix(vec3f(1.0, 0.82, 0.66), vec3f(0.78, 0.87, 1.0), r2);
    sum += col * (u.uStarC.w * b * spot);
  }
  if (u.uStarC.x > 0.0) {
    let N = f32(SKY_N);
    let g = (uv * 0.5 + 0.5) * N;
    let c = vec2i(min(floor(g), vec2f(N - 1.0)));
    let s = select(vec2i(1), vec2i(-1), g - vec2f(c) < vec2f(0.5));
    let ang = 2.0 / (N * (1.0 + dot(uv, uv)));
    let f = i32(face);
    let st = catalogStar(c, f, g, ang, sz) + catalogStar(c + vec2i(s.x, 0), f, g, ang, sz)
      + catalogStar(c + vec2i(0, s.y), f, g, ang, sz) + catalogStar(c + s, f, g, ang, sz);
    sum += st * mix(1.0, tw, 0.5);
    if (u.uStarC.y > 0.0 || u.uStarC.z > 0.0) {
      let ra = atan2(e.y, e.x) * (0.5 / PI);
      let dec = asin(clamp(e.z, -1.0, 1.0)) / PI + 0.5;
      // 標本の取り方（sampler）はこの部分を使うどの段階にもあるとは限らないので、4 画素を読んでまぜる
      let t = vec2f(clamp(fract(ra) * SKY_W, 0.5, SKY_W - 0.5), clamp(dec * SKY_MAP_H, 0.5, SKY_MAP_H - 0.5)) - 0.5;
      let i0 = vec2i(floor(t));
      let i1 = min(i0 + 1, vec2i(i32(SKY_W) - 1, i32(SKY_MAP_H) - 1));
      let w = t - floor(t);
      let m = mix(mix(textureLoad(skyTex, i0, 0).xy, textureLoad(skyTex, vec2i(i1.x, i0.y), 0).xy, w.x),
        mix(textureLoad(skyTex, vec2i(i0.x, i1.y), 0).xy, textureLoad(skyTex, i1, 0).xy, w.x), w.y);
      let line = 1.0 - smoothstep(0.6, 1.4, m.y * (PI / 180.0) / max(u.uPixAngle, 2e-4));
      sum += vec3f(0.45, 0.62, 1.0) * (u.uStarC.y * 0.05 * line) + vec3f(0.86, 0.88, 1.0) * (u.uStarC.z * 0.06 * m.x);
    }
  }
  return u.uStarL * sum * (smoothstep(0.0, 0.25, d.y) * cloudTrans(o));
}
// 窓から見える夜空の光：月の円盤と星
fn nightLights(o: vec3f, d: vec3f) -> vec3f { return moonDisk(o, d) + starField(o, d); }
// 窓・ガラス越しに直接見える太陽の円盤（src/room/gl.ts の sunDisk と同じ）
fn skyCloudTrans(o: vec3f, d: vec3f) -> f32 {
  if (u.uCloudOn < 0.5 || d.y <= 0.0) { return 1.0; }
  if (gCloudDone && u.uCloudMode > 0.5) { return gCloudVal.a; }
  let t = (u.uCloudY - o.y) / max(d.y, 1e-3);
  return 1.0 - u.uCloudOpacity * cloudDensity(o.xz + d.xz * t, 5) * smoothstep(0.02, 0.2, d.y);
}
fn sunDisk(o: vec3f, d: vec3f) -> vec3f {
  if (u.uSunDiskOn < 0.5) { return vec3f(0.0); }
  let c = dot(d, u.uSunDir);
  if (c < 0.996) { return vec3f(0.0); }
  let ang = sqrt(max(2.0 * (1.0 - c), 0.0));
  let r = u.uSunSinR;
  let aa = max(u.uPixAngle, 0.15 * r);
  let disk = (1.0 - smoothstep(r - aa, r + aa, ang)) / (PI * r * r);
  let glow = 2.0 * exp(-ang * ang / (9.0 * r * r)) + 0.4 * exp(-ang / 0.02);
  return u.uSunE * ((disk + glow) * smoothstep(-0.003, 0.003, d.y) * skyCloudTrans(o, d));
}

// 窓の外の海：点 o から向き d（下向き）で見た水面の明るさ
@group(0) @binding(11) var ocean0: texture_2d<f32>;
@group(0) @binding(12) var ocean1: texture_2d<f32>;
@group(0) @binding(13) var oceanS: sampler;

// FFT の海面（src/room/ocean.ts）：2 枚の画像から、高さ・傾きと、描ききれない波の傾きの 2 乗平均を読んで足す。
// 画素の大きさ fw（水面の上で m）に合わせてミップマップの段を選ぶ（遠くの細かい波は平均されて消え、その分を粗さに回す）
fn oceanLayer(tex: texture_2d<f32>, size: f32, layer: i32, p: vec2f, fw: f32) -> vec4f {
  let lod = clamp(log2(max(fw * ${OCEAN_N}.0 / size, 1e-6)), 0.0, ${OCEAN_LODS - 1}.0);
  let s = textureSampleLevel(tex, oceanS, p / size, lod);
  let i0 = i32(floor(lod));
  let i1 = min(i0 + 1, ${OCEAN_LODS - 1});
  let m = mix(u.uOceanMss[layer * ${OCEAN_LODS} + i0], u.uOceanMss[layer * ${OCEAN_LODS} + i1], lod - f32(i0));
  return vec4f(s.xyz, m);
}
fn oceanSurface(p: vec2f, fw: f32) -> vec4f {
  return oceanLayer(ocean0, u.uOceanSize.x, 0, p, fw) + oceanLayer(ocean1, u.uOceanSize.y, 1, p, fw);
}
fn seaGlint(n: vec3f, v: vec3f, m2: f32) -> f32 { return seaGlintL(n, v, m2, u.uSeaGlintDir); }
fn seaGlintL(n: vec3f, v: vec3f, m2: f32, l: vec3f) -> f32 {
  let nl = dot(n, l);
  if (l.y <= 0.0 || nl <= 0.0) { return 0.0; }
  let h = normalize(v + l);
  let nh = max(dot(n, h), 1e-3);
  let c2 = nh * nh;
  let D = exp(-(1.0 - c2) / (c2 * m2)) / (PI * m2 * c2 * c2);
  return fresnelWater(dot(h, v)) * D / (4.0 * max(dot(n, v), 0.05));
}
fn seaRadiance(o: vec3f, d: vec3f) -> vec3f {
  var t = (u.uSeaY - o.y) / min(d.y, -1e-4);
  var dl = d; // 当たった所の水面から見た視線（地球の丸みで、水面の水平が少し傾く）
  if (u.uSeaHorizon > 0.5) {
    // 地球の丸み：見下ろす角度 a、目の高さ h の視線は、t²/(2R) − a·t + h = 0 で丸い海面に当たる。
    // a² < 2h/R なら水平線より上（空）。当たった所では、水面の水平に対して √(a² − 2h/R) の角度で見下ろす
    let h = max(o.y - u.uSeaY, 0.01);
    let a = -d.y;
    let disc = a * a - 2.0 * h / EARTH_R;
    if (disc <= 0.0) { return cloudySky(o, d); }
    t = 2.0 * h / (a + sqrt(disc));
    dl = normalize(vec3f(d.x, -sqrt(disc), d.z));
  }
  let x = o + d * t;
  let fw = t * u.uPixAngle / sqrt(max(-d.y, 1e-3));
  // 比べるとき（uSeaSplit）は、海を窓の奥行きの真ん中で 2 つに分け、手前側（見る人の側）を正弦波の海にする（窓からどちらも見える）
  let zMid = 0.5 * (u.uWinRect.x + u.uWinRect.y);
  let fft = u.uOceanOn > 0.5 && !(u.uSeaSplit > 0.5 && x.z > zMid);
  var sw: vec4f;
  if (fft) { sw = oceanSurface(x.xz, fw); } else { sw = seaSurface(x.xz, fw); }
  let n = waveNormal(sw.xyz);
  let v = -dl;
  var cv = dot(v, n);
  var r = reflect(dl, n);
  r.y = abs(r.y);
  if (u.uSeaHorizon > 0.5) {
    // 遠くの消した波の傾き（sw.w）と細かい粗さ：浅い角度で見ても、見えている波の面はこちらへ傾いている。
    // 視線の向きの傾きのばらつき σ² ≒ 全体の半分。見えている面の平均の cos ≒ √(cos² + 1.5σ²)（真横から見ると約 1.2σ）。
    // 映す割合はその角度のフレネル、映る空はその面で跳ね返る向き（高さ ≒ 2·cos − 見下ろす角度）
    let s2 = 0.5 * (u.uSeaLook.x + sw.w);
    cv = sqrt(cv * cv + 1.5 * s2);
    r.y = max(r.y, 2.0 * cv + dl.y);
    r = normalize(r);
  }
  let F = fresnelWater(cv);
  let crest = clamp(sw.x / select(0.03 * u.uWaveAmp + 1e-4, 2.0 * u.uOceanRms + 1e-4, fft), 0.0, 1.0);
  let dh = normalize(d.xz + 1e-6);
  let sh = normalize(u.uSunDir.xz + 1e-6);
  let toward = pow(0.5 + 0.5 * dot(dh, sh), 4.0);
  let body = u.uSeaBody + u.uSunE * (vec3f(0.02, 0.09, 0.07) * (u.uSeaLook.y * crest * (0.25 + toward) * max(u.uSunDir.y, 0.0)));
  let hq = gCloudHQ;
  gCloudHQ = false; // 海に映る空は、どの雲の描き方でも軽い計算
  var c = F * cloudySky(x, r) + u.uSeaGlintE * (seaGlint(n, v, u.uSeaLook.x + sw.w) * glintTrans(x)) + (1.0 - F) * body;
  gCloudHQ = hq;
  // 灯台の光が当たっている海面のきらめき（帯がこちらを向いたときは、灯火から手前へ光の道ができる）
  if (u.uLhOn > 0.0) {
    let lv = u.uLhPos - x;
    let ld2 = dot(lv, lv);
    let lw = lv * inverseSqrt(ld2);
    c += u.uLhI * (lhProfile(-lw) / ld2 * seaGlintL(n, v, u.uSeaLook.x + sw.w, lw));
  }
  return mix(c, skyRadiance(normalize(vec3f(d.x, 0.02, d.z))), 1.0 - exp(-t / u.uSeaHaze)) + lighthouseSky(o, d, t);
}

// 窓の外の明るさ：上は空、下は海（オフなら地面）
fn outsideRadiance(o: vec3f, d: vec3f) -> vec3f {
  if (d.y >= 0.0) { return cloudySky(o, d); }
  if (u.uSeaOn > 0.5) { return seaRadiance(o, d); }
  return u.uGround;
}

// 空の光を部屋に取り込む計算用：波やきらめきを平均した明るさ
fn outsideRadianceAvg(d: vec3f) -> vec3f {
  if (d.y >= 0.0) { return skyRadiance(d); }
  if (u.uSeaOn < 0.5) { return u.uGround; }
  let F = fresnelWater(-d.y);
  return F * skyRadiance(vec3f(d.x, -d.y, d.z)) + (1.0 - F) * u.uSeaBody;
}

// 太陽の円盤の中の向き（2 つの値は 0〜1。円盤内に一様）
fn sunDirAt(r: vec2f) -> vec3f {
  let rad = sqrt(r.x) * u.uSunSinR;
  let phi = 2.0 * PI * r.y;
  let B = basis(u.uSunDir);
  return normalize(u.uSunDir + B.t * rad * cos(phi) + B.b * rad * sin(phi));
}

// その向きへの光線が窓を通って外へ出られるか（出られなければ壁の影）
// exitRoom に、曲面の部屋の部材の立体を足したもの。src/room/gl.ts と同じく、カメラから見える面（primaryHit）と日差しが届くか（seesOutside）だけで使う
fn exitRoomSolid(o: vec3f, d: vec3f) -> Exit {
  var e = exitRoom(o, d);
  // #shell
  if (e.face >= 1088 && e.face < 1104) { e = shellSolid(o, d, e); }
  // #end
  return e;
}
fn seesOutside(p: vec3f, l: vec3f) -> bool {
  // #shell
  if (gExterior) { return true; }
  // #end
  let e = exitRoomSolid(p, l);
  return inWindow(e.face, p + l * e.t);
}
// I を真上の別の光にしたとき：点 p に真上から光が届くか（すり抜けるなら天井・壁があっても届く。窓・ガラスを通る所だけなら、真上に外が見えるか）
fn curtReach(p: vec3f) -> bool { return u.uCurtSrc.y > 0.5 || seesOutside(p, vec3f(0.0, 1.0, 0.0)); }
// I を真上の別の光にしたとき、面の点 p（向き n）が受ける光（src/room/gl.ts と同じ）
fn curtainLightAvg(p: vec3f, n: vec3f) -> vec3f {
  if (u.uCurtOn < 0.5 || n.y <= 0.0 || !curtReach(p)) { return vec3f(0.0); }
  var a = 1.0;
  if (u.uCurtFuse <= 1.5) { a = curtSheetAvg(); }
  return u.uCurtE * (a * n.y);
}
fn curtainLightBase(p: vec3f, n: vec3f) -> vec3f {
  if (u.uCurtOn < 0.5 || !curtAbove() || n.y <= 0.0) { return vec3f(0.0); }
  var m = 1.0;
  if (u.uCurtFuse <= 1.5) { m = curtainMask(p); }
  if (m <= 0.002 || !curtReach(p)) { return vec3f(0.0); }
  return u.uCurtE * (m * n.y);
}


// 画面の画素（px、WebGL と同じく左下が原点）を通るカメラの光線が、部屋のどこに当たるか
struct Primary { ok: bool, face: i32, p: vec3f, dir: vec3f }
// #shell
// 曲面の部屋のカメラの光線（src/room/gl.ts の shellPrimary と同じ）
fn shellPrimary(o0: vec3f, d: vec3f) -> Primary {
  gExterior = false;
  var o = o0;
  if (!shellInterior(o)) {
    let dd = safeDir(d);
    let t0 = (min(u.uShellBoxLo.xyz, u.uRoomMin) - o) / dd;
    let t1 = (max(u.uShellBoxHi.xyz, u.uRoomMax) - o) / dd;
    let tn = min(t0, t1);
    let tf = max(t0, t1);
    var t = max(max(max(tn.x, tn.y), tn.z), 0.0);
    let tFar = min(min(tf.x, tf.y), tf.z);
    // 手前から見るときは手前の面まで一気に進む（src/room/gl.ts と同じ）
    if (o.z > 0.0) {
      if (d.z >= 0.0) { return Primary(false, 0, vec3f(0.0), d); }
      t = max(t, -o.z / d.z + 1e-4);
    }
    if (t > tFar) { return Primary(false, 0, vec3f(0.0), d); }
    // 部屋の箱に入る所で一度止まる（src/room/gl.ts と同じ）
    let r0 = (u.uRoomMin - o) / dd;
    let r1 = (u.uRoomMax - o) / dd;
    let rn = min(r0, r1);
    let rf = max(r0, r1);
    var tIn = max(max(rn.x, rn.y), rn.z);
    let tOut = min(min(rf.x, rf.y), rf.z);
    if (tIn > tOut || tOut < t) { tIn = -1.0; }
    var entered = false;
    for (var i = 0; i < i32(u.uShellBoxHi.w); i++) {
      let q = o + d * t;
      if (shellInterior(q)) { o = q; entered = true; break; }
      let sf = shellSolidF(q);
      if (sf.f > -2e-3) {
        let face = shellOuterFace(q, sf.k);
        gExterior = face >= 1120;
        return Primary(true, face, q, d);
      }
      let tn = t + max(-sf.f * 0.6, 0.004);
      t = select(tn, tIn + 1e-4, t < tIn && tn > tIn);
      if (t > tFar) { return Primary(false, 0, vec3f(0.0), d); }
    }
    if (!entered) { return Primary(false, 0, vec3f(0.0), d); }
  }
  gPrecise = true;
  let e = exitRoomSolid(o, d);
  gPrecise = false;
  return Primary(true, e.face, o + d * e.t, d);
}
// #end
// 画素 px の視線の向き。kiosk の tri（uTri.x = 1）では、画面を横に 3 つに分け、左・真ん中・右の面を、
// それぞれ左へ uTri.y・正面・右へ uTri.y 回したカメラで撮る（3 つの壁にそれぞれ向いたカメラ。どの面も同じ縦横比・画角）
fn triYaw(i: f32) -> f32 { return (1.0 - i) * u.uTri.y; }
fn yawRot(d: vec3f, a: f32) -> vec3f {
  let c = cos(a);
  let s = sin(a);
  return vec3f(c * d.x + s * d.z, d.y, -s * d.x + c * d.z);
}
fn camDir(px: vec2f) -> vec3f {
  var q = px;
  var w = u.uRes.x;
  var yaw = 0.0;
  if (u.uTri.x > 0.5) {
    w = u.uRes.x / 3.0;
    let i = min(floor(px.x / w), 2.0);
    q.x = px.x - i * w;
    yaw = triYaw(i);
  }
  let ndc = vec2f(q.x / w, q.y / u.uRes.y) * 2.0 - 1.0;
  let v = u.uProjInv * vec4f(ndc, 1.0, 1.0);
  return normalize(yawRot((u.uCamWorld * vec4f(v.xyz / v.w, 0.0)).xyz, yaw));
}
fn primaryHit(px: vec2f) -> Primary {
  let d = camDir(px);
  var o = u.uCamPos;
  // #shell
  return shellPrimary(o, d);
  // #end
  let inside = all(o > u.uRoomMin) && all(o < u.uRoomMax);
  if (!inside) {
    let dd = safeDir(d);
    let t0 = (u.uRoomMin - o) / dd;
    let t1 = (u.uRoomMax - o) / dd;
    let tn = min(t0, t1);
    let tf = max(t0, t1);
    let tNear = max(max(tn.x, tn.y), tn.z);
    let tFar = min(min(tf.x, tf.y), tf.z);
    if (tNear > tFar || tFar < 0.0) { return Primary(false, 0, vec3f(0.0), d); }
    o += d * (tNear + 1e-3);
  }
  let e = exitRoomSolid(o, d);
  return Primary(true, e.face, o + d * e.t, d);
}


// 鑑賞者の頭上のスポットライト（GLSL 版の説明を参照）
fn spotOne(i: i32, p: vec3f, n: vec3f) -> vec3f {
  var l = u.uSpotPos[i] - p;
  let d2 = max(dot(l, l), 1e-4);
  l *= inverseSqrt(d2);
  let c = dot(n, l);
  if (c <= 0.0) { return vec3f(0.0); }
  let cone = smoothstep(u.uSpotCos[i].x, u.uSpotCos[i].y, dot(-l, u.uSpotDir[i]));
  return u.uSpotI[i] * (cone * c / d2);
}
// 全体照明：天井の長方形がむらなく光る面。点 p に届く光は、長方形の 4 辺から式で求める（src/room/gl.ts と同じ）
fn ambEdge(a: vec3f, b: vec3f, n: vec3f) -> f32 {
  let c = cross(a, b);
  let l = length(c);
  if (l < 1e-6) { return 0.0; }
  return acos(clamp(dot(a, b), -1.0, 1.0)) * dot(n, c) / l;
}
fn ambientIrradiance(p: vec3f, n: vec3f) -> vec3f {
  if (u.uAmbL.x + u.uAmbL.y + u.uAmbL.z <= 0.0 || p.y > u.uRoomMax.y - 1e-3) { return vec3f(0.0); }
  let y = u.uRoomMax.y;
  let v0 = normalize(vec3f(u.uAmbRect.x, y, u.uAmbRect.z) - p);
  let v1 = normalize(vec3f(u.uAmbRect.y, y, u.uAmbRect.z) - p);
  let v2 = normalize(vec3f(u.uAmbRect.y, y, u.uAmbRect.w) - p);
  let v3 = normalize(vec3f(u.uAmbRect.x, y, u.uAmbRect.w) - p);
  return u.uAmbL * (0.5 * abs(ambEdge(v0, v1, n) + ambEdge(v1, v2, n) + ambEdge(v2, v3, n) + ambEdge(v3, v0, n)));
}
// 全体照明の光る面そのものの明るさ（目に見える天井パネル。見え方だけ）
fn ambientPanel(face: i32, p: vec3f) -> vec3f {
  if (u.uAmbPanelOn > 0.5 && face == 2 && p.x > u.uAmbRect.x && p.x < u.uAmbRect.y && p.z > u.uAmbRect.z && p.z < u.uAmbRect.w) { return u.uAmbL; }
  return vec3f(0.0);
}
fn spotIrradiance(p: vec3f, n: vec3f) -> vec3f {
  var e = ambientIrradiance(p, n) + lighthouseIrr(p, n);
  for (var i = 0; i < MAX_SPOTS; i++) {
    if (f32(i) >= u.uSpotCount) { break; }
    e += spotOne(i, p, n);
  }
  return e;
}
fn spotBottom(b: vec3f) -> vec3f {
  var e = vec3f(0.0);
  for (var i = 0; i < MAX_SPOTS; i++) {
    if (f32(i) >= u.uSpotCount) { break; }
    let l = normalize(u.uSpotPos[i] - b);
    e += spotOne(i, b, vec3f(0.0, 1.0, 0.0)) * exp(-WATER_ABS * u.uPoolDepth / max(l.y, 0.2));
  }
  e += ambientIrradiance(b, vec3f(0.0, 1.0, 0.0)) * exp(-WATER_ABS * u.uPoolDepth * 1.3);
  return e * 0.97;
}
fn spotLamp(o: vec3f, d: vec3f, tMax: f32) -> vec3f {
  var col = vec3f(0.0);
  if (u.uSpotLampOn < 0.5) { return col; }
  var best = tMax;
  for (var i = 0; i < MAX_SPOTS; i++) {
    if (f32(i) >= u.uSpotCount) { break; }
    let oc = o - u.uSpotPos[i];
    let b = dot(oc, d);
    let h = b * b - (dot(oc, oc) - u.uSpotR * u.uSpotR);
    if (h < 0.0) { continue; }
    let t = -b - sqrt(h);
    if (t < 0.0 || t > best) { continue; }
    best = t;
    let nn = normalize(o + d * t - u.uSpotPos[i]);
    col = max(u.uSpotI[i] / (PI * u.uSpotR * u.uSpotR) * smoothstep(-0.2, 0.4, dot(nn, u.uSpotDir[i])), vec3f(0.01));
  }
  return col;
}
`;

// ---- 段階 1・2 で読む画像：光の揺らぎ（面ごと）とスクリーンの映像 ----
const textures = /* wgsl */ `
@group(0) @binding(2) var caus0: texture_2d<f32>;
@group(0) @binding(3) var caus1: texture_2d<f32>;
@group(0) @binding(4) var caus2: texture_2d<f32>;
@group(0) @binding(5) var caus4: texture_2d<f32>;
@group(0) @binding(6) var caus5: texture_2d<f32>;
@group(0) @binding(7) var causB: texture_2d<f32>;
@group(0) @binding(8) var linearS: sampler;
@group(0) @binding(9) var screenTex: texture_2d<f32>;
@group(0) @binding(10) var screenS: sampler;

const CAUS_TEXEL = ${(1 / CAUSTIC_SIZE).toFixed(6)};
// 光の揺らぎの画像は、網目を WebGL と同じ向き（v が下から上）に描いているので、画像の上下を入れ替えて読む
fn causTex(face: i32, uv: vec2f) -> f32 {
  let t = vec2f(uv.x, 1.0 - uv.y);
  if (face == 0) { return textureSampleLevel(caus0, linearS, t, 0.0).r; }
  if (face == 1) { return textureSampleLevel(caus1, linearS, t, 0.0).r; }
  if (face == 2) { return textureSampleLevel(caus2, linearS, t, 0.0).r; }
  if (face == 4) { return textureSampleLevel(caus4, linearS, t, 0.0).r; }
  if (face == 5) { return textureSampleLevel(caus5, linearS, t, 0.0).r; }
  return textureSampleLevel(causB, linearS, t, 0.0).r;
}
// 太陽には大きさ（0.53°）があるので、水面から数 m 先に届く光の模様は数 cm ぼける。その程度に近くの 5 点を平均する
fn blurTap(face: i32, uv: vec2f) -> f32 {
  let o = vec2f(1.2 * CAUS_TEXEL);
  return (2.0 * causTex(face, uv) + causTex(face, uv + o) + causTex(face, uv - o)
    + causTex(face, uv + vec2f(o.x, -o.y)) + causTex(face, uv + vec2f(-o.x, o.y))) / 6.0;
}
fn causticAt(face: i32, p: vec3f) -> f32 {
  if (u.uCausOn < 0.5 || face == 3 || (face >= 8 && face < 1088) || face >= 1120) { return 0.0; }
  return blurTap(dirOf(face), faceUV(face, p)); // 曲面の部屋の壁・天井は、向きの面の画像
}
// 水盤の底に屈折して届く日差し
fn causticBottom(p: vec3f) -> f32 {
  if (u.uCausOn < 0.5) { return 0.0; }
  return causTex(6, faceUV(3, p));
}

// スクリーンに映した映像が出す光（放射輝度）。lod < 0 なら、隣の画素との差（gScreenDx・gScreenDy）からぼかしの段を決める
var<private> gScreenDx: vec2f;
var<private> gScreenDy: vec2f;
fn screenUV(p: vec3f) -> vec2f {
  let uv = vec2f((p.x - u.uScreenRect.x) / (u.uScreenRect.y - u.uScreenRect.x), (p.y - u.uScreenRect.z) / (u.uScreenRect.w - u.uScreenRect.z));
  return vec2f(uv.x, 1.0 - uv.y); // 映像の画像は上が 0
}
fn screenLight(face: i32, p: vec3f, lod: f32) -> vec3f {
  if (u.uScreenOn < 0.5 || !onScreen(face, p)) { return vec3f(0.0); }
  let t = screenUV(p);
  var c: vec3f;
  if (lod < 0.0) { c = textureSampleGrad(screenTex, screenS, t, gScreenDx, gScreenDy).rgb; }
  else { c = textureSampleLevel(screenTex, screenS, t, lod).rgb; }
  c = clamp(c, vec3f(u.uScreenOut.x), vec3f(u.uScreenOut.y));
  return u.uScreenGain * pow(c, vec3f(2.2)); // 映像の色（sRGB）→ 光の強さ（線形）
}

fn isBad(v: vec3f) -> bool {
  let e = bitcast<vec3u>(v) & vec3u(0x7f800000u);
  return any(e == vec3u(0x7f800000u)); // 無限大か NaN
}
`;

// ---- 段階 0：水面の光の揺らぎ（コースティクス）----
// 水面の網目の各点で、日差しを反射（屈折）させた先を求め、その面の画像の上に網目を描き直す。
// 網目が小さく縮んだ所ほど光が集まって明るい（明るさ = 元の網目の面積 / 届いた先の面積）。重なった所は足し合わせる
const causticShader = /* wgsl */ `
${common}
struct CausticPass {
  gridO: vec3f,
  waterY: f32,
  gridU: vec3f,
  source: f32, // 0 = 水盤、1 = 窓の外の水面
  gridV: vec3f,
  mode: f32,   // 0 = 反射、1 = 屈折
  dest: f32,   // 届く先：0〜5 = 部屋の面、6 = 水盤の底
}
@group(1) @binding(0) var<uniform> cp: CausticPass;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) vOld: vec3f,
  @location(1) vNew: vec3f,
  @location(2) vW: f32,
}

@vertex fn vs(@location(0) uv: vec2f) -> VOut {
  let p0 = cp.gridO + uv.x * cp.gridU + uv.y * cp.gridV;
  var hw: vec3f;
  if (cp.source < 0.5) { hw = poolSurface(p0.xz); } else { hw = seaWave(p0.xz); }
  let n = waveNormal(hw);
  let p = vec3f(p0.x, cp.waterY + hw.x, p0.z);
  let ci = dot(n, u.uSunDir);
  let F = fresnelWater(ci);
  let refr = cp.mode > 0.5;
  var L: vec3f;
  if (refr) { L = refract(-u.uSunDir, n, 1.0 / IOR); } else { L = reflect(-u.uSunDir, n); }
  // 水面が受ける日差しの量（傾きの余弦）× 反射または屈折する割合
  var w = max(ci, 0.0) * select(F, 1.0 - F, refr) * cloudTrans(p);
  var o: vec3f;
  if (cp.source < 0.5) {
    // 水盤：その点に日差しが窓から届いているか
    o = vec3f(p.x, max(p.y, 0.0) + 1e-3, p.z);
    if (!seesOutside(o, u.uSunDir)) { w = 0.0; }
    if (refr) { o = vec3f(p.x, min(p.y, 0.0), p.z); }
  } else {
    // 窓の外の水面：反射した光が窓の開口を通るか
    let wx = select(u.uRoomMin.x, u.uRoomMax.x, i32(u.uWinFace) == 0);
    let t = (wx - p.x) / select(L.x, 1e-6, abs(L.x) < 1e-6);
    let q = p + L * t;
    if (!(t > 0.0 && q.z > u.uWinRect.x && q.z < u.uWinRect.y && q.y > u.uWinRect.z && q.y < u.uWinRect.w)) { w = 0.0; }
    o = q + L * 1e-3;
  }
  var x: vec3f;
  var tuv: vec2f;
  let dest = i32(cp.dest);
  if (dest == 6) {
    let t = clamp((-u.uPoolDepth - o.y) / min(L.y, -1e-4), 0.0, 1e3);
    x = o + L * t;
    tuv = faceUV(3, x);
  } else {
    let e = exitRoom(o, L);
    // 曲面の部屋の壁・天井（1088〜）は、向きの番号の面の画像に、当たった所を面に写して描く
    let shell = e.face >= 1088 && dirOf(e.face) == dest;
    if (e.face != dest && !shell) { w = 0.0; }
    let t = select(clamp(planeT(dest, o, L), 0.0, 1e3), e.t, shell);
    x = o + L * t;
    tuv = faceUV(dest, x);
  }
  var out: VOut;
  out.pos = vec4f(tuv * 2.0 - 1.0, 0.0, 1.0);
  out.vOld = p0;
  out.vNew = x;
  out.vW = w;
  return out;
}

@fragment fn fs(v: VOut) -> @location(0) vec4f {
  let oldA = length(cross(dpdx(v.vOld), dpdy(v.vOld)));
  let newA = length(cross(dpdx(v.vNew), dpdy(v.vNew)));
  return vec4f(min(v.vW * oldA / max(newA, 1e-9), 60.0), 0.0, 0.0, 1.0);
}
`;

// ---- 段階 1：空の光と照り返しを、光の経路を追って求め、前のフレームまでの平均と重ねる ----
// 保存する値は「その点が受ける光（直射日光と、画面に出す段階で足す光の揺らぎを除く）/ π」
const traceShader = /* wgsl */ `
${common}
${textures}
@group(0) @binding(1) var prevTex: texture_2d<f32>;

var<private> rngState: u32;
fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn rnd() -> f32 { rngState = pcg(rngState); return f32(rngState) * (1.0 / 4294967296.0); }

// 余弦に比例した向き（拡散反射の跳ね返り）
fn cosineSample(n: vec3f) -> vec3f {
  let u1 = rnd();
  let u2 = rnd();
  let r = sqrt(u1);
  let phi = 2.0 * PI * u2;
  let B = basis(n);
  return normalize(B.t * r * cos(phi) + B.b * r * sin(phi) + n * sqrt(max(0.0, 1.0 - u1)));
}

// 窓から見える空（と海）から受ける光（窓の面の 1 点を選ぶ）
// 窓から入る空の光。2 通りの選び方を混ぜる（多重重点サンプリング。GLSL 版の説明を参照）
// 窓が 2 つ（天窓＋左の窓）のときは、どちらの窓の点を選ぶかを半々で決める（GLSL 版の説明を参照）
fn windowSel() -> f32 { return select(1.0, 0.5, u.uWin2On > 0.5); }
fn windowOutwardK(k: i32) -> vec3f { return select(windowOutward(), vec3f(0.0, 1.0, 0.0), k == 2); }
fn windowPdf(k: i32, w: vec3f, d2: f32) -> f32 {
  if (k == 0) { return 0.0; }
  let r = select(u.uWinRect, u.uWin2Rect, k == 2);
  let area = (r.y - r.x) * (r.w - r.z);
  return windowSel() * d2 / (max(dot(windowOutwardK(k), w), 1e-6) * area);
}
fn skyNee(p: vec3f, n: vec3f) -> vec3f {
  // #shell
  // 曲面の部屋：窓の点は選ばない（src/room/gl.ts と同じ）
  return vec3f(0.0);
  // #end
  var k = 1;
  if (u.uWin2On > 0.5 && rnd() < 0.5) { k = 2; }
  let r1 = rnd();
  let r2 = rnd();
  var q = windowPoint(r1, r2);
  if (k == 2) { q = vec3f(mix(u.uWin2Rect.x, u.uWin2Rect.y, r1), u.uRoomMax.y, mix(u.uWin2Rect.z, u.uWin2Rect.w, r2)); }
  var w = q - p;
  let d2 = dot(w, w);
  w *= inverseSqrt(d2);
  let cp = dot(n, w);
  let cq = dot(windowOutwardK(k), w);
  if (cp <= 0.0 || cq <= 0.0) { return vec3f(0.0); }
  // 読み込んだ部屋の形は凸とは限らないので、窓の点までの間に物があれば届かない
  if (u.uPrimCount > 0.5) {
    let eo = exitRoom(p, w);
    if (eo.t * eo.t < d2 * 0.999 && !inWindow(eo.face, p + w * eo.t)) { return vec3f(0.0); }
  }
  return outsideRadianceAvg(w) * cp / (windowPdf(k, w, d2) + cp / PI);
}
fn skyBsdf(n: vec3f, d: vec3f, t: f32, k: i32) -> vec3f {
  let pc = dot(n, d) / PI;
  return outsideRadianceAvg(d) * pc / (windowPdf(k, d, t * t) + pc);
}

fn sunIrradiance(p: vec3f, n: vec3f) -> vec3f {
  // I を真上の別の光にしたときの光。H の網目に沿った幕は、照り返しでは平均の明るさにする（src/room/gl.ts と同じ）
  var cl: vec3f;
  if (u.uCurtTop.w > 0.5 && curtAbove()) { cl = curtainLightAvg(p, n); } else { cl = curtainLightBase(p, n); }
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return cl; }
  let r1 = rnd();
  let r2 = rnd();
  let l = sunDirAt(vec2f(r1, r2));
  let c = dot(n, l);
  if (c > 0.0 && seesOutside(p, l)) { return cl + u.uSunE * glassSunFactor(p, l, false) * (c * cloudTrans(p)); }
  return cl;
}

fn indirect(p0: vec3f, n0: vec3f) -> vec3f {
  var p = p0;
  var n = n0;
  var acc = skyNee(p, n) / PI;
  var thr = vec3f(1.0);
  // b 回目の光線で照り返しを 1 回たどる。照り返しの回数ぶんたどった後の 1 本は、空の光の 2 つ目の見本だけに使う
  for (var b = 0; b <= 6; b++) {
    let d = cosineSample(n);
    let e = exitRoom(p, d);
    let f = e.face;
    var q = p + d * e.t;
    if (inWindow(f, q)) { acc += thr * skyBsdf(n, d, e.t, windowIndex(f, q)); break; } // 窓から外へ出た：空の光の 2 つ目の見本
    if (b >= i32(u.uBounces)) { break; }
    acc += thr * screenLight(f, q, 5.0); // スクリーンに映した映像の光が、部屋をほんのり照らす
    let n2 = inwardNormal(f, q);
    var a: vec3f;
    var em: vec3f;
    q += n2 * EPS;
    if (u.uPoolOn > 0.5 && f == 3) {
      // 水盤の底：屈折して届いた日差し（光の揺らぎ）を、水に吸収されながら返す
      let absorb = exp(-WATER_ABS * 2.0 * u.uPoolDepth);
      a = texAlbedo(3, q, vec3f(${POOL_ALBEDO.toFixed(3)}), 20.0) * absorb;
      em = u.uSunE * causticBottom(q) + skyNee(q, n2) + spotIrradiance(q, n2) * 0.97;
    } else {
      a = albedoLod(f, q, 20.0); // 照り返しは、貼った画像の平均の色で返す
      em = sunIrradiance(q, n2) + u.uSunE * causticAt(f, q) + skyNee(q, n2) + spotIrradiance(q, n2);
    }
    acc += thr * a / PI * em;
    thr *= a; // 余弦に比例して向きを選ぶので、反射率を掛けるだけでよい
    p = q;
    n = n2;
  }
  return acc;
}

${FULLSCREEN_VS}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let fc = vec2f(pos.x, u.uRes.y - pos.y); // WebGL の gl_FragCoord と同じ（乱数の種も同じになる）
  rngState = pcg(u32(fc.x) + pcg(u32(fc.y) + pcg(u32(u.uFrame))));
  var sum = vec3f(0.0);
  let spp = i32(u.uSpp);
  for (var s = 0; s < spp; s++) {
    let r1 = rnd();
    let r2 = rnd();
    let h = primaryHit(fc - 0.5 + vec2f(r1, r2));
    if (!h.ok || inWindow(h.face, h.p)) { continue; } // 窓の外と部屋の外は画面に出す段階で描く
    let n = inwardNormal(h.face, h.p);
    sum += indirect(h.p + n * EPS, n);
  }
  var col = sum / f32(spp) * u.uLightGain.x; // 照り返しの明るさ
  if (isBad(col)) { col = vec3f(0.0); }
  let prev = textureLoad(prevTex, vec2i(pos.xy), 0).rgb;
  return vec4f(mix(prev, col, u.uBlend), 1.0);
}
`;

// ---- 段階 2：画面に出す。照り返しの成分をならし、反射率・直射日光・光の揺らぎを加えて、露出 → トーンマッピング → sRGB ----
const displayShader = /* wgsl */ `
${common}
${textures}
@group(0) @binding(1) var accumTex: texture_2d<f32>;

// 重ねた結果を、WebGL と同じ向きの画素の位置（左下が原点）で読む
// 点 p（dir なら向き p）が画面に映る位置（0〜1。z が 1 なら画面の中）。tri では、3 つのカメラのうち映る面を探す（camDir の逆）
fn viewUV(p: vec3f, dir: bool) -> vec3f {
  let rel = select(p - u.uCamPos, p, dir);
  let n = select(1.0, 3.0, u.uTri.x > 0.5);
  for (var i = 0.0; i < n; i += 1.0) {
    let yaw = select(0.0, triYaw(i), u.uTri.x > 0.5);
    let r = yawRot(rel, -yaw);
    let c = u.uViewProj * select(vec4f(r + u.uCamPos, 1.0), vec4f(r, 0.0), dir);
    if (c.w <= 0.0) { continue; }
    let uv = c.xy / c.w * 0.5 + 0.5;
    if (all(uv > vec2f(0.0)) && all(uv < vec2f(1.0))) { return vec3f((i + uv.x) / n, uv.y, 1.0); }
  }
  return vec3f(0.0);
}
fn accumAt(q: vec2f) -> vec3f {
  let last = vec2i(textureDimensions(accumTex)) - 1;
  let t = clamp(vec2i(i32(floor(q.x)), i32(floor(u.uRes.y - q.y))), vec2i(0), last);
  return textureLoad(accumTex, t, 0).rgb;
}

// ---- 水盤の魚・植物（段階 2 の前に描いた画像を読む。src/room/gl.ts と同じ）----
// objTex：物の直接の光（rgb）と、カメラからの道のり（a。水の中なら正、水の上なら負）。objAlb：物の色（rgb）と、物があるか（a）
@group(1) @binding(0) var objTex: texture_2d<f32>;
@group(1) @binding(1) var objAlb: texture_2d<f32>;
@group(1) @binding(2) var objShadowTex: texture_2d<f32>;
// I：光のカーテンの筋（小さい画像で求めたもの。curtainShader）
@group(1) @binding(3) var curtTex: texture_2d<f32>;
@group(1) @binding(4) var curtS: sampler;
// 筋の画像を、まわりの画素と混ぜて読む（src/room/gl.ts と同じ。uv は上が原点）
// 窓越しに見える雲（半分の解像度で求めたもの。cloudShader）。GPU が画像を 17 枚読めないときは、#cloudhalf〜#end を外す（切り替えは効かない）
// #cloudhalf
@group(1) @binding(5) var cloudTex: texture_2d<f32>;
// 雲を半分の解像度で求めたときは、向き d の雲をその画像から読んで、この画素の雲にする（src/room/gl.ts と同じ。画面の外の向きは、その場で求める）
fn cloudFromHalf(d: vec3f) {
  if (u.uCloudPerf.x < 0.5 || gCloudDone || u.uCloudOn < 0.5 || u.uCloudMode < 0.5 || d.y <= 0.0) { return; }
  let vu = viewUV(d, true);
  if (vu.z < 0.5) { return; }
  let uv = vu.xy;
  gCloudVal = textureSampleLevel(cloudTex, curtS, vec2f(uv.x, 1.0 - uv.y), 0.0); // 画像は上が原点
  gCloudDone = true;
}
// #end
// #nocloudhalf
fn cloudFromHalf(d: vec3f) { }
// #end
fn curtainBlur(uv: vec2f) -> vec3f {
  let t = 1.0 / vec2f(textureDimensions(curtTex));
  return 0.25 * (textureSampleLevel(curtTex, curtS, uv + t * vec2f(-0.75, -0.75), 0.0).rgb + textureSampleLevel(curtTex, curtS, uv + t * vec2f(0.75, -0.75), 0.0).rgb
    + textureSampleLevel(curtTex, curtS, uv + t * vec2f(-0.75, 0.75), 0.0).rgb + textureSampleLevel(curtTex, curtS, uv + t * vec2f(0.75, 0.75), 0.0).rgb);
}
struct ObjHit { ok: bool, under: bool, dist: f32, direct: vec3f, alb: vec3f }
// WebGL と同じ向きの画素の位置（左下が原点）で読む
fn objLoad(q: vec2f) -> ObjHit {
  let last = vec2i(textureDimensions(objTex)) - 1;
  let t = clamp(vec2i(i32(floor(q.x)), i32(floor(u.uRes.y - q.y))), vec2i(0), last);
  let a = textureLoad(objTex, t, 0);
  let b = textureLoad(objAlb, t, 0);
  return ObjHit(b.a > 0.5, a.w > 0.0, abs(a.w), a.rgb, b.rgb);
}
// 水面の点 p から屈折して水の中へ進む光線（rd）の先の物（魚・植物）：vec4f(物の明るさ, 水の中の道のり)。なければ道のり 1e9。
// 物の画像は平らな水面で屈折した見え方で描いてあるので、波で曲がった分（平らな水面との向きの差 × 物までの道のり）だけずらして読む
fn objUnder(p: vec3f, d: vec3f, rd: vec3f, ind: vec3f) -> vec4f {
  let none = vec4f(0.0, 0.0, 0.0, 1e9);
  if (u.uObjOn < 0.5) { return none; }
  let rf = refract(d, vec3f(0.0, 1.0, 0.0), 1.0 / IOR);
  let lw = u.uObjDepth / max(-rd.y, 0.2);
  let c = u.uViewProj * vec4f(p + (rd - rf) * lw, 1.0);
  if (c.w <= 0.0) { return none; }
  let h = objLoad((c.xy / c.w * 0.5 + 0.5) * u.uRes);
  if (!h.ok || !h.under) { return none; }
  // 物に届くまわりの光は、水面で受ける照り返しの光を、物の深さ（水の中の道のり × 下向きの割合）までの吸収で弱めたもの
  let w = max(h.dist - distance(u.uCamPos, p), 0.0);
  return vec4f(h.direct + h.alb * ind * exp(-WATER_ABS * w * max(-rd.y, 0.1)), w);
}
// 水盤の底の点 b で、魚・植物の影が日差しをさえぎらない割合
fn objShade(b: vec3f) -> f32 {
  if (u.uObjOn < 0.5) { return 1.0; }
  let a = u.uFishArea;
  let uv = vec2f((b.x - a.x) / (a.y - a.x), 1.0 - (b.z - a.z) / (a.w - a.z));
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return 1.0; }
  // 影の画像の画素の段が見えないよう、近くの 5 点でぼかす
  let o = 1.5 / f32(textureDimensions(objShadowTex).x);
  let sh = (2.0 * textureSampleLevel(objShadowTex, linearS, uv, 0.0).r
    + textureSampleLevel(objShadowTex, linearS, uv + vec2f(o, o), 0.0).r + textureSampleLevel(objShadowTex, linearS, uv - vec2f(o, o), 0.0).r
    + textureSampleLevel(objShadowTex, linearS, uv + vec2f(o, -o), 0.0).r + textureSampleLevel(objShadowTex, linearS, uv + vec2f(-o, o), 0.0).r) / 6.0;
  return 1.0 - 0.85 * sh;
}

// 太陽の円盤の決まった 12 点から、窓を通って届く直射日光（影の縁のぼけは円盤の大きさで決まる）
// ---- プリズム（画面に出す段階で足す光。src/room/gl.ts と同じ）----
fn spectrum(t: f32) -> vec3f {
  let c = clamp(abs(fract(t * 0.8 + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
  return mix(c, vec3f(0.6), 0.3);
}
fn hungLight(p: vec3f, n: vec3f) -> vec3f {
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  let d = -u.uSunDir;
  let cl = dot(n, u.uSunDir);
  let lit = cl > 0.0 && seesOutside(p, u.uSunDir);
  let hs = 0.5 * u.uPrismSize;
  var sum = vec3f(0.0);
  var shade = 0.0;
  var cover = 0.0;
  var hue = vec3f(0.0);
  for (var i = 0; i < MAX_PRISMS; i++) {
    if (f32(i) >= u.uPrismCount) { break; }
    let P = u.uPrismPos[i];
    if (!seesOutside(P, u.uSunDir)) { continue; }
    let sunP = cloudTrans(P);
    let v = p - P;
    let s = dot(v, d);
    if (lit && s > 0.0) { let r = length(v - d * s) / hs; shade += exp(-r * r) * sunP; }
    let D = length(v);
    if (D < 0.05) { continue; }
    let uu = v / D;
    let c = dot(n, -uu);
    if (c <= 0.0) { continue; }
    let A0 = normalize(u.uPrismAxis[i] - d * dot(u.uPrismAxis[i], d));
    let B0 = cross(d, A0);
    let b = hs / D;
    let spread = u.uPrismSize / (u.uPrismDisp * D + u.uPrismSize);
    for (var f = 0; f < 4; f++) {
      if (f32(f) >= u.uPrismFacets) { break; }
      let th = 6.2832 * f32(f) / u.uPrismFacets;
      let A = A0 * cos(th) + B0 * sin(th);
      let e = cross(A, d);
      let phi = atan2(dot(uu, e), dot(uu, d)) - u.uPrismDev * (0.75 + 0.25 * f32(f));
      let inFan = smoothstep(-b, b, phi) * (1.0 - smoothstep(-b, b, phi - u.uPrismDisp));
      let w = dot(uu, A) * D / hs;
      let m = inFan * exp(-w * w);
      if (m <= 1e-4) { continue; }
      let col = spectrum(clamp(phi / u.uPrismDisp, 0.0, 1.0));
      sum += col * (2.0 * m * spread * c * sunP / u.uPrismFacets);
      hue += col * (m * sunP);
      cover += m * sunP;
    }
  }
  sum *= u.uPrismStrength;
  // 日なたに落ちた虹は、白い日差しを虹の色に置き換える（src/room/gl.ts と同じ）
  if (!lit) { return u.uSunE * sum; }
  let sunHere = cl * cloudTrans(p);
  let k = u.uPrismVivid * min(cover, 1.0);
  let swap = hue / max(cover, 1e-4) * 1.6;
  return u.uSunE * (sum + sunHere * (k * (swap - vec3f(1.0)) - vec3f(min(shade, 1.0) * 0.35)));
}
// ---- A：日だまりの中の虹色の筋（src/room/gl.ts と同じ）----
fn prismHash(c: vec2f) -> vec2f {
  var q = fract(c.xyx * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.xx + q.yz) * q.zy);
}
fn streakPattern(q: vec2f) -> vec4f {
  let s = u.uStreakLen;
  let cell = s * 1.3;
  let gi = floor(q / cell);
  var sum = vec4f(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let c = gi + vec2f(f32(i), f32(j));
      let h = prismHash(c);
      let h2 = prismHash(c + 17.0);
      if (h2.x > u.uStreakAmount) { continue; }
      let ctr = (c + 0.2 + 0.6 * h) * cell;
      let ang = u.uStreakAngle + (h2.y - 0.5) * 0.6 + 0.25 * sin(u.uPrismPhase + 6.2832 * h.x);
      let e = vec2f(cos(ang), sin(ang));
      let d = q - ctr;
      let a = dot(d, e) / s + 0.5;
      let w = dot(d, vec2f(-e.y, e.x)) / (s * 0.25);
      let m = smoothstep(0.0, 0.2, a) * (1.0 - smoothstep(0.8, 1.0, a)) * exp(-w * w * 3.0);
      sum += vec4f(spectrum(clamp(a, 0.0, 1.0)), 1.0) * m;
    }
  }
  return sum;
}
fn streakLight(p: vec3f, n: vec3f) -> vec3f {
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  let c = dot(n, u.uSunDir);
  if (c <= 0.0 || !seesOutside(p, u.uSunDir)) { return vec3f(0.0); }
  let bs = basis(u.uSunDir);
  let pat = streakPattern(vec2f(dot(p, bs.t), dot(p, bs.b)));
  let delta = pat.rgb * (2.0 * u.uPrismStrength) - vec3f(min(pat.a, 1.0) * min(u.uPrismStrength, 1.0));
  return u.uSunE * (c * cloudTrans(p)) * delta;
}

// ---- C：窓をプリズムの板で覆う（src/room/gl.ts と同じ）----
const PANEL_SAMPLES = 16;
fn spectrumPure(t: f32) -> vec3f {
  return clamp(abs(fract(t * 0.8 + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
}
fn panelLight(p: vec3f, n: vec3f) -> vec3f {
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  var sum = vec3f(0.0);
  var wsum = vec3f(0.0);
  for (var j = 0; j < PANEL_SAMPLES; j++) { wsum += spectrumPure((f32(j) + 0.5) / f32(PANEL_SAMPLES)); }
  for (var k = 1; k <= 2; k++) {
    if (k == 2 && u.uWin2On < 0.5) { break; }
    if (dot(u.uSunDir, select(windowOutward(), vec3f(0.0, 1.0, 0.0), k == 2)) <= 0.0) { continue; }
    let face = select(i32(u.uWinFace), 2, k == 2);
    var A = vec3f(0.0, sin(u.uPanelRidge), cos(u.uPanelRidge));
    if (face == 2) { A = vec3f(cos(u.uPanelRidge), 0.0, sin(u.uPanelRidge)); }
    let axs = cross(A, u.uSunDir);
    let ad = dot(A, u.uSunDir);
    for (var j = 0; j < PANEL_SAMPLES; j++) {
      let t = (f32(j) + 0.5) / f32(PANEL_SAMPLES);
      let ang = u.uPrismDev + u.uPrismDisp * t;
      let L = u.uSunDir * cos(ang) + axs * sin(ang) + A * ad * (1.0 - cos(ang));
      let c = dot(n, L);
      if (c <= 0.0) { continue; }
      let e = exitRoom(p, L);
      let q = p + L * e.t;
      var hit = inWindow1(e.face, q);
      if (k == 2) { hit = inWindow2(e.face, q); }
      if (hit) { sum += spectrumPure(t) * c; }
    }
  }
  return u.uSunE * (cloudTrans(p) * u.uPrismStrength) * sum / wsum;
}

// ---- D：日差しの先の虹の筋（窓ガラスのプリズムから出る細い光の束）----
const BEAM_SAMPLES = 7;
fn beamLight(p: vec3f, n: vec3f) -> vec3f {
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  let d = -u.uSunDir;
  let cl = dot(n, u.uSunDir);
  let lit = cl > 0.0 && seesOutside(p, u.uSunDir);
  let r0 = 0.5 * u.uPrismSize;
  var wsum = vec3f(0.0);
  for (var j = 0; j < BEAM_SAMPLES; j++) { wsum += spectrumPure((f32(j) + 0.5) / f32(BEAM_SAMPLES)); }
  var sum = vec3f(0.0);
  var hue = vec3f(0.0);
  var cover = 0.0;
  for (var i = 0; i < MAX_PRISMS; i++) {
    if (f32(i) >= u.uPrismCount) { break; }
    let P = u.uPrismPos[i];
    if (!seesOutside(P, u.uSunDir)) { continue; }
    var A = u.uPrismAxis[i] - d * dot(u.uPrismAxis[i], d);
    if (dot(A, A) < 1e-6) { continue; }
    A = normalize(A);
    let e = cross(A, d);
    let v = p - P;
    let sunP = cloudTrans(P);
    var mMax = 0.0;
    for (var j = 0; j < BEAM_SAMPLES; j++) {
      let t = (f32(j) + 0.5) / f32(BEAM_SAMPLES);
      let ang = u.uPrismDev + u.uPrismDisp * t;
      let L = d * cos(ang) + e * sin(ang);
      let s = dot(v, L);
      if (s <= 0.0) { continue; }
      let c = dot(n, -L);
      if (c <= 0.0) { continue; }
      let R = r0 + u.uBeamBlur * s;
      let w = v - L * s;
      let m = exp(-2.0 * dot(w, w) / (R * R));
      if (m <= 1e-4) { continue; }
      let col = spectrumPure(t);
      sum += col * (m * (r0 * r0) / (R * R) * c * sunP);
      hue += col * (m * sunP);
      mMax = max(mMax, m);
    }
    cover += mMax * sunP;
  }
  sum *= u.uPrismStrength / max(dot(wsum, vec3f(1.0 / 3.0)), 1e-4);
  if (!lit) { return u.uSunE * sum; }
  let sunHere = cl * cloudTrans(p);
  let k = u.uPrismVivid * min(cover, 1.0);
  let swap = hue / max(dot(hue, vec3f(1.0 / 3.0)), 1e-4);
  return u.uSunE * (sum + sunHere * k * (swap - vec3f(1.0)));
}

fn patternLight(p: vec3f, n: vec3f) -> vec3f {
  if (u.uPrismOn < 0.5) { return vec3f(0.0); }
  if (u.uPrismPattern < 0.5) { return streakLight(p, n); }
  if (u.uPrismPattern < 1.5) { return hungLight(p, n); }
  if (u.uPrismPattern > 2.5 && u.uPrismPattern < 3.5) { return beamLight(p, n); }
  return vec3f(0.0);
}

// ---- E・F・G 共通：有機的な縁（src/room/gl.ts と同じ）----
fn pastelTint(q: vec2f, t: f32, amt: f32) -> vec3f {
  let h = spectrumPure(fract(0.5 + 0.6 * orgNoise(q, t)));
  return vec3f(1.0) + amt * 0.6 * (h / max(dot(h, vec3f(1.0 / 3.0)), 1e-3) - vec3f(1.0));
}
fn organicEdge(sd: f32, e: vec4f, lk: vec2f) -> vec3f {
  var sum = vec3f(0.0);
  var wsum = vec3f(0.0);
  for (var j = 0; j < 7; j++) {
    let t = (f32(j) + 0.5) / 7.0;
    let c = spectrumPure(t);
    wsum += c;
    sum += c * (1.0 - smoothstep(-e.y, e.y, sd + (t - 0.5) * e.x));
  }
  var col = sum / wsum;
  let l = dot(col, vec3f(1.0 / 3.0));
  col = max(vec3f(l) + (col - vec3f(l)) * lk.x, vec3f(0.0));
  let h = 1.0 - min(max(sd, 0.0) / e.w, 1.0);
  return col + (e.z * h * h * (1.0 - min(l, 1.0))) * (vec3f(0.3) + 0.7 * spectrumPure(lk.y));
}
// F：窓の縁までの符号つきの距離（窓の面の上、中は負）と、窓の面の上の位置（xy = 位置、z = 距離）
fn windowSd(p: vec3f) -> vec3f {
  var best = vec3f(0.0, 0.0, 1e3);
  for (var k = 1; k <= 2; k++) {
    if (k == 2 && u.uWin2On < 0.5) { break; }
    if (dot(u.uSunDir, select(windowOutward(), vec3f(0.0, 1.0, 0.0), k == 2)) <= 0.0) { continue; }
    let face = select(i32(u.uWinFace), 2, k == 2);
    let t = planeT(face, p, u.uSunDir);
    if (t <= 0.0) { continue; }
    let h = p + u.uSunDir * t;
    let uv = select(h.zy, h.xz, face == 2);
    var r = select(u.uWinRect, u.uWin2Rect, k == 2);
    if (u.uWin2On > 0.5 && u.uWin2Rect.x <= u.uRoomMin.x + 1e-3 && u.uWinRect.w >= u.uRoomMax.y - 1e-3) {
      if (k == 1) { r.w = 1e3; } else { r.x = -1e3; }
    }
    let dd = abs(uv - 0.5 * vec2f(r.x + r.y, r.z + r.w)) - 0.5 * vec2f(r.y - r.x, r.w - r.z);
    let sd = length(max(dd, vec2f(0.0))) + min(max(dd.x, dd.y), 0.0);
    if (sd < best.z) { best = vec3f(uv, sd); }
  }
  return best;
}
fn organicSun(p: vec3f, n: vec3f) -> vec3f {
  let cl = dot(n, u.uSunDir);
  if (cl <= 0.0 || u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  let w = windowSd(p);
  if (w.z > 1e2) { return vec3f(0.0); }
  let qs = w.xy / u.uOrgShape.y;
  var m = organicEdge(w.z + u.uOrgShape.x * orgNoise(qs, u.uOrgShape.z), u.uOrgEdge, u.uOrgLook);
  m *= pastelTint(qs * 0.3 + 3.1, u.uOrgShape.z * 0.5, u.uOrgShape.w);
  return u.uSunE * (cl * cloudTrans(p)) * m;
}
// H：水のきらめき（src/room/gl.ts と同じ）
fn shimLine(e: f32, w: f32) -> f32 {
  return exp(-e * e / (w * w)) + 0.25 * exp(-e / (3.0 * w));
}
fn shimColorAt(s: f32) -> vec3f {
  if (u.uShimPalN < 1.5) { return spectrumPure(mix(u.uShimColor.y, u.uShimColor.z, s)); }
  let k = clamp(s, 0.0, 1.0) * (u.uShimPalN - 1.0);
  let i = i32(min(floor(k), u.uShimPalN - 2.0));
  return mix(u.uShimPal[i], u.uShimPal[i + 1], k - f32(i));
}
fn shimSat(c: vec3f) -> vec3f {
  let l = dot(c, vec3f(1.0 / 3.0));
  return max(vec3f(l) + (c - vec3f(l)) * u.uShimColor.w, vec3f(0.0));
}
fn shimmer(p: vec3f, n: vec3f) -> vec3f {
  if (u.uShimOn == 0.0) { return vec3f(1.0); }
  var q: vec2f;
  if (u.uCurtFuse > 0.5 && (u.uSunDir.y > 0.02 || curtAbove())) {
    q = curtainPlane(p);
  } else if (u.uShimSurface > 0.5) {
    q = select(select(p.xy, p.zy, abs(n.x) > 0.5), p.xz, abs(n.y) > 0.5);
  } else {
    let ws = windowSd(p);
    if (ws.z > 1e2) { return vec3f(1.0); }
    q = ws.xy;
  }
  let t = u.uShimShape.w;
  let w = u.uShimShape.y;
  let base = shimBase(q);
  let x = base.xy;
  let e = base.z;
  let dd = u.uShimLook.z * vec2f(0.6, 0.8);
  let nc = u.uShimColor.x;
  var sum = vec3f(0.0);
  var wsum = 0.0;
  for (var j = 0; j < MAX_SHIM_COLORS; j++) {
    if (f32(j) >= nc) { break; }
    let s = f32(j) / (nc - 1.0);
    let c = shimColorAt(s);
    var cell = e;
    if (u.uShimLook.z != 0.0 && 2.0 * s - 1.0 != 0.0) { cell = shimCell(x + (2.0 * s - 1.0) * dd, t); }
    sum += c * shimLine(cell, w);
    wsum += dot(c, vec3f(0.2126, 0.7152, 0.0722));
  }
  let l = shimSat(sum / max(wsum, 1e-3));
  var film = vec3f(1.0);
  if (u.uShimLook.w != 0.0) {
    film = shimSat(shimColorAt(abs(2.0 * fract(0.5 * orgNoise(x * 0.4 + 2.7, 0.6 * t) + 2.0 * e) - 1.0)));
    film /= max(dot(film, vec3f(1.0 / 3.0)), 1e-3);
  }
  let m = (u.uShimLook.x * u.uShimBaseCol + u.uShimLook.y * l * u.uShimLineCol) * mix(vec3f(1.0), film, u.uShimLook.w * exp(-e / (4.0 * w)));
  return mix(vec3f(1.0), m, u.uShimOn);
}

// I を真上の別の光にしたとき、画面に見える面が受ける光。H と融合するときは、落ちた所にきらめきの網目を掛ける
fn curtainLight(p: vec3f, n: vec3f) -> vec3f {
  let k = curtainLightBase(p, n);
  if (u.uCurtFuse > 0.5 && k.x + k.y + k.z > 0.0) { return k * shimmer(p, n); }
  return k;
}

// ---- I：日差しと交わる所を強める（u.uCross。真上の光のとき。src/room/gl.ts と同じ）----
fn crossHash3(c: vec3f) -> vec3f { return fract(sin(vec3f(dot(c, vec3f(127.1, 311.7, 74.7)), dot(c, vec3f(269.5, 183.3, 246.1)), dot(c, vec3f(113.5, 271.9, 124.6)))) * 43758.5453); }
fn crossHue(h: f32) -> vec3f { return clamp(abs(fract(h + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0)); }
fn crossSat(c: vec3f, k: f32) -> vec3f { let l = dot(c, vec3f(0.2126, 0.7152, 0.0722)); return max(vec3f(0.0), l + (c - l) * k); }
// 色のついた光（プリズムの虹・光のカーテン・きらめきの色など）の色の濃さ（uLightGain.w。1 でそのまま、0 で色なし）。
// 日差しの色（夕方の赤みなど）は変えないように、日差しの色で割ってから濃さを変え、掛け戻す（src/room/gl.ts と同じ）
fn lightSat(c: vec3f) -> vec3f {
  let k = u.uLightGain.w;
  if (abs(k - 1.0) < 1e-3) { return c; }
  let se = u.uSunE / max(dot(u.uSunE, vec3f(0.2126, 0.7152, 0.0722)), 1e-6);
  let s = select(vec3f(1.0), max(se, vec3f(1e-3)), u.uSunE.x + u.uSunE.y + u.uSunE.z > 0.0);
  return s * crossSat(c / s, k);
}
fn crossTwinkle(h: vec3f) -> f32 { return pow(0.5 + 0.5 * sin(u.uCross.w * (1.5 + 2.5 * h.y) + 6.2832 * h.z), 16.0); }
fn crossSparkColor(h: vec3f) -> vec3f { return mix(vec3f(1.0), crossHue(fract(h.y * 7.3 + h.x)), 0.5); }
fn crossSurface(p: vec3f, sun: vec3f, cur: vec3f) -> vec3f {
  var s = sun + cur;
  if (u.uCross.x < 0.5) { return s; }
  let ss = dot(sun, vec3f(1.0)) / max(dot(u.uSunE, vec3f(1.0)), 1e-4);
  let cc = dot(cur, vec3f(1.0)) / max(dot(u.uCurtE, vec3f(1.0)), 1e-4);
  let ov = clamp(2.0 * min(ss, cc), 0.0, 1.0);
  if (ov <= 0.0) { return s; }
  s = crossSat(s, 1.0 + 2.5 * u.uCross.y * ov);
  let c = floor(p / 0.03);
  let h = crossHash3(c);
  if (h.x < 0.35 * u.uCross.z) {
    let q = (c + 0.2 + 0.6 * crossHash3(c + 17.0)) * 0.03;
    let r = clamp(1.5 * distance(u.uCamPos, p) * u.uPixAngle, 0.002, 0.012);
    let b = (1.0 - smoothstep(0.0, r, distance(p, q))) * crossTwinkle(h) * ov;
    s += (u.uSunE + u.uCurtE) * (6.0 * b) * crossSparkColor(h);
  }
  return s;
}
// I を真上の別の光にしたとき、水盤の底 b に届く光（水の吸収は呼ぶ側で掛ける）
fn curtainBottom(b: vec3f) -> vec3f {
  if (u.uCurtOn < 0.5 || !curtAbove()) { return vec3f(0.0); }
  return curtainLight(vec3f(b.x, EPS, b.z), vec3f(0.0, 1.0, 0.0)) * ((1.0 - fresnelWater(1.0)) * objShade(b));
}

// I：視線で空気が散らして目に届く日差し（光のカーテンの筋。src/room/gl.ts と同じ）
fn curtainAir(o: vec3f, d: vec3f, tmax0: f32, px: vec2f) -> vec3f {
  if (u.uCurtOn < 0.5 || u.uCurtLook.x <= 0.0 || (!curtAbove() && u.uSunDir.y <= 0.02)) { return vec3f(0.0); }
  let above = curtAbove();
  let L = curtL();
  let dd = safeDir(d);
  let top = select(u.uRoomMax.y, max(u.uRoomMax.y, curtTop()), above);
  var tmax = tmax0;
  if (above && top > u.uRoomMax.y + 0.01 && d.y > 0.0 && o.y + d.y * tmax > u.uRoomMin.y + 0.85 * (u.uRoomMax.y - u.uRoomMin.y)) { tmax = 1e3; }
  let a = (u.uRoomMin - o) / dd;
  let b = (vec3f(u.uRoomMax.x, top, u.uRoomMax.z) - o) / dd;
  let t0 = max(max(max(min(a.x, b.x), min(a.y, b.y)), min(a.z, b.z)), 0.0);
  let t1 = min(min(min(max(a.x, b.x), max(a.y, b.y)), max(a.z, b.z)), tmax);
  if (t1 <= t0) { return vec3f(0.0); }
  let ns = 16;
  let dt = (t1 - t0) / f32(ns);
  gCurtBlur = select(0.0, dt * length(d.xz) / u.uShimShape.x, above && u.uCurtTop.w > 0.5);
  var fadeLen = 0.0;
  if (top > u.uRoomMax.y + 0.01) { fadeLen = max(0.3 * (top - u.uRoomMin.y), 0.5); }
  // 点の並びは画素ごとにずらし、さらに毎フレームずらす（前のフレームと混ぜて平均すると、視線に沿ってなめらかになる。src/room/gl.ts と同じ）
  let j = fract(52.9829189 * fract(dot(px, vec2f(0.06711056, 0.00583715))) + u.uCurtJit.z);
  var sum = 0.0;
  var col = vec3f(0.0);
  // 日差しと交わる所（真上の光のとき。src/room/gl.ts と同じ）
  let xOn = above && u.uCross.x > 0.5 && u.uSunDir.y > 0.0 && u.uSunE.x + u.uSunE.y + u.uSunE.z > 0.0;
  var tot = 0.0;
  var xs = 0.0;
  var spark = vec3f(0.0);
  for (var i = 0; i < 32; i++) {
    if (i >= ns) { break; }
    let ti = t0 + (f32(i) + j) * dt;
    let x = o + d * ti;
    var m = curtainMask(x);
    if (!above) { m *= cloudOnly(x); }
    if (fadeLen > 0.0) { m *= smoothstep(top, top - fadeLen, x.y); }
    var reach = false;
    if (m > 0.002) {
      if (above) { reach = curtReach(x); } else { reach = seesOutside(x, u.uSunDir); }
    }
    if (reach) {
      if (u.uCurtFuse > 0.5) { col += m * shimmer(x, vec3f(0.0, 1.0, 0.0)); } else { sum += m; }
      tot += m;
      if (xOn && seesOutside(x, u.uSunDir)) {
        let sh = m * cloudOnly(x);
        xs += sh;
        let c = floor(x / 0.4);
        let h = crossHash3(c);
        if (h.x < 0.5 * u.uCross.z) {
          let q = (c + 0.1 + 0.8 * crossHash3(c + 31.0)) * 0.4;
          let tq = dot(q - o, d);
          let r = max(0.01, tq * u.uPixAngle * u.uCurtDiv);
          let dq = length(q - o - d * tq);
          if (abs(tq - ti) < 0.5 * dt) { spark += sh * (1.0 - smoothstep(0.0, r, dq)) * crossTwinkle(h) * crossSparkColor(h); }
        }
      }
    }
  }
  gCurtBlur = 0.0;
  let g = u.uCurtLook.y;
  let c = dot(d, L);
  let phase = (1.0 - g * g) / (4.0 * PI * pow(max(1.0 + g * g - 2.0 * g * c, 1e-4), 1.5));
  let air = select(u.uSunE, u.uCurtE, above) * (0.1 * u.uCurtLook.x * 4.0 * PI * phase * dt) * (col + vec3f(sum));
  if (!xOn || xs <= 0.0) { return air; }
  let ov = clamp(2.0 * xs / max(tot, 1e-4), 0.0, 1.0);
  return crossSat(air, 1.0 + 2.5 * u.uCross.y * ov) + (u.uSunE + u.uCurtE) * (0.6 * u.uCross.z) * spark;
}
// G：虹のしみ（src/room/gl.ts と同じ）
fn blobLight(p: vec3f, n: vec3f) -> vec3f {
  if (u.uBlobCount < 0.5 || u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  let d = -u.uSunDir;
  let r0 = u.uBlobBeam.x;
  let reach = 1.0 + u.uBlobShape.x + 0.5 * abs(u.uBlobEdge.x) + u.uBlobEdge.y + select(0.0, u.uBlobEdge.w, u.uBlobEdge.z > 0.0);
  var sum = vec3f(0.0);
  for (var i = 0; i < MAX_BLOBS; i++) {
    if (f32(i) >= u.uBlobCount) { break; }
    let P = u.uBlobPos[i];
    if (!seesOutside(P, u.uSunDir)) { continue; }
    var A = u.uBlobAxis[i] - d * dot(u.uBlobAxis[i], d);
    if (dot(A, A) < 1e-6) { continue; }
    A = normalize(A);
    let L = d * cos(u.uBlobBeam.z) + cross(A, d) * sin(u.uBlobBeam.z);
    let v = p - P;
    let s = dot(v, L);
    if (s <= 0.0) { continue; }
    let c = dot(n, -L);
    if (c <= 0.0) { continue; }
    let R = r0 + u.uBlobBeam.y * s;
    let w = v - L * s;
    let xy = vec2f(dot(w, A), dot(w, cross(L, A))) / R;
    let r = length(xy);
    if (r > reach) { continue; }
    let th = atan2(xy.y, xy.x + 1e-6);
    let ph = f32(i) * 2.399;
    let t = u.uBlobShape.y;
    let rr = 1.0 + u.uBlobShape.x * (0.5 * sin(2.0 * th + ph + t) + 0.3 * sin(3.0 * th + 1.7 * ph - 0.8 * t) + 0.2 * sin(5.0 * th + 2.3 * ph + 1.3 * t));
    let m = organicEdge(r - rr, u.uBlobEdge, u.uBlobLook) * pastelTint(xy + ph, 0.5 * t, u.uBlobShape.z);
    sum += m * ((r0 * r0) / (R * R) * c * cloudTrans(P));
  }
  return u.uSunE * (u.uBlobBeam.w * sum);
}

// プリズムで日差しに足す光（A・B・D と G。C と F は日差しそのものを置き換えるので sunLight で扱う）
fn prismLight(p: vec3f, n: vec3f) -> vec3f {
  return patternLight(p, n) + blobLight(p, n);
}
fn panelOn() -> bool { return u.uPrismOn > 0.5 && u.uPrismPattern > 1.5 && u.uPrismPattern < 2.5; }

fn causticRGB(f: i32, p: vec3f, n: vec3f) -> vec3f {
  let c = causticAt(f, p);
  if (u.uPrismCaus <= 0.0) { return vec3f(c); }
  let s = u.uSunDir - n * dot(u.uSunDir, n);
  var d = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.5);
  if (dot(s, s) > 1e-6) { d = normalize(s); }
  let q = min(p - u.uRoomMin, u.uRoomMax - p) + abs(n) * 1e3;
  let rim = smoothstep(0.0, max(u.uPrismFadeM, 0.1), min(q.x, min(q.y, q.z)));
  return mix(vec3f(c), vec3f(causticAt(f, p + d * u.uPrismCaus), c, causticAt(f, p - d * u.uPrismCaus)), rim);
}
fn causticBottomRGB(b: vec3f, fade: f32) -> vec3f {
  let c = causticBottom(b);
  if (fade <= 0.0 || u.uPrismCaus <= 0.0) { return vec3f(c); }
  let s = u.uSunDir.xz;
  var d = vec2f(1.0, 0.0);
  if (dot(s, s) > 1e-6) { d = normalize(s); }
  d *= u.uPrismCaus;
  let rgb = vec3f(causticBottom(b + vec3f(d.x, 0.0, d.y)), c, causticBottom(b - vec3f(d.x, 0.0, d.y)));
  return mix(vec3f(c), rgb, fade);
}
fn sunInterior(o: vec3f) -> f32 {
  var v = select(0.0, 1.0, seesOutside(o, u.uSunDir));
  for (var k = 0; k < 8; k++) {
    let a = 0.7854 * f32(k);
    if (seesOutside(o + vec3f(cos(a), 0.0, sin(a)) * u.uPrismFadeM, u.uSunDir)) { v += 1.0; }
  }
  let rim = min(min(o.x - u.uRoomMin.x, u.uRoomMax.x - o.x), min(o.z - u.uRoomMin.z, u.uRoomMax.z - o.z));
  return smoothstep(0.5, 1.0, v / 9.0) * smoothstep(0.0, max(u.uPrismFadeM, 0.1), rim);
}

fn sunDirect(p: vec3f, n: vec3f) -> vec3f {
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0) { return vec3f(0.0); }
  var sum = 0.0;
  let np = i32(u.uSunPts); // 太陽の円盤の点の数（既定 12。軽くするときは減らす）
  for (var k = 0; k < 12; k++) {
    if (k >= np) { break; }
    let r = vec2f((f32(k) + 0.5) / f32(np), fract(f32(k) * 0.618034));
    let l = sunDirAt(r);
    let c = dot(n, l);
    if (c > 0.0 && seesOutside(p, l)) { sum += c; }
  }
  if (sum > 0.0) { return u.uSunE * (sum / f32(np) * cloudTrans(p)); }
  return vec3f(0.0);
}
// 画面に出すときの直射日光（プリズムを含む。C のときは、板で曲がった日差しに置き換える）
fn sunLight(p: vec3f, n: vec3f) -> vec3f {
  if (panelOn()) { return panelLight(p, n) + blobLight(p, n); }
  var sun: vec3f;
  if (u.uOrgOn > 0.5) { sun = organicSun(p, n); } else { sun = sunDirect(p, n); }
  if (u.uGlassMask > 0.5 && sun.x + sun.y + sun.z > 0.0) { sun *= glassSunFactor(p, u.uSunDir, true); }
  if (u.uShimOn > 0.0 && sun.x + sun.y + sun.z > 0.0) { sun *= shimmer(p, n); }
  return (sun + prismLight(p, n)) * u.uSurfGain.w; // 日だまりの明るさ
}

// 照り返しの成分を、同じ面の近くの画素どうしでならす
fn smoothedIndirect(px: vec2f, face: i32, pc: vec3f) -> vec3f {
  let center = accumAt(px);
  if (u.uStride <= 0.0) { return center; }
  let screenC = onScreen(face, pc);
  var sum = vec3f(0.0);
  var wsum = 0.0;
  let rad = i32(u.uSmoothR); // ならす範囲の半径（既定 3 = 7×7）
  for (var j = -3; j <= 3; j++) {
    for (var i = -3; i <= 3; i++) {
      if (abs(i) > rad || abs(j) > rad) { continue; }
      if (i == 0 && j == 0) { sum += center; wsum += 1.0; continue; }
      // 読む位置を画素ごと・点ごとにばらばらに少しずらす（src/room/gl.ts と同じ）
      let ij = vec2f(f32(i), f32(j));
      var jt = fract(sin(vec2f(dot(px + ij * 7.13, vec2f(12.9898, 78.233)), dot(px - ij.yx * 3.71, vec2f(39.346, 11.135)))) * 43758.5453) - 0.5;
      if (i == 0 && j == 0) { jt = vec2f(0.0); }
      let q = px + (ij + 0.9 * jt) * u.uStride;
      if (q.x < 0.0 || q.y < 0.0 || q.x > u.uRes.x || q.y > u.uRes.y) { continue; }
      let h = primaryHit(q);
      if (!h.ok || h.face != face || inWindow(h.face, h.p) || onScreen(h.face, h.p) != screenC) { continue; }
      let dp = h.p - pc;
      let w = exp(-f32(i * i + j * j) / 8.0 - dot(dp, dp) / (2.0 * u.uSigmaP * u.uSigmaP));
      sum += w * accumAt(q);
      wsum += w;
    }
  }
  if (wsum > 0.0) { return sum / wsum; }
  return center;
}

// 水面に映った部屋の面の明るさ（照り返しの成分は、その点が画面に映っていればその画素の値を使う）
fn surfaceRadiance(f: i32, q: vec3f, fallback: vec3f) -> vec3f {
  let n = inwardNormal(f, q);
  let a = albedo(f, q);
  var ind = fallback;
  let vu = viewUV(q, false);
  if (vu.z > 0.5) { ind = accumAt(vu.xy * u.uRes); }
  return a * ind + a / PI * (lightSat(crossSurface(q, sunLight(q + n * EPS, n), curtainLight(q + n * EPS, n)) + u.uSunE * causticRGB(f, q, n)) + spotIrradiance(q + n * EPS, n)) + screenLight(f, q, 2.0) + ambientPanel(f, q);
}

// 水盤の底に届く日差し。C（プリズムの板）のときは、板で曲がった日差し（水面の揺らぎは省く）
// E：日だまりの縁をずらす、進む波（src/room/gl.ts と同じ）
fn waveEdge(xz: vec2f) -> f32 {
  let k = 6.2832 / u.uWaveShape.y;
  let t = u.uWaveShape.z;
  let q = xz + 0.08 * u.uWaveShape.y * vec2f(sin(xz.y * k * 0.7 + 0.3 * t), sin(xz.x * k * 0.6 - 0.4 * t));
  return 0.5 * sin(dot(q, vec2f(0.8, 0.6)) * k - t) + 0.3 * sin(dot(q, vec2f(-0.5, 0.87)) * k * 1.37 - 1.21 * t + 1.3)
    + 0.2 * sin(dot(q, vec2f(0.96, -0.28)) * k * 2.11 - 1.6 * t + 0.4);
}
fn bottomSun(b: vec3f, fade: f32, edge: vec3f, flatSun: f32, inner: f32) -> vec3f {
  let top = vec3f(b.x, EPS, b.z);
  let up = vec3f(0.0, 1.0, 0.0);
  if (panelOn()) { return panelLight(top, up) * 0.97 + blobLight(top, up); }
  var c = causticBottomRGB(b, fade);
  if (u.uWaveOn > 0.5 || u.uOrgOn > 0.5) { c = mix(vec3f(flatSun), c, inner) * edge; }
  if (u.uGlassMask > 0.5 && c.x + c.y + c.z > 0.0) { c *= glassSunFactor(top, u.uSunDir, true); }
  if (u.uShimOn > 0.0 && c.x + c.y + c.z > 0.0) { c *= shimmer(top, up); }
  return u.uSunE * c + prismLight(top, up);
}

// 水盤の水面の波。壁の下が開いているときは、窓の外の海と同じ波（FFT のときは FFT の画像）を、つながる面に近いほど強く入れる
// （面の所で窓の外の海と波がそろう。光の網目の計算は FFT の画像を読めないので、正弦波の海で代える）
fn poolSurfaceView(p: vec3f, d: vec3f) -> vec3f {
  let k = poolSeaInflow(p.xz);
  if (k < 1e-3) { return poolWave(p.xz) + fishRipple(p.xz); }
  let fw = distance(u.uCamPos, p) * u.uPixAngle / sqrt(max(-d.y, 1e-3));
  var s: vec3f;
  if (u.uOceanOn > 0.5) { s = oceanSurface(p.xz, fw).xyz; } else { s = seaSurface(p.xz, fw).xyz; }
  return mix(poolWave(p.xz), s, k) + fishRipple(p.xz);
}

// 水盤のくぼみの壁（STEP の床の穴の壁。src/room/gl.ts と同じ）。o から d へ進んで壁に当たるまでの距離（w）と、壁の内向きの向き（xyz）。
// o がくぼみの外（穴の縁）なら、すぐ当たる
fn poolPitWall(o: vec3f, d: vec3f) -> vec4f {
  let r = u.uPoolRect;
  if (o.x < r.x || o.x > r.y || o.z < r.z || o.z > r.w) { return vec4f(normalize(vec3f(-d.x, 0.0, -d.z) + vec3f(1e-6)), 0.0); }
  var h = vec4f(0.0, 0.0, 0.0, 1e9);
  if (d.x > 1e-6) { let t = (r.y - o.x) / d.x; if (t < h.w) { h = vec4f(-1.0, 0.0, 0.0, t); } }
  if (d.x < -1e-6) { let t = (r.x - o.x) / d.x; if (t < h.w) { h = vec4f(1.0, 0.0, 0.0, t); } }
  if (d.z > 1e-6) { let t = (r.w - o.z) / d.z; if (t < h.w) { h = vec4f(0.0, 0.0, -1.0, t); } }
  if (d.z < -1e-6) { let t = (r.z - o.z) / d.z; if (t < h.w) { h = vec4f(0.0, 0.0, 1.0, t); } }
  return h;
}
// くぼみの壁の点 w（水の中）に届く日差し。水面で屈折した日差しが、水面のくぼみの上の所から入り、壁を向いた面を照らす（光の網目は入れない）
fn pitWallSun(w: vec3f, n: vec3f) -> vec3f {
  if (u.uSunE.x + u.uSunE.y + u.uSunE.z <= 0.0 || u.uSunDir.y <= 0.0) { return vec3f(0.0); }
  let ts = refract(-u.uSunDir, vec3f(0.0, 1.0, 0.0), 1.0 / IOR);
  let c = dot(n, -ts);
  if (c <= 0.0) { return vec3f(0.0); }
  let s = w.y / min(ts.y, -1e-3);
  let e = w - ts * s;
  let r = u.uPoolRect;
  if (e.x < r.x || e.x > r.y || e.z < r.z || e.z > r.w) { return vec3f(0.0); }
  let e0 = vec3f(e.x, EPS, e.z);
  if (!seesOutside(e0, u.uSunDir)) { return vec3f(0.0); }
  var k = u.uSunE * (c * (1.0 - fresnelWater(u.uSunDir.y)) * cloudTrans(e0)) * exp(-WATER_ABS * s);
  if (u.uGlassMask > 0.5) { k *= glassSunFactor(e0, u.uSunDir, false); }
  return k;
}

// 水盤：水面で反射する光と、屈折して底から戻る光を、反射の割合（フレネル）で混ぜる
fn poolRadiance(p: vec3f, d: vec3f, ind: vec3f) -> vec3f {
  let n = waveNormal(poolSurfaceView(p, d));
  let F = fresnelWater(dot(-d, n));
  let rd = refract(d, n, 1.0 / IOR);
  let tb = (-u.uPoolDepth - p.y) / min(rd.y, -1e-3);
  let b = p + rd * tb;
  let absorb = exp(-WATER_ABS * (tb + u.uPoolDepth));
  // 光の揺らぎのにじみ（A〜D）と、E の波で揺れる縁（src/room/gl.ts と同じ）
  var fade = 0.0;
  var flatSun = 0.0;
  var inner = 1.0;
  var edge = vec3f(1.0);
  if (u.uPrismOn > 0.5 && (u.uPrismCaus > 0.0 || u.uWaveOn > 0.5 || u.uOrgOn > 0.5) && u.uSunE.x + u.uSunE.y + u.uSunE.z > 0.0) {
    let ts = refract(-u.uSunDir, vec3f(0.0, 1.0, 0.0), 1.0 / IOR);
    let entry = b - ts * (b.y / min(ts.y, -1e-3));
    let e0 = vec3f(entry.x, EPS, entry.z);
    if (u.uPrismCaus > 0.0) { fade = sunInterior(e0); }
    if (u.uWaveOn > 0.5 || u.uOrgOn > 0.5) {
      let w = windowSd(e0);
      let pd = w.z;
      if (u.uWaveOn > 0.5) { edge = organicEdge(pd + u.uWaveShape.x * waveEdge(entry.xz), u.uWaveEdge, u.uWaveLook); }
      else {
        let qs = w.xy / u.uOrgShape.y;
        edge = organicEdge(pd + u.uOrgShape.x * orgNoise(qs, u.uOrgShape.z), u.uOrgEdge, u.uOrgLook) * pastelTint(qs * 0.3 + 3.1, u.uOrgShape.z * 0.5, u.uOrgShape.w);
      }
      flatSun = max(u.uSunDir.y, 0.0) * (1.0 - fresnelWater(u.uSunDir.y)) * cloudTrans(e0);
      inner = smoothstep(0.0, -0.15, pd);
    }
  }
  var lb = texAlbedo(3, b, vec3f(${POOL_ALBEDO.toFixed(3)}), -1.0) / PI * ((lightSat(bottomSun(b, fade, edge, flatSun, inner) * objShade(b) + curtainBottom(b)) + PI * ind) * absorb + spotBottom(b) * exp(-WATER_ABS * tb));
  // 底に着く前にくぼみの壁に当たれば、壁の色（日差し・まわりの光・ライト）
  let pw = poolPitWall(p, rd);
  if (pw.w <= 0.0) {
    // くぼみの外（床の板の上の水面）：上向きの床として、ふつうの床と同じ日差しを受ける（src/room/gl.ts と同じ）
    let top = vec3f(p.x, EPS, p.z);
    lb = min(texAlbedo(3, top, vec3f(${POOL_ALBEDO.toFixed(3)}), -1.0) * u.uSurfGain.y, vec3f(0.95)) / PI * (lightSat(sunLight(top, vec3f(0.0, 1.0, 0.0))) * (1.0 - fresnelWater(max(u.uSunDir.y, 0.0))) + PI * ind + spotBottom(top));
  } else if (pw.w < tb) {
    let w = p + rd * pw.w;
    lb = texAlbedo(3, w, vec3f(${POOL_ALBEDO.toFixed(3)}), -1.0) / PI * ((pitWallSun(w, pw.xyz) + PI * ind * exp(-WATER_ABS * -w.y)) + spotBottom(w)) * exp(-WATER_ABS * pw.w);
  }
  // 海とつながる面を、底に着く前に抜けると、その先は深い海の水（窓の外の海の水の色）。ガラスで仕切るときはガラスの色を掛ける
  let wall = poolSeaWall(p, rd);
  if (wall.x < tb) {
    var deep = u.uSeaBody;
    if (u.uPoolSea < 1.5) { deep *= u.uGlassTintF[i32(wall.y)]; }
    lb = deep;
  }
  // 底・壁より手前に魚・植物があれば、その色（水の中の道のりの分、吸収される）
  let fu = objUnder(p, d, rd, ind);
  if (fu.w < min(tb, min(pw.w, wall.x))) { lb = fu.rgb * exp(-WATER_ABS * fu.w); }
  var rr = reflect(d, n);
  rr.y = abs(rr.y); // 海の波が入った急な波では、跳ね返りが下を向くことがある（窓の外の海と同じく、上へ折り返す）
  let o = vec3f(p.x, EPS, p.z);
  let e = exitRoom(o, rr);
  let q = o + rr * e.t;
  var lr: vec3f;
  if (inWindow(e.face, q)) {
    lr = outsideRadiance(q, rr) + u.uSunE * (sunLobe(rr) * glintTrans(q));
  }
  else { lr = surfaceRadiance(e.face, q, ind); }
  lr += spotLamp(o, rr, e.t); // 水面に映るライトのきらめき
  return (1.0 - F) * lb * u.uLightGain.z + F * lr * u.uLightGain.y; // 水を通して見える底・水面の映り込みの明るさ
}

// ガラスの壁（src/room/gl.ts と同じ）
fn glassFresnel(c: f32) -> f32 { return 0.04 + 0.96 * pow(1.0 - c, 5.0); }
fn glassTint(f: i32, c: f32) -> vec3f { return pow(u.uGlassTintF[f], vec3f(1.0 / max(c, 0.2))); }

fn aces(x: vec3f) -> vec3f {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
}
fn toSrgb(c: vec3f) -> vec3f {
  return select(c * 12.92, 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c >= vec3f(0.0031308));
}

${FULLSCREEN_VS}
// 画素の中の 1 点（q）の明るさ：窓の外・反射率・直射日光・光の揺らぎ
fn subSample(q: vec2f, ind: vec3f, h: Primary) -> vec3f {
  if (!h.ok) { return OUTSIDE; }
  let lamp = spotLamp(u.uCamPos, h.dir, distance(u.uCamPos, h.p)); // ライトの器具そのもの
  if (lamp.x + lamp.y + lamp.z > 0.0) { return lamp; }
  // 水面から上に出た魚（はねている間）・植物
  if (u.uObjOn > 0.5) {
    let fh = objLoad(q);
    if (fh.ok && !fh.under && fh.dist < distance(u.uCamPos, h.p)) { return fh.direct + fh.alb * ind; }
  }
  var f = h.face;
  var p = h.p;
  var d = h.dir;
  var w = 1.0;
  var ind2 = ind;
  var col = vec3f(0.0);
  var viaGlass = false;
  if (isGlass(f, p)) {
    viaGlass = true;
    let gf = dirOf(f); // ガラスの設定は向きの番号ごと（曲面の部屋の開口も）
    let gw = glassWaves(gf, glassUV(gf, p));
    let slope = gw.g.x * glassTu(gf, p) + gw.g.y * glassTv(gf, p);
    let gn = normalize(inwardNormal(f, p) - slope);
    let c = clamp(dot(-d, gn), 0.0, 1.0);
    w = glassFresnel(c);
    gCloudHQ = true; // ガラス越しに直接見える空：選んだ雲の描き方
    cloudFromHalf(normalize(d + 0.5 * slope));
    var lt = outsideRadiance(p, normalize(d + 0.5 * slope));
    if (u.uGlassWaveB[gf].x > 0.0 && u.uGlassWaveA[gf].x > 0.5) {
      let dd = 0.012 * u.uGlassWaveB[gf].x * 0.5;
      lt = vec3f(outsideRadiance(p, normalize(d + (0.5 - dd) * slope)).r, lt.g, outsideRadiance(p, normalize(d + (0.5 + dd) * slope)).b);
    }
    gCloudHQ = false;
    col += (1.0 - w) * (lt + nightLights(p, normalize(d + 0.5 * slope)) + sunDisk(p, normalize(d + 0.5 * slope))) * glassTint(gf, c);
    let o2 = p + gn * EPS;
    d = reflect(d, gn);
    let e2 = exitRoom(o2, d);
    f = e2.face;
    p = o2 + d * e2.t;
    col += w * spotLamp(o2, d, e2.t);
    if (inWindow(f, p)) { return col + w * (outsideRadiance(p, d) + nightLights(p, d) + u.uSunE * (sunLobe(d) * cloudTrans(p))); }
    let vu = viewUV(p, false);
    if (vu.z > 0.5) { ind2 = accumAt(vu.xy * u.uRes); }
  }
  if (inWindow(f, p)) {
    gCloudHQ = !viaGlass; // 窓越しに直接見える空だけ、選んだ雲の描き方（ガラスに映った空は軽い計算）
    if (!viaGlass) { cloudFromHalf(d); }
    let r = col + outsideRadiance(p, d) + nightLights(p, d) + sunDisk(p, d);
    gCloudHQ = false;
    return r;
  }
  if (u.uPoolOn > 0.5 && f == 3) { return col + w * poolRadiance(p, d, ind2); }
  let n = inwardNormal(f, p);
  let a = albedo(f, p);
  return col + w * (a * ind2 + a / PI * (lightSat(crossSurface(p, sunLight(p + n * EPS, n), curtainLight(p + n * EPS, n)) + u.uSunE * causticRGB(f, p, n)) + spotIrradiance(p + n * EPS, n)) + screenLight(f, p, -1.0) + ambientPanel(f, p));
}

// ---- 構造を見る（デバッグ。src/room/gl.ts の debugView と同じ）----
fn debugGray(f: i32, p: vec3f) -> vec3f { let n = inwardNormal(f, p); return vec3f(0.16 + 0.1 * abs(n.y) + 0.05 * abs(n.x)); }
fn debugWhere(f: i32, p: vec3f, d: vec3f) -> vec3f {
  if (inWindow(f, p)) {
    if (d.y >= 0.0) {
      if (u.uSunDir.y > 0.0 && dot(d, u.uSunDir) > 0.99985) { return select(vec3f(1.0, 0.92, 0.1), vec3f(1.0, 0.45, 0.05), cloudOnly(p) < 0.5); }
      return vec3f(0.45, 0.75, 1.0);
    }
    if (u.uSeaOn < 0.5) { return vec3f(0.45, 0.4, 0.3); }
    if (u.uSunDir.y > 0.0 && dot(normalize(d.xz), normalize(u.uSunDir.xz)) > 0.99863) { return vec3f(0.7, 1.0, 0.3); }
    return vec3f(0.05, 0.5, 0.55);
  }
  let k = 0.7 + 0.3 * abs(dot(inwardNormal(f, p), d));
  if (f >= 1088) { return k * vec3f(0.55); }
  if (f >= 1064) { return k * vec3f(0.95, 0.15, 0.25); }
  if (f >= 1056) { return k * vec3f(0.6, 0.38, 0.18); }
  if (f >= 1024) { return k * vec3f(0.6, 0.35, 0.85); }
  if (f >= 8) { return k * vec3f(0.3, 0.75, 0.35); }
  if (f == 3) { return k * vec3f(0.3); }
  return k * vec3f(0.55);
}
fn debugView(q: vec2f) -> vec3f {
  let h = primaryHit(q);
  if (!h.ok) { return vec3f(0.05); }
  let f = h.face;
  let p = h.p;
  let d = h.dir;
  let glass = isGlass(f, p);
  var slope = vec3f(0.0);
  var gn = inwardNormal(f, p);
  if (glass) {
    let gf = dirOf(f);
    let gw = glassWaves(gf, glassUV(gf, p));
    slope = gw.g.x * glassTu(gf, p) + gw.g.y * glassTv(gf, p);
    gn = normalize(gn - slope);
  }
  if (u.uDebugView < 1.5) {
    if (!glass) { return debugGray(f, p); }
    let o2 = p + gn * EPS;
    let d2 = reflect(d, gn);
    let e2 = exitRoom(o2, d2);
    return debugWhere(e2.face, o2 + d2 * e2.t, d2);
  }
  if (!inWindow(f, p)) { return debugGray(f, p); }
  return debugWhere(f, p, select(d, normalize(d + 0.5 * slope), glass));
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2f(pos.x, u.uRes.y - pos.y); // WebGL の gl_FragCoord と同じ
  gView = true;
  gCloudDone = false;
  if (u.uDebugView > 0.5) { return vec4f(debugView(px), 1.0); }
  gJit = fract(sin(dot(px, vec2f(41.37, 289.13))) * 24634.6345);
  let hc = primaryHit(px);
  let ext = gExterior;
  // スクリーンの映像を読むぼかしの段は、隣の画素との差から決める（WGSL では分岐の中で求められないので、先に求めておく）
  let st = screenUV(hc.p);
  gScreenDx = dpdx(st);
  gScreenDy = dpdy(st);
  var ind = vec3f(0.0);
  if (hc.ok && !inWindow(hc.face, hc.p)) { ind = smoothedIndirect(px, hc.face, hc.p); }
  gExterior = ext; // 近くの画素を読んだ後も、この画素の値にする

  // 画素の中の 4 点で求める（縁のギザギザを抑える）。計算が壊れた点（NaN・無限大）は捨て、残りの点で埋める
  // （Windows の GPU では、うねりのあるガラスの所で、まれに壊れた値が出て黒い点や線になった）
  var col = vec3f(0.0);
  var good = 0.0;
  let ns = i32(u.uSubN); // 4（既定）か 1（軽くするとき。画素の真ん中の 1 点）
  for (var k = 0; k < 4; k++) {
    if (k >= ns) { break; }
    let o = select(vec2f(select(-0.25, 0.25, k == 1 || k == 3), select(-0.25, 0.25, k >= 2)), vec2f(0.0), ns == 1);
    var h = hc;
    if (ns != 1) { h = primaryHit(px + o); }
    let c = subSample(px + o, ind, h);
    if (!isBad(c)) { col += c; good += 1.0; }
  }
  col *= 4.0 / max(good, 1.0);
  // I：光のカーテンの筋（小さい画像をなめらかに引き伸ばす。画像は上が原点）
  if (u.uCurtOn > 0.5 && u.uCurtLook.x > 0.0) { col += curtainBlur(vec2f(px.x / u.uRes.x, 1.0 - px.y / u.uRes.y)); }
  col = max(col, vec3f(0.0)) * (0.25 * u.uExposure); // プリズムで白を減らした所が負にならないように
  col = toSrgb(aces(col));
  let nz = fract(sin(dot(px, vec2f(12.9898, 78.233))) * 43758.5453) - 0.5;
  return vec4f(col + nz / 255.0, 1.0);
}
`;

// I：光のカーテンの筋だけを、画面の縦横 1/uCurtDiv の小さい画像で求める（src/room/gl.ts の curtainFrag と同じ）。
// 画面に出す段階の関数をそのまま使い、fs だけを差し替える（魚・植物の画像など group(1) は使わない）
const curtainShader = displayShader.slice(0, displayShader.indexOf('@fragment fn fs(')) + /* wgsl */ `
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // 小さい画像の画素の中で、毎フレーム少しずつずらした位置に当たる、画面の画素の位置（WebGL と同じく左下が原点）
  let fc = vec2f(pos.x, ceil(u.uRes.y / u.uCurtDiv) - pos.y);
  let px = (fc + u.uCurtJit.xy) * u.uCurtDiv;
  gView = true;
  let h = primaryHit(px);
  // 前のフレームの筋と混ぜる（描き先の混ぜ方で、新しい値を 1 − 残す割合 の重みで重ねる）
  return vec4f(lightSat(curtainAir(u.uCamPos, h.dir, select(1e3, distance(u.uCamPos, h.p), h.ok), fc)), 1.0 - u.uCurtJit.w);
}
`;

// 窓越しに見える雲だけを、画面の縦横 1/uCloudDiv の画像で求める（src/room/gl.ts の cloudFrag と同じ。group(1) は使わない）
const cloudShader = displayShader.slice(0, displayShader.indexOf('@fragment fn fs(')) + /* wgsl */ `
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // 小さい画像の画素の真ん中に当たる、画面の画素の位置（WebGL と同じく左下が原点）
  let px = vec2f(pos.x, ceil(u.uRes.y / u.uCloudDiv) - pos.y) * u.uCloudDiv;
  gView = true;
  gJit = fract(sin(dot(px, vec2f(41.37, 289.13))) * 24634.6345);
  return cloudChosen(u.uCamPos, camDir(px));
}
`;

/** テスト用：各段階の WGSL（値の名前がそろっているかを確かめる） */
// 魚の体のくねり・見える位置・光・影の位置（src/room/gl.ts の FISH_GLSL と同じ）
const FISH_WGSL = /* wgsl */ `
fn rot2(a: f32, v: vec2f) -> vec2f { let c = cos(a); let s = sin(a); return vec2f(c * v.x - s * v.y, s * v.x + c * v.y); }
struct Bent { p: vec3f, n: vec3f }
// 形は長さ 1・頭 +z・背 +y。body は尾 0〜頭 1。尾の側ほど大きく動く（mask）
fn fishBend(p0: vec3f, n0: vec3f) -> Bent {
  let t = u.uFishSwim.x;
  let amp = u.uFishSwim.y;
  let body = p0.z + 0.5;
  let mask = smoothstep(0.3, 1.0, 1.0 - body);
  var p = p0;
  var n = n0;
  // 横揺れ（体ぜんたいが左右に動く）と首振り（体ぜんたいが y 軸のまわりに少し回る）
  p.x += cos(t) * 0.02 * amp;
  let pv = cos(t) * 0.08 * amp;
  let pxz = rot2(pv, p.xz);
  let nxz = rot2(pv, n.xz);
  p = vec3f(pxz.x, p.y, pxz.y);
  n = vec3f(nxz.x, n.y, nxz.y);
  // 頭から尾へ伝わる波と、ねじれ（尾の側だけ）
  let ph = t + body * 3.0;
  p.x += cos(ph) * mask * 0.1 * amp;
  let tw = cos(ph) * 0.25 * amp * mask;
  let pxy = rot2(tw, p.xy);
  let nxy = rot2(tw, n.xy);
  p = vec3f(pxy, p.z);
  n = vec3f(nxy, n.z);
  return Bent(p, n);
}
// 水の中の点 v が、平らな水面で屈折して見える位置（xyz）と、カメラから水面を通って v に届くまでの道のり（w）。
// 水面で曲がる点は、屈折の法則（sinθ空気 = 屈折率 × sinθ水）を満たす所を二分法で探す
fn fishApparent(v: vec3f) -> vec4f {
  let c = u.uCamPos;
  if (v.y >= 0.0 || c.y <= 0.0) { return vec4f(v, distance(c, v)); }
  let dxz = v.xz - c.xz;
  let R = length(dxz);
  let h1 = c.y;
  let h2 = -v.y;
  var lo = 0.0;
  var hi = R;
  for (var k = 0; k < 20; k++) {
    let x = 0.5 * (lo + hi);
    let f = x / sqrt(x * x + h1 * h1) - IOR * (R - x) / sqrt((R - x) * (R - x) + h2 * h2);
    if (f > 0.0) { hi = x; } else { lo = x; }
  }
  let x = 0.5 * (lo + hi);
  let dir = select(vec2f(0.0), dxz / max(R, 1e-6), R > 1e-6);
  let s = vec3f(c.x + dir.x * x, 0.0, c.z + dir.y * x);
  let path = distance(c, s) + distance(s, v);
  return vec4f(c + normalize(s - c) * path, path);
}
// 魚・植物の点 v（向き n、色 alb）が出す光：日差し（水の中では、水面で屈折し、深さの分だけ吸収される）・まわりの照明・ライト。
// 日差しの照り返し（つや）を gloss の強さで足す（銀色の魚の体）
fn fishLight(v: vec3f, n: vec3f, alb: vec3f, gloss: f32) -> vec3f {
  let up = vec3f(0.0, 1.0, 0.0);
  let toEye = normalize(u.uCamPos - v);
  var sunE = vec3f(0.0);
  var l = u.uSunDir;
  var e = vec3f(0.0);
  if (v.y < 0.0) {
    let ts = refract(-u.uSunDir, up, 1.0 / IOR);
    l = -ts;
    if (u.uSunDir.y > 0.0) {
      let ls = -v.y / max(-ts.y, 0.05);
      let entry = v - ts * ls;
      if (seesOutside(vec3f(entry.x, EPS, entry.z), u.uSunDir)) {
        sunE = u.uSunE * ((1.0 - fresnelWater(u.uSunDir.y)) * cloudTrans(entry)) * exp(-WATER_ABS * ls);
      }
    }
    e = spotIrradiance(v, n) * exp(-WATER_ABS * -v.y);
  } else {
    if (u.uSunDir.y > 0.0 && seesOutside(v, u.uSunDir)) { sunE = u.uSunE * cloudTrans(v); }
    e = spotIrradiance(v, n);
  }
  let hv = normalize(l + toEye);
  let spec = gloss * pow(max(dot(n, hv), 0.0), 40.0) * max(dot(n, l), 0.0);
  return alb / PI * (e + sunE * max(dot(n, l), 0.0)) + sunE * spec;
}
// 魚・植物の点 w の影が水盤の底に落ちる所を、影の画像の座標（-1〜1）で。水面より上の点は、日差しの向きに水面まで下ろしてから屈折させる
fn fishShadowPoint(w0: vec3f) -> vec2f {
  let L = -u.uSunDir;
  var w = w0;
  if (w.y > 0.0) { w += L * (w.y / max(-L.y, 1e-3)); }
  let ts = refract(L, vec3f(0.0, 1.0, 0.0), 1.0 / IOR);
  let b = w + ts * ((w.y + u.uPoolDepth) / max(-ts.y, 1e-3));
  let a = u.uFishArea;
  return vec2f((b.x - a.x) / (a.y - a.x), (b.z - a.z) / (a.w - a.z)) * 2.0 - 1.0;
}
`;

// ---- 水盤の魚・植物：画面に出す段階の前に、魚・植物だけを画像に描く（src/room/gl.ts と同じ）----
// 体のくねりは Godot の魚の泳ぎ方（横揺れ・首振り・尾へ伝わる波・ねじれ）。水の中の点は、平らな水面で屈折して見える位置に描き、
// 深さの比べ合いには、カメラから水面を通って魚に届くまでの道のりを使う。影の画像は、日差しの向きに水盤の底へ映した魚の形
const fishShader = /* wgsl */ `
${common}
${FISH_WGSL}
@group(1) @binding(0) var fishColor: texture_2d<f32>;
@group(1) @binding(1) var fishS: sampler;
// 描く物ごとの値（置く行列・魚か・つや・裏も表とするか）
struct Obj { model: mat4x4f, kind: f32, spec: f32, twoSided: f32, pad: f32 }
@group(1) @binding(2) var<uniform> obj: Obj;
// 魚だけ体をくねらせる
fn objBend(p: vec3f, n: vec3f) -> Bent {
  if (obj.kind < 0.5) { return fishBend(p, n); }
  return Bent(p, n);
}

struct FishIn { @location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) uv: vec2f }
struct FishOut { @builtin(position) clip: vec4f, @location(0) world: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) path: f32 }

@vertex fn fishVs(i: FishIn) -> FishOut {
  let b = objBend(i.pos, i.nrm);
  let w = (obj.model * vec4f(b.p, 1.0)).xyz;
  let a = fishApparent(w);
  var c = u.uViewProj * vec4f(a.xyz, 1.0);
  c.z = 0.5 * (c.z + c.w); // WebGL の奥行き（-1〜1）を WebGPU の 0〜1 に
  var o: FishOut;
  o.clip = c;
  o.world = w;
  o.n = (obj.model * vec4f(b.n, 0.0)).xyz;
  o.uv = i.uv;
  o.path = a.w;
  return o;
}
struct FishTargets { @location(0) light: vec4f, @location(1) alb: vec4f }
@fragment fn fishFs(i: FishOut) -> FishTargets {
  let alb = pow(textureSample(fishColor, fishS, i.uv).rgb, vec3f(2.2));
  let v = i.world;
  var n = normalize(i.n);
  // 葉のような薄い面は、見ている側を表にする
  if (obj.twoSided > 0.5 && dot(n, u.uCamPos - v) < 0.0) { n = -n; }
  var o: FishTargets;
  o.light = vec4f(fishLight(v, n, alb, obj.spec), select(-i.path, i.path, v.y < 0.0));
  o.alb = vec4f(alb, 1.0);
  return o;
}

@vertex fn fishShadowVs(i: FishIn) -> @builtin(position) vec4f {
  let b = objBend(i.pos, i.nrm);
  let q = fishShadowPoint((obj.model * vec4f(b.p, 1.0)).xyz);
  return vec4f(q, 0.5, 1.0);
}
@fragment fn fishShadowFs() -> @location(0) vec4f { return vec4f(1.0); }
`;

export const ROOM_WGSL = { caustic: causticShader, trace: traceShader, display: displayShader, fish: fishShader };

const CAUSTIC_PASS_BYTES = 64;
const CAUSTIC_PASS_STRIDE = 256; // 動的なずらし（dynamic offset）の単位
const MAX_CAUSTIC_PASSES = 16;

interface SpecPipes { trace: GPURenderPipeline; display: GPURenderPipeline; curtain: GPURenderPipeline; cloud: GPURenderPipeline }

export class GpuRoomRenderer implements RoomRenderer {
  readonly canvas = document.createElement('canvas');
  private readonly gpu: Gpu;
  private readonly ctx: GPUCanvasContext;
  private readonly uniforms: Record<string, { value: unknown }>;
  private readonly layout: Layout;
  private readonly data: Float32Array;
  private readonly buffer: GPUBuffer;
  private readonly passBuffer: GPUBuffer;
  private readonly passData = new Float32Array((CAUSTIC_PASS_STRIDE / 4) * MAX_CAUSTIC_PASSES);
  private readonly mainLayout: GPUBindGroupLayout;
  private readonly tracePipeline: GPURenderPipeline;
  private readonly displayPipeline: GPURenderPipeline;
  /** I：光のカーテンの筋を、画面の縦横 1/CURTAIN_DIV の画像で求める段 */
  private readonly curtainPipeline: GPURenderPipeline;
  private curtainT: GPUTexture | null = null;
  /** 光のカーテンの筋の画像に、前のフレームの筋が入っていないとき（作り直した直後・求めていなかった後） */
  private curtainFresh = true;
  /** 窓越しに見える雲（画面の縦横 1/uCloudDiv。perf.cloudHalf のときだけ求める） */
  private readonly cloudPipeline: GPURenderPipeline;
  private cloudT: GPUTexture | null = null;
  private cloudDivNow = 0;
  /** 画面に出す段階で、雲の画像も読めるか（1 つの段階で読める画像が 17 枚以上の GPU だけ） */
  private readonly cloudHalfOk: boolean;
  /**
   * 段階 1・2・筋・雲の、切り替えの値（SPEC_FLAGS）を今の値の数にした版（specializeFlags）。使わない分岐のコードが消えるので軽い。
   * 切り替えが変わったら裏で作り直し、できるまでは上の値を読む版で描く（どちらも同じ絵）
   */
  private spec: { key: string; pipes: SpecPipes | null } = { key: '', pipes: null };
  private specFlags: Record<string, number> = {};
  /** 作り直した回数と、最後に変わった切り替え（T の処理時間の表示に出す。何度も作り直していないかを確かめる） */
  private specBuilds = 0;
  private specChange = '';
  private readonly buildSpec: (flags: Record<string, number>) => Promise<SpecPipes>;
  private readonly causticPipeline: GPURenderPipeline;
  private readonly causticBinds: [GPUBindGroup, GPUBindGroup];
  private readonly causticTex = new Map<number, GPUTexture>();
  private readonly screenTex: GPUTexture;
  private readonly linearS: GPUSampler;
  private readonly screenS: GPUSampler;
  private readonly grids: Record<'pool' | 'sea', { vertex: GPUBuffer; index: GPUBuffer; format: GPUIndexFormat; count: number }>;
  private readonly mips: MipGenerator;
  private readonly core: RoomCore;
  private readonly ocean: GpuOcean;
  private readonly oceanS: GPUSampler;
  private oceanVersion = 0;
  private accum: [GPUTexture, GPUTexture] | null = null;
  private traceBinds: GPUBindGroup[] = [];
  private displayBinds: GPUBindGroup[] = [];
  private current = 0; // 最後に書いた重ね合わせの画像（0 か 1）
  private screenScene: { id: string; inst: ReturnType<RoomScreenImage['def']['create']>; pipeline: FullscreenPipeline } | null = null;
  /** 面に貼る画像の束と、送った画像の組 */
  private texArr: GPUTexture;
  /** 星空の画像（要るようになってから作る。それまでは 1 画素の仮の画像） */
  private skyTex: GPUTexture;
  private readonly texS: GPUSampler;
  private texKey = '';
  /** 水盤の魚：魚だけを描いた画像（光と道のり・色・奥行き）、影の画像、形と模様 */
  private fishT: { light: GPUTexture; alb: GPUTexture; depth: GPUTexture } | null = null;
  private readonly fishShadow: GPUTexture;
  private readonly fishSampleLayout: GPUBindGroupLayout;
  private readonly fishDrawLayout: GPUBindGroupLayout;
  private fishSampleBind: GPUBindGroup | null = null;
  private readonly fishPipeline: GPURenderPipeline;
  private readonly fishShadowPipeline: GPURenderPipeline;
  /** 描く物ごとの値（置く行列など。動的なずらしで 1 つずつ読む） */
  private readonly objBuffer: GPUBuffer;
  private readonly objData = new Float32Array((OBJ_STRIDE / 4) * MAX_DRAW_OBJECTS);
  /** モデルの形と色の画像（モデルの id ごと） */
  private readonly modelGeo = new Map<string, { pos: GPUBuffer; nrm: GPUBuffer; uv: GPUBuffer; index: GPUBuffer; count: number; tex: GPUTexture; bind: GPUBindGroup }[]>();

  private readonly emptyCaustics = new EmptyTargetCache();
  private timer: GpuTimestamps | null = null;
  private profiling = false;
  private activePasses = new Set<string>();
  setProfiling(on: boolean): void {
    if (on === this.profiling) return;
    this.profiling = on;
    if (on && !this.timer && this.gpu.timestamps) this.timer = new GpuTimestamps(this.gpu.device, Object.keys(ROOM_PASSES));
    this.timer?.reset();
  }
  private timing(label: string): GPURenderPassTimestampWrites | undefined {
    this.activePasses.add(label);
    return this.profiling ? this.timer?.writes(label) : undefined;
  }
  perf(): RoomPerfReport {
    return { supported: this.gpu.timestamps, approximate: /apple/i.test(this.gpu.vendor),
      rows: Object.entries(ROOM_PASSES).map(([id, label]) => ({ label, active: this.activePasses.has(id), stats: this.timer?.stats(id) ?? null })),
      shader: { specialized: !!this.spec.pipes, builds: this.specBuilds, lastChange: this.specChange } };
  }

  constructor(gpu: Gpu, core: RoomCore) {
    this.gpu = gpu;
    const device = gpu.device;
    this.ctx = configureCanvas(gpu, this.canvas);
    this.mips = new MipGenerator(device);
    this.core = core;
    this.ocean = new GpuOcean(device);
    this.oceanS = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
    this.texS = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 4 });
    this.texArr = this.makeTextures();
    this.skyTex = this.makeSky(1, 1, new Uint16Array(4));

    // 値はすべて core の同じ物を参照する（core が書き換えれば、そのまま描く値になる）
    this.uniforms = { ...core.shared, uCausOn: core.causOn, ...core.trace, ...core.display };
    this.cloudHalfOk = device.limits.maxSampledTexturesPerShaderStage >= 17;
    this.layout = buildLayout(this.uniforms, 'Room');
    this.data = new Float32Array(this.layout.size / 4);
    this.buffer = device.createBuffer({ size: this.layout.size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: 'room-values' });
    this.passBuffer = device.createBuffer({ size: this.passData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'room-caustic-passes' });
    const head = `${this.layout.wgsl}\n@group(0) @binding(0) var<storage, read> u: Room;\n`;

    this.linearS = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.screenS = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    for (const face of CAUSTIC_FACES) {
      this.causticTex.set(face, device.createTexture({
        size: [CAUSTIC_SIZE, CAUSTIC_SIZE], format: CAUSTIC, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: `caustic-${face}`,
      }));
    }
    // スクリーンに映す映像を描く画像。遠くから見ると縮小されるので、ミップマップを作ってちらつきを抑える
    this.screenTex = device.createTexture({
      size: [SCREEN_IMAGE.width, SCREEN_IMAGE.height], format: SCREEN,
      mipLevelCount: Math.floor(Math.log2(SCREEN_IMAGE.width)) + 1,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: 'room-screen',
    });

    // 段階 1・2 の結び付け方（値・重ね合わせの画像・光の揺らぎの画像 6 枚・スクリーンの映像）
    const tex = (binding: number, sampleType: GPUTextureSampleType = 'float'): GPUBindGroupLayoutEntry => ({ binding, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType } });
    this.mainLayout = device.createBindGroupLayout({
      label: 'room-main',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        tex(1, 'unfilterable-float'),
        tex(2), tex(3), tex(4), tex(5), tex(6), tex(7),
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        tex(9),
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        tex(11), tex(12),
        { binding: 13, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 14, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 15, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        tex(16),
      ],
    });
    // 水盤の魚：画面に出す段階で読む画像（光と道のり・色・影）と、魚を描くときの模様
    this.fishSampleLayout = device.createBindGroupLayout({
      label: 'room-fish-sample',
      entries: [tex(0, 'unfilterable-float'), tex(1, 'unfilterable-float'), tex(2), tex(3), { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        ...(this.cloudHalfOk ? [tex(5)] : [])],
    });
    this.fishDrawLayout = device.createBindGroupLayout({
      label: 'room-fish-draw',
      entries: [
        tex(0), { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: OBJ_BYTES } },
      ],
    });
    this.objBuffer = device.createBuffer({ size: this.objData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'room-objects' });
    this.fishShadow = device.createTexture({ size: [FISH_SHADOW_SIZE, FISH_SHADOW_SIZE], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: 'room-fish-shadow' });
    // 雲を半分の解像度で求める画像を読めるときは「// #cloudhalf」、読めないときは「// #nocloudhalf」の行だけ残す
    const half = (code: string): string => code.replace(/^[ \t]*\/\/ #(cloudhalf|nocloudhalf)\n([\s\S]*?)^[ \t]*\/\/ #end\n/gm, (_m, kind: string, body: string) => ((kind === 'cloudhalf') === this.cloudHalfOk ? body : ''));
    const describe = (code: string, format: GPUTextureFormat, label: string, extra: GPUBindGroupLayout[] = [], blend?: GPUBlendState, flags?: Record<string, number>): GPURenderPipelineDescriptor => {
      const src = shapeVariant(half(head + code), core.shapes, core.shell, core.cloudMethod, core.band);
      const module = device.createShaderModule({ code: flags ? specializeFlags(src, flags) : src, label });
      return {
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.mainLayout, ...extra] }),
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format, ...(blend ? { blend } : {}) }] },
      };
    };
    // 筋は前のフレームの筋と混ぜる（新しい値 × a ＋ 前の値 ×（1 − a））
    const curtainBlend: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
    };
    const stages = (flags?: Record<string, number>): Record<keyof SpecPipes, GPURenderPipelineDescriptor> => ({
      trace: describe(traceShader, ACCUM, 'room-trace', [], undefined, flags),
      display: describe(displayShader, gpu.format, 'room-display', [this.fishSampleLayout], undefined, flags),
      curtain: describe(curtainShader, CURTAIN, 'room-curtain', [], curtainBlend, flags),
      cloud: describe(cloudShader, CURTAIN, 'room-cloud', [], undefined, flags),
    });
    const generic = stages();
    this.tracePipeline = device.createRenderPipeline(generic.trace);
    this.displayPipeline = device.createRenderPipeline(generic.display);
    this.curtainPipeline = device.createRenderPipeline(generic.curtain);
    this.cloudPipeline = device.createRenderPipeline(generic.cloud);
    // 裏で作る（作っている間も、値を読む版で描き続ける）
    this.buildSpec = async (flags) => {
      const d = stages(flags);
      const [trace, display, curtain, cloud] = await Promise.all([d.trace, d.display, d.curtain, d.cloud].map((x) => device.createRenderPipelineAsync(x)));
      return { trace: trace!, display: display!, curtain: curtain!, cloud: cloud! };
    };
    const fmodule = device.createShaderModule({ code: shapeVariant(head + fishShader, core.shapes, core.shell, core.cloudMethod, core.band), label: 'room-fish' });
    const fishBuffers: GPUVertexBufferLayout[] = [
      { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
      { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] },
      { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }] },
    ];
    const fishLayout = device.createPipelineLayout({ bindGroupLayouts: [this.mainLayout, this.fishDrawLayout] });
    this.fishPipeline = device.createRenderPipeline({
      label: 'room-fish',
      layout: fishLayout,
      vertex: { module: fmodule, entryPoint: 'fishVs', buffers: fishBuffers },
      fragment: { module: fmodule, entryPoint: 'fishFs', targets: [{ format: 'rgba16float' }, { format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    });
    this.fishShadowPipeline = device.createRenderPipeline({
      label: 'room-fish-shadow',
      layout: fishLayout,
      vertex: { module: fmodule, entryPoint: 'fishShadowVs', buffers: fishBuffers },
      fragment: { module: fmodule, entryPoint: 'fishShadowFs', targets: [{ format: 'r8unorm' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });

    // 段階 0：網目を描いて、届いた先の面の画像に足し込む（加算合成）
    const causticLayout0 = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }],
    });
    const causticLayout1 = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: CAUSTIC_PASS_BYTES } }],
    });
    const cmodule = device.createShaderModule({ code: shapeVariant(head + causticShader, core.shapes, core.shell, core.cloudMethod, core.band), label: 'room-caustic' });
    const add: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'add' };
    this.causticPipeline = device.createRenderPipeline({
      label: 'room-caustic',
      layout: device.createPipelineLayout({ bindGroupLayouts: [causticLayout0, causticLayout1] }),
      vertex: { module: cmodule, entryPoint: 'vs', buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }] },
      fragment: { module: cmodule, entryPoint: 'fs', targets: [{ format: CAUSTIC, blend: { color: add, alpha: add } }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, // 届いた先で網目が裏返ることがある
    });
    this.causticBinds = [
      device.createBindGroup({ layout: causticLayout0, entries: [{ binding: 0, resource: { buffer: this.buffer } }] }),
      device.createBindGroup({ layout: causticLayout1, entries: [{ binding: 0, resource: { buffer: this.passBuffer, size: CAUSTIC_PASS_BYTES } }] }),
    ];

    // 水面の網目（uv だけ使う）
    const grid = (segs: [number, number]) => {
      const g = new THREE.PlaneGeometry(1, 1, ...segs);
      const uv = g.getAttribute('uv').array as Float32Array;
      const idx = g.getIndex()!.array as Uint16Array | Uint32Array;
      const format: GPUIndexFormat = idx instanceof Uint32Array ? 'uint32' : 'uint16';
      const vertex = device.createBuffer({ size: uv.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(vertex, 0, uv);
      // 書き込みは 4 バイト単位なので、uint16 の個数が奇数なら 1 つ足す
      const padded = format === 'uint16' && idx.length % 2 ? Uint16Array.from([...idx, 0]) : idx;
      const index = device.createBuffer({ size: padded.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(index, 0, padded);
      g.dispose();
      return { vertex, index, format, count: idx.length };
    };
    this.grids = { pool: grid(core.poolGridSegs), sea: grid(core.seaGridSegs) };
  }

  resize(w: number, h: number): void {
    this.canvas.width = w;
    this.canvas.height = h;
    const device = this.gpu.device;
    this.accum?.forEach((t) => t.destroy());
    const make = (i: number): GPUTexture => device.createTexture({
      size: [w, h], format: ACCUM, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: `room-accum-${i}`,
    });
    this.accum = [make(0), make(1)];
    this.fishT?.light.destroy();
    this.fishT?.alb.destroy();
    this.fishT?.depth.destroy();
    const ft = (format: GPUTextureFormat, label: string): GPUTexture => device.createTexture({
      size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label,
    });
    this.fishT = { light: ft('rgba16float', 'room-fish-light'), alb: ft('rgba8unorm', 'room-fish-albedo'), depth: ft('depth24plus', 'room-fish-depth') };
    this.curtainT?.destroy();
    this.curtainT = device.createTexture({
      size: [Math.max(1, Math.ceil(w / CURTAIN_DIV)), Math.max(1, Math.ceil(h / CURTAIN_DIV))], format: CURTAIN,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: 'room-curtain',
    });
    this.curtainFresh = true;
    this.makeCloudTarget(w, h);
    this.rebind();
  }

  // 窓越しの雲を求める小さい画像と、それを含む画像の束を作る（画面の大きさか、雲の解像度を変えたとき）
  private makeCloudTarget(w: number, h: number): void {
    const device = this.gpu.device;
    if (!this.fishT || !this.curtainT) return;
    this.cloudT?.destroy();
    this.cloudDivNow = this.uniforms.uCloudDiv!.value as number;
    this.cloudT = device.createTexture({
      size: [Math.max(1, Math.ceil(w / this.cloudDivNow)), Math.max(1, Math.ceil(h / this.cloudDivNow))], format: CURTAIN,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: 'room-cloud',
    });
    this.fishSampleBind = device.createBindGroup({
      layout: this.fishSampleLayout,
      entries: [
        { binding: 0, resource: this.fishT.light.createView() },
        { binding: 1, resource: this.fishT.alb.createView() },
        { binding: 2, resource: this.fishShadow.createView() },
        { binding: 3, resource: this.curtainT.createView() },
        { binding: 4, resource: this.linearS },
        ...(this.cloudHalfOk ? [{ binding: 5, resource: this.cloudT.createView() }] : []),
      ],
    });
  }

  // 段階 1・2 の結び付け（重ね合わせの画像・面に貼る画像の束を作り直したとき）
  private rebind(): void {
    if (!this.accum) return;
    const device = this.gpu.device;
    const bind = (accumView: GPUTextureView): GPUBindGroup => device.createBindGroup({
      layout: this.mainLayout,
      entries: [
        { binding: 0, resource: { buffer: this.buffer } },
        { binding: 1, resource: accumView },
        ...[0, 1, 2, 4, 5, 6].map((face, i) => ({ binding: 2 + i, resource: this.causticTex.get(face)!.createView() })),
        { binding: 8, resource: this.linearS },
        { binding: 9, resource: this.screenTex.createView() },
        { binding: 10, resource: this.screenS },
        { binding: 11, resource: this.ocean.textures[0].createView() },
        { binding: 12, resource: this.ocean.textures[1].createView() },
        { binding: 13, resource: this.oceanS },
        { binding: 14, resource: this.texArr.createView({ dimension: '2d-array' }) },
        { binding: 15, resource: this.texS },
        { binding: 16, resource: this.skyTex.createView() },
      ],
    });
    // 段階 1 は前の結果（i）を読んで、もう片方に書く。段階 2 は書いたばかりの方を読む
    this.traceBinds = [bind(this.accum[0].createView()), bind(this.accum[1].createView())];
    this.displayBinds = this.traceBinds;
    this.current = 0;
  }

  render(frame: RoomFrame): void {
    if (!this.accum) return;
    this.activePasses.clear();
    if (this.profiling) this.timer?.begin();
    const device = this.gpu.device;
    // 窓越しの雲の解像度を変えたら、雲の小さい画像を作り直す（前のフレームの描き込みが済む前に消さないよう、描き始める前に）
    if (this.uniforms.uCloudDiv!.value !== this.cloudDivNow) this.makeCloudTarget(this.canvas.width, this.canvas.height);
    if (this.core.textures.key !== this.texKey) {
      this.texArr.destroy();
      this.texArr = this.makeTextures();
      this.rebind();
    }
    if (this.core.skyWanted && !this.core.skyReady) {
      this.skyTex.destroy();
      this.skyTex = this.makeSky(SKY_W, SKY_H, skyData());
      this.core.skyReady = true;
      this.rebind();
    }
    // 光のカーテンの筋：作り直した直後・前のフレームで求めていなかったときは、前の筋がないので混ぜない（値を書き込む前に決める）
    const curtainOn = (this.uniforms.uCurtOn!.value as number) > 0.5 && (this.uniforms.uCurtLook!.value as THREE.Vector4).x > 0 && !!this.curtainT;
    if (curtainOn && this.curtainFresh) (this.uniforms.uCurtJit!.value as THREE.Vector4).w = 0;
    this.curtainFresh = !curtainOn;
    writeLayout(this.layout, this.uniforms, this.data);
    device.queue.writeBuffer(this.buffer, 0, this.data);
    const pipes = this.specialized();
    const encoder = device.createCommandEncoder();

    if (frame.screen) this.renderScreenImage(frame.screen, encoder);
    // FFT の海：スペクトルが変わったら送り直し、毎フレーム海面の画像を作る
    const oc = this.core.ocean;
    if (this.uniforms.uOceanOn!.value && oc) {
      if (oc.version !== this.oceanVersion) {
        this.ocean.upload(oc.spectrum);
        this.oceanVersion = oc.version;
      }
      this.ocean.run(encoder, this.core.oceanTime, this.timing('ocean'));
    }
    this.renderCaustics(frame.caustics, encoder);

    // 段階 1：空の光と照り返し（1 フレームおきにするときは、間のフレームは前の結果をそのまま使う）
    if (frame.trace) {
      const next = 1 - this.current;
      const trace = encoder.beginRenderPass({ timestampWrites: this.timing('trace'), colorAttachments: [{ view: this.accum[next]!.createView(), loadOp: 'clear', storeOp: 'store' }] });
      trace.setPipeline(pipes.trace);
      trace.setBindGroup(0, this.traceBinds[this.current]!);
      trace.draw(3);
      trace.end();
      this.current = next;
    }

    if (this.uniforms.uObjOn!.value) this.renderObjects(encoder);

    // 光のカーテンの筋を、小さい画像で求める（出すときだけ）
    if ((this.uniforms.uCurtOn!.value as number) > 0.5 && (this.uniforms.uCurtLook!.value as THREE.Vector4).x > 0 && this.curtainT) {
      // 前のフレームの筋の上に混ぜて描くので、消さずに読み込む
      const cp = encoder.beginRenderPass({ timestampWrites: this.timing('curtain'), colorAttachments: [{ view: this.curtainT.createView(), loadOp: 'load', storeOp: 'store' }] });
      cp.setPipeline(pipes.curtain);
      cp.setBindGroup(0, this.displayBinds[this.current]!);
      cp.draw(3);
      cp.end();
    }

    // 窓越しに見える雲を、小さい画像で求める（小さい解像度にするときだけ）
    if ((this.uniforms.uCloudPerf!.value as THREE.Vector3).x > 0.5 && (this.uniforms.uCloudOn!.value as number) > 0 && (this.uniforms.uCloudMode!.value as number) > 0.5 && this.cloudHalfOk && this.cloudT) {
      const cl = encoder.beginRenderPass({ timestampWrites: this.timing('clouds'), colorAttachments: [{ view: this.cloudT.createView(), loadOp: 'clear', storeOp: 'store' }] });
      cl.setPipeline(pipes.cloud);
      cl.setBindGroup(0, this.displayBinds[this.current]!);
      cl.draw(3);
      cl.end();
    }

    // 段階 2：画面に出す
    const display = encoder.beginRenderPass({ timestampWrites: this.timing('display'), colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
    display.setPipeline(pipes.display);
    display.setBindGroup(0, this.displayBinds[this.current]!);
    display.setBindGroup(1, this.fishSampleBind!);
    display.draw(3);
    display.end();

    if (this.profiling) this.timer?.finish(encoder);
    device.queue.submit([encoder.finish()]);
    if (this.profiling) this.timer?.collect();
  }

  // 切り替えの値が今と同じ、値を数にした版があればそれを、なければ（作っている間・作れなかったとき）値を読む版を使う
  private specialized(): SpecPipes {
    const flags = specFlagValues(this.uniforms);
    const key = JSON.stringify(flags);
    if (key !== this.spec.key) {
      const next = { key, pipes: null as SpecPipes | null };
      this.spec = next;
      this.specChange = this.specBuilds === 0 ? '開いたとき' : Object.keys({ ...this.specFlags, ...flags }).filter((k) => this.specFlags[k] !== flags[k]).map((k) => `${k} ${this.specFlags[k] ?? '—'}→${flags[k] ?? '—'}`).join('、');
      this.specFlags = flags;
      this.specBuilds++;
      this.buildSpec(flags).then((p) => { next.pipes = p; }, (err: unknown) => console.warn('room: 切り替えを数にしたシェーダーを作れなかった（値を読む版で描く）', err));
    }
    return this.spec.pipes ?? { trace: this.tracePipeline, display: this.displayPipeline, curtain: this.curtainPipeline, cloud: this.cloudPipeline };
  }

  // 段階 0：水面の光の揺らぎ。面ごとの画像を毎フレーム消してから、その面に届く網目を足し込む
  private renderCaustics(passes: CausticPass[], encoder: GPUCommandEncoder): void {
    const list = passes.slice(0, MAX_CAUSTIC_PASSES);
    list.forEach((p, i) => {
      const o = (i * CAUSTIC_PASS_STRIDE) / 4;
      this.passData.set([p.o.x, p.o.y, p.o.z, p.y, p.u.x, p.u.y, p.u.z, p.source, p.v.x, p.v.y, p.v.z, p.mode, p.target], o);
    });
    if (list.length) this.gpu.device.queue.writeBuffer(this.passBuffer, 0, this.passData, 0, (list.length * CAUSTIC_PASS_STRIDE) / 4);
    for (const [face, tex] of this.causticTex) {
      if (!this.emptyCaustics.needsRender(face, list.some((p) => p.target === face))) continue;
      const pass = encoder.beginRenderPass({ timestampWrites: this.timing(`caustic-${face}`), colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
      pass.setPipeline(this.causticPipeline);
      pass.setBindGroup(0, this.causticBinds[0]);
      list.forEach((p, i) => {
        if (p.target !== face) return;
        const g = this.grids[p.grid];
        pass.setBindGroup(1, this.causticBinds[1], [i * CAUSTIC_PASS_STRIDE]);
        pass.setVertexBuffer(0, g.vertex);
        pass.setIndexBuffer(g.index, g.format);
        pass.drawIndexed(g.count);
      });
      pass.end();
    }
  }

  finish(): Promise<void> {
    return this.gpu.device.queue.onSubmittedWorkDone();
  }

  // 水盤の魚・植物：それだけを画像に描き（光と道のり・色）、日が出ていれば水盤の底に落ちる影の画像も描く
  private renderObjects(encoder: GPUCommandEncoder): void {
    if (!this.fishT) return;
    const objs = this.core.objects.slice(0, MAX_DRAW_OBJECTS);
    objs.forEach((o, i) => {
      const at = (i * OBJ_STRIDE) / 4;
      this.objData.set(o.matrix, at);
      this.objData.set([o.kind, o.spec, o.twoSided ? 1 : 0, 0], at + 16);
    });
    this.gpu.device.queue.writeBuffer(this.objBuffer, 0, this.objData, 0, (objs.length * OBJ_STRIDE) / 4);
    const draw = (pass: GPURenderPassEncoder, pipeline: GPURenderPipeline): void => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.displayBinds[this.current]!);
      objs.forEach((o, i) => {
        for (const g of this.modelParts(o.model)) {
          pass.setBindGroup(1, g.bind, [i * OBJ_STRIDE]);
          pass.setVertexBuffer(0, g.pos);
          pass.setVertexBuffer(1, g.nrm);
          pass.setVertexBuffer(2, g.uv);
          pass.setIndexBuffer(g.index, 'uint32');
          pass.drawIndexed(g.count);
        }
      });
      pass.end();
    };
    draw(encoder.beginRenderPass({
      timestampWrites: this.timing('objects'),
      colorAttachments: [
        { view: this.fishT.light.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        { view: this.fishT.alb.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
      ],
      depthStencilAttachment: { view: this.fishT.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
    }), this.fishPipeline);
    const shadow = encoder.beginRenderPass({ timestampWrites: this.timing('shadow'), colorAttachments: [{ view: this.fishShadow.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    if ((this.uniforms.uSunDir!.value as THREE.Vector3).y > 0) draw(shadow, this.fishShadowPipeline);
    else shadow.end();
  }

  // モデルの形と色の画像を GPU に送る（モデルごとに 1 度）
  private modelParts(model: RoomCore['objects'][number]['model']): NonNullable<ReturnType<typeof this.modelGeo.get>> {
    const have = this.modelGeo.get(model.id);
    if (have) return have;
    const device = this.gpu.device;
    const buf = (data: Float32Array | Uint32Array, usage: number): GPUBuffer => {
      const b = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(b, 0, data);
      return b;
    };
    const parts = model.parts.map(({ mesh: m, pixels: px }) => {
      const size = px ? MODEL_TEX_SIZE : 1;
      const tex = device.createTexture({
        size: [size, size], format: 'rgba8unorm', mipLevelCount: px ? px.levels.length : 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: `room-model-${model.id}`,
      });
      if (px) px.levels.forEach((data, level) => { const s = size >> level; device.queue.writeTexture({ texture: tex, mipLevel: level }, data, { bytesPerRow: s * 4 }, [s, s]); });
      else device.queue.writeTexture({ texture: tex }, new Uint8Array([180, 185, 190, 255]), { bytesPerRow: 4 }, [1, 1]);
      const bind = device.createBindGroup({
        layout: this.fishDrawLayout,
        entries: [{ binding: 0, resource: tex.createView() }, { binding: 1, resource: this.texS }, { binding: 2, resource: { buffer: this.objBuffer, size: OBJ_BYTES } }],
      });
      return {
        tex, bind, count: m.indices.length,
        pos: buf(m.positions, GPUBufferUsage.VERTEX), nrm: buf(m.normals, GPUBufferUsage.VERTEX), uv: buf(m.uvs, GPUBufferUsage.VERTEX), index: buf(m.indices, GPUBufferUsage.INDEX),
      };
    });
    this.modelGeo.set(model.id, parts);
    return parts;
  }

  // 面に貼る画像を、画像の束（2D 配列テクスチャ）にまとめて送る。縮小の段も、読み込んだときに作った画素を送る
  // 星空の画像（rgba16float。中身は src/room/sky.ts）
  private makeSky(w: number, h: number, data: Uint16Array<ArrayBuffer>): GPUTexture {
    const t = this.gpu.device.createTexture({ size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'room-sky' });
    this.gpu.device.queue.writeTexture({ texture: t }, data, { bytesPerRow: w * 8 }, [w, h]);
    return t;
  }

  private makeTextures(): GPUTexture {
    const set = this.core.textures;
    this.texKey = set.key;
    const n = Math.max(1, set.pixels.length);
    const size = set.pixels.length ? TEX_SIZE : 1;
    const levels = set.pixels.length ? TEX_LEVELS : 1;
    const tex = this.gpu.device.createTexture({
      size: [size, size, n], format: 'rgba8unorm-srgb', mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'room-surface-textures',
    });
    if (!set.pixels.length) this.gpu.device.queue.writeTexture({ texture: tex }, new Uint8Array(4), { bytesPerRow: 4 }, [1, 1, 1]);
    set.pixels.forEach((p, layer) => p.levels.forEach((data, level) => {
      const s = TEX_SIZE >> level;
      this.gpu.device.queue.writeTexture({ texture: tex, mipLevel: level, origin: [0, 0, layer] }, data, { bytesPerRow: s * 4, rowsPerImage: s }, [s, s, 1]);
    }));
    return tex;
  }

  private renderScreenImage(img: RoomScreenImage, encoder: GPUCommandEncoder): void {
    if (this.screenScene?.id !== img.def.id) {
      this.screenScene?.inst.dispose();
      this.screenScene?.pipeline.dispose();
      const inst = img.def.create(SCREEN_IMAGE);
      const pipeline = new FullscreenPipeline(this.gpu, inst.pass.wgsl, inst.pass.uniforms, SCREEN, textureCache(this.gpu), `room-screen-${img.def.id}`);
      this.screenScene = { id: img.def.id, inst, pipeline };
    }
    this.screenScene.inst.update(img.input, img.params);
    this.screenScene.pipeline.encode(encoder, this.screenTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }), SCREEN_IMAGE, this.timing('screen'));
    this.mips.generate(this.screenTex, encoder);
  }

  dispose(): void {
    this.timer?.dispose();
    this.accum?.forEach((t) => t.destroy());
    this.curtainT?.destroy();
    this.cloudT?.destroy();
    for (const t of this.causticTex.values()) t.destroy();
    this.screenTex.destroy();
    this.texArr.destroy();
    this.skyTex.destroy();
    this.fishT?.light.destroy();
    this.fishT?.alb.destroy();
    this.fishT?.depth.destroy();
    this.fishShadow.destroy();
    for (const parts of this.modelGeo.values()) for (const g of parts) for (const b of [g.pos, g.nrm, g.uv, g.index, g.tex]) b.destroy();
    this.objBuffer.destroy();
    this.buffer.destroy();
    this.passBuffer.destroy();
    for (const g of Object.values(this.grids)) { g.vertex.destroy(); g.index.destroy(); }
    this.screenScene?.inst.dispose();
    this.screenScene?.pipeline.dispose();
    this.ctx.unconfigure();
  }
}
