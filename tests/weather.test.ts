import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayKind, madeWeather, sunriseSolarMinutes, type WeatherWhere } from '../src/weather.ts';

const at = (y: number, mo: number, d: number, min: number): WeatherWhere => ({ y, mo, d, min, latitude: 35.69, longitude: 139.78, utcOffsetMinutes: 540 });
const days = (y: number, n: number): [number, number, number][] => Array.from({ length: n }, (_, i) => {
  const dt = new Date(Date.UTC(y, 0, 1 + i));
  return [dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()];
});

test('同じ日付・時刻なら同じ天気になる', () => {
  assert.deepEqual(madeWeather(at(2026, 10, 4, 600)), madeWeather(at(2026, 10, 4, 600)));
});

test('random・weekday とも、前の日と同じ型にならない', () => {
  for (const mode of ['random', 'weekday'] as const) {
    let prev = '';
    for (const [y, mo, d] of days(2026, 400)) {
      const k = dayKind(y, mo, d, mode);
      assert.notEqual(k, prev, `${mode} ${y}-${mo + 1}-${d}`);
      prev = k;
    }
  }
});

test('先の日を先に計算しても、型は変わらない', () => {
  const later = dayKind(2031, 5, 10);
  assert.equal(dayKind(2031, 5, 10), later);
  const seq = days(2031, 200).map(([y, mo, d]) => dayKind(y, mo, d));
  assert.equal(seq[160], later);
});

test('値は範囲に収まり、夜中に急に変わらない', () => {
  for (const [y, mo, d] of days(2026, 365)) {
    for (let min = 0; min < 1440; min += 30) {
      const w = madeWeather(at(y, mo, d, min));
      assert.ok(w.cloud >= 0 && w.cloud <= 100);
      assert.ok(w.humidity >= 15 && w.humidity <= 100);
      assert.ok(w.tempC > -15 && w.tempC < 42, `${w.tempC}`);
      assert.ok(w.windMS >= 0 && w.windMS < 20);
      assert.ok(w.windFromDeg >= 0 && w.windFromDeg < 360);
      assert.ok(w.rain1h >= 0);
    }
    const before = madeWeather(at(y, mo, d, 1439));
    const next = new Date(Date.UTC(y, mo, d + 1));
    const after = madeWeather(at(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate(), 0));
    assert.ok(Math.abs(after.tempC - before.tempC) < 0.5);
    assert.ok(Math.abs(after.cloud - before.cloud) < 3);
  }
});

test('夏は冬より暑く、昼は朝より暖かい', () => {
  const mean = (mo: number): number => {
    let s = 0;
    for (let d = 1; d <= 28; d++) for (let h = 0; h < 24; h++) s += madeWeather(at(2026, mo, d, h * 60)).tempC;
    return s / 28 / 24;
  };
  assert.ok(mean(7) - mean(0) > 15);
  let warmer = 0;
  for (let d = 1; d <= 28; d++) if (madeWeather(at(2026, 3, d, 14 * 60)).tempC > madeWeather(at(2026, 3, d, 5 * 60)).tempC) warmer++;
  assert.equal(warmer, 28);
});

test('日の出：春分ごろは 6 時、夏至の東京は 4 時半ごろ（太陽の時刻）', () => {
  assert.ok(Math.abs(sunriseSolarMinutes(35.69, 80) - 360) < 10);
  assert.ok(Math.abs(sunriseSolarMinutes(35.69, 172) - 4.75 * 60) < 15);
});

test('雪は寒い時期だけ、夕立は暖かい時期だけ', () => {
  for (const [y, mo, d] of days(2026, 365)) {
    const k = dayKind(y, mo, d);
    if (k === 'snow') assert.ok([0, 1, 11].includes(mo));
    if (k === 'shower') assert.ok(mo >= 4 && mo <= 8);
  }
});
