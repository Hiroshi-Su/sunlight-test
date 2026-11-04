import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roomMeshFromStep, type Vec3 } from '../src/room/step.ts';

/** 平らな面の一覧から、最小限の STEP（mm）を作る。face.normal は立体の外向き、loops[0] が外側の輪、残りが穴 */
function makeStep(faces: { loops: Vec3[][]; normal: Vec3 }[]): string {
  const lines: string[] = [];
  let n = 100;
  const add = (s: string): number => { lines.push(`#${++n}=${s};`); return n; };
  const faceIds: number[] = [];
  for (const f of faces) {
    const bounds: number[] = [];
    f.loops.forEach((loop, li) => {
      const verts = loop.map((p) => add(`VERTEX_POINT('',#${add(`CARTESIAN_POINT('',(${p.join(',')}))`)})`));
      const edges = verts.map((v, i) => add(`ORIENTED_EDGE('',*,*,#${add(`EDGE_CURVE('',#${v},#${verts[(i + 1) % verts.length]},#1,.T.)`)},.T.)`));
      const el = add(`EDGE_LOOP('',(${edges.map((e) => `#${e}`).join(',')}))`);
      bounds.push(add(`${li === 0 ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',#${el},.T.)`));
    });
    const ref: Vec3 = Math.abs(f.normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const axis = add(`AXIS2_PLACEMENT_3D('',#${add(`CARTESIAN_POINT('',(${f.loops[0]![0]!.join(',')}))`)},#${add(`DIRECTION('',(${f.normal.join(',')}))`)},#${add(`DIRECTION('',(${ref.join(',')}))`)})`);
    faceIds.push(add(`ADVANCED_FACE('',(${bounds.map((b) => `#${b}`).join(',')}),#${add(`PLANE('',#${axis})`)},.T.)`));
  }
  add('(\nLENGTH_UNIT()\nNAMED_UNIT(*)\nSI_UNIT(.MILLI.,.METRE.)\n)');
  return `ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n${lines.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`;
}

/** 直方体の 6 面（外向き）。hole は床と天井に開ける四角い穴（柱を通すため） */
function boxFaces(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, hole?: [number, number, number, number]) {
  const h = (y: number): Vec3[][] => (hole ? [[[hole[0], y, hole[2]], [hole[1], y, hole[2]], [hole[1], y, hole[3]], [hole[0], y, hole[3]]]] : []);
  return [
    { normal: [1, 0, 0] as Vec3, loops: [[[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]]] as Vec3[][] },
    { normal: [-1, 0, 0] as Vec3, loops: [[[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]]] as Vec3[][] },
    { normal: [0, 1, 0] as Vec3, loops: [[[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]] as Vec3[], ...h(y1)] },
    { normal: [0, -1, 0] as Vec3, loops: [[[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] as Vec3[], ...h(y0)] },
    { normal: [0, 0, 1] as Vec3, loops: [[[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]] as Vec3[][] },
    { normal: [0, 0, -1] as Vec3, loops: [[[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]]] as Vec3[][] },
  ];
}

test('STEP の部屋の形：部屋の空間そのものの立体（mm）は、m に直して内側を向く 6 面になり、床 0・手前 0・左右の中央 0 にそろう', () => {
  const mesh = roomMeshFromStep(makeStep(boxFaces(1000, 5000, 200, 2700, -3500, -500)));
  assert.deepEqual(mesh.size, { widthM: 4, heightM: 2.5, depthM: 3 });
  assert.deepEqual(mesh.prims.map((p) => p.face).sort(), [0, 1, 2, 3, 4, 5]);
  const floor = mesh.prims.find((p) => p.face === 3)!;
  assert.ok(Math.abs(floor.o[1]) < 1e-9);
  const xs = mesh.prims.flatMap((p) => [p.o[0], p.o[0] + p.u[0] + p.v[0]]);
  assert.ok(Math.abs(Math.min(...xs) + 2) < 1e-9 && Math.abs(Math.max(...xs) - 2) < 1e-9);
  const zs = mesh.prims.flatMap((p) => [p.o[2], p.o[2] + p.u[2] + p.v[2]]);
  assert.ok(Math.abs(Math.max(...zs)) < 1e-9 && Math.abs(Math.min(...zs) + 3) < 1e-9);
});

test('STEP の部屋の形：柱の穴のある床は長方形に分かれ（面積が合う）、柱の側面は部屋の中の物（8 + 向き）になる', () => {
  // 部屋の空間 4 × 2.5 × 3 m の真ん中に 0.4m 角の柱。柱の側面の外向きは柱の中を向く
  const room = boxFaces(0, 4000, 0, 2500, -3000, 0, [1800, 2200, -1700, -1300]);
  const pillar = boxFaces(1800, 2200, 0, 2500, -1700, -1300).slice(0, 2).concat(boxFaces(1800, 2200, 0, 2500, -1700, -1300).slice(4))
    .map((f) => ({ ...f, normal: f.normal.map((c) => -c) as Vec3 }));
  const mesh = roomMeshFromStep(makeStep([...room, ...pillar]));
  const area = (face: number): number => mesh.prims.filter((p) => p.face === face)
    .reduce((s, p) => s + Math.hypot(p.u[1] * p.v[2] - p.u[2] * p.v[1], p.u[2] * p.v[0] - p.u[0] * p.v[2], p.u[0] * p.v[1] - p.u[1] * p.v[0]), 0);
  assert.ok(Math.abs(area(3) - (12 - 0.16)) < 1e-6, `床の面積 ${area(3)}`);
  assert.ok(Math.abs(area(2) - (12 - 0.16)) < 1e-6, `天井の面積 ${area(2)}`);
  // 柱の側面：+x を向く面は「左の壁と同じ向き」（1）の物 = 9、−x を向く面は 8、+z は 13、−z は 12
  assert.deepEqual(mesh.prims.filter((p) => p.face >= 8).map((p) => p.face).sort(), [12, 13, 8, 9].sort());
  // 柱の +x 側の面は、部屋の内側（+x）を向いている（外枠の面ではない）
  assert.equal(mesh.prims.filter((p) => p.face < 8).length >= 6, true);
});

test('STEP の部屋の形：外枠の平面の上にある細い面（10cm 未満）は、その面として扱う（白い縁が浮かないように）', () => {
  // 奥の壁の 1 か所に、外枠の平面から 15mm 手前の幅 5cm の帯（スクリーンの枠のような縁）
  const room = boxFaces(0, 4000, 0, 2500, -3000, 0);
  const strip = { normal: [0, 0, 1] as Vec3, loops: [[[1000, 0, -2985], [1050, 0, -2985], [1050, 2500, -2985], [1000, 2500, -2985]]] as Vec3[][] };
  // 部屋の空間の立体なので、帯の外向き（+z）を逆にして渡す（内側を向く向きが +z になるように）
  const mesh = roomMeshFromStep(makeStep([...room, { ...strip, normal: [0, 0, -1] }]));
  const s = mesh.prims.find((p) => Math.abs(p.o[2] + 2.985) < 1e-9)!;
  assert.equal(s.face, 5);
});

test('STEP の部屋の形：外枠から離れた細い面（くぼみの入口の縁）は、接している外枠の面の番号を受け継ぐ。太い物（柱）はそのまま', () => {
  // 奥の壁から 0.3m 手前、左の壁に接する幅 2cm の縁（+z を向く）と、部屋の真ん中の 0.4m 角の柱の手前の面
  const room = boxFaces(0, 4000, 0, 2500, -3000, 0);
  const jamb = { normal: [0, 0, -1] as Vec3, loops: [[[0, 0, -2700], [20, 0, -2700], [20, 2500, -2700], [0, 2500, -2700]]] as Vec3[][] };
  const pillar = { normal: [0, 0, -1] as Vec3, loops: [[[1800, 0, -1300], [2200, 0, -1300], [2200, 2500, -1300], [1800, 2500, -1300]]] as Vec3[][] };
  const mesh = roomMeshFromStep(makeStep([...room, jamb, pillar]));
  // 縁は左の壁（1）・床（3）・天井（2）に接し、面積がいちばん大きい左の壁（2.5 × 3）か天井・床（4 × 3）のうち、天井か床になる
  const j = mesh.prims.find((p) => Math.abs(p.o[2] + 2.7) < 1e-9 && Math.abs(p.u[0] + p.v[0]) < 0.05)!;
  assert.ok(j.face === 2 || j.face === 3, `縁の面 ${j.face}`);
  const pl = mesh.prims.find((p) => Math.abs(p.o[2] + 1.3) < 1e-9)!;
  assert.equal(pl.face, 13);
});

test('STEP の部屋の形：数 mm ずれた頂点はそろえ、1mm の面取りのような細い斜めの面は捨てる（三角形に分けない）', () => {
  // 部屋の空間 4 × 2.5 × 3 m。奥の壁の右上の角だけ 2mm ずれている（わずかに傾いた面）
  const faces = boxFaces(0, 4000, 0, 2500, -3000, 0);
  faces[5] = { normal: [0, 0, -1], loops: [[[0, 0, -3000], [0, 2500, -3000], [4000, 2502, -3002], [4000, 0, -3000]]] };
  // 天井と奥の壁の角に 1mm の面取り（45° の細い面）
  const chamfer = { normal: [0, -0.7071, -0.7071] as Vec3, loops: [[[0, 2499, -3000], [4000, 2499, -3000], [4000, 2500, -2999], [0, 2500, -2999]]] as Vec3[][] };
  const mesh = roomMeshFromStep(makeStep([...faces, { ...chamfer, normal: [0, 0.7071, 0.7071] }]));
  assert.equal(mesh.prims.every((p) => !p.tri), true);
  assert.deepEqual(mesh.prims.map((p) => p.face).sort(), [0, 1, 2, 3, 4, 5]);
  assert.equal(mesh.pitDepthM, 0);
});

test('STEP の部屋の形：床に開いた穴の下のくぼみは面にせず、穴の縁の高さを床にして、くぼみの深さを返す（水盤として扱う）', () => {
  // 中が空洞の箱（壁の厚さ 10mm）。部屋の空間 4 × 2.5 × 3 m の床に、0.8m の深さのくぼみ（縁 100mm）
  const T = 10, W = 4000, H = 2500, D = 3000, P = 800, R = 100;
  const outer = boxFaces(-T, W + T, -P - T, H + T, -D - T, T);
  const inner = boxFaces(0, W, 0, H, -D, 0, [R, W - R, -D + R, -R]).map((f) => ({ ...f, normal: f.normal.map((c) => -c) as Vec3 }));
  // くぼみの 4 つの側面と底（外向きはくぼみの外 = 部屋の内側の逆）
  const pit = boxFaces(R, W - R, -P, 0, -D + R, -R).filter((_, i) => i !== 2).map((f) => ({ ...f, normal: f.normal.map((c) => -c) as Vec3 }));
  const mesh = roomMeshFromStep(makeStep([...outer, ...inner, ...pit]));
  assert.ok(Math.abs(mesh.pitDepthM - 0.8) < 1e-9, `くぼみの深さ ${mesh.pitDepthM}`);
  assert.ok(Math.abs(mesh.size.heightM - 2.5) < 1e-9, `高さ ${mesh.size.heightM}`);
  // くぼみの壁の位置（部屋の座標。左右の中央 0・手前 0）
  assert.deepEqual(mesh.pitRect!.map((v) => Math.round(v * 1000) / 1000), [-1.9, 1.9, -2.9, -0.1]);
  assert.equal(mesh.prims.every((p) => Math.min(p.o[1], p.o[1] + p.u[1], p.o[1] + p.v[1]) >= -1e-9), true);
  // 縁（幅 100mm の床）は水盤にするので、床の高さの面は残らない
  assert.equal(mesh.prims.some((p) => Math.max(p.o[1], p.o[1] + p.u[1], p.o[1] + p.v[1], p.o[1] + p.u[1] + p.v[1]) <= 0.05), false);
});
