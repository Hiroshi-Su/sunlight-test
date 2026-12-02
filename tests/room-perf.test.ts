import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EmptyTargetCache, specFlagValues, specializeFlags } from '../src/room/perf.ts';
import { GpuTimestamps } from '../src/gpu/webgpu.ts';

test('集光画像は初回とON→OFFで消し、OFF中だけ省略する（面ごとに独立）', () => {
  const cache = new EmptyTargetCache();
  assert.equal(cache.needsRender(0, false), true);
  assert.equal(cache.needsRender(0, false), false);
  assert.equal(cache.needsRender(1, false), true);
  assert.equal(cache.needsRender(0, true), true);
  assert.equal(cache.needsRender(0, true), true);
  assert.equal(cache.needsRender(0, false), true);
  assert.equal(cache.needsRender(0, false), false);
});

test('GPU計測は省略したパスの古いqueryを集計せず、リセット前の非同期結果も捨てる', async () => {
  Object.assign(globalThis, { GPUBufferUsage: { QUERY_RESOLVE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8 }, GPUMapMode: { READ: 1 } });
  let complete: () => void = () => {};
  const fake = {
    createQuerySet: () => ({ destroy() {} }),
    createBuffer: () => ({
      mapAsync: () => new Promise<void>((resolve) => { complete = resolve; }),
      getMappedRange: () => new BigInt64Array([1000000n, 3000000n, 4000000n, 9000000n]).buffer,
      unmap() {}, destroy() {},
    }),
  } as unknown as GPUDevice;
  const encoder = { resolveQuerySet() {}, copyBufferToBuffer() {} } as unknown as GPUCommandEncoder;
  const timer = new GpuTimestamps(fake, ['trace', 'display']);
  timer.begin(); timer.writes('display'); timer.finish(encoder); timer.collect();
  complete(); await Promise.resolve();
  assert.equal(timer.stats('trace'), null);
  assert.equal(timer.stats('display')?.avg, 5);
  timer.begin(); timer.writes('trace'); timer.finish(encoder); timer.collect();
  timer.reset(); complete(); await Promise.resolve();
  assert.equal(timer.stats('trace'), null);
  assert.equal(timer.stats('display'), null);
  timer.dispose();
  assert.equal(timer.begin(), false);
});

test('切り替えの値をシェーダーに数として書き込む（整数だけ・成分を区別・ほかの名前は変えない）', () => {
  const v = { x: 1, y: 0.5, z: 0, w: 1 };
  const values = specFlagValues({ uPoolOn: { value: 0 }, uCloudPerf: { value: v }, uGlassMask: { value: 0.25 }, uCurtSrc: { value: { x: 1, y: 0, z: 0.3, w: -0.9 } } });
  assert.deepEqual(values, { uPoolOn: 0, 'uCloudPerf.x': 1, 'uCloudPerf.z': 0, 'uCurtSrc.x': 1, 'uCurtSrc.y': 0 });
  const code = 'if (u.uPoolOn > 0.5 && u.uPoolOnX > 0.0) {} let a = u.uCloudPerf.x + u.uCloudPerf.y; let b = u.uCurtSrc.zw; let c = u.uCurtSrc.x; let g = u.uGlassMask;';
  assert.equal(specializeFlags(code, values),
    'if (0.0 > 0.5 && u.uPoolOnX > 0.0) {} let a = 1.0 + u.uCloudPerf.y; let b = u.uCurtSrc.zw; let c = 1.0; let g = u.uGlassMask;');
  assert.equal(specializeFlags('u.uDebugView', { uDebugView: -1 }), '(-1.0)');
});
