// STEP（ISO 10303-21、.step / .stp）の部屋の形を読み、光の計算に使う面（長方形・三角形）の一覧にする（three.js 非依存）。
// 読むのは平らな面（PLANE）だけ。曲面は読まずに、注意の一覧（warnings）に出す。
//
// 座標の決まり（docs/room-box.md と同じ）：y が上、奥が −z、手前が +z。単位はファイルの長さの単位から m に直す。
// 読んだ後、部屋の内側の範囲が x = −W/2〜W/2、y = 0（床）〜H、z = −D（奥）〜0（手前）になるようにずらす。
//
// 壁に厚みのある立体（中が空洞の箱）なら、外側の面を捨てて内側の面だけを使う。中の詰まった立体（部屋の空間そのもの）なら、全部の面を裏返して使う。
// 部屋の外枠（内側の範囲の 6 つの平面）に重なる面は、その面（右の壁・左の壁・天井・床・手前・奥）として扱い、窓・ガラスの設定が効く。
// それ以外の面（柱・くぼみの側面・細い縁など）は「部屋の中の物」として扱い、白い壁のまま（窓・ガラスにはならない）

export type Vec3 = [number, number, number];

/** 光の計算に使う面 1 枚。o を角に、u・v の 2 辺で張る平行四辺形（tri なら o・o+u・o+v の三角形） */
export interface RoomPrim {
  o: Vec3;
  u: Vec3;
  v: Vec3;
  tri: boolean;
  /** 面の番号：0 = 右の壁（+x）、1 = 左の壁（−x）、2 = 天井、3 = 床、4 = 手前、5 = 奥。部屋の中の物は 8 + 向き（部屋の内側を向く向きが一番近い面の番号） */
  face: number;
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
}

/** シェーダーに渡せる面の数の上限 */
export const MAX_ROOM_PRIMS = 64;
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

interface Face { loops: Vec3[][]; normal: Vec3 }

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const norm = (a: Vec3): Vec3 => mul(a, 1 / (len(a) || 1));

/** DATA 部の文を「#番号 → (種類, 引数の文字列)」にする。複合の実体 #n=( A() B() ) は、種類を '' にして中身をそのまま持つ */
function readEntities(text: string): Map<number, { type: string; args: string }> {
  const data = text.slice(text.indexOf('DATA;') + 5);
  const out = new Map<number, { type: string; args: string }>();
  let start = 0;
  let quoted = false;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === "'") quoted = !quoted;
    else if (c === ';' && !quoted) {
      const stmt = data.slice(start, i).replace(/\/\*[\s\S]*?\*\//g, '').trim();
      start = i + 1;
      const m = /^#(\d+)\s*=\s*([A-Z0-9_]*)\s*\(([\s\S]*)\)$/.exec(stmt);
      if (m) out.set(Number(m[1]), { type: m[2]!, args: m[3]! });
    }
  }
  return out;
}

const refs = (s: string): number[] => [...s.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
const lastNumbers = (s: string): number[] => {
  const m = /\(([^()]*)\)\s*$/.exec(s);
  return m ? m[1]!.split(',').map(Number) : [];
};

/** 長さの単位（m）。GLOBAL_UNIT_ASSIGNED_CONTEXT の長さの単位から決める。分からなければ mm とみなす */
function lengthUnitM(ents: Map<number, { type: string; args: string }>): number {
  for (const e of ents.values()) {
    if (e.type !== '' || !e.args.includes('LENGTH_UNIT')) continue;
    const si = /SI_UNIT\(\s*([.$A-Z]+)\s*,\s*\.METRE\.\s*\)/.exec(e.args);
    if (si) {
      const prefix = si[1]!.replace(/\./g, '');
      return ({ MILLI: 1e-3, CENTI: 1e-2, DECI: 1e-1, KILO: 1e3 } as Record<string, number>)[prefix] ?? 1;
    }
    const conv = /CONVERSION_BASED_UNIT\(\s*'([^']*)'/.exec(e.args);
    if (conv) return ({ INCH: 0.0254, FOOT: 0.3048 } as Record<string, number>)[conv[1]!.toUpperCase()] ?? 1e-3;
  }
  return 1e-3;
}

/** STEP の平らな面を読む（m 単位。normal は立体の外向き） */
function readFaces(text: string, warnings: string[]): Face[] {
  const ents = readEntities(text);
  const unit = lengthUnitM(ents);
  const get = (id: number) => ents.get(id);
  const point = (id: number): Vec3 => mul(lastNumbers(get(id)!.args) as Vec3, unit);
  const direction = (id: number): Vec3 => norm(lastNumbers(get(id)!.args) as Vec3);
  const vertex = (id: number): Vec3 => point(refs(get(id)!.args)[0]!);
  const faces: Face[] = [];
  let curved = 0;
  for (const e of ents.values()) {
    if (e.type !== 'ADVANCED_FACE' && e.type !== 'FACE_SURFACE') continue;
    const r = refs(e.args);
    const surf = get(r[r.length - 1]!);
    if (!surf || surf.type !== 'PLANE') { curved++; continue; }
    const axis = refs(get(refs(surf.args)[0]!)!.args);
    const sameSense = !/\.F\.\s*$/.test(e.args);
    const normal = mul(direction(axis[1]!), sameSense ? 1 : -1);
    const loops: Vec3[][] = [];
    for (const b of r.slice(0, -1)) {
      const bound = get(b);
      if (!bound || !bound.type.includes('BOUND')) continue;
      const loop = get(refs(bound.args)[0]!);
      if (!loop || loop.type !== 'EDGE_LOOP') continue;
      const pts: Vec3[] = [];
      for (const oe of refs(loop.args)) {
        const oriented = get(oe)!;
        const forward = !/\.F\.\s*$/.test(oriented.args);
        const ec = refs(get(refs(oriented.args).at(-1)!)!.args);
        pts.push(vertex(forward ? ec[0]! : ec[1]!));
      }
      loops.push(pts);
    }
    if (loops.length > 0) faces.push({ loops, normal });
  }
  if (curved > 0) warnings.push(`平らでない面 ${curved} 枚は読んでいません（曲面はまだ使えません）`);
  return faces;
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
 * 面の中のます目を横・縦の順にまとめる（穴のある面もそのまま分けられる）。そうでない面は、外側の輪の三角形に分ける（穴は読まない）
 */
function splitFace(f: Face, warnings: string[]): { o: Vec3; u: Vec3; v: Vec3; tri: boolean }[] {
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
  if (f.loops.length > 1) warnings.push('斜めの辺と穴のある面は、穴を読まずに使っています');
  // 外側の輪を三角形に分ける（耳を切り取る方法）
  const poly = loops2[0]!.map((p, i) => ({ p, i }));
  const area = poly.reduce((s, { p }, i) => { const q = poly[(i + 1) % poly.length]!.p; return s + p[0] * q[1] - q[0] * p[1]; }, 0);
  if (area < 0) poly.reverse();
  const tris: { o: Vec3; u: Vec3; v: Vec3; tri: boolean }[] = [];
  const crossZ = (a: [number, number], b: [number, number], c: [number, number]): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  let guard = 0;
  while (poly.length > 3 && guard++ < 1000) {
    let cut = false;
    for (let k = 0; k < poly.length; k++) {
      const a = poly[(k + poly.length - 1) % poly.length]!.p, b = poly[k]!.p, c = poly[(k + 1) % poly.length]!.p;
      if (crossZ(a, b, c) <= 1e-12) continue;
      const tri: [number, number][] = [a, b, c];
      if (poly.some(({ p }) => p !== a && p !== b && p !== c && inside2(tri, p[0], p[1]))) continue;
      const A = at(...a), B = at(...b), C = at(...c);
      tris.push({ o: A, u: sub(B, A), v: sub(C, A), tri: true });
      poly.splice(k, 1);
      cut = true;
      break;
    }
    if (!cut) break;
  }
  if (poly.length === 3) {
    const [a, b, c] = poly.map(({ p }) => at(...p)) as [Vec3, Vec3, Vec3];
    tris.push({ o: a, u: sub(b, a), v: sub(c, a), tri: true });
  }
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
    out.push({ loops, normal });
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
      if (p.face < 8 || Math.min(len(p.u), len(p.v)) >= MIN_BOUNDARY_SIZE_M) return;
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
}

/** STEP の文字列から、部屋の面の一覧を作る */
export function roomMeshFromStep(text: string): RoomMesh {
  return readStepRoom(text).mesh;
}

/** STEP の文字列から、読んだままの面（種類つき）と、光の計算に使う面の一覧を作る */
export function stepStructure(text: string): { faces: StepFace[]; mesh: RoomMesh } {
  const { mesh, raw } = readStepRoom(text);
  return { faces: raw, mesh };
}

function readStepRoom(text: string): { mesh: RoomMesh; raw: StepFace[] } {
  const warnings: string[] = [];
  const faces = readFaces(text, warnings).filter((f) => len(areaVector(f.loops[0]!)) >= MIN_AREA_M2);
  if (faces.length === 0) throw new Error('平らな面が見つかりません');

  // 立体の体積（面ごとの「平面までの距離 × 面積 / 3」の和）が、囲む直方体の半分より小さければ、壁に厚みのある中が空洞の立体。
  // そのときは外側（囲む直方体の面の上で、外を向く面）を捨て、残りの面の外向きが部屋の内側を向く。
  // そうでなければ、立体が部屋の空間そのもの（柱は穴、くぼみは出っ張り）で、全部の面を裏返す
  const all = bounds(faces.flatMap((f) => f.loops[0]!));
  const box = (all.max[0] - all.min[0]) * (all.max[1] - all.min[1]) * (all.max[2] - all.min[2]);
  const loopArea = (l: Vec3[], n: Vec3): number => Math.abs(dot(l.reduce((a, p, i) => add(a, cross(p, l[(i + 1) % l.length]!)), [0, 0, 0] as Vec3), n)) / 2;
  const volume = Math.abs(faces.reduce((v, f) => {
    const area = loopArea(f.loops[0]!, f.normal) - f.loops.slice(1).reduce((a, h) => a + loopArea(h, f.normal), 0);
    return v + (dot(f.normal, f.loops[0]![0]!) * area) / 3;
  }, 0));
  const hollow = volume < box * 0.5;
  const isOuter = (f: Face): boolean => {
    const k = faceOf(mul(f.normal, -1)) >> 1;
    const plane = f.normal[k]! > 0 ? all.max[k]! : all.min[k]!;
    return Math.abs(f.normal[k]!) > 0.99 && f.loops[0]!.every((p) => Math.abs(p[k]! - plane) < 1e-5);
  };
  let room = weldFaces(hollow ? faces.filter((f) => !isOuter(f)) : faces);
  const flip = hollow ? 1 : -1;
  if (room.length === 0) throw new Error('部屋の内側の面が見つかりません');

  // 床に開いた穴の下のくぼみ（ピット）は、水盤として扱う：穴のある上向きの床の高さを床にし、それより下にある面（くぼみの壁・底）は使わない。
  // 穴の所は外枠の床（水盤）になる。くぼみの深さは水盤の深さに使う
  const ys = (f: Face): number[] => f.loops.flatMap((l) => l.map((p) => p[1]));
  let pitDepthM = 0;
  let pit: Face[] = [];
  let pitTopY = Infinity;
  for (const fl of room.filter((f) => f.loops.length > 1 && mul(f.normal, flip)[1] > 0.99)) {
    const y = fl.loops[0]![0]![1];
    const below = room.filter((f) => Math.max(...ys(f)) <= y + 1e-6 && Math.min(...ys(f)) < y - 1e-6);
    if (!below.some((f) => mul(f.normal, flip)[1] > 0.99)) continue;
    const depth = y - Math.min(...below.flatMap(ys));
    if (depth <= pitDepthM) continue;
    pitDepthM = depth;
    pitTopY = y;
    pit = below;
    room = room.filter((f) => !below.includes(f));
  }

  // 部屋の内側の範囲に合わせてずらす（x は中央、床を 0、手前を 0）
  const inner = bounds(room.flatMap((f) => f.loops.flat()));
  const shift: Vec3 = [-(inner.min[0] + inner.max[0]) / 2, -inner.min[1], -inner.max[2]];
  const size = { widthM: inner.max[0] - inner.min[0], heightM: inner.max[1] - inner.min[1], depthM: inner.max[2] - inner.min[2] };
  const lo = add(inner.min, shift), hi = add(inner.max, shift);
  // 面の番号ごとの、外枠の平面（0 = +x の壁 … 5 = −z の奥）
  const planes = [hi[0], lo[0], hi[1], lo[1], hi[2], lo[2]];

  const prims: RoomPrim[] = [];
  // 同じ所に重なる面（薄い板をそろえてできた、壁と同じ面など）は 1 枚にする
  const seen = new Set<string>();
  for (const f of room) {
    const inward = mul(f.normal, flip);
    const dir = faceOf(inward);
    const axis = dir >> 1;
    for (const piece of splitFace({ loops: f.loops.map((l) => l.map((p) => add(p, shift))), normal: inward }, warnings)) {
      const corners = piece.tri ? [piece.o, add(piece.o, piece.u), add(piece.o, piece.v)]
        : [piece.o, add(piece.o, piece.u), add(piece.o, piece.v), add(piece.o, add(piece.u, piece.v))];
      const key = [dir, ...corners.map((p) => p.map((c) => c.toFixed(4)).join(',')).sort()].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      if (pitDepthM > 0 && corners.every((p) => p[1] <= POOL_RIM_M)) continue;
      const onPlane = corners.every((p) => Math.abs(p[axis]! - planes[dir]!) <= BOUNDARY_TOL_M);
      prims.push({ ...piece, face: onPlane ? dir : dir + 8 });
    }
  }
  adoptNeighbours(prims);
  if (prims.length > MAX_ROOM_PRIMS) {
    warnings.push(`面が多すぎるので、${MAX_ROOM_PRIMS} 枚までを使っています（全部で ${prims.length} 枚）`);
    prims.length = MAX_ROOM_PRIMS;
  }
  const pb = pit.length ? bounds(pit.flatMap((f) => f.loops.flat()).map((p) => add(p, shift))) : null;
  const pitRect: RoomMesh['pitRect'] = pb ? [pb.min[0], pb.max[0], pb.min[2], pb.max[2]] : null;
  const mesh: RoomMesh = { size, prims, warnings: [...new Set(warnings)], pitDepthM, pitRect };
  // 読んだままの面（そろえる前）を種類に分ける。くぼみは、くぼみの床の高さより下にある面
  const tol = WELD_SPAN_M;
  const raw: StepFace[] = faces.map((f) => {
    const y = f.loops.flatMap((l) => l.map((p) => p[1]));
    const outer = hollow && isOuter(f);
    const kind = outer ? 'outer' : pitDepthM > 0 && Math.max(...y) <= pitTopY + tol && Math.min(...y) < pitTopY - tol ? 'pit' : 'room';
    return { loops: f.loops.map((l) => l.map((p) => add(p, shift))), inward: outer ? f.normal : mul(f.normal, flip), kind };
  });
  return { mesh, raw };
}
