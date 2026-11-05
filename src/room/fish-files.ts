// 水盤の魚のモデルの一覧。src/private/textures/ と同じく、src/private/models/ に置いた glb を読む
// （公開しないフォルダ。ないときは魚を出さない）。import.meta.glob は Vite だけで使えるので、読み込みの仕組み（fish.ts）とは分けている
import { FISH_MODELS } from './fish.ts';

const files = import.meta.glob<string>('../private/models/*.glb', { query: '?url', import: 'default', eager: true });

FISH_MODELS.push(...Object.entries(files)
  .map(([path, url]) => ({ id: path.split('/').pop()!, url }))
  .sort((a, b) => a.id.localeCompare(b.id)));

export { FISH_MODELS };
