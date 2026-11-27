import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { localSiderealDeg } from '../src/moon.ts';
import { type MoonSettings, STAR_DEFAULTS, moonDirection, starAxes, starWeight } from '../src/room/model.ts';
import { SKY_H, SKY_MAP_H, SKY_W, buildSkyData, cubeCell, milkyWay, starBrightness } from '../src/room/sky.ts';

// 向きを出すのに使うのは方位と高度だけ
const dir = (azimuthDeg: number, altitudeDeg: number, facing: number) => moonDirection({ azimuthDeg, altitudeDeg } as MoonSettings, facing);

test('地方恒星時：Meeus 例題 12.a（1987 年 4 月 10 日 0 時 UT、グリニッジ 13h10m46.37s = 197.6932°）', () => {
  const lst = localSiderealDeg(new Date(Date.UTC(1987, 3, 10)), 0);
  assert.ok(Math.abs(lst - 197.693195) < 0.01, `lst = ${lst}`);
  // 経度の分だけずれる
  assert.ok(Math.abs(localSiderealDeg(new Date(Date.UTC(1987, 3, 10)), 139.7) - ((197.693195 + 139.7) % 360)) < 0.01);
});

test('星空の軸：直交していて、天の北極は北の空の高度 = 緯度、地方恒星時 0 時に赤経 0° の赤道の星は南の空の高度 90° − 緯度', () => {
  const lat = 35, facing = 60;
  const [x, y, z] = starAxes(0, lat, facing);
  for (const v of [x, y, z]) assert.ok(Math.abs(v.length() - 1) < 1e-9);
  assert.ok(Math.abs(x.dot(y)) < 1e-9 && Math.abs(y.dot(z)) < 1e-9 && Math.abs(z.dot(x)) < 1e-9);
  // 右手系（x × y = z）
  assert.ok(x.clone().cross(y).distanceTo(z) < 1e-9);
  const pole = dir(0, lat, facing);
  assert.ok(z.distanceTo(pole) < 1e-9);
  const south = dir(180, 90 - lat, facing);
  assert.ok(x.distanceTo(south) < 1e-9);
  // 赤経 90° の星は 6 時間後に南中する（今は東の地平線）
  const east = dir(90, 0, facing);
  assert.ok(y.distanceTo(east) < 1e-9);
});

test('星の見え方：オフは 0、太陽が見え始める高度より上は 0、いちばんよく見える高度より下は 1', () => {
  assert.equal(starWeight(STAR_DEFAULTS, -30), 0);
  const on = { ...STAR_DEFAULTS, on: true };
  assert.equal(starWeight(on, 0), 0);
  assert.equal(starWeight(on, -14), 1);
  assert.equal(starWeight(on, -30), 1);
  assert.ok(Math.abs(starWeight(on, -9) - 0.5) < 1e-12);
});

test('星空の画像：星の表・星座の線・天の川が入る', () => {
  const t = performance.now();
  const d = buildSkyData();
  const ms = performance.now() - t;
  assert.equal(d.length, SKY_W * SKY_H * 4);
  const h = (i: number) => THREE.DataUtils.fromHalfFloat(d[i]!);
  let stars = 0;
  for (let i = SKY_W * SKY_MAP_H; i < SKY_W * SKY_H; i++) if (d[i * 4 + 2]) stars++;
  assert.ok(stars > 3800, `星 ${stars}`); // 4086 個のうち、同じ区切りに重なった暗い星だけ抜ける
  // オリオン座の三つ星のまん中（アルニラム、赤経 84.05°・赤緯 −1.2°）は線の上
  const at = (ra: number, dec: number) => Math.floor(((dec + 90) / 180) * SKY_MAP_H) * SKY_W + Math.floor((ra / 360) * SKY_W);
  assert.ok(h(at(84.05, -1.2) * 4 + 1) < 0.3, '三つ星の線');
  // 天の川：いて座（銀河の中心、赤経 266°・赤緯 −29°）は明るく、銀河の北極（赤経 192.9°・赤緯 27.1°）は暗い
  assert.ok(h(at(266, -29) * 4) > 0.3);
  assert.ok(h(at(192.9, 27.1) * 4) < 0.01);
  assert.ok(ms < 1500, `${ms.toFixed(0)}ms`);
  console.log(`  星空の画像 ${ms.toFixed(0)}ms・星 ${stars} 個`);
});

test('明るさ：シリウスがいちばん明るく、5 等星は約 1/60', () => {
  assert.ok(starBrightness(-1.46) > starBrightness(0));
  const r = starBrightness(5) / starBrightness(-1);
  assert.ok(r > 0.01 && r < 0.03);
  assert.deepEqual(cubeCell([1, 0, 0]), { face: 0, u: 0, v: 0 });
  assert.equal(cubeCell([0, 0, -1]).face, 5);
  assert.ok(milkyWay([0, 0, 1]) < 0.2); // 天の北極は天の川から離れている
});
