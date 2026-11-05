// 水盤に置く植物（鉢植えなどの 3D モデル）。置く場所・高さ・向き・底からの高さを、植物ごとに決める（最大 MAX_PLANTS）。
// 描き方は水盤の魚と同じ（src/room/fish.ts の説明）：照り返しの計算には入れず、画面に出す段階の前に、水の中は屈折して見える位置に描く
import type { ModelPart } from './gltf.ts';
import { type LoadedModel, type ModelFile, modelCache } from './model-load.ts';

/** 置ける植物の数 */
export const MAX_PLANTS = 4;

/** 植物 1 つの設定 */
export interface PlantSettings {
  /** 置く */
  on: boolean;
  /** 使うモデル（src/private/plants/ のフォルダ名。空ならいちばん初めのもの） */
  model: string;
  /** 置く場所（部屋の座標、m。x は右が正、z は奥が負。手前の壁が 0） */
  x: number;
  z: number;
  /** 高さ（m。モデルの高さをこの高さに縮める・伸ばす） */
  heightM: number;
  /** 向き（度。上から見て反時計回り） */
  rotDeg: number;
  /** 置く面からの高さ（m）。0 で、水盤の中なら底、外なら床に置く。台に載せるときに上げる */
  liftM: number;
}

/** 部屋の大きさに合わせた既定（どれも置かない。並べたときに重ならないよう、横に少しずつずらす） */
export function defaultPlants(widthM: number, depthM: number): PlantSettings[] {
  return Array.from({ length: MAX_PLANTS }, (_, i) => ({
    on: false, model: '', x: Math.round((i - (MAX_PLANTS - 1) / 2) * Math.min(1.2, widthM / (MAX_PLANTS + 1)) * 100) / 100,
    z: Math.round(-depthM / 2 * 100) / 100, heightM: 1, rotDeg: i * 70, liftM: 0,
  }));
}

/** モデルの大きさ（読み込んだ形の箱）。足元の真ん中を原点にして置くのに使う */
export function partsBox(parts: ModelPart[]): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    for (let i = 0; i < p.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k]!, p.positions[i + k]!); max[k] = Math.max(max[k]!, p.positions[i + k]!); }
    }
  }
  return { min, max };
}

/**
 * 植物を置く行列（4×4、列ごと）。モデルの足元の真ん中（箱の底の中心）を、(x, 置く面の高さ + liftM, z) に置き、
 * 高さを heightM にそろえ、縦の軸のまわりに rotDeg 回す。置く面の高さは、水盤の中なら −水盤の深さ、外なら 0（床）
 */
export function plantMatrix(p: PlantSettings, box: ReturnType<typeof partsBox>, baseY: number): number[] {
  const h = Math.max(1e-6, box.max[1] - box.min[1]);
  const k = Math.max(0.01, p.heightM) / h;
  const a = (p.rotDeg * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  const cx = (box.min[0] + box.max[0]) / 2, cz = (box.min[2] + box.max[2]) / 2;
  // 足元の真ん中を原点に動かす → 大きさ → 回す → 置く場所へ
  const ox = -cx * k, oy = -box.min[1] * k, oz = -cz * k;
  return [
    c * k, 0, -s * k, 0,
    0, k, 0, 0,
    s * k, 0, c * k, 0,
    c * ox + s * oz + p.x, oy + baseY + p.liftM, -s * ox + c * oz + p.z, 1,
  ];
}

// ---- モデルの一覧と読み込み ----

/** 読み込めるモデル（plant-files.ts が src/private/plants/ のフォルダごとに入れる。テストなど、一覧を入れないときは空） */
export const PLANT_MODELS: ModelFile[] = [];

const load = modelCache();
const boxes = new Map<string, ReturnType<typeof partsBox>>();

/** 読み込んだモデルと、その大きさ。まだなら読み込みを始めて null。id が空か見つからなければ、いちばん初めのモデル */
export function plantModel(id: string, onReady?: () => void): { model: LoadedModel; box: ReturnType<typeof partsBox> } | null {
  const m = load(PLANT_MODELS.find((x) => x.id === id) ?? PLANT_MODELS[0], undefined, onReady);
  if (!m) return null;
  let box = boxes.get(m.id);
  if (!box) boxes.set(m.id, (box = partsBox(m.parts.map((p) => p.mesh))));
  return { model: m, box };
}
