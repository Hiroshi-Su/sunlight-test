// 水盤の魚・植物の 3D モデルの読み込み（ブラウザで。glTF の形は gltf.ts）。
// 色の画像は MODEL_TEX_SIZE 四方に引き伸ばし、縮小の段も作って、両方の描き方（WebGL2・WebGPU）に同じ画素を渡す
import { type ModelPart, embeddedImages, gltfParts, splitGlb } from './gltf.ts';
import { type TexturePixels, imagePixels } from './textures.ts';

/** 色の画像の大きさ（画素、正方形） */
export const MODEL_TEX_SIZE = 1024;

/** 読み込んだモデル。材質ごとの形と、その色の画像 */
export interface LoadedModel {
  id: string;
  parts: { mesh: ModelPart; pixels: TexturePixels | null }[];
}

/** 読めるモデルのファイル。.glb ならそれだけ、.gltf なら同じフォルダの .bin・画像の URL も（files：フォルダからの相対パス → URL） */
export interface ModelFile { id: string; url: string; files?: Record<string, string> }

/** モデルを読み込む。shape で形をそろえる（魚の向きなど） */
export async function loadModel(f: ModelFile, shape: (parts: ModelPart[]) => ModelPart[] = (p) => p): Promise<LoadedModel> {
  let parts: ModelPart[];
  if (f.url.toLowerCase().split('?')[0]!.endsWith('.glb') || !f.files) {
    const { json, bin } = splitGlb(await (await fetch(f.url)).arrayBuffer());
    parts = gltfParts(json, [bin], embeddedImages(json, [bin]));
  } else {
    const json = await (await fetch(f.url)).json();
    const at = (uri: string): string => {
      const u = f.files![decodeURIComponent(uri)];
      if (!u) throw new Error(`${f.id} の ${uri} がありません`);
      return u;
    };
    const buffers = await Promise.all((json.buffers ?? []).map(async (b: { uri?: string }) => (await fetch(at(b.uri ?? ''))).arrayBuffer()));
    const inner = embeddedImages(json, buffers);
    // 外のファイルの画像は、色の画像に使うものだけ読む（凹凸・つやの画像は読まない）
    const used = new Set<number>();
    for (const m of json.materials ?? []) {
      const t = m.pbrMetallicRoughness?.baseColorTexture?.index;
      const src = t !== undefined ? json.textures?.[t]?.source : undefined;
      if (src !== undefined) used.add(src);
    }
    const images = await Promise.all((json.images ?? []).map(async (img: { uri?: string }, i: number) => {
      if (inner[i] || !img.uri || !used.has(i)) return inner[i] ?? null;
      const u = f.files![decodeURIComponent(img.uri)];
      return u ? (await fetch(u)).blob() : null;
    }));
    parts = gltfParts(json, buffers as ArrayBuffer[], images);
  }
  parts = shape(parts);
  return {
    id: f.id,
    parts: await Promise.all(parts.map(async (mesh) => ({ mesh, pixels: mesh.image ? await imagePixels(mesh.image, MODEL_TEX_SIZE) : null }))),
  };
}

/** 読み込みの記録（同じモデルを 2 度読まない） */
export function modelCache(): (f: ModelFile | undefined, shape?: (parts: ModelPart[]) => ModelPart[], onReady?: () => void) => LoadedModel | null {
  const cache = new Map<string, LoadedModel | 'loading' | 'error'>();
  return (f, shape, onReady) => {
    if (!f) return null;
    const c = cache.get(f.id);
    if (c && c !== 'loading' && c !== 'error') return c;
    if (!c) {
      cache.set(f.id, 'loading');
      loadModel(f, shape).then((m) => { cache.set(f.id, m); onReady?.(); }, (e) => { console.warn(`モデル ${f.id} を読めません`, e); cache.set(f.id, 'error'); });
    }
    return null;
  };
}
