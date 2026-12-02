// 平面が「角の丸い長方形」で、奥と横の後ろ側に床から天井までのガラスの帯がある部屋を、四角い部屋の計算で読む（光の計算を軽くするため）。
// 対象：部品に名前のある 1 つの STEP（wall_back・glass・frame・ceiling・floor・pool・water …）で、
// - 天井の下の面が平ら（PLANE）
// - 奥の壁の内側の面に、手前の一部を残して横と奥をつなぐ大きな開口があり、そこに窓枠（frame）とガラス（glass）が入る
// 自由曲面（B スプライン）の壁は、平面図で「両横・奥がまっすぐ、奥の 2 つの角が円」とみなし、外枠の直方体 ＋ 縦の角の丸み 2 つにする
// （光線との交わりは、平面は割り算 1 回、円柱は 2 次方程式 1 回。少しずつ近づける計算をくり返す自由曲面より軽い）。
// 窓の帯は、窓枠の内側の範囲（手前からの奥行き・下と上の高さ）にする。窓枠の厚み・ガラスの曲がりの細かい形は省く。
// 読み方の決まり（座標・単位）は src/room/step.ts と同じ。読めない形なら null（ほかの読み方に回す）
import { lengthUnitM, readEntities, refs } from './step-entities.ts';
import { faceLoops, faceTriangles } from './step-shell.ts';
import type { Fillet, RoomMesh, StepFace, Vec3 } from './step.ts';

/** 窓の帯（部屋の座標、m）：横・奥・角の丸みのうち、z < zOpen かつ y0 < y < y1 の所がガラスの開口。
 * 手前の端の上の角は半径 rTop、下の角は rBot で丸い（壁と天井・床の角の丸みの上を開口の縁が通るので、部屋の中からは角が丸く見える） */
export interface Band {
  zOpen: number;
  y0: number;
  y1: number;
  rTop: number;
  rBot: number;
  /** 窓枠の穴（ガラスの入る所）：手前の端 z・下と上の高さ。開口のうち、これより外は窓枠 */
  frame: { z: number; y0: number; y1: number };
}

type Ents = Map<number, { type: string; args: string }>;

/** 部品の名前 → 面の番号の一覧（MANIFOLD_SOLID_BREP・SHELL_BASED_SURFACE_MODEL の名前） */
function namedParts(ents: Ents): Map<string, number[]> {
  const parts = new Map<string, number[]>();
  for (const [id, e] of ents) {
    if (e.type !== 'MANIFOLD_SOLID_BREP' && e.type !== 'SHELL_BASED_SURFACE_MODEL') continue;
    const name = (/^'([^']*)'/.exec(e.args)?.[1] ?? '').toLowerCase();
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
  return parts;
}

const ext = (ps: Vec3[], k: number): [number, number] => [Math.min(...ps.map((p) => p[k]!)), Math.max(...ps.map((p) => p[k]!))];

/** 点の並び（平面の x・z）に円を当てはめる（代数的な最小二乗。Kasa の方法）。中心と半径 */
function fitCircle(ps: [number, number][]): { cx: number; cz: number; r: number } | null {
  if (ps.length < 5) return null;
  let sx = 0, sz = 0, sxx = 0, szz = 0, sxz = 0, sxr = 0, szr = 0, sr = 0;
  for (const [x, z] of ps) {
    const r2 = x * x + z * z;
    sx += x; sz += z; sxx += x * x; szz += z * z; sxz += x * z; sxr += x * r2; szr += z * r2; sr += r2;
  }
  const n = ps.length;
  // x² + z² + D x + E z + F = 0 を解く
  const A = [[sxx, sxz, sx], [sxz, szz, sz], [sx, sz, n]], b = [-sxr, -szr, -sr];
  const det = (m: number[][]): number => m[0]![0]! * (m[1]![1]! * m[2]![2]! - m[1]![2]! * m[2]![1]!) - m[0]![1]! * (m[1]![0]! * m[2]![2]! - m[1]![2]! * m[2]![0]!) + m[0]![2]! * (m[1]![0]! * m[2]![1]! - m[1]![1]! * m[2]![0]!);
  const d = det(A);
  if (Math.abs(d) < 1e-12) return null;
  const col = (k: number): number[][] => A.map((row, i) => row.map((v, j) => (j === k ? b[i]! : v)));
  const D = det(col(0)) / d, E = det(col(1)) / d, F = det(col(2)) / d;
  const cx = -D / 2, cz = -E / 2, r2 = cx * cx + cz * cz - F;
  return r2 > 0 ? { cx, cz, r: Math.sqrt(r2) } : null;
}

export function readBandRoom(text: string): { mesh: RoomMesh; raw: StepFace[] } | null {
  if (!text.includes('B_SPLINE_SURFACE')) return null;
  const ents = readEntities(text);
  const unit = lengthUnitM(ents);
  const parts = namedParts(ents);
  const part = (prefix: string): number[] | null => [...parts].find(([n]) => n.startsWith(prefix))?.[1] ?? null;
  const wall = part('wall_back'), frame = part('frame'), glass = part('glass'), // ガラスは、部品があるかだけ確かめる
    ceiling = part('ceiling'), floor = part('floor'), water = part('water');
  if (!wall || !frame || !glass || !ceiling || !floor || !water) return null;
  const loops = (f: number): Vec3[][] => faceLoops(ents, f, unit);
  const surfType = (f: number): string => ents.get(refs(ents.get(f)!.args).at(-1)!)?.type ?? '';

  // 天井の下の面：平らな面のうち、横に広く、いちばん低いもの
  const ceilFaces = ceiling.filter((f) => surfType(f) === 'PLANE').map((f) => ({ f, l: loops(f)[0]! })).filter(({ l }) => ext(l, 1)[1] - ext(l, 1)[0] < 1e-4);
  if (ceilFaces.length === 0) return null;
  const ceilY = Math.min(...ceilFaces.map(({ l }) => l[0]![1]));

  // 壁の内側の面：穴のある面のうち、いちばん内側（左右の幅が小さい）。外の輪 = 部屋の内側の輪郭、穴 = 開口
  const holed = wall.map((f) => ({ f, ls: loops(f) })).filter(({ ls }) => ls.length > 1);
  if (holed.length === 0) return null;
  const inner = holed.sort((p, q) => (ext(p.ls[0]!, 0)[1] - ext(p.ls[0]!, 0)[0]) - (ext(q.ls[0]!, 0)[1] - ext(q.ls[0]!, 0)[0]))[0]!;
  const outer = inner.ls[0]!;
  const [floorY] = ext(outer, 1), [, zFront] = ext(outer, 2);
  const H = ceilY - floorY;
  // 壁と床・壁と天井の角は、部屋の周りをずっと奥行き（・横）の向きに丸い。そのため床の高さの点（丸みの下の端）は、壁から丸みの半径だけ内側にある。
  // 両横の壁の位置は、手前の端の真ん中の高さの点で決める
  const mid = outer.filter((p) => Math.abs(p[1] - floorY - H / 2) < H / 4);
  if (mid.length < 4 || !(H > 1)) return null;
  const x0 = Math.min(...mid.map((p) => p[0])), x1 = Math.max(...mid.map((p) => p[0]));
  const xc = (x0 + x1) / 2;
  const tol = 0.005;

  // 正面（手前の端）の断面の角の丸み：手前の端の点で、左上・左下の角に円を当てはめる（右も同じ半径）
  // （丸みの点は少ないので、まっすぐな所の点だけを除く小さい幅で選ぶ）
  const eps = 2e-4;
  const fronts = outer.filter((p) => Math.abs(p[2] - zFront) < 0.01 && p[0] < xc && p[0] - x0 > eps);
  const radius = (top: boolean): number => {
    const ps = fronts.filter((p) => (top ? p[1] > floorY + H / 2 && ceilY - p[1] > eps : p[1] < floorY + H / 2 && p[1] - floorY > eps)).map((p) => [p[0], p[1]] as [number, number]);
    const c = fitCircle(ps);
    return c ? Math.min(H / 4, Math.max(0, top ? ((c.cx - x0) + (ceilY - c.cz)) / 2 : ((c.cx - x0) + (c.cz - floorY)) / 2)) : 0;
  };
  const rTop = radius(true), rBot = radius(false);

  // 平面の形：床の高さの輪郭（壁から rBot 内側）で、奥の端と奥の角の丸みを求め、rBot だけ外に広げる
  const base = outer.filter((p) => p[1] - floorY < 0.02);
  if (base.length < 8) return null;
  const zBack = ext(base, 2)[0] - rBot;
  const W = x1 - x0, D = zFront - zBack;
  if (!(W > 1 && D > 1)) return null;

  // 奥の角の丸み：床の高さの輪郭のうち、左奥の角の所（まっすぐな所を除く）に円を当てはめ、両隣の面に接する半径にする
  const bx0 = x0 + rBot, bzBack = zBack + rBot;
  const corner = base.filter((p) => p[0] < xc && p[2] < zFront - 0.3 * D && p[0] - bx0 > tol && p[2] - bzBack > tol).map((p) => [p[0], p[2]] as [number, number]);
  const circ = fitCircle(corner);
  if (!circ) return null;
  const r = Math.min(W / 2, D, ((circ.cx - bx0) + (circ.cz - bzBack)) / 2 + rBot);
  const warnings: string[] = [];
  const fitErr = Math.max(...corner.map(([x, z]) => Math.abs(Math.hypot(x - (x0 + r), z - (zBack + r)) - (r - rBot))));
  if (fitErr > 0.05) warnings.push(`奥の角の丸みを円にした誤差が ${(fitErr * 100).toFixed(0)} cm あります`);

  // 窓の帯：壁の内側の面の穴（開口）の範囲（手前の端 z と、下・上の高さ）。開口のうち、窓枠の穴より外は窓枠として塗る
  const hole = inner.ls[1]!;
  const fholes = frame.map((f) => loops(f)).filter((ls) => ls.length > 1).map((ls) => ls[1]!);
  if (fholes.length === 0) return null;
  const fhole = fholes.sort((p, q) => (ext(p, 0)[1] - ext(p, 0)[0]) - (ext(q, 0)[1] - ext(q, 0)[0]))[0]!;
  // 開口の上下に残る 2 cm より細い壁（STEP では 1 mm・1.5 cm）は、細い線に見えるだけなので開口に含める
  const hy0 = ext(hole, 1)[0] - floorY, hy1 = ext(hole, 1)[1] - floorY;
  const band: Band = { zOpen: ext(hole, 2)[1] - zFront, y0: hy0 < 0.02 ? -0.01 : hy0, y1: H - hy1 < 0.02 ? H + 0.01 : hy1, rTop, rBot,
    frame: { z: ext(fhole, 2)[1] - zFront, y0: ext(fhole, 1)[0] - floorY, y1: ext(fhole, 1)[1] - floorY } };

  // 床の板（手前）と、その奥の水盤：床の上の平らな面の奥の端までを床、その奥を水盤にする。深さは水盤の底の上の面まで
  // 床の板の縁の曲線が壊れている（制御点が数でない）STEP もあるので、数として読める点（頂点など）だけで、床の高さの点の奥の端を求める
  const floorTop = [floor.flatMap((f) => loops(f).flat()).filter((p) => p.every(Number.isFinite) && Math.abs(p[1] - floorY) < 1e-3)].filter((l) => l.length > 0);
  if (floor.flatMap((f) => loops(f).flat()).some((p) => !p.every(Number.isFinite))) warnings.push('床の板の縁の曲線が壊れている（数でない値）ので、読める点から手前の長方形とみなしました');
  const wl = loops(water[0]!)[0]!;
  const [wx0, wx1] = ext(wl, 0), [wz0] = ext(wl, 2);
  const deckZ = floorTop.length ? Math.min(...floorTop.map((l) => ext(l, 2)[0])) : zFront;
  const pools = [...parts].filter(([n]) => n.startsWith('pool')).map(([, fs]) => fs.flatMap((f) => loops(f).flat()));
  const lowest = pools.reduce<Vec3[] | null>((m, ps) => (!m || ext(ps, 1)[0] < ext(m, 1)[0] ? ps : m), null);
  const pitDepthM = lowest ? floorY - ext(lowest, 1)[1] : 0;

  const fillet = (side: number): Fillet => ({
    axis: 1, c: [side * (W / 2 - r), 0, -D + r], r, a0: 0, a1: H, side: [side, -1], dir: 5,
  });

  // 正面の天井側の角の丸み（手前の壁の部分。窓の開口より手前）。式で描く丸みは 4 つまで（面の番号 1024 + 8j の次は窓枠の 1056）なので、
  // 奥の角 2 つと天井側 2 つを描き、床側（小さい）と、奥の壁の天井・床との角（開口の上下に少し残る）は省く
  // 手前の壁の部分の奥の端：壁の開口（穴）の手前の端
  const zWall = ext(inner.ls[1]!, 2)[1] - zFront;
  const edge = (sx: number, top: boolean): Fillet => {
    const rr = top ? rTop : rBot;
    return { axis: 2, c: [sx * (W / 2 - rr), top ? H - rr : rr, 0], r: rr, a0: zWall, a1: 0, side: [sx, top ? 1 : -1], dir: sx > 0 ? 0 : 1 };
  };
  const edges = [edge(-1, true), edge(1, true)].filter((f) => f.r > 0.01);
  if (rBot > 0.01) warnings.push(`正面の床側の角の丸み（半径 ${(rBot * 100).toFixed(0)} cm）は省きました（式で描く丸みは 4 つまで）`);
  // 部屋の形だけを見るページ（room-structure.html）用：読んだ輪を結んだ面（曲面は平らに見える）。
  // ガラスと水面は、中が見えなくなるので出さない（水面は、そのページで水盤の範囲として別に描く）
  const raw: StepFace[] = [];
  for (const [name, faces] of parts) {
    if (name.startsWith('glass') || name.startsWith('water')) continue;
    for (const f of faces) {
      // 床の板の縁のように曲線が壊れている（数でない値）点は除く
      const ls = loops(f).map((l) => l.filter((p) => p.every(Number.isFinite)).map((p) => [p[0] - xc, p[1] - floorY, p[2] - zFront] as Vec3)).filter((l) => l.length >= 3);
      if (ls.length === 0 || ls[0]!.length < 3) continue;
      const l = ls[0]!;
      const nv: Vec3 = l.reduce<Vec3>((s, p, i) => {
        const q = l[(i + 1) % l.length]!;
        return [s[0] + p[1] * q[2] - p[2] * q[1], s[1] + p[2] * q[0] - p[0] * q[2], s[2] + p[0] * q[1] - p[1] * q[0]];
      }, [0, 0, 0]);
      const len = Math.hypot(...nv) || 1;
      const y = ls.flat().map((p) => p[1]);
      const tris = faceTriangles(ents, f, unit, loops(f), (p) => [p[0] - xc, p[1] - floorY, p[2] - zFront]) ?? undefined;
      // 三角形の表を部屋の中心の側へ向ける（「手前の壁・天井を透かす」で裏の面を描かないため）
      if (tris) {
        for (let k = 0; k < tris.length; k += 3) {
          const [A, B, C] = [tris[k]!, tris[k + 1]!, tris[k + 2]!];
          const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
          const nn = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
          if (nn[0]! * (0 - A[0]) + nn[1]! * (H / 2 - A[1]) + nn[2]! * (-D / 2 - A[2]) < 0) { tris[k + 1] = C; tris[k + 2] = B; }
        }
      }
      raw.push({ loops: ls, inward: nv.map((v) => v / len) as Vec3, kind: Math.max(...y) <= 1e-3 && Math.min(...y) < -1e-3 ? 'pit' : 'room', tris });
    }
  }
  const mesh: RoomMesh = {
    size: { widthM: W, depthM: D, heightM: H },
    prims: [],
    warnings,
    pitDepthM,
    pitRect: [wx0 - xc, wx1 - xc, wz0 - zFront, deckZ - zFront],
    fillets: [fillet(-1), fillet(1), ...edges],
    frame: null,
    shell: null,
    band,
  };
  return { mesh, raw };
}
