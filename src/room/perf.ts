import type { GpuStats } from '../gpu-timer.ts';

export const ROOM_PASSES: Record<string, string> = {
  screen: 'スクリーン映像（GPUはmip生成を除く）',
  ocean: '海の波生成（FFT）',
  ...Object.fromEntries([0, 1, 2, 4, 5, 6].map((f) => [`caustic-${f}`, `水面の集光・面${f}`])),
  trace: '空の光・照り返し',
  objects: '魚・植物',
  shadow: '魚・植物の影',
  curtain: 'I 光のカーテン（空中の筋）',
  clouds: '窓越しの雲',
  display: '最終描画（H・shell・海面反射等）',
};
export interface RoomPerfReport {
  supported: boolean;
  approximate: boolean;
  rows: { label: string; active: boolean; stats: GpuStats | null }[];
  /** シェーダーの版（WebGPU のみ）：切り替えを数にした版を使っているか・作り直した回数・最後に作り直した理由（変わった切り替え） */
  shader?: { specialized: boolean; builds: number; lastChange: string };
}

/** 空の画像は一度だけ消去。ON→OFF 時も一度消し、前の光を残さない。 */
export class EmptyTargetCache {
  private empty = new Set<number>();
  needsRender(face: number, hasLight: boolean): boolean {
    if (hasLight) { this.empty.delete(face); return true; }
    if (this.empty.has(face)) return false;
    this.empty.add(face);
    return true;
  }
}

/**
 * 設定で決まる切り替え（オン・オフ、描き方の番号、窓・ガラスの面のビット）。めったに変わらない。
 * 今の値を数としてシェーダーに書き込んだ版（specializeFlags）を作ると、GPU のコンパイラーが通らない分岐のコードを消せる。
 * 大きなシェーダーは、通らないコードがあるだけでも重くなる（M4 の最終描画で、使っていないガラスの分岐を消すと約 2 割軽くなった）。
 * 整数の値だけ。光の強さや時刻など毎フレーム変わる値は入れない（変わるたびに作り直しになる）
 */
export const SPEC_FLAGS = [
  'uAmbPanelOn', 'uCausOn', 'uCloudMode', 'uCloudOn', 'uCloudShadow', 'uCurtFuse', 'uCurtOn', 'uDebugView', 'uFishOn', 'uFrameOn',
  'uGlassMask', 'uObjOn', 'uOceanOn', 'uOpenMask', 'uOrgOn', 'uPoolOn', 'uPoolSea', 'uPrismOn', 'uPrismPattern', 'uScreenArea', 'uScreenOn',
  'uSeaHorizon', 'uSeaOn', 'uSeaSplit', 'uShimPalN', 'uShimSurface', 'uSpotLampOn', 'uSunDiskOn', 'uTexOn', 'uWaveOn', 'uWin2On',
  'uCloudPerf.x', 'uCloudPerf.y', 'uCloudPerf.z', 'uCross.x', 'uCurtSrc.x', 'uCurtSrc.y', 'uCurtTop.w', 'uMoonDisk.x', 'uMoonDisk.z', 'uStarC.x',
] as const;

/** 今の切り替えの値（名前 → 値）。整数でない値・見つからない値は入れない（その所はシェーダーで値を読むまま） */
export function specFlagValues(uniforms: Record<string, { value: unknown } | undefined>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of SPEC_FLAGS) {
    const [key, c] = name.split('.') as [string, 'x' | 'y' | 'z' | 'w' | undefined];
    const v = uniforms[key]?.value;
    const n = c ? (v as Record<string, unknown> | undefined)?.[c] : v;
    if (typeof n === 'number' && Number.isInteger(n) && Math.abs(n) < 1 << 24) out[name] = n;
  }
  return out;
}

/** WGSL の中の切り替えの値を読む所（u.uPoolOn・u.uCloudPerf.x など）を、その値の数に置き換える。読む値は同じなので、描く絵は変わらない */
export function specializeFlags(code: string, values: Record<string, number>): string {
  let out = code;
  for (const [name, v] of Object.entries(values)) {
    const re = new RegExp(`\\bu\\.${name.replace('.', '\\.')}(?![\\w.])`, 'g');
    out = out.replace(re, v < 0 ? `(${v}.0)` : `${v}.0`);
  }
  return out;
}
