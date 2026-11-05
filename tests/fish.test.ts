import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FISH_DEFAULTS, type FishArea, FishMotion, fishMatrix, normalizeFish, parseGlb, pathAt, swimDepthRange } from '../src/room/fish.ts';

const AREA: FishArea = { x0: -3, x1: 3, z0: -5, z1: -1, depth: 1 };
const ST = { ...FISH_DEFAULTS, on: true, lengthM: 0.5, jumpEveryS: 60 };

// 1/60 秒ずつ進める
function run(m: FishMotion, from: number, to: number, f: (t: number, p: ReturnType<FishMotion['step']>) => void, st = ST, area = AREA): void {
  for (let t = from; t <= to; t += 1 / 60) f(t, m.step(t, area, st));
}

test('泳ぐ道すじは水盤の四角の中（端から少し離れる）', () => {
  for (let s = 0; s < 2 * Math.PI; s += 0.01) {
    const p = pathAt(s, AREA, 0.5);
    assert.ok(p.x > AREA.x0 + 0.2 && p.x < AREA.x1 - 0.2 && p.z > AREA.z0 + 0.2 && p.z < AREA.z1 - 0.2, `s=${s}`);
  }
});

test('泳ぐ深さは、水面と底から体が出ない範囲', () => {
  const [top, bottom] = swimDepthRange(AREA, 0.5);
  assert.ok(top < 0 && bottom < top && bottom > -AREA.depth);
  // 浅すぎる水盤では真ん中
  assert.deepEqual(swimDepthRange({ ...AREA, depth: 0.2 }, 0.5), [-0.1, -0.1]);
});

test('泳ぐ速さは、決めた速さ（はねていない間）', () => {
  const m = new FishMotion();
  let prev: [number, number] | null = null;
  const speeds: number[] = [];
  run(m, 0, 20, (_, p) => {
    if (prev) speeds.push(Math.hypot(p.pos[0] - prev[0], p.pos[2] - prev[1]) * 60);
    prev = [p.pos[0], p.pos[2]];
  });
  const avg = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  assert.ok(Math.abs(avg - ST.speedMS) < 0.02, `平均 ${avg}`);
});

test('決めた間隔ではね、水面より上に出て、また水の中に戻る。水面を出る所と入る所に水しぶき', () => {
  const m = new FishMotion();
  const airTimes: number[] = [];
  let maxY = -Infinity;
  run(m, 0, 130, (t, p) => {
    if (p.pos[1] > 0) airTimes.push(t);
    maxY = Math.max(maxY, p.pos[1]);
    // 横はずっと水盤の中
    assert.ok(p.pos[0] > AREA.x0 && p.pos[0] < AREA.x1 && p.pos[2] > AREA.z0 && p.pos[2] < AREA.z1);
  });
  // 初めは 30 秒後、次は 60 秒後
  assert.ok(airTimes.length > 0);
  assert.ok(airTimes[0]! > 30 && airTimes[0]! < 33, `初めてはねた時刻 ${airTimes[0]}`);
  assert.ok(airTimes.some((t) => t > 90 && t < 93), '2 回目');
  assert.ok(Math.abs(maxY - ST.jumpHeightM) < 0.08, `高さ ${maxY}`);
  assert.ok(m.splashes.length >= 2);
  // 最後は水の中を泳いでいる
  const last = m.step(130 + 1 / 60, AREA, ST);
  assert.ok(last.pos[1] < 0 && !last.inAir);
});

test('今はねる', () => {
  const m = new FishMotion();
  let air = false;
  run(m, 0, 2, () => {});
  m.jumpNow();
  run(m, 2, 6, (_, p) => { air ||= p.inAir; });
  assert.ok(air);
});

test('頭の向きは長さ 1、置く行列は向きをそろえた直交（長さの倍率つき）', () => {
  const m = new FishMotion();
  run(m, 0, 40, (_, p) => {
    assert.ok(Math.abs(Math.hypot(...p.fwd) - 1) < 1e-6);
    const e = fishMatrix(p, 0.5);
    const col = (i: number): number[] => [e[i * 4]!, e[i * 4 + 1]!, e[i * 4 + 2]!];
    const dot = (a: number[], b: number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(Math.sqrt(dot(col(i), col(i))) - 0.5) < 1e-6);
    assert.ok(Math.abs(dot(col(0), col(1))) < 1e-6 && Math.abs(dot(col(1), col(2))) < 1e-6 && Math.abs(dot(col(0), col(2))) < 1e-6);
    // 形の z（頭）が頭の向き、形の y（背）は上を向く
    assert.ok(dot(col(2), p.fwd) > 0.49);
    assert.ok(col(1)[1]! > 0);
  });
});

// 長さの向き x、尾（高い方）が +x の端にある、簡単な形
function sampleMesh(): { positions: Float32Array; normals: Float32Array } {
  const positions = new Float32Array([
    -1, 0, 0, // 頭
    1, 0.4, 0, 1, -0.4, 0, // 尾びれ（高い）
    0, 0.1, 0.05,
  ]);
  return { positions, normals: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1, 0]) };
}

test('形をそろえる：長さ 1、頭を +z、尾を -z、真ん中を原点', () => {
  const { positions, normals } = sampleMesh();
  const m = normalizeFish({ positions, normals, uvs: new Float32Array(8), indices: new Uint32Array([0, 1, 2]), image: null });
  const zs = [0, 1, 2, 3].map((i) => m.positions[i * 3 + 2]!);
  assert.ok(Math.abs(Math.max(...zs) - Math.min(...zs) - 1) < 1e-6);
  assert.ok(Math.abs(zs[0]! - 0.5) < 1e-6, '頭が +z の端');
  assert.ok(zs[1]! < 0 && zs[2]! < 0, '尾が -z');
  // y はそのまま（縮めるだけ）
  assert.ok(m.positions[4]! > 0);
});

test('glb を読む（頂点・面・uv・色の画像）', () => {
  // 三角形 1 枚の glb を組み立てる
  const pos = new Float32Array([0, 0, 0, 0, 0.2, -1, 0, -0.2, -1]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const idx = new Uint16Array([0, 1, 2, 0]);
  const img = new Uint8Array([1, 2, 3, 4]);
  const bin = new Uint8Array(36 + 24 + 8 + 4);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(uv.buffer), 36);
  bin.set(new Uint8Array(idx.buffer), 60);
  bin.set(img, 68);
  const json = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 }, { buffer: 0, byteOffset: 60, byteLength: 6 }, { buffer: 0, byteOffset: 68, byteLength: 4 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    images: [{ bufferView: 3, mimeType: 'image/png' }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
  };
  let js = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (js.length % 4)) % 4;
  js = new Uint8Array([...js, ...new Array(pad).fill(0x20)]);
  const total = 12 + 8 + js.length + 8 + bin.length;
  const buf = new ArrayBuffer(total);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, js.length, true); dv.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(buf, 20, js.length).set(js);
  dv.setUint32(20 + js.length, bin.length, true); dv.setUint32(24 + js.length, 0x004e4942, true);
  new Uint8Array(buf, 28 + js.length, bin.length).set(bin);

  const m = parseGlb(buf);
  assert.equal(m.positions.length, 9);
  assert.deepEqual([...m.indices], [0, 1, 2]);
  assert.deepEqual([...m.uvs], [...uv]);
  assert.ok(m.image instanceof Blob && m.image.size === 4);
});
