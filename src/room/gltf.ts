// 3D モデル（glTF 2.0。.glb と、.gltf ＋ .bin ＋ 画像）の読み込み。水盤の魚・植物に使う。
// シーンの節（node）の位置・回転・大きさを頂点に当てはめ、材質ごとに 1 つの形にまとめる。使うのは形・uv と色の画像（baseColorTexture）だけ

/** 材質ごとにまとめた形 */
export interface ModelPart {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  /** 色の画像。ないときは null */
  image: Blob | null;
}

interface Accessor { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }
interface BufferView { buffer?: number; byteOffset?: number; byteLength: number; byteStride?: number }
interface Node { mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }
export interface GltfJson {
  accessors: Accessor[];
  bufferViews: BufferView[];
  buffers?: { uri?: string; byteLength: number }[];
  meshes: { primitives: { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }[] }[];
  nodes?: Node[];
  scenes?: { nodes: number[] }[];
  scene?: number;
  materials?: { pbrMetallicRoughness?: { baseColorTexture?: { index: number } } }[];
  textures?: { source?: number }[];
  images?: { bufferView?: number; mimeType?: string; uri?: string }[];
}

/** .glb を、中身の JSON と、バイナリ（buffers[0]）に分ける */
export function splitGlb(buf: ArrayBuffer): { json: GltfJson; bin: ArrayBuffer } {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('glb ではありません');
  let json: GltfJson | null = null;
  let bin: ArrayBuffer | null = null;
  for (let o = 12; o < buf.byteLength;) {
    const len = dv.getUint32(o, true);
    const type = dv.getUint32(o + 4, true);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, o + 8, len))) as GltfJson;
    else if (type === 0x004e4942) bin = buf.slice(o + 8, o + 8 + len);
    o += 8 + len;
  }
  if (!json || !bin) throw new Error('glb の中身が足りません');
  return { json, bin };
}

/** 画像のうち、バイナリの中にあるもの（.glb）を Blob にする。外のファイル（uri）のものは null */
export function embeddedImages(json: GltfJson, buffers: ArrayBuffer[]): (Blob | null)[] {
  return (json.images ?? []).map((img) => {
    if (img.bufferView === undefined) return null;
    const v = json.bufferViews[img.bufferView]!;
    return new Blob([new Uint8Array(buffers[v.buffer ?? 0]!, v.byteOffset ?? 0, v.byteLength).slice()], { type: img.mimeType ?? 'image/png' });
  });
}

type Mat = number[]; // 4×4、列ごと

const ident = (): Mat => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a: Mat, b: Mat): Mat {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return o;
}
// 節の行列（matrix、または 位置 × 回転 × 大きさ）
function nodeMatrix(n: Node): Mat {
  if (n.matrix) return n.matrix.slice();
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y! * y! + z! * z!)) * sx!, 2 * (x! * y! + z! * w!) * sx!, 2 * (x! * z! - y! * w!) * sx!, 0,
    2 * (x! * y! - z! * w!) * sy!, (1 - 2 * (x! * x! + z! * z!)) * sy!, 2 * (y! * z! + x! * w!) * sy!, 0,
    2 * (x! * z! + y! * w!) * sz!, 2 * (y! * z! - x! * w!) * sz!, (1 - 2 * (x! * x! + y! * y!)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ];
}

/**
 * glTF の形を、材質ごとの形にまとめる。buffers は json.buffers の順のバイナリ、images は json.images の順の画像（読めないものは null）。
 * 三角形（mode 4）だけを使う
 */
export function gltfParts(json: GltfJson, buffers: ArrayBuffer[], images: (Blob | null)[]): ModelPart[] {
  const read = (index: number): Float32Array | Uint32Array => {
    const a = json.accessors[index]!;
    const view = json.bufferViews[a.bufferView ?? 0]!;
    const dv = new DataView(buffers[view.buffer ?? 0]!);
    const n = ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as Record<string, number>)[a.type] ?? 1;
    const size = a.componentType === 5126 || a.componentType === 5125 ? 4 : a.componentType === 5123 ? 2 : 1;
    const stride = view.byteStride ?? n * size;
    const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const out = a.componentType === 5126 ? new Float32Array(a.count * n) : new Uint32Array(a.count * n);
    for (let i = 0; i < a.count; i++) {
      for (let k = 0; k < n; k++) {
        const at = base + i * stride + k * size;
        out[i * n + k] = a.componentType === 5126 ? dv.getFloat32(at, true)
          : a.componentType === 5125 ? dv.getUint32(at, true)
          : a.componentType === 5123 ? dv.getUint16(at, true) : dv.getUint8(at);
      }
    }
    return out;
  };
  // 材質ごとに頂点を足していく
  const groups = new Map<number, { p: number[]; n: number[]; uv: number[]; idx: number[] }>();
  const addMesh = (meshIndex: number, m: Mat): void => {
    for (const prim of json.meshes[meshIndex]?.primitives ?? []) {
      if ((prim.mode ?? 4) !== 4 || prim.attributes['POSITION'] === undefined) continue;
      const pos = read(prim.attributes['POSITION']) as Float32Array;
      const count = pos.length / 3;
      const nrm = prim.attributes['NORMAL'] !== undefined ? read(prim.attributes['NORMAL']) as Float32Array : new Float32Array(count * 3);
      const uv = prim.attributes['TEXCOORD_0'] !== undefined ? read(prim.attributes['TEXCOORD_0']) as Float32Array : new Float32Array(count * 2);
      const idx = prim.indices !== undefined ? read(prim.indices) : Uint32Array.from({ length: count }, (_, i) => i);
      const key = prim.material ?? -1;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { p: [], n: [], uv: [], idx: [] }));
      const base = g.p.length / 3;
      const sx = Math.hypot(m[0]!, m[1]!, m[2]!), sy = Math.hypot(m[4]!, m[5]!, m[6]!), sz = Math.hypot(m[8]!, m[9]!, m[10]!);
      for (let i = 0; i < count; i++) {
        const x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!;
        g.p.push(m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!);
        // 向き：行列の回転部分を、大きさの 2 乗で割って当てる（＝逆転置）
        const a = nrm[i * 3]! / (sx * sx), b = nrm[i * 3 + 1]! / (sy * sy), c = nrm[i * 3 + 2]! / (sz * sz);
        const nx = m[0]! * a + m[4]! * b + m[8]! * c, ny = m[1]! * a + m[5]! * b + m[9]! * c, nz = m[2]! * a + m[6]! * b + m[10]! * c;
        const l = Math.hypot(nx, ny, nz) || 1;
        g.n.push(nx / l, ny / l, nz / l);
        g.uv.push(uv[i * 2]!, uv[i * 2 + 1]!);
      }
      for (const v of idx) g.idx.push(v + base);
    }
  };
  const walk = (ni: number, parent: Mat): void => {
    const n = json.nodes?.[ni];
    if (!n) return;
    const m = mul(parent, nodeMatrix(n));
    if (n.mesh !== undefined) addMesh(n.mesh, m);
    for (const c of n.children ?? []) walk(c, m);
  };
  const roots = json.scenes?.[json.scene ?? 0]?.nodes;
  if (roots && json.nodes) for (const r of roots) walk(r, ident());
  else json.meshes.forEach((_, i) => addMesh(i, ident())); // 節がなければ、形をそのまま
  return [...groups].map(([mat, g]) => {
    const tex = mat >= 0 ? json.materials?.[mat]?.pbrMetallicRoughness?.baseColorTexture?.index : undefined;
    const src = tex !== undefined ? json.textures?.[tex]?.source : undefined;
    return {
      positions: Float32Array.from(g.p), normals: Float32Array.from(g.n), uvs: Float32Array.from(g.uv), indices: Uint32Array.from(g.idx),
      image: src !== undefined ? images[src] ?? null : null,
    };
  });
}
