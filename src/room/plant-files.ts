// 水盤に置く植物のモデルの一覧。src/private/plants/<名前>/ に置いた .gltf（＋ .bin・画像）か .glb を読む
// （公開しないフォルダ。ないときは植物を出さない）。import.meta.glob は Vite だけで使えるので、読み込みの仕組み（plants.ts）とは分けている
import { PLANT_MODELS } from './plants.ts';

const files = import.meta.glob<string>('../private/plants/*/**/*', { query: '?url', import: 'default', eager: true });

// フォルダごとに、モデルのファイル（.gltf / .glb）と、フォルダの中のファイルの URL（.gltf から相対パスで引く）をまとめる
const folders = new Map<string, Record<string, string>>();
for (const [path, url] of Object.entries(files)) {
  const rest = path.slice('../private/plants/'.length);
  const name = rest.split('/')[0]!;
  const rel = rest.slice(name.length + 1);
  let f = folders.get(name);
  if (!f) folders.set(name, (f = {}));
  f[rel] = url;
}
for (const [name, fs] of [...folders].sort((a, b) => a[0].localeCompare(b[0]))) {
  const main = Object.keys(fs).find((k) => /\.(gltf|glb)$/i.test(k));
  if (main) PLANT_MODELS.push({ id: name, url: fs[main]!, files: fs });
}

export { PLANT_MODELS };
