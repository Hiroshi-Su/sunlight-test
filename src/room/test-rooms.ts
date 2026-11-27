// 重さを測るための試しの部屋（?model=test:…）。曲線の数・角度・穴・柱の数を変えて、60fps に収まる限度を測る（docs/room-cost.md 6 章）。
// 展示には使わない。大きさはどれも 幅 10m・奥行き 6m・高さ 3.2m（曲面の部屋の試しは、読み込んだ曲面の部屋の大きさ）
//   test:box                        … 四角い部屋（面なし）
//   test:fillets=N                  … 式で描く天井の角の丸み（半径 1.5m・90°）を N 個（0〜4）
//   test:arcs=A&deg=D[&local=1]     … 曲線（半径 1.5m・角度 D° のかまぼこ形）を A 本、面に分けて置く（22.5° ごとに 1 枚）。
//                                     local=1 で奥の壁のそば 0.3m だけ（狭い範囲）、なければ奥行きいっぱい
//   test:shell[&holes=H][&cols=C][&n=N][&flat=1] … 曲面の部屋の天井の穴を H 個・柱を C 本に減らす・平面の形の丸さ n を変える・天井を平らにする
import type { RoomMesh, RoomPrim, Vec3 } from './step.ts';
import type { Shell } from './step-shell.ts';

const W = 10, D = 6, H = 3.2, R = 1.5;
/** 曲線を面に分けるときの 1 枚の角度（度）。step.ts の arcSegments（半径 1m 以上で 90° を 4 枚）と同じ */
export const TEST_ARC_STEP_DEG = 22.5;

const empty = (): RoomMesh => ({
  size: { widthM: W, depthM: D, heightM: H }, prims: [], warnings: [], pitDepthM: 0, pitRect: null, fillets: [], frame: null, shell: null,
});

function params(id: string): URLSearchParams {
  return new URLSearchParams(id.slice('test:'.length));
}

export function testRoom(id: string, base: RoomMesh | null): RoomMesh | null {
  const baseShell = base?.shell ?? null;
  const q = params(id);
  const m = empty();
  if (q.has('box')) return m;
  if (q.has('fillets')) {
    const n = Math.min(4, Math.max(0, Number(q.get('fillets'))));
    const all = [
      { axis: 2, c: [W / 2 - R, H - R, -D / 2] as Vec3, r: R, a0: -D, a1: 0, side: [1, 1] as [number, number], dir: 0 },
      { axis: 2, c: [-W / 2 + R, H - R, -D / 2] as Vec3, r: R, a0: -D, a1: 0, side: [-1, 1] as [number, number], dir: 1 },
      { axis: 0, c: [0, H - R, -D + R] as Vec3, r: R, a0: -W / 2, a1: W / 2, side: [1, -1] as [number, number], dir: 5 },
      { axis: 0, c: [0, H - R, -R] as Vec3, r: R, a0: -W / 2, a1: W / 2, side: [1, 1] as [number, number], dir: 4 },
    ];
    m.fillets = all.slice(0, n);
    return m;
  }
  if (q.has('arcs')) {
    const arcs = Math.max(0, Math.round(Number(q.get('arcs'))));
    const deg = Math.min(180, Math.max(1, Number(q.get('deg') ?? 90)));
    const seg = Math.max(1, Math.ceil(deg / TEST_ARC_STEP_DEG - 1e-6));
    const local = q.get('local') === '1';
    const z0 = -D, len = local ? 0.3 : D;
    const prims: RoomPrim[] = [];
    for (let i = 0; i < arcs; i++) {
      // かまぼこ形を左右に並べる（真上を中心に ±deg/2）
      const xc = -W / 2 + R + ((W - 2 * R) * (i + 0.5)) / Math.max(1, arcs);
      const yc = H - R;
      const p = (a: number): Vec3 => [xc + R * Math.sin(a), yc + R * Math.cos(a), z0];
      const half = (deg * Math.PI) / 360;
      for (let k = 0; k < seg; k++) {
        const a0 = -half + (2 * half * k) / seg, a1 = -half + (2 * half * (k + 1)) / seg;
        const o = p(a0), e = p(a1);
        prims.push({ o, u: [e[0] - o[0], e[1] - o[1], 0], v: [0, 0, len], tri: false, face: 10, curve: { c: [xc, yc, 0], axis: 2, s: -1 } });
      }
    }
    m.prims = prims;
    return m;
  }
  if (q.has('shell') && baseShell) {
    const s: Shell = structuredClone(baseShell);
    if (q.has('holes')) s.holes = s.holes.slice(0, Math.max(0, Number(q.get('holes'))));
    if (q.has('cols')) s.columns = s.columns.slice(0, Math.max(0, Number(q.get('cols'))));
    if (q.has('n')) s.n = Number(q.get('n'));
    if (q.get('flat') === '1') s.ceil = s.ceil.map((v, i) => (i === 0 ? v : 0));
    return { ...m, size: { ...base!.size }, shell: s };
  }
  return null;
}
