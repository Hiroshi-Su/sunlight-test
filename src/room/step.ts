// STEP（ISO 10303-21、.step / .stp）の部屋の形を読み、光の計算に使う面（長方形・三角形）の一覧にする（three.js 非依存）。
// 平らな面（PLANE）と、円柱面・ドーナツ形の面（CYLINDRICAL_SURFACE・TOROIDAL_SURFACE。丸みの面）を読む。丸みの面は細い平らな面に分け、
// 面ごとに丸みの軸（中心）を持たせて、光の計算でなめらかな向きを出す。そのほかの曲面（B スプラインなど）は、床のくぼみの中にあれば使わずにすみ、
// それ以外の所にあれば読まずに、注意の一覧（warnings）に出す。
// 部品ごとに分かれた STEP（壁・窓枠・ガラス・床など）は、まとめて 1 つの部屋として読む（roomMeshFromStep に文字列の一覧を渡す）。
//
// 座標の決まり（docs/room-box.md と同じ）：y が上、奥が −z、手前が +z。単位はファイルの長さの単位から m に直す。
// 読んだ後、部屋の内側の範囲が x = −W/2〜W/2、y = 0（床）〜H、z = −D（奥）〜0（手前）になるようにずらす。
//
// 壁に厚みのある立体（中が空洞の箱）なら、外側の面を捨てて内側の面だけを使う。中の詰まった立体（部屋の空間そのもの）なら、全部の面を裏返して使う。
// 部屋の外枠（内側の範囲の 6 つの平面）に重なる面は、その面（右の壁・左の壁・天井・床・手前・奥）として扱い、窓・ガラスの設定が効く。
// それ以外の面（柱・くぼみの側面・細い縁など）は「部屋の中の物」として扱い、白い壁のまま（窓・ガラスにはならない）

import { lastNumbers, lengthUnitM, readEntities, refs } from './step-entities.ts';
import { type Shell, bsplineCurvePoints, readShellRoom } from './step-shell.ts';
import { type Band, readBandRoom } from './step-band.ts';

export type Vec3 = [number, number, number];

/** 光の計算に使う面 1 枚。o を角に、u・v の 2 辺で張る平行四辺形（tri なら o・o+u・o+v の三角形） */
export interface RoomPrim {
  o: Vec3;
  u: Vec3;
  v: Vec3;
  tri: boolean;
  /** 面の番号：0 = 右の壁（+x）、1 = 左の壁（−x）、2 = 天井、3 = 床、4 = 手前、5 = 奥。部屋の中の物は 8 + 向き（部屋の内側を向く向きが一番近い面の番号） */
  face: number;
  /** 丸みの面を分けた面のとき：なめらかな向きの出し方（部屋の内側を向く向き = s × (点 − 中心) の、軸に垂直な成分の向き。axis = −1 なら中心は点） */
  curve?: Curve;
  /** 部品ごとの STEP の部屋のとき：どの部品（RoomMesh.parts の何番目）の面か */
  part?: number;
}

/** 丸みの面のなめらかな向き。円柱面は軸（axis = 0 / 1 / 2 = x / y / z に沿う軸が c を通る）、ドーナツ形の面は細い方の円の中心 c（axis = −1） */
export interface Curve {
  c: Vec3;
  axis: number;
  /** 1 なら中心から離れる向き（出っ張った丸み）、−1 なら中心へ向かう向き（へこんだ丸み）が部屋の内側 */
  s: number;
}

export interface RoomMesh {
  /** 部屋の内側の範囲の大きさ（m） */
  size: { widthM: number; depthM: number; heightM: number };
  prims: RoomPrim[];
  warnings: string[];
  /** 床に開いた穴の下のくぼみ（ピット）の深さ（m）。くぼみは面にせず、水盤として扱う（ないときは 0） */
  pitDepthM: number;
  /** くぼみの壁の位置（部屋の座標の x0, x1, z0, z1。くぼみの面をまとめて囲む範囲）。ないときは null */
  pitRect: [number, number, number, number] | null;
  /** 式で描く角の丸み（部屋の外枠の 2 つの面にはさまれた、へこんだ円柱面。天井の角の丸みなど）。この面は prims に入れない */
  fillets: Fillet[];
  /** 式で描く窓枠（外枠の面の手前に立つ板と、角の丸い四角の開口）。この面は prims に入れない。ないときは null */
  frame: Frame | null;
  /** 曲面の部屋（自由曲面でできた、平面が U の字の部屋）を式で描くときの形（src/room/step-shell.ts）。そのときは prims・fillets・frame は空。ふつうの部屋は null */
  shell: Shell | null;
  /** 横と奥の後ろ側に、床から天井までのガラスの帯がある部屋のとき：帯の範囲（src/room/step-band.ts）。ないときは省く */
  band?: Band;
  /** 部品ごとの STEP の部屋のとき：部品の名前（ファイル名から拡張子を除いたもの。面の part の番号の順）。1 つのファイルの部屋は空か省く */
  parts?: string[];
  /** 床のくぼみ（水盤）の面の部品の番号（水盤の底・床に、その部品の画像を貼るため） */
  pitPart?: number;
}

/** 角の丸み：軸（0 / 1 / 2 = x / y / z）に沿う、中心 c・半径 r の円柱面のうち、外枠の 2 つの面の側の 1/4。軸の向きの範囲は a0〜a1 */
export interface Fillet {
  axis: number;
  c: Vec3;
  r: number;
  a0: number;
  a1: number;
  /** 軸でない 2 つの軸（番号の小さい順）について、丸みのある側（外枠の面の側）の向き（+1 / −1） */
  side: [number, number];
  /** いちばん近い面の向き（画像を貼るときなどに使う 0〜5） */
  dir: number;
  /** どの部品の面か（部品ごとの STEP の部屋のとき） */
  part?: number;
}

/**
 * 窓枠：軸 axis に垂直な板（部屋側の面の位置 front）と、その奥の外枠の面（back）の間に、角の丸い四角の開口（筒）がある。
 * 板は外枠の面いっぱいに広がる。開口は、軸でない 2 つの軸（番号の小さい順に u・v）で u0〜u1・v0〜v1、角の丸みの半径は [u0v0, u1v0, u0v1, u1v1]
 */
export interface Frame {
  axis: number;
  /** 部屋の内側を向く向き（+1 / −1）。板の部屋側の面の向き */
  sign: number;
  front: number;
  back: number;
  rect: [number, number, number, number];
  radii: [number, number, number, number];
  /** 板の面の向きの番号（0〜5） */
  dir: number;
  /** どの部品の面か（部品ごとの STEP の部屋のとき） */
  part?: number;
}

/** 式で描く角の丸みの数の上限 */
export const MAX_FILLETS = 4;
/** シェーダーに渡せる面の数の上限（外枠の平面に重なる面は数えない。シェーダーに渡さないため） */
export const MAX_ROOM_PRIMS = 96;
/** 部屋の外枠の平面からこれ以内（m）にある面は、外枠の面（窓・ガラスの設定が効く）として扱う */
const BOUNDARY_TOL_M = 0.02;
/** これより細い面（m）は、外枠の平面の上になくても、接している外枠の面の番号を受け継ぐ（adoptNeighbours） */
const MIN_BOUNDARY_SIZE_M = 0.1;
/** 軸ごとに、これ以内（m）の座標は同じ値にそろえる（CAD の 1mm の面取りや、数 mm のずれをなくし、面の枚数を減らすため） */
const WELD_M = 0.006;
/** そろえる座標のまとまりの幅の上限（m）。近い値が続いても、これより広くはまとめない */
const WELD_SPAN_M = 0.012;
/** 床にくぼみ（水盤）があるとき、床からこの高さ（m）までに収まる面（くぼみの縁・低い段）は使わず、水盤にする */
const POOL_RIM_M = 0.05;
/** これより小さい面積（m²）の面は捨てる（そろえた後につぶれた面取り・厚さのない縁など） */
const MIN_AREA_M2 = 1e-6;

/** 読んだ面。curve は丸みの面を分けた面、approx は読めない曲面（輪の点を結んだだけの形。床のくぼみの中でなければ捨てる）、part は部品（ファイル）の番号 */
interface Face { loops: Vec3[][]; normal: Vec3; curve?: Curve; approx?: string; part?: number; src?: Face }

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const norm = (a: Vec3): Vec3 => mul(a, 1 / (len(a) || 1));

/** 円弧を分ける数。半径 1m 以上は 90° を 4 つ、30cm 以上は 3 つ、それより小さい丸み（面の縁の丸め）は 1 つ（角を落とした形） */
function arcSegments(radiusM: number, span: number): number {
  const perQuarter = radiusM >= 1 ? 4 : radiusM >= 0.3 ? 3 : 1;
  return Math.max(1, Math.ceil((span / (Math.PI / 2)) * perQuarter - 1e-6));
}

const TAU = Math.PI * 2;
const wrap = (a: number): number => ((a % TAU) + TAU) % TAU;

/** 角度の一覧が収まる、いちばん狭い範囲（いちばん大きいすき間の後ろから始める）。[始まり, 幅] */
function angleRange(angles: number[]): [number, number] {
  const a = angles.map(wrap).sort((x, y) => x - y);
  let gap = TAU - a[a.length - 1]! + a[0]!, start = a[0]!;
  for (let i = 1; i < a.length; i++) if (a[i]! - a[i - 1]! > gap) { gap = a[i]! - a[i - 1]!; start = a[i]!; }
  return [start, TAU - gap];
}

/** STEP の面を読む（m 単位。normal は立体の外向き）。丸みの面は細い平らな面に分けて返す */
function readFaces(text: string): Face[] {
  const ents = readEntities(text);
  const unit = lengthUnitM(ents);
  const get = (id: number) => ents.get(id);
  const point = (id: number): Vec3 => mul(lastNumbers(get(id)!.args) as Vec3, unit);
  const direction = (id: number): Vec3 => norm(lastNumbers(get(id)!.args) as Vec3);
  const vertex = (id: number): Vec3 => point(refs(get(id)!.args)[0]!);
  /** AXIS2_PLACEMENT_3D：原点と、z・x・y の向き */
  const placement = (id: number): { c: Vec3; z: Vec3; x: Vec3; y: Vec3 } => {
    const r = refs(get(id)!.args);
    const z = r[1] !== undefined ? direction(r[1]) : ([0, 0, 1] as Vec3);
    let x = r[2] !== undefined ? direction(r[2]) : norm(cross(Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], z));
    x = norm(sub(x, mul(z, dot(x, z))));
    return { c: point(r[0]!), z, x, y: cross(z, x) };
  };
  /** 実数の引数（半径など）。'' と #参照を除いた数 */
  const reals = (args: string): number[] => args.replace(/'[^']*'/g, '').split(',').map((t) => t.trim()).filter((t) => /^[-+\d.]/.test(t) && !t.startsWith('#')).map(Number);
  /** 向きのついた辺を、始まりの点から（終わりの点の手前まで）の点にする。円弧は arcSegments の数に分ける */
  const edgePoints = (orientedId: number): Vec3[] => {
    const oriented = get(orientedId)!;
    const forward = !/\.F\.\s*$/.test(oriented.args);
    const ecEnt = get(refs(oriented.args).at(-1)!)!;
    const ec = refs(ecEnt.args);
    const sense = !/\.F\.\s*$/.test(ecEnt.args);
    const start = vertex(forward ? ec[0]! : ec[1]!), end = vertex(forward ? ec[1]! : ec[0]!);
    const curve = get(ec[2]!);
    if (curve?.type === 'B_SPLINE_CURVE_WITH_KNOTS') {
      // B スプラインの辺：分けた点を、始まりの点の側から
      const pts = bsplineCurvePoints(ents, ec[2]!, unit);
      if (!pts) return [start];
      const d2 = (p: Vec3): number => len(sub(p, start)) ** 2;
      if (d2(pts[0]!) > d2(pts.at(-1)!)) pts.reverse();
      return [start, ...pts.slice(1, -1)];
    }
    if (!curve || curve.type !== 'CIRCLE') return [start];
    const pl = placement(refs(curve.args)[0]!);
    const R = reals(curve.args)[0]! * unit;
    const ang = (p: Vec3): number => Math.atan2(dot(sub(p, pl.c), pl.y), dot(sub(p, pl.c), pl.x));
    const dir = sense === forward ? 1 : -1;
    const a0 = ang(start);
    let span = wrap(dir * (ang(end) - a0));
    if (span < 1e-9) span = TAU;
    const n = arcSegments(R, span);
    const pts: Vec3[] = [start];
    for (let k = 1; k < n; k++) {
      const t = a0 + (dir * span * k) / n;
      pts.push(add(pl.c, add(mul(pl.x, R * Math.cos(t)), mul(pl.y, R * Math.sin(t)))));
    }
    return pts;
  };
  const faces: Face[] = [];
  for (const e of ents.values()) {
    if (e.type !== 'ADVANCED_FACE' && e.type !== 'FACE_SURFACE') continue;
    const r = refs(e.args);
    const surf = get(r[r.length - 1]!);
    if (!surf) continue;
    const sameSense = !/\.F\.\s*$/.test(e.args);
    const sign = sameSense ? 1 : -1;
    const loops: Vec3[][] = [];
    for (const b of r.slice(0, -1)) {
      const bound = get(b);
      if (!bound || !bound.type.includes('BOUND')) continue;
      const loop = get(refs(bound.args)[0]!);
      if (!loop || loop.type !== 'EDGE_LOOP') continue;
      loops.push(refs(loop.args).flatMap(edgePoints));
    }
    if (loops.length === 0) continue;
    // 外側の輪を先頭に（ファイルの中の順は決まっていないので、いちばん広い輪を外側とする）
    loops.sort((a, b) => len(areaVector(b)) - len(areaVector(a)));
    if (surf.type === 'PLANE') {
      const axis = refs(get(refs(surf.args)[0]!)!.args);
      faces.push({ loops, normal: mul(direction(axis[1]!), sign) });
      continue;
    }
    const pieces = surf.type === 'CYLINDRICAL_SURFACE' || surf.type === 'TOROIDAL_SURFACE'
      ? splitCurved(surf.type, placement(refs(surf.args)[0]!), reals(surf.args).map((v) => v * unit), loops, sign)
      : null;
    if (pieces) { faces.push(...pieces); continue; }
    // 分けられない曲面：輪の点を結んだ形にしておく（床のくぼみの中なら、それで足りる）
    const name = surf.type === 'CYLINDRICAL_SURFACE' ? '円柱面' : surf.type === 'TOROIDAL_SURFACE' ? 'ドーナツ形の面' : surf.type;
    const av = areaVector(loops[0]!);
    faces.push({ loops: [loops[0]!], normal: len(av) > 0 ? norm(av) : [0, 1, 0], approx: name });
  }
  return faces;
}

/**
 * 円柱面・ドーナツ形の面を、細い平らな面（台形）に分ける。面の輪が、面の座標（角度・高さ、または 2 つの角度）で四角くなっている面だけ分ける
 * （ふつうの丸め・角の丸みはこれ）。分ける数は、輪の辺の円弧を分けた数とそろえる（となりの面とすき間ができないように）。分けられなければ null
 */
function splitCurved(type: string, pl: { c: Vec3; z: Vec3; x: Vec3; y: Vec3 }, radii: number[], loops: Vec3[][], sign: number): Face[] | null {
  if (loops.length !== 1) return null;
  const pts = loops[0]!;
  const R = radii[0]!, r = radii[1] ?? 0;
  const torus = type === 'TOROIDAL_SURFACE';
  const theta = (p: Vec3): number => Math.atan2(dot(sub(p, pl.c), pl.y), dot(sub(p, pl.c), pl.x));
  // 2 つ目の座標：円柱面は軸に沿った高さ、ドーナツ形の面は細い方の円の角度
  const second = (p: Vec3): number => {
    const q = sub(p, pl.c);
    const h = dot(q, pl.z);
    if (!torus) return h;
    return Math.atan2(h, Math.hypot(dot(q, pl.x), dot(q, pl.y)) - R);
  };
  const [t0, tSpan] = angleRange(pts.map(theta));
  const ts = pts.map((p) => wrap(theta(p) - t0));
  let s0: number, sSpan: number;
  const ss = pts.map(second);
  if (torus) {
    [s0, sSpan] = angleRange(ss);
    for (let i = 0; i < ss.length; i++) ss[i] = wrap(ss[i]! - s0);
  } else {
    s0 = Math.min(...ss);
    sSpan = Math.max(...ss) - s0;
    for (let i = 0; i < ss.length; i++) ss[i] = ss[i]! - s0;
  }
  if (tSpan < 1e-6 || sSpan < 1e-9) return null;
  const tolT = 1e-3, tolS = torus ? 1e-3 : 1e-5;
  const onT0 = (i: number): boolean => Math.abs(ts[i]!) < tolT || Math.abs(ts[i]! - TAU) < tolT;
  const onT1 = (i: number): boolean => Math.abs(ts[i]! - tSpan) < tolT;
  const onS0 = (i: number): boolean => Math.abs(ss[i]!) < tolS || (torus && Math.abs(ss[i]! - TAU) < tolS);
  const onS1 = (i: number): boolean => Math.abs(ss[i]! - sSpan) < tolS;
  if (!pts.every((_, i) => onT0(i) || onT1(i) || onS0(i) || onS1(i))) return null;
  // 分ける数：輪の辺の上の点の数から（円弧を分けた点がそのまま角になる）
  const count = (f: (i: number) => boolean): number => pts.filter((_, i) => f(i)).length - 1;
  const nT = Math.max(1, count(onS0), count(onS1));
  const nS = torus ? Math.max(1, count(onT0), count(onT1)) : 1;
  const at = (t: number, s: number): Vec3 => {
    const a = t0 + t, ca = Math.cos(a), sa = Math.sin(a);
    const radial = add(mul(pl.x, ca), mul(pl.y, sa));
    if (!torus) return add(pl.c, add(mul(radial, R), mul(pl.z, s0 + s)));
    const b = s0 + s;
    return add(pl.c, add(mul(radial, R + r * Math.cos(b)), mul(pl.z, r * Math.sin(b))));
  };
  const axisIndex = [0, 1, 2].find((k) => Math.abs(pl.z[k]!) > 0.9999) ?? -1;
  const out: Face[] = [];
  for (let i = 0; i < nT; i++) {
    for (let j = 0; j < nS; j++) {
      const ta = (tSpan * i) / nT, tb = (tSpan * (i + 1)) / nT, sa = (sSpan * j) / nS, sb = (sSpan * (j + 1)) / nS;
      const loop = [at(ta, sa), at(tb, sa), at(tb, sb), at(ta, sb)];
      const mid = at((ta + tb) / 2, (sa + sb) / 2);
      const midA = t0 + (ta + tb) / 2;
      const ringC = add(pl.c, mul(add(mul(pl.x, Math.cos(midA)), mul(pl.y, Math.sin(midA))), R));
      // 面の外向き（立体の外向き）は、円柱面は軸から離れる向き、ドーナツ形の面は細い円の中心から離れる向き（面の向きが逆なら反対）
      const c: Vec3 = torus ? ringC : pl.c;
      const radial = sub(mid, c);
      const outward = norm(sub(radial, mul(pl.z, torus ? 0 : dot(radial, pl.z))));
      // 細い円の中心は、円柱面なら軸の上、ドーナツ形の面なら太い円の上。円柱面の軸が x・y・z に沿わないときは、なめらかな向きを使わない
      const curve: Curve | undefined = torus ? { c, axis: -1, s: sign } : axisIndex >= 0 ? { c, axis: axisIndex, s: sign } : undefined;
      out.push({ loops: [loop], normal: mul(outward, sign), curve });
    }
  }
  return out;
}

/** 点の集まりを囲む直方体 */
function bounds(points: Vec3[]): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k]!, p[k]!); max[k] = Math.max(max[k]!, p[k]!); }
  return { min, max };
}

/** 平面上の多角形（2 次元）の中に点があるか */
function inside2(poly: [number, number][], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!, [xj, yj] = poly[j]!;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** 近い値をまとめて、並べた一覧にする */
function uniqueSorted(values: number[], tol: number): number[] {
  const s = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of s) if (out.length === 0 || v - out[out.length - 1]! > tol) out.push(v);
  return out;
}

/**
 * 面 1 枚を、長方形（と三角形）に分ける。辺がすべて 2 つの直交する向きに沿っている面は、頂点の座標の格子で区切って、
 * 面の中のます目を横・縦の順にまとめる（穴のある面もそのまま分けられる）。そうでない面（円弧の辺のある面など）は、三角形に分ける（穴も読む）
 */
function splitFace(f: Face): { o: Vec3; u: Vec3; v: Vec3; tri: boolean }[] {
  const outer = f.loops[0]!;
  let e1: Vec3 | null = null;
  for (let i = 0; i < outer.length && !e1; i++) {
    const d = sub(outer[(i + 1) % outer.length]!, outer[i]!);
    if (len(d) > 1e-6) e1 = norm(d);
  }
  if (!e1) return [];
  const e2 = norm(cross(f.normal, e1));
  const origin = outer[0]!;
  const to2 = (p: Vec3): [number, number] => [dot(sub(p, origin), e1!), dot(sub(p, origin), e2)];
  const loops2 = f.loops.map((l) => l.map(to2));
  const rectilinear = loops2.every((l) => l.every((p, i) => {
    const q = l[(i + 1) % l.length]!;
    return Math.abs(p[0] - q[0]) < 1e-6 || Math.abs(p[1] - q[1]) < 1e-6;
  }));
  const at = (a: number, b: number): Vec3 => add(origin, add(mul(e1!, a), mul(e2, b)));
  if (rectilinear) {
    const xs = uniqueSorted(loops2.flatMap((l) => l.map((p) => p[0])), 1e-6);
    const ys = uniqueSorted(loops2.flatMap((l) => l.map((p) => p[1])), 1e-6);
    const cell = (i: number, j: number): boolean => {
      const cx = (xs[i]! + xs[i + 1]!) / 2, cy = (ys[j]! + ys[j + 1]!) / 2;
      return inside2(loops2[0]!, cx, cy) && !loops2.slice(1).some((h) => inside2(h, cx, cy));
    };
    // 行ごとに横へつながったます目をまとめ、上の行と同じ幅なら縦にもまとめる
    const rects: { i0: number; i1: number; j0: number; j1: number }[] = [];
    let open: typeof rects = [];
    for (let j = 0; j < ys.length - 1; j++) {
      const runs: { i0: number; i1: number }[] = [];
      for (let i = 0; i < xs.length - 1; i++) {
        if (!cell(i, j)) continue;
        const last = runs[runs.length - 1];
        if (last && last.i1 === i) last.i1 = i + 1;
        else runs.push({ i0: i, i1: i + 1 });
      }
      const next: typeof rects = [];
      for (const r of runs) {
        const prev = open.find((o) => o.i0 === r.i0 && o.i1 === r.i1 && o.j1 === j);
        if (prev) { prev.j1 = j + 1; next.push(prev); } else { const n = { ...r, j0: j, j1: j + 1 }; rects.push(n); next.push(n); }
      }
      open = next;
    }
    return rects.map((r) => ({
      o: at(xs[r.i0]!, ys[r.j0]!),
      u: mul(e1!, xs[r.i1]! - xs[r.i0]!),
      v: mul(e2, ys[r.j1]! - ys[r.j0]!),
      tri: false,
    }));
  }
  // 三角形に分ける（穴は外側の輪につないでから、耳を切り取る方法で）。並んだ 2 枚が平行四辺形になるときは 1 枚にまとめる
  const tris = triangulate(loops2).map(([a, b, c]) => ({ A: at(...a), B: at(...b), C: at(...c) }));
  const out: { o: Vec3; u: Vec3; v: Vec3; tri: boolean }[] = [];
  const used = new Set<number>();
  const same = (p: Vec3, q: Vec3): boolean => len(sub(p, q)) < 1e-7;
  for (let i = 0; i < tris.length; i++) {
    if (used.has(i)) continue;
    const t = tris[i]!;
    let merged = false;
    // t の 3 つの角それぞれについて、向かいの辺を共有する三角形の残りの点が、平行四辺形の 4 つ目の角になっているか
    for (const [A, B, C] of [[t.A, t.B, t.C], [t.B, t.C, t.A], [t.C, t.A, t.B]] as [Vec3, Vec3, Vec3][]) {
      const D = sub(add(B, C), A);
      const j = tris.findIndex((q, k) => k > i && !used.has(k) && [q.A, q.B, q.C].filter((p) => same(p, B) || same(p, C)).length === 2 && [q.A, q.B, q.C].some((p) => same(p, D)));
      if (j < 0) continue;
      used.add(j);
      out.push({ o: A, u: sub(B, A), v: sub(C, A), tri: false });
      merged = true;
      break;
    }
    if (!merged) out.push({ o: t.A, u: sub(t.B, t.A), v: sub(t.C, t.A), tri: true });
  }
  return out;
}

type P2 = [number, number];
const crossZ = (a: P2, b: P2, c: P2): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const area2 = (l: P2[]): number => l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]!; return s + p[0] * q[1] - q[0] * p[1]; }, 0);
const near2 = (a: P2, b: P2): boolean => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
/** 線分 ab と cd が、端以外で交わるか */
function segmentsCross(a: P2, b: P2, c: P2, d: P2): boolean {
  if (near2(a, c) || near2(a, d) || near2(b, c) || near2(b, d)) return false;
  const d1 = crossZ(c, d, a), d2 = crossZ(c, d, b), d3 = crossZ(a, b, c), d4 = crossZ(a, b, d);
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
}

/** 穴のある多角形（2 次元。1 つ目が外側の輪）を三角形に分ける。三角形は左回り（面の向きから見て） */
function triangulate(loops: P2[][]): [P2, P2, P2][] {
  let poly = [...loops[0]!];
  if (area2(poly) < 0) poly.reverse();
  // 穴は右回りにして、いちばん右の点から、見通せる外側の点へ細い切れ目でつなぐ（右にある穴から順に）
  const holes = loops.slice(1).map((h) => (area2(h) > 0 ? [...h].reverse() : [...h])).sort((h1, h2) => Math.max(...h2.map((p) => p[0])) - Math.max(...h1.map((p) => p[0])));
  for (const h of holes) {
    const mi = h.reduce((b, p, i) => (p[0] > h[b]![0] ? i : b), 0);
    const M = h[mi]!;
    const edges: [P2, P2][] = [];
    for (const l of [poly, ...holes]) l.forEach((p, i) => edges.push([p, l[(i + 1) % l.length]!]));
    const order = poly.map((_, i) => i).sort((i, j) => Math.hypot(poly[i]![0] - M[0], poly[i]![1] - M[1]) - Math.hypot(poly[j]![0] - M[0], poly[j]![1] - M[1]));
    const vi = order.find((i) => !edges.some(([c, d]) => segmentsCross(M, poly[i]!, c, d)));
    if (vi === undefined) continue;
    const ring = [...h.slice(mi), ...h.slice(0, mi), M];
    poly = [...poly.slice(0, vi + 1), ...ring, poly[vi]!, ...poly.slice(vi + 1)];
  }
  const tris: [P2, P2, P2][] = [];
  const strictlyInside = (p: P2, a: P2, b: P2, c: P2): boolean => {
    if (near2(p, a) || near2(p, b) || near2(p, c)) return false;
    return crossZ(a, b, p) > 1e-12 && crossZ(b, c, p) > 1e-12 && crossZ(c, a, p) > 1e-12;
  };
  let guard = 0;
  while (poly.length > 3 && guard++ < 10000) {
    let cut = false;
    for (let k = 0; k < poly.length; k++) {
      const a = poly[(k + poly.length - 1) % poly.length]!, b = poly[k]!, c = poly[(k + 1) % poly.length]!;
      const z = crossZ(a, b, c);
      // 一直線に並んだ点・同じ点は、三角形を作らずに除く
      if (Math.abs(z) <= 1e-12 && (near2(a, b) || near2(b, c) || (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) >= 0)) { poly.splice(k, 1); cut = true; break; }
      if (z <= 1e-12) continue;
      if (poly.some((p) => strictlyInside(p, a, b, c))) continue;
      tris.push([a, b, c]);
      poly.splice(k, 1);
      cut = true;
      break;
    }
    if (!cut) break;
  }
  if (poly.length === 3 && crossZ(poly[0]!, poly[1]!, poly[2]!) > 1e-12) tris.push([poly[0]!, poly[1]!, poly[2]!]);
  return tris;
}

/** 多角形の面積ベクトル（向き × 面積。ニューウェルの方法） */
function areaVector(l: Vec3[]): Vec3 {
  return mul(l.reduce((a, p, i) => add(a, cross(p, l[(i + 1) % l.length]!)), [0, 0, 0] as Vec3), 0.5);
}

/**
 * 軸ごとに、近い座標（WELD_M 以内、まとまりの幅 WELD_SPAN_M まで）を、まとまりの中でいちばん多く使われている値にそろえる。
 * そろえた後に面積がなくなった面（細い面取り・薄い板の縁）は捨て、面の向きは頂点から求め直す（わずかに傾いた面も軸にそろう）
 */
function weldFaces(faces: Face[]): Face[] {
  const maps = [0, 1, 2].map((k) => {
    const counts = new Map<number, number>();
    for (const f of faces) for (const l of f.loops) for (const p of l) counts.set(p[k]!, (counts.get(p[k]!) ?? 0) + 1);
    const values = [...counts.keys()].sort((a, b) => a - b);
    const to = new Map<number, number>();
    let group: number[] = [];
    const flush = (): void => {
      const best = group.reduce((b, v) => (counts.get(v)! > counts.get(b)! ? v : b), group[0]!);
      for (const v of group) to.set(v, best);
      group = [];
    };
    for (const v of values) {
      if (group.length && (v - group[group.length - 1]! > WELD_M || v - group[0]! > WELD_SPAN_M)) flush();
      group.push(v);
    }
    if (group.length) flush();
    return to;
  });
  const out: Face[] = [];
  for (const f of faces) {
    const loops = f.loops.map((l) => l.map((p) => [0, 1, 2].map((k) => maps[k]!.get(p[k]!)!) as Vec3));
    const outer = areaVector(loops[0]!);
    if (len(outer) - loops.slice(1).reduce((a, h) => a + len(areaVector(h)), 0) < MIN_AREA_M2) continue;
    const normal = norm(dot(outer, f.normal) < 0 ? mul(outer, -1) : outer);
    out.push({ ...f, loops, normal, src: f.src ?? f });
  }
  return out;
}

/** 部屋の内側を向く向きから、面の番号（0〜5）を決める */
function faceOf(inward: Vec3): number {
  const ax = [Math.abs(inward[0]), Math.abs(inward[1]), Math.abs(inward[2])];
  const k = ax[0]! >= ax[1]! && ax[0]! >= ax[2]! ? 0 : ax[1]! >= ax[2]! ? 1 : 2;
  const negative = inward[k]! < 0;
  return k * 2 + (negative ? 0 : 1);
}

/**
 * 細い面（幅か高さが MIN_BOUNDARY_SIZE_M 未満。くぼみの入口の縁・スクリーンの枠など）で、外枠の平面の上にないものは、
 * 接している面のうち外枠の面（0〜5）の番号を受け継ぐ（接している面積がいちばん大きい番号）。受け継いだ面にさらに接する細い面にも、順に伝える。
 * 隣の壁がガラス・窓なら縁もガラス・窓になり、白い縁だけが浮いて見えないようにする。どこにも接していない細い面は、部屋の中の物のまま
 */
function adoptNeighbours(prims: RoomPrim[]): void {
  const corners = (p: RoomPrim): Vec3[] => (p.tri ? [p.o, add(p.o, p.u), add(p.o, p.v)] : [p.o, add(p.o, p.u), add(p.o, p.v), add(p.o, add(p.u, p.v))]);
  const boxes = prims.map((p) => bounds(corners(p)));
  const area = (p: RoomPrim): number => len(cross(p.u, p.v)) * (p.tri ? 0.5 : 1);
  const touch = (a: number, b: number): boolean => [0, 1, 2].every((k) =>
    boxes[a]!.min[k]! <= boxes[b]!.max[k]! + BOUNDARY_TOL_M / 2 && boxes[b]!.min[k]! <= boxes[a]!.max[k]! + BOUNDARY_TOL_M / 2);
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    prims.forEach((p, i) => {
      // 細さ：平行四辺形は短い辺、三角形はいちばん長い辺に対する高さ。丸みの面を分けた面は受け継がない（丸みはそのまま部屋の中の物）
      const thin = p.tri ? (2 * area(p)) / Math.max(len(p.u), len(p.v), len(sub(p.u, p.v))) : Math.min(len(p.u), len(p.v));
      if (p.face < 8 || p.curve || thin >= MIN_BOUNDARY_SIZE_M) return;
      const sums = new Map<number, number>();
      prims.forEach((q, j) => { if (j !== i && q.face < 8 && touch(i, j)) sums.set(q.face, (sums.get(q.face) ?? 0) + area(q)); });
      if (sums.size === 0) return;
      p.face = [...sums].reduce((b, e) => (e[1] > b[1] ? e : b))[0];
      changed = true;
    });
    if (!changed) break;
  }
}

/** STEP の面 1 枚（部屋の形だけを見るページ用。読んだままの形を、部屋の座標にずらしたもの） */
export interface StepFace {
  /** 外側の輪と穴の輪（m、部屋の座標） */
  loops: Vec3[][];
  /** 部屋の内側（空間の側）を向く向き。壁の厚みの外側の面は、立体の外向き */
  inward: Vec3;
  /** outer = 壁の厚みの外側（光の計算では捨てる）、pit = 床のくぼみ（水盤にして面は使わない）、room = それ以外（光の計算に使う） */
  kind: 'outer' | 'pit' | 'room';
  /** 曲面（B スプライン）の面を、曲面の式から細かく取って三角形にしたもの（3 点ずつ）。ないときは輪を平らにつないで描く */
  tris?: Vec3[];
}

/** STEP の文字列から、部屋の面の一覧を作る。部品ごとに分かれた STEP は、文字列の一覧で渡す */
export function roomMeshFromStep(text: string | string[], names?: string[]): RoomMesh {
  const mesh = readStepRoom(text).mesh;
  // 部品ごとの STEP の部屋：部品の名前を残す（部品ごとに画像を貼るため。面の part は texts の順の番号）
  if (Array.isArray(text) && text.length > 1) mesh.parts = text.map((_, i) => names?.[i] ?? `部品 ${i + 1}`);
  return mesh;
}

/** STEP の文字列から、読んだままの面（種類つき）と、光の計算に使う面の一覧を作る */
export function stepStructure(text: string | string[]): { faces: StepFace[]; mesh: RoomMesh } {
  const { mesh, raw } = readStepRoom(text);
  return { faces: raw, mesh };
}

function readStepRoom(text: string | string[]): { mesh: RoomMesh; raw: StepFace[] } {
  const warnings: string[] = [];
  const texts = typeof text === 'string' ? [text] : text;
  // 部品に名前のある、自由曲面の部屋：式で描く形にする
  if (texts.length === 1) {
    // 角の丸い長方形で、奥と横の後ろ側がガラスの帯の部屋：四角い部屋 ＋ 縦の角の丸みで描く（自由曲面の式より軽い）
    const band = readBandRoom(texts[0]!);
    if (band) return band;
    const shell = readShellRoom(texts[0]!);
    if (shell) return shell;
  }
  const parts = texts.length > 1;
  const faces = texts.flatMap((t, part) => readFaces(t).map((f) => ({ ...f, part }))).filter((f) => len(areaVector(f.loops[0]!)) >= MIN_AREA_M2);
  if (faces.length === 0) throw new Error('面が見つかりません');

  const all = bounds(faces.flatMap((f) => f.loops[0]!));
  // 囲む直方体の面の上にあって、外を向く面（壁の厚みの外側）
  const outerOf = (b: { min: Vec3; max: Vec3 }, tol: number) => (f: Face): boolean => {
    const k = faceOf(mul(f.normal, -1)) >> 1;
    const plane = f.normal[k]! > 0 ? b.max[k]! : b.min[k]!;
    return Math.abs(f.normal[k]!) > 0.99 && f.loops[0]!.every((p) => Math.abs(p[k]! - plane) < tol);
  };
  const isOuter = outerOf(all, 1e-5);
  let hollow: boolean;
  let room: Face[];
  /** 捨てた面（部屋の形だけを見るページで「壁の外側」に色分けする。読んだままの面） */
  const dropped = new Set<Face>();
  if (parts) {
    // 部品ごとの立体（壁・窓枠・ガラス・床など）を並べた部屋：どの立体も、外向きの面が部屋の側を向く。
    // そろえた後に、全体を囲む直方体の外を向く面（壁の厚みの外側）と、2 つの部品が接している面（窓枠の裏とガラスなど。小さい方）を捨てる
    hollow = true;
    const welded = weldFaces(faces);
    const wb = bounds(welded.flatMap((f) => f.loops[0]!));
    const outerW = outerOf(wb, 1e-4);
    const areaOf = (f: Face): number => len(areaVector(f.loops[0]!)) - f.loops.slice(1).reduce((a, h) => a + len(areaVector(h)), 0);
    const boxOf = welded.map((f) => bounds(f.loops[0]!));
    const contact = new Set<Face>();
    welded.forEach((f, i) => welded.forEach((g, j) => {
      if (j <= i || f.part === g.part || dot(f.normal, g.normal) > -0.999) return;
      if (Math.abs(dot(f.normal, f.loops[0]![0]!) + dot(g.normal, g.loops[0]![0]!)) > 1e-4) return;
      const a = boxOf[i]!, b = boxOf[j]!;
      const overlap = [0, 1, 2].filter((k) => Math.min(a.max[k]!, b.max[k]!) - Math.max(a.min[k]!, b.min[k]!) > 1e-3).length;
      if (overlap < 2) return;
      contact.add(areaOf(f) < areaOf(g) ? f : g);
    }));
    // 捨てる面を決めたら、残す面だけでそろえ直す（見えない面の座標に引っぱられないように。床の板の裏と水盤の底など）
    const kept = new Set(welded.filter((f) => !outerW(f) && !contact.has(f)).map((f) => f.src));
    for (const f of faces) if (!kept.has(f)) dropped.add(f);
    room = weldFaces(faces.filter((f) => kept.has(f)));
  } else {
    // 立体の体積（面ごとの「平面までの距離 × 面積 / 3」の和）が、囲む直方体の半分より小さければ、壁に厚みのある中が空洞の立体。
    // そのときは外側（囲む直方体の面の上で、外を向く面）を捨て、残りの面の外向きが部屋の内側を向く。
    // そうでなければ、立体が部屋の空間そのもの（柱は穴、くぼみは出っ張り）で、全部の面を裏返す
    const box = (all.max[0] - all.min[0]) * (all.max[1] - all.min[1]) * (all.max[2] - all.min[2]);
    const loopArea = (l: Vec3[], n: Vec3): number => Math.abs(dot(l.reduce((a, p, i) => add(a, cross(p, l[(i + 1) % l.length]!)), [0, 0, 0] as Vec3), n)) / 2;
    const volume = Math.abs(faces.reduce((v, f) => {
      const area = loopArea(f.loops[0]!, f.normal) - f.loops.slice(1).reduce((a, h) => a + loopArea(h, f.normal), 0);
      return v + (dot(f.normal, f.loops[0]![0]!) * area) / 3;
    }, 0));
    hollow = volume < box * 0.5;
    if (hollow) for (const f of faces) if (isOuter(f)) dropped.add(f);
    room = weldFaces(hollow ? faces.filter((f) => !isOuter(f)) : faces);
  }
  const flip = hollow ? 1 : -1;
  if (room.length === 0) throw new Error('部屋の内側の面が見つかりません');

  // 床に開いた穴の下のくぼみ（ピット）は、水盤として扱う：穴のある上向きの床の高さを床にし、それより下にある面は使わない。
  // くぼみ（水盤の深さ・範囲に使う）は、そのうち床の穴の真下にある面。穴の所は外枠の床（水盤）になる
  const ys = (f: Face): number[] => f.loops.flatMap((l) => l.map((p) => p[1]));
  let pitDepthM = 0;
  let pit: Face[] = [];
  let pitTopY = Infinity;
  for (const fl of room.filter((f) => f.loops.length > 1 && mul(f.normal, flip)[1] > 0.99)) {
    const y = fl.loops[0]![0]![1];
    const hole = bounds(fl.loops.slice(1).flat());
    const below = room.filter((f) => Math.max(...ys(f)) <= y + 1e-6 && Math.min(...ys(f)) < y - 1e-6);
    const tolH = 2e-3;
    const under = below.filter((f) => f.loops[0]!.every((p) => p[0] >= hole.min[0] - tolH && p[0] <= hole.max[0] + tolH && p[2] >= hole.min[2] - tolH && p[2] <= hole.max[2] + tolH));
    if (!under.some((f) => mul(f.normal, flip)[1] > 0.99)) continue;
    // 深さは、そろえる前の座標で測る（近くの見えない面にそろえられて、数 mm ずれないように）
    const depth = y - Math.min(...under.flatMap((f) => ys(f.src ?? f)));
    if (depth <= pitDepthM) continue;
    pitDepthM = depth;
    pitTopY = y;
    pit = under;
    room = room.filter((f) => !below.includes(f));
  }
  // 床のくぼみの外に残った、読めない曲面は使わない
  const approx = room.filter((f) => f.approx);
  if (approx.length) {
    const names = new Map<string, number>();
    for (const f of approx) names.set(f.approx!, (names.get(f.approx!) ?? 0) + 1);
    warnings.push(`読めない曲面 ${[...names].map(([k, n]) => `${k} ${n} 枚`).join('・')}は使っていません`);
    room = room.filter((f) => !f.approx);
  }

  // 部屋の内側の範囲に合わせてずらす（x は中央、床を 0、手前を 0）
  const inner = bounds(room.flatMap((f) => f.loops.flat()));
  const shift: Vec3 = [-(inner.min[0] + inner.max[0]) / 2, -inner.min[1], -inner.max[2]];
  const size = { widthM: inner.max[0] - inner.min[0], heightM: inner.max[1] - inner.min[1], depthM: inner.max[2] - inner.min[2] };
  const lo = add(inner.min, shift), hi = add(inner.max, shift);
  // 面の番号ごとの、外枠の平面（0 = +x の壁 … 5 = −z の奥）
  const planes = [hi[0], lo[0], hi[1], lo[1], hi[2], lo[2]];
  const cornersOf = (p: { o: Vec3; u: Vec3; v: Vec3; tri: boolean }): Vec3[] => (p.tri ? [p.o, add(p.o, p.u), add(p.o, p.v)]
    : [p.o, add(p.o, p.u), add(p.o, p.v), add(p.o, add(p.u, p.v))]);

  const prims: RoomPrim[] = [];
  // 同じ所に重なる面（薄い板をそろえてできた、壁と同じ面など）は 1 枚にする
  const seen = new Set<string>();
  for (const f of room) {
    const inward = mul(f.normal, flip);
    const dir = faceOf(inward);
    const axis = dir >> 1;
    const curve = f.curve ? { c: add(f.curve.c, shift), axis: f.curve.axis, s: f.curve.s * flip } : undefined;
    for (const piece of splitFace({ loops: f.loops.map((l) => l.map((p) => add(p, shift))), normal: inward })) {
      const corners = cornersOf(piece);
      const key = [dir, ...corners.map((p) => p.map((c) => c.toFixed(4)).join(',')).sort()].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      if (pitDepthM > 0 && corners.every((p) => p[1] <= POOL_RIM_M)) continue;
      const onPlane = !curve && corners.every((p) => Math.abs(p[axis]! - planes[dir]!) <= BOUNDARY_TOL_M);
      const part = parts ? f.part : undefined;
      prims.push(curve ? { ...piece, face: dir + 8, curve, part } : { ...piece, face: onPlane ? dir : dir + 8, part });
    }
  }
  adoptNeighbours(prims);
  const { fillets, frame } = analyticShapes(room.map((f) => ({ ...f, loops: f.loops.map((l) => l.map((p) => add(p, shift))), normal: mul(f.normal, flip) })), prims, planes);
  // 外枠の平面に重なる面は、シェーダーに渡さない（src/room/core.ts の setMesh）ので数えない
  const onBox = (p: RoomPrim): boolean => p.face < 8 && cornersOf(p).every((q) => Math.abs(q[p.face >> 1]! - planes[p.face]!) < 1e-6);
  const inside = prims.filter((p) => !onBox(p));
  if (inside.length > MAX_ROOM_PRIMS) {
    warnings.push(`面が多すぎるので、${MAX_ROOM_PRIMS} 枚までを使っています（外枠の面のほかに ${inside.length} 枚）`);
    const keep = new Set(inside.slice(0, MAX_ROOM_PRIMS));
    for (let i = prims.length - 1; i >= 0; i--) if (!onBox(prims[i]!) && !keep.has(prims[i]!)) prims.splice(i, 1);
  }
  const pb = pit.length ? bounds(pit.flatMap((f) => f.loops.flat()).map((p) => add(p, shift))) : null;
  const pitRect: RoomMesh['pitRect'] = pb ? [pb.min[0], pb.max[0], pb.min[2], pb.max[2]] : null;
  const mesh: RoomMesh = { size, prims, warnings: [...new Set(warnings)], pitDepthM, pitRect, fillets, frame, shell: null, pitPart: parts ? pit[0]?.part : undefined };
  // 読んだままの面（そろえる前）を種類に分ける。くぼみは、くぼみの床の高さより下にある面
  const tol = WELD_SPAN_M;
  const raw: StepFace[] = faces.map((f) => {
    const y = f.loops.flatMap((l) => l.map((p) => p[1]));
    const outer = dropped.has(f);
    const kind = outer ? 'outer' : pitDepthM > 0 && Math.max(...y) <= pitTopY + tol && Math.min(...y) < pitTopY - tol ? 'pit' : 'room';
    return { loops: f.loops.map((l) => l.map((p) => add(p, shift))), inward: outer ? f.normal : mul(f.normal, flip), kind };
  });
  return { mesh, raw };
}

/**
 * 式で描ける丸みを見つけ、その面を prims から除く（シェーダーで円柱・角の丸い四角として直接計算する。面に分けるより軽く、折れ目もない）。
 * - 角の丸み：へこんだ円柱面（軸が x・y・z のどれか）で、軸でない 2 つの向きの外枠の面に、ちょうど半径の距離で接するもの
 * - 窓枠：穴のある平らな面（開口の角に丸みがあるときだけ）（外枠の面と平行で、外枠の面の上にない）で、外枠の面いっぱいに広がり、その奥に開口の筒（板に垂直な面）があるもの。
 *   板と外枠の面の間にある面（板・開口の内側・縁の丸め）は全部除く。縁の丸め（ドーナツ形の面など）は、式では角のまま（丸めない）
 * faces は部屋の座標の面（向きは部屋の内側）、planes は外枠の平面（0 = +x … 5 = −z）
 */
function analyticShapes(faces: Face[], prims: RoomPrim[], planes: number[]): { fillets: Fillet[]; frame: Frame | null } {
  const cornersOf = (p: RoomPrim): Vec3[] => (p.tri ? [p.o, add(p.o, p.u), add(p.o, p.v)] : [p.o, add(p.o, p.u), add(p.o, p.v), add(p.o, add(p.u, p.v))]);
  const others = (a: number): [number, number] => (a === 0 ? [1, 2] : a === 1 ? [0, 2] : [0, 1]);
  const remove = new Set<RoomPrim>();
  const tol = 0.01;

  // 窓枠
  let frame: Frame | null = null;
  for (const f of faces) {
    if (f.curve || f.loops.length < 2) continue;
    const k = [0, 1, 2].find((a) => Math.abs(f.normal[a]!) > 0.9999);
    if (k === undefined) continue;
    const sign = Math.sign(f.normal[k]!);
    const front = f.loops[0]![0]![k]!;
    const back = sign > 0 ? planes[k * 2 + 1]! : planes[k * 2]!; // 部屋の内側が + なら、奥は − の側の面
    if (Math.abs(front - back) < tol || Math.abs(front - (sign > 0 ? planes[k * 2]! : planes[k * 2 + 1]!)) < tol) continue;
    const [u, v] = others(k);
    const ob = bounds(f.loops[0]!);
    const full = Math.abs(ob.min[u]! - planes[u * 2 + 1]!) < tol && Math.abs(ob.max[u]! - planes[u * 2]!) < tol
      && Math.abs(ob.min[v]! - planes[v * 2 + 1]!) < tol && Math.abs(ob.max[v]! - planes[v * 2]!) < tol;
    if (!full) continue;
    const lo = Math.min(front, back) - 1e-4, hi = Math.max(front, back) + 1e-4;
    const between = prims.filter((p) => !(p.face < 8 && cornersOf(p).every((q) => Math.abs(q[p.face >> 1]! - planes[p.face]!) < 1e-6))
      && cornersOf(p).every((q) => q[k]! >= lo && q[k]! <= hi));
    // 開口の筒：板に垂直な面
    const tube = between.filter((p) => Math.abs(norm(cross(p.u, p.v))[k]!) < 0.05);
    if (tube.length === 0) continue;
    const tb = bounds(tube.flatMap(cornersOf));
    const rect: Frame['rect'] = [tb.min[u]!, tb.max[u]!, tb.min[v]!, tb.max[v]!];
    const radii: Frame['radii'] = [0, 0, 0, 0];
    for (const p of tube) {
      if (!p.curve || p.curve.axis !== k) continue;
      const c = p.curve.c, q = cornersOf(p)[0]!;
      const r = Math.hypot(q[u]! - c[u]!, q[v]! - c[v]!);
      // どの角か：中心が、開口の縁から半径の距離にある側
      const i = (Math.abs(rect[1] - c[u]! - r) < Math.abs(c[u]! - rect[0] - r) ? 1 : 0) + (Math.abs(rect[3] - c[v]! - r) < Math.abs(c[v]! - rect[2] - r) ? 2 : 0);
      radii[i] = Math.max(radii[i]!, r);
    }
    // 角の丸みのない開口は、今までどおり面のまま（式にしなくても軽い）
    if (radii.every((r) => r === 0)) continue;
    for (const p of between) remove.add(p);
    frame = { axis: k, sign, front, back, rect, radii, dir: k * 2 + (sign > 0 ? 1 : 0), part: f.part };
    break;
  }

  // 角の丸み
  const groups = new Map<string, RoomPrim[]>();
  for (const p of prims) {
    if (remove.has(p) || !p.curve || p.curve.axis < 0 || p.curve.s > 0) continue;
    const c = p.curve.c;
    const key = [p.curve.axis, ...c.map((x, i) => (i === p.curve!.axis ? 0 : Math.round(x * 1000)))].join(',');
    const g = groups.get(key);
    if (g) g.push(p); else groups.set(key, [p]);
  }
  const fillets: Fillet[] = [];
  for (const g of groups.values()) {
    const a = g[0]!.curve!.axis, c = g[0]!.curve!.c;
    const [b, d] = others(a);
    const pts = g.flatMap(cornersOf);
    // 半径：角の点までの距離の中央の値（そろえた点は数 mm ずれることがある）
    const ds = pts.map((q) => Math.hypot(q[b]! - c[b]!, q[d]! - c[d]!)).sort((x, y) => x - y);
    const r = ds[ds.length >> 1]!;
    // 外枠の面に、ちょうど半径の距離で接しているか（+ の側・− の側）
    const sideOf = (k: number): number => (Math.abs(planes[k * 2]! - c[k]! - r) < tol ? 1 : Math.abs(c[k]! - planes[k * 2 + 1]! - r) < tol ? -1 : 0);
    const side: [number, number] = [sideOf(b), sideOf(d)];
    if (side[0] === 0 || side[1] === 0) continue;
    const inward: Vec3 = [0, 0, 0];
    inward[b] = -side[0];
    inward[d] = -side[1];
    for (const p of g) remove.add(p);
    fillets.push({ axis: a, c, r, a0: Math.min(...pts.map((q) => q[a]!)), a1: Math.max(...pts.map((q) => q[a]!)), side, dir: faceOf(inward), part: g[0]!.part });
  }

  for (let i = prims.length - 1; i >= 0; i--) if (remove.has(prims[i]!)) prims.splice(i, 1);
  return { fillets: fillets.slice(0, MAX_FILLETS), frame };
}
