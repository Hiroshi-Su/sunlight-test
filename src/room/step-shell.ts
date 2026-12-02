// 自由曲面（B スプライン）でできた部屋を、少しの式にして読む（光の計算を軽くするため。面を細かく分けると、シェーダーが 1 枚ずつ確かめて重くなる）。
// 対象：部品に名前のある STEP（water・ceiling・wall_back・column・pool …）で、平面が U の字の部屋（手前がまっすぐで開き、横と奥が曲がる）。
// - 平面の形：水面の輪郭を、超楕円 |x/a|^n + |z/b|^n = 1 にする（手前の中央を原点に、x は左右、z は奥が −）
// - 天井：下の面の高さを、x² と奥行きの多項式 y = Σ c · (x/a)^(2i) · (−z/b)^j（12 個の係数）にする。天井の穴（天窓）は、平面の輪郭を |x| ごとの z の範囲にする
// - 奥の壁：超楕円の上の、奥の範囲（|x| ≤ backU）。壁の穴（窓）は、|x| ごとの上の高さにする
// - 横：超楕円の上の、奥の壁の外の範囲。梁の下は開いていて、柱の所だけ壁
// 読み方の決まり（座標・単位）は src/room/step.ts と同じ。読めない形なら null（ふつうの読み方に回す）
import { lastNumbers, lengthUnitM, readEntities, refs } from './step-entities.ts';
import type { RoomMesh, StepFace, Vec3 } from './step.ts';

/** 天井の穴・窓の輪郭を、|x| のいくつの所で持つか（シェーダーと同じ数） */
export const SHELL_SAMPLES = 16;
/** 天井の穴の数の上限 */
export const MAX_SHELL_HOLES = 3;
/** 柱の数の上限 */
export const MAX_SHELL_COLUMNS = 8;

/** 曲面の部屋の形（部屋の座標、m）。輪郭は |x| = hw · sin(π/2 · k / (SHELL_SAMPLES − 1))（k = 0 …）の所の値 */
export interface Shell {
  /** 平面の形：|x/a|^n + |z/b|^n = 1（z ≤ 0） */
  a: number;
  b: number;
  n: number;
  /** 天井の下の面の高さ：y = Σ ceil[4i + j] · (x/a)^(2i) · (−z/b)^j（i = 0〜2、j = 0〜3） */
  ceil: number[];
  /** 天井の穴（天窓）：x の半幅と、輪郭の所ごとの z の範囲（奥側 zLo・手前側 zHi） */
  holes: { hw: number; zLo: number[]; zHi: number[] }[];
  /** 奥の壁の範囲（|x| ≤ backU）。その外は横（梁の下が開いている） */
  backU: number;
  /** 奥の壁の穴（窓）：x の半幅・下の高さ・輪郭の所ごとの上の高さ */
  win: { hw: number; y0: number; yTop: number[] } | null;
  /** 横の開口の上の梁の下の高さ（梁がなければ天井まで開く） */
  beamY: number;
  /**
   * 横の開口に立つ柱：side（+1 = +x の側）と、平面の形の角度 θ = atan2(−z/b, |x|/a) の範囲。
   * 柱は外へ弓なりに曲がるので、内側の面の平面の形の大きさ s を高さ y の 2 次式 bow[0] + bow[1]·y + bow[2]·y² で持つ（1 より小さければ 1）。depth は柱の奥行き（s の差）
   */
  columns: { side: number; t0: number; t1: number; bow: [number, number, number]; depth: number }[];
  /**
   * 部材の厚み。ceil：天井の板の厚さ（縦に測る）。ほかは平面の形の大きさ s = (|x/a|^n + |z/b|^n)^(1/n)（壁の内側の面で 1）の範囲：
   * beam：梁の内側〜外側、wall：奥の壁の外側の面（柱は columns に持つ）
   */
  thick: { ceil: number; beam: [number, number]; wall: number };
  /** 建物全体（水盤の部品を除く）を囲む箱（部屋の座標、m）。部屋の外から見るときに、ここに入ってから部材を探す */
  bounds: { lo: Vec3; hi: Vec3 };
}

type Ents = Map<number, { type: string; args: string }>;

/** 引数の文字列を、いちばん外の「,」で分ける（括弧の中・文字列の中の「,」では分けない） */
function splitTop(args: string): string[] {
  const out: string[] = [];
  let depth = 0, quoted = false, start = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) { out.push(args.slice(start, i).trim()); start = i + 1; }
  }
  out.push(args.slice(start).trim());
  return out;
}
const numList = (s: string): number[] => s.replace(/^\(|\)$/g, '').split(',').map(Number);
const expand = (mults: number[], knots: number[]): number[] => knots.flatMap((k, i) => Array<number>(mults[i]!).fill(k));

/** B スプラインの基底関数（The NURBS Book の A2.2）。span は t のある区間、N は span − p 〜 span の値 */
function basis(U: number[], p: number, t: number): { span: number; N: number[] } {
  const n = U.length - p - 2;
  let span: number;
  if (t >= U[n + 1]!) span = n;
  else if (t <= U[p]!) span = p;
  else {
    let lo = p, hi = n + 1;
    span = (lo + hi) >> 1;
    while (t < U[span]! || t >= U[span + 1]!) {
      if (t < U[span]!) hi = span; else lo = span;
      span = (lo + hi) >> 1;
    }
  }
  const N = [1];
  const left: number[] = [], right: number[] = [];
  for (let j = 1; j <= p; j++) {
    left[j] = t - U[span + 1 - j]!;
    right[j] = U[span + j]! - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const tmp = N[r]! / (right[r + 1]! + left[j - r]!);
      N[r] = saved + right[r + 1]! * tmp;
      saved = left[j - r]! * tmp;
    }
    N[j] = saved;
  }
  return { span, N };
}

const point = (ents: Ents, id: number, unit: number): Vec3 => lastNumbers(ents.get(id)!.args).map((v) => v * unit) as Vec3;

/** B_SPLINE_CURVE_WITH_KNOTS の点の列（m）。制御点の数の 2 倍くらいに分ける。読めなければ null */
export function bsplineCurvePoints(ents: Ents, id: number, unit: number): Vec3[] | null {
  const e = ents.get(id);
  if (!e || e.type !== 'B_SPLINE_CURVE_WITH_KNOTS') return null;
  const a = splitTop(e.args);
  const p = Number(a[1]);
  const P = refs(a[2]!).map((r) => point(ents, r, unit));
  const U = expand(numList(a[6]!), numList(a[7]!));
  if (U.length !== P.length + p + 1) return null;
  const count = Math.min(96, Math.max(2, P.length * 2));
  const out: Vec3[] = [];
  for (let k = 0; k < count; k++) {
    const t = U[p]! + ((U[P.length]! - U[p]!) * k) / (count - 1);
    const { span, N } = basis(U, p, t);
    const q: Vec3 = [0, 0, 0];
    for (let i = 0; i <= p; i++) for (let c = 0; c < 3; c++) q[c] = q[c]! + N[i]! * P[span - p + i]![c]!;
    out.push(q);
  }
  return out;
}

/** B_SPLINE_SURFACE_WITH_KNOTS の点を求める関数（u, v は 0〜1）。読めなければ null */
function bsplineSurface(ents: Ents, id: number, unit: number): ((u: number, v: number) => Vec3) | null {
  const e = ents.get(id);
  if (!e || e.type !== 'B_SPLINE_SURFACE_WITH_KNOTS') return null;
  const a = splitTop(e.args);
  const pu = Number(a[1]), pv = Number(a[2]);
  const rows = splitTop(a[3]!.slice(1, -1)).map((r) => refs(r).map((id2) => point(ents, id2, unit)));
  const U = expand(numList(a[8]!), numList(a[10]!));
  const V = expand(numList(a[9]!), numList(a[11]!));
  if (U.length !== rows.length + pu + 1 || V.length !== rows[0]!.length + pv + 1) return null;
  return (u, v) => {
    const bu = basis(U, pu, U[pu]! + (U[rows.length]! - U[pu]!) * u);
    const bv = basis(V, pv, V[pv]! + (V[rows[0]!.length]! - V[pv]!) * v);
    const q: Vec3 = [0, 0, 0];
    for (let i = 0; i <= pu; i++) {
      const row = rows[bu.span - pu + i]!;
      for (let j = 0; j <= pv; j++) {
        const w = bu.N[i]! * bv.N[j]!, c = row[bv.span - pv + j]!;
        q[0] += w * c[0]; q[1] += w * c[1]; q[2] += w * c[2];
      }
    }
    return q;
  };
}

/** 面の輪（外側・穴）の点の列（m）。辺の曲線は分けた点、まっすぐな辺は始まりの点 */
export function faceLoops(ents: Ents, face: number, unit: number): Vec3[][] {
  const vertex = (id: number): Vec3 => point(ents, refs(ents.get(id)!.args)[0]!, unit);
  const loops: Vec3[][] = [];
  const r = refs(ents.get(face)!.args);
  for (const b of r.slice(0, -1)) {
    const bound = ents.get(b);
    if (!bound || !bound.type.includes('BOUND')) continue;
    const loop = ents.get(refs(bound.args)[0]!);
    if (!loop || loop.type !== 'EDGE_LOOP') continue;
    const pts: Vec3[] = [];
    for (const oe of refs(loop.args)) {
      const o = ents.get(oe)!;
      const forward = !/\.F\.\s*$/.test(o.args);
      const ec = refs(ents.get(refs(o.args).at(-1)!)!.args);
      const start = vertex(forward ? ec[0]! : ec[1]!);
      let curve = bsplineCurvePoints(ents, ec[2]!, unit);
      if (!curve) { pts.push(start); continue; }
      const d2 = (p: Vec3): number => (p[0] - start[0]) ** 2 + (p[1] - start[1]) ** 2 + (p[2] - start[2]) ** 2;
      if (d2(curve[0]!) > d2(curve.at(-1)!)) curve = curve.reverse();
      pts.push(...curve.slice(0, -1));
    }
    loops.push(pts);
  }
  // 外側の輪を先頭に（いちばん長い輪。曲面では、囲む直方体の大きさでは穴の方が大きくなることがある）
  const perimeter = (l: Vec3[]): number => l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]!; return s + Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]); }, 0);
  return loops.sort((x, y) => perimeter(y) - perimeter(x));
}

/**
 * 曲面（B スプライン）の面を、部屋の形だけを見るページで描くための三角形（3 点ずつ、shift で部屋の座標に）。
 * 曲面を n × n に分けて点を取り、輪の点をいちばん近い分け目の (u, v) に写して、輪の内側（穴の外）の升だけを貼る。平らな面などは null
 */
export function faceTriangles(ents: Ents, face: number, unit: number, loops3: Vec3[][], shift: (p: Vec3) => Vec3, n = 64): Vec3[] | null {
  const S = bsplineSurface(ents, refs(ents.get(face)!.args).at(-1)!, unit);
  if (!S || loops3.length === 0) return null;
  const grid: Vec3[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) grid.push(S(i / n, j / n));
  if (!grid.every((p) => p.every(Number.isFinite))) return null;
  const uvOf = (p: Vec3): [number, number] => {
    let best = 0, bd = Infinity;
    grid.forEach((q, k) => { const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2; if (d < bd) { bd = d; best = k; } });
    return [(best % (n + 1)) / n, Math.floor(best / (n + 1)) / n];
  };
  const [outer, ...holes] = loops3.map((l) => l.filter((p) => p.every(Number.isFinite)).map(uvOf));
  if (!outer || outer.length < 3) return null;
  const out: Vec3[] = [];
  const at = (i: number, j: number): Vec3 => shift(grid[j * (n + 1) + i]!);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const u = (i + 0.5) / n, v = (j + 0.5) / n;
      if (!inside2(outer, u, v) || holes.some((h) => h.length >= 3 && inside2(h, u, v))) continue;
      out.push(at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j), at(i + 1, j + 1), at(i, j + 1));
    }
  }
  return out.length ? out : null;
}

/** 平面の多角形（[横, 縦] の点）に入っているか */
function inside2(poly: [number, number][], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!, [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 輪郭を持つ |x| の所（0 〜 hw。端の丸みを細かく見るため、端ほど細かい） */
export const shellSampleU = (hw: number, k: number): number => hw * Math.sin((Math.PI / 2) * (k / (SHELL_SAMPLES - 1))) * (k === SHELL_SAMPLES - 1 ? 0.999 : 1);

/**
 * 多角形（[x, w] の点、x は中央からの位置）を、縦の線 x = ±u で切った所の w の範囲（左右の平均）。
 * 線が多角形に当たらなければ、いちばん端の点の w
 */
function profile(poly: [number, number][], hw: number): { lo: number[]; hi: number[] } {
  const lo: number[] = [], hi: number[] = [];
  const far = poly.reduce((m, p) => (Math.abs(p[0]) > Math.abs(m[0]) ? p : m), poly[0]!);
  for (let k = 0; k < SHELL_SAMPLES; k++) {
    const u = shellSampleU(hw, k);
    const sides: [number, number][] = [];
    for (const x of [u, -u]) {
      const ws: number[] = [];
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, wi] = poly[i]!, [xj, wj] = poly[j]!;
        if (xi > x !== xj > x) ws.push(wi + ((wj - wi) * (x - xi)) / (xj - xi));
      }
      if (ws.length >= 2) sides.push([Math.min(...ws), Math.max(...ws)]);
    }
    if (sides.length === 0) { lo.push(far[1]); hi.push(far[1]); continue; }
    lo.push(sides.reduce((s, v) => s + v[0], 0) / sides.length);
    hi.push(sides.reduce((s, v) => s + v[1], 0) / sides.length);
  }
  return { lo, hi };
}

/** 小さな連立一次方程式（ガウスの消去法）。解けなければ null */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    if (Math.abs(M[piv]![c]!) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / row[i]!);
}

/** 天井の高さの多項式の項（x/a の 2 乗と、奥行きの割合 −z/b） */
export function shellCeilTerms(xa: number, zb: number): number[] {
  const x2 = xa * xa;
  const out: number[] = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) out.push(x2 ** i * zb ** j);
  return out;
}

/**
 * 部品に名前のある、曲面の部屋の STEP を読む。対象の形でなければ null。
 * 返すのは、光の計算に使う形（面は持たず、shell の式で描く）と、部屋の形だけを見るページ用の面（読んだ輪を結んだ形）
 */
export function readShellRoom(text: string): { mesh: RoomMesh; raw: StepFace[] } | null {
  if (!text.includes('B_SPLINE_SURFACE')) return null;
  const ents = readEntities(text);
  const unit = lengthUnitM(ents);
  // 部品の名前 → 面の一覧
  const parts = new Map<string, number[]>();
  for (const [id, e] of ents) {
    if (e.type !== 'MANIFOLD_SOLID_BREP' && e.type !== 'SHELL_BASED_SURFACE_MODEL') continue;
    const name = /^'([^']*)'/.exec(e.args)?.[1] ?? '';
    const faces: number[] = [];
    const stack = [id], seen = new Set<number>();
    while (stack.length) {
      const j = stack.pop()!;
      if (seen.has(j)) continue;
      seen.add(j);
      const ej = ents.get(j);
      if (!ej) continue;
      if (ej.type === 'ADVANCED_FACE') { faces.push(j); continue; }
      if (ej.type === 'CLOSED_SHELL' || ej.type === 'OPEN_SHELL' || ej.type === 'MANIFOLD_SOLID_BREP' || ej.type === 'SHELL_BASED_SURFACE_MODEL') stack.push(...refs(ej.args));
    }
    parts.set(name, faces);
  }
  const named = (prefix: string): [string, number[]][] => [...parts].filter(([n]) => n.toLowerCase().startsWith(prefix));
  const water = named('water')[0], ceiling = named('ceiling')[0], wall = named('wall_back')[0];
  if (!water || !ceiling || !wall) return null;
  const warnings: string[] = [];
  const loopsOf = new Map<number, Vec3[][]>();
  const loops = (f: number): Vec3[][] => {
    if (!loopsOf.has(f)) loopsOf.set(f, faceLoops(ents, f, unit));
    return loopsOf.get(f)!;
  };
  const all = (faces: number[]): Vec3[] => faces.flatMap((f) => loops(f).flat());
  const ext = (ps: Vec3[], k: number): [number, number] => [Math.min(...ps.map((p) => p[k]!)), Math.max(...ps.map((p) => p[k]!))];

  // 平面の形：水面の輪郭
  const wl = loops(water[1][0]!)[0]!;
  const [x0, x1] = ext(wl, 0), [zMin, zMax] = ext(wl, 2);
  const xc = (x0 + x1) / 2, a = (x1 - x0) / 2, b = zMax - zMin;
  const plan = wl.map((p) => [Math.abs(p[0] - xc) / a, (zMax - p[2]) / b] as [number, number]).filter((p) => p[1] > 0.01);
  const err = (n: number): number => plan.reduce((s, [u, w]) => s + (u ** n + w ** n - 1) ** 2, 0);
  let lo = 1.2, hi = 8;
  for (let i = 0; i < 60; i++) {
    const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3;
    if (err(m1) < err(m2)) hi = m2; else lo = m1;
  }
  const n = (lo + hi) / 2;
  const planErr = Math.max(...plan.map(([u, w]) => Math.abs((u ** n + w ** n) ** (1 / n) - 1))) * Math.min(a, b);
  if (planErr > 0.05) warnings.push(`平面の形を超楕円にした誤差が ${(planErr * 100).toFixed(0)} cm あります`);

  // 床：水盤の部品のいちばん上。くぼみの深さ：いちばん低い部品（底の板）の上の面まで
  const pools = named('pool').map(([, f]) => all(f));
  const floorY = pools.length ? Math.max(...pools.flatMap((ps) => ps.map((p) => p[1]))) : wl[0]![1];
  const bottom = pools.reduce<Vec3[] | null>((m, ps) => (!m || ext(ps, 1)[0] < ext(m, 1)[0] ? ps : m), null);
  const pitDepthM = bottom ? floorY - ext(bottom, 1)[1] : 0;

  // 部屋の座標にずらす（x は中央、床を 0、手前を 0）
  const shift = (p: Vec3): Vec3 => [p[0] - xc, p[1] - floorY, p[2] - zMax];

  // 天井：下の面（平面に広い面のうち、いちばん低い面）
  const planArea = (l: Vec3[]): number => Math.abs(l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]!; return s + p[0] * q[2] - q[0] * p[2]; }, 0)) / 2;
  const cf = ceiling[1].map((f) => ({ f, area: planArea(loops(f)[0]!), y: loops(f)[0]!.reduce((s, p) => s + p[1], 0) / loops(f)[0]!.length }));
  const maxArea = Math.max(...cf.map((c) => c.area));
  const under = cf.filter((c) => c.area > maxArea * 0.5).sort((p, q) => p.y - q.y)[0]!;
  const ceilLoops = loops(under.f).map((l) => l.map(shift));
  const surf = bsplineSurface(ents, refs(ents.get(under.f)!.args).at(-1)!, unit);
  if (!surf) return null;
  const outer2 = ceilLoops[0]!.map((p) => [p[0], p[2]] as [number, number]);
  const holes2 = ceilLoops.slice(1).map((l) => l.map((p) => [p[0], p[2]] as [number, number]));
  const AtA = Array.from({ length: 12 }, () => Array<number>(12).fill(0)), Atb = Array<number>(12).fill(0);
  const G = 48;
  let samples = 0;
  for (let i = 0; i <= G; i++) for (let j = 0; j <= G; j++) {
    const q = shift(surf(i / G, j / G));
    if (!inside2(outer2, q[0], q[2]) || holes2.some((h) => inside2(h, q[0], q[2]))) continue;
    const t = shellCeilTerms(q[0] / a, -q[2] / b);
    for (let r = 0; r < 12; r++) { Atb[r]! += t[r]! * q[1]; for (let c = 0; c < 12; c++) AtA[r]![c]! += t[r]! * t[c]!; }
    samples++;
  }
  // 係数が暴れないように、わずかに 0 へ引く
  for (let r = 0; r < 12; r++) AtA[r]![r]! += 1e-6 * samples;
  const ceil = samples >= 12 ? solve(AtA, Atb) : null;
  if (!ceil) return null;
  const ceilAt = (x: number, z: number): number => shellCeilTerms(x / a, -z / b).reduce((s, t, i) => s + t * ceil[i]!, 0);
  let fitErr = 0;
  for (let i = 0; i <= G; i += 4) for (let j = 0; j <= G; j += 4) {
    const q = shift(surf(i / G, j / G));
    if (inside2(outer2, q[0], q[2]) && !holes2.some((h) => inside2(h, q[0], q[2]))) fitErr = Math.max(fitErr, Math.abs(ceilAt(q[0], q[2]) - q[1]));
  }
  if (fitErr > 0.15) warnings.push(`天井の曲面を式にした誤差が ${(fitErr * 100).toFixed(0)} cm あります`);

  // 天井の穴（天窓）
  if (holes2.length > MAX_SHELL_HOLES) warnings.push(`天井の穴が ${holes2.length} つあるので、大きい ${MAX_SHELL_HOLES} つを使っています`);
  const holes = holes2.slice(0, MAX_SHELL_HOLES).map((h) => {
    const hw = Math.max(...h.map((p) => Math.abs(p[0])));
    const pr = profile(h, hw);
    return { hw, zLo: pr.lo, zHi: pr.hi };
  });

  // 奥の壁と窓：穴のある面のうち、いちばん手前（部屋の側）の面
  const wf = wall[1].filter((f) => loops(f).length > 1).map((f) => ({ f, z: ext(loops(f)[0]!, 2)[1] })).sort((p, q) => q.z - p.z)[0];
  const backU = Math.max(...(wf ? loops(wf.f)[0]! : all(wall[1])).map((p) => Math.abs(p[0] - xc)));
  let win: Shell['win'] = null;
  if (wf) {
    const hole = loops(wf.f)[1]!.map(shift);
    const hw = Math.max(...hole.map((p) => Math.abs(p[0])));
    const pr = profile(hole.map((p) => [p[0], p[1]] as [number, number]), hw);
    win = { hw, y0: Math.min(...hole.map((p) => p[1])), yTop: pr.hi };
  }
  // 横：柱（床から立つ部品）と梁（床から離れた部品）
  const sOf = (p: Vec3): number => (Math.abs(p[0] / a) ** n + Math.abs(p[2] / b) ** n) ** (1 / n);
  const columns: Shell['columns'] = [];
  let beamY = Infinity;
  for (const [, faces] of named('column')) {
    const ps = all(faces).map(shift);
    const [ylo] = ext(ps, 1);
    if (ylo > 0.05) { beamY = Math.min(beamY, ylo); continue; }
    const foot = ps.filter((p) => p[1] < 0.05);
    const th = foot.map((p) => Math.atan2(-p[2] / b, Math.abs(p[0]) / a));
    const side = foot.reduce((s, p) => s + p[0], 0) > 0 ? 1 : -1;
    // 弓なり：高さ 25cm ごとに、内側の端（s のいちばん小さい所）と奥行きを読み、内側の端を高さの 2 次式にする（最小二乗法）
    const bins = new Map<number, number[]>();
    for (const p of ps) { const k = Math.round(p[1] / 0.25); bins.set(k, [...(bins.get(k) ?? []), sOf(p)]); }
    const rows = [...bins].map(([k, v]) => ({ y: k * 0.25, lo: Math.min(...v), hi: Math.max(...v) }));
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
    for (const { y, lo } of rows) {
      const t = [1, y, y * y];
      for (let i = 0; i < 3; i++) { r[i]! += t[i]! * lo; for (let j = 0; j < 3; j++) A[i]![j]! += t[i]! * t[j]!; }
    }
    const bow = (rows.length >= 3 ? solve(A, r) : null) ?? [1, 0, 0];
    const depth = rows.map((q) => q.hi - q.lo).sort((p, q) => p - q)[rows.length >> 1] ?? 0;
    columns.push({ side, t0: Math.min(...th), t1: Math.max(...th), bow: [bow[0]!, bow[1]!, bow[2]!], depth });
  }
  if (columns.length > MAX_SHELL_COLUMNS) warnings.push(`柱が ${columns.length} 本あるので、${MAX_SHELL_COLUMNS} 本を使っています`);
  columns.splice(MAX_SHELL_COLUMNS);

  // 部屋の内側の範囲：高さは天井のいちばん高い所（平面の形の中）
  let heightM = 0;
  for (let i = 0; i <= 40; i++) for (let j = 0; j <= 40; j++) {
    const x = -a + (2 * a * i) / 40, z = (-b * j) / 40;
    if (Math.abs(x / a) ** n + Math.abs(z / b) ** n <= 1) heightM = Math.max(heightM, ceilAt(x, z));
  }
  // 部材の厚み
  const sRange = (ps: Vec3[]): [number, number] => ps.length ? [Math.max(1, Math.min(...ps.map(sOf))), Math.max(1, ...ps.map(sOf))] : [1, 1];
  const beamPts: Vec3[] = [];
  for (const [, faces] of named('column')) {
    const ps = all(faces).map(shift);
    // 梁の厚みは下の面の所で測る
    const ylo = ext(ps, 1)[0];
    if (ylo > 0.05) beamPts.push(...ps.filter((p) => p[1] < ylo + 0.05));
  }
  const top = cf.filter((c) => c.area > maxArea * 0.5).sort((p, q) => q.y - p.y)[0]!;
  let ceilT = 0;
  const topSurf = top.f !== under.f ? bsplineSurface(ents, refs(ents.get(top.f)!.args).at(-1)!, unit) : null;
  if (topSurf) {
    const tl = loops(top.f).map((l) => l.map(shift).map((p) => [p[0], p[2]] as [number, number]));
    const dy: number[] = [];
    for (let i = 0; i <= 24; i++) for (let j = 0; j <= 24; j++) {
      const q = shift(topSurf(i / 24, j / 24));
      if (inside2(tl[0]!, q[0], q[2]) && !tl.slice(1).some((h) => inside2(h, q[0], q[2])) && inside2(outer2, q[0], q[2])) dy.push(q[1] - ceilAt(q[0], q[2]));
    }
    dy.sort((p, q) => p - q);
    ceilT = Math.max(0, dy[dy.length >> 1] ?? 0);
  }
  const thick: Shell['thick'] = { ceil: ceilT, beam: sRange(beamPts), wall: sRange(all(wall[1]).map(shift))[1] };
  // 建物全体を囲む箱：水盤（pool・water）以外の部品の点と、天井の上の面の高さ
  const solidPts = [...parts].filter(([nm]) => !/^(pool|water)/i.test(nm)).flatMap(([, f]) => all(f).map(shift));
  const bounds: Shell['bounds'] = {
    lo: [Math.min(-a, ...solidPts.map((p) => p[0])), 0, Math.min(-b, ...solidPts.map((p) => p[2]))],
    hi: [Math.max(a, ...solidPts.map((p) => p[0])), Math.max(heightM + ceilT, ...solidPts.map((p) => p[1])), Math.max(0, ...solidPts.map((p) => p[2]))],
  };
  const shell: Shell = { a, b, n, ceil, holes, backU, win, beamY, columns, thick, bounds };
  const mesh: RoomMesh = {
    size: { widthM: 2 * a, depthM: b, heightM: heightM + 0.01 },
    prims: [],
    warnings,
    pitDepthM,
    pitRect: pitDepthM > 0 ? [-a, a, -b, 0] : null,
    fillets: [],
    frame: null,
    shell,
  };
  // 部屋の形だけを見るページ用：読んだ輪を結んだ面（曲面は平らに見える）
  const raw: StepFace[] = [];
  for (const [, faces] of parts) {
    for (const f of faces) {
      const ls = loops(f).map((l) => l.map(shift));
      if (ls.length === 0 || ls[0]!.length < 3) continue;
      const l = ls[0]!;
      const nv: Vec3 = l.reduce<Vec3>((s, p, i) => {
        const q = l[(i + 1) % l.length]!;
        return [s[0] + p[1] * q[2] - p[2] * q[1], s[1] + p[2] * q[0] - p[0] * q[2], s[2] + p[0] * q[1] - p[1] * q[0]];
      }, [0, 0, 0]);
      const len = Math.hypot(...nv) || 1;
      const y = ls.flat().map((p) => p[1]);
      raw.push({ loops: ls, inward: nv.map((v) => v / len) as Vec3, kind: Math.max(...y) <= 1e-3 && Math.min(...y) < -1e-3 ? 'pit' : 'room' });
    }
  }
  return { mesh, raw };
}
