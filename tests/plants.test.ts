import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type GltfJson, gltfParts } from '../src/room/gltf.ts';
import { MAX_PLANTS, defaultPlants, partsBox, plantMatrix } from '../src/room/plants.ts';

// 4×4（列ごと）で点を動かす
const apply = (m: number[], p: [number, number, number]): number[] =>
  [0, 1, 2].map((r) => m[r]! * p[0] + m[4 + r]! * p[1] + m[8 + r]! * p[2] + m[12 + r]!);

test('glTF：節の位置・大きさを当てはめ、材質ごとにまとめる', () => {
  // 三角形 1 枚の形を、2 つの節（材質 0 の形をそのまま／材質 0 の形を 2 倍して上へ 1）と、材質 1 の節で使う
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const buf = new Uint8Array(72);
  buf.set(new Uint8Array(pos.buffer), 0);
  buf.set(new Uint8Array(nrm.buffer), 36);
  const json: GltfJson = {
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 36 }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] },
      { primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 1 }] },
    ],
    nodes: [{ mesh: 0 }, { mesh: 0, translation: [0, 1, 0], scale: [2, 2, 2] }, { children: [3], translation: [5, 0, 0] }, { mesh: 1 }],
    scenes: [{ nodes: [0, 1, 2] }],
  };
  const parts = gltfParts(json, [buf.buffer], []);
  assert.equal(parts.length, 2);
  const a = parts[0]!;
  assert.equal(a.positions.length, 18);
  assert.deepEqual([...a.indices], [0, 1, 2, 3, 4, 5]);
  // 2 つ目の節：(1,0,0) → 2 倍して上へ 1 = (2,1,0)
  assert.deepEqual([...a.positions.slice(12, 15)], [2, 1, 0]);
  // 向きは長さ 1 のまま
  assert.ok(Math.abs(Math.hypot(a.normals[9]!, a.normals[10]!, a.normals[11]!) - 1) < 1e-6);
  // 子の節は親の位置を受け継ぐ（x に 5）
  assert.deepEqual([...parts[1]!.positions.slice(0, 3)], [5, 0, 0]);
});

test('植物を置く：足元の真ん中が置く場所、高さがそろう、縦の軸のまわりに回る', () => {
  const box = { min: [-0.2, 0.1, -0.3] as [number, number, number], max: [0.4, 2.1, 0.1] as [number, number, number] };
  const p = { on: true, model: '', x: 1, z: -2, heightM: 1, rotDeg: 90, liftM: 0.2 };
  const m = plantMatrix(p, box, -0.5);
  // 足元の真ん中（箱の底の中心）→ (x, 置く面 + 上げる高さ, z)
  const foot = apply(m, [0.1, 0.1, -0.1]);
  assert.ok(Math.abs(foot[0]! - 1) < 1e-9 && Math.abs(foot[1]! - (-0.3)) < 1e-9 && Math.abs(foot[2]! - -2) < 1e-9);
  // 上の端は 高さ 1 だけ上
  const top = apply(m, [0.1, 2.1, -0.1]);
  assert.ok(Math.abs(top[1]! - foot[1]! - 1) < 1e-9);
  // 90° 回すと、+x へ 1 動いた点は -z へ（上から見て反時計回り）
  const side = apply(m, [0.1 + 2, 0.1, -0.1]); // 大きさは 1/2 になる
  assert.ok(Math.abs(side[0]! - 1) < 1e-9 && Math.abs(side[2]! - (-2 - 1)) < 1e-9);
  assert.deepEqual(partsBox([{ positions: new Float32Array([0, 0, 0, 1, 2, -3]), normals: new Float32Array(6), uvs: new Float32Array(4), indices: new Uint32Array(0), image: null }]),
    { min: [0, 0, -3], max: [1, 2, 0] });
});

test('既定の植物は置かない・部屋の中に並ぶ', () => {
  const ps = defaultPlants(10, 6);
  assert.equal(ps.length, MAX_PLANTS);
  for (const p of ps) {
    assert.equal(p.on, false);
    assert.ok(Math.abs(p.x) < 5 && p.z < 0 && p.z > -6);
  }
});
