// 部屋の形だけを見るページ（room-structure.html）。STEP を読んだままの面を、光の計算で使う面・くぼみ・壁の厚みの外側に色分けして出す。
// STEP が忠実に読めているか（くぼみ・段・縁がどう扱われているか）を、光の計算なしで確かめるためのもの。読み方は src/room/step.ts
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ROOM_MODELS, roomStepText } from './room/room-models.ts';
import { type StepFace, type Vec3, stepStructure } from './room/step.ts';
import { el } from './ui/dom.ts';

const KIND_COLOR: Record<StepFace['kind'], number> = { room: 0xd9d6cc, pit: 0x4f8fe8, outer: 0x8a6a4a };
const KIND_LABEL: Record<StepFace['kind'], string> = { room: '部屋の面（光の計算に使う）', pit: '床のくぼみ（水盤にして面は使わない）', outer: '壁の厚みの外側（捨てる）' };
/** 光の計算の面の番号の色：0 右・1 左・2 天井・3 床・4 手前・5 奥、8 以上は部屋の中の物 */
const PRIM_COLOR = [0xff6b6b, 0x6bc5ff, 0xf5c04a, 0x7bd88f, 0xc58bff, 0xff9f43];
const PRIM_LABEL = ['右の壁', '左の壁', '天井', '床', '手前', '奥'];

const view = el('view', HTMLDivElement);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.localClippingEnabled = true;
view.append(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x16161b);
scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(3, 8, 5);
scene.add(sun);
const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 500);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 100);
const ui = {
  model: el('model', HTMLSelectElement),
  showRoom: el('showRoom', HTMLInputElement), showPit: el('showPit', HTMLInputElement), showOuter: el('showOuter', HTMLInputElement),
  showWater: el('showWater', HTMLInputElement), showPrims: el('showPrims', HTMLInputElement), showLabels: el('showLabels', HTMLInputElement),
  cull: el('cull', HTMLInputElement), cut: el('cut', HTMLInputElement), cutText: el('cutText', HTMLElement),
  info: el('info', HTMLPreElement), pick: el('pick', HTMLPreElement), labels: el('labels', HTMLDivElement),
};

const mm = (v: number): string => `${Math.round(v * 1000)}`;
const v3 = (p: Vec3): THREE.Vector3 => new THREE.Vector3(p[0], p[1], p[2]);

/** 面 1 枚（穴あり）を三角形にする。三角形の表が部屋の内側（inward）を向くようにそろえる */
function faceGeometry(f: StepFace): THREE.BufferGeometry {
  // 曲面は、曲面の式から取った三角形で描く（輪を平らにつなぐと、ねじれた面になる）
  if (f.tris) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(f.tris.flat(), 3));
    g.computeVertexNormals();
    return g;
  }
  const n = v3(f.inward).normalize();
  const e1 = new THREE.Vector3().subVectors(v3(f.loops[0]![1]!), v3(f.loops[0]![0]!)).normalize();
  const e2 = new THREE.Vector3().crossVectors(n, e1);
  const o = v3(f.loops[0]![0]!);
  const to2 = (p: Vec3): THREE.Vector2 => { const d = v3(p).sub(o); return new THREE.Vector2(d.dot(e1), d.dot(e2)); };
  const [outer, ...holes] = f.loops.map((l) => l.map(to2));
  const tris = THREE.ShapeUtils.triangulateShape(outer!, holes);
  const pts = f.loops.flat();
  const pos: number[] = [];
  for (const [a, b, c] of tris) {
    const A = v3(pts[a!]!), B = v3(pts[b!]!), C = v3(pts[c!]!);
    const flip = new THREE.Vector3().crossVectors(B.clone().sub(A), C.clone().sub(A)).dot(n) < 0;
    for (const p of flip ? [A, C, B] : [A, B, C]) pos.push(p.x, p.y, p.z);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

const groups = { room: new THREE.Group(), pit: new THREE.Group(), outer: new THREE.Group(), water: new THREE.Group(), prims: new THREE.Group() };
for (const g of Object.values(groups)) scene.add(g);
let grid: THREE.GridHelper | null = null;
const pickable: THREE.Mesh[] = [];
let labels: { at: THREE.Vector3; text: string }[] = [];

function clear(): void {
  for (const g of Object.values(groups)) {
    for (const o of [...g.children]) {
      g.remove(o);
      o.traverse((c) => { if (c instanceof THREE.Mesh || c instanceof THREE.LineLoop) { c.geometry.dispose(); (c.material as THREE.Material).dispose(); } });
    }
  }
  pickable.length = 0;
}

let height = 3;
function load(id: string): void {
  clear();
  const text = roomStepText(id);
  if (!text) { ui.info.textContent = 'STEP がありません（src/private/rooms/ に .step を置く）'; return; }
  let st: ReturnType<typeof stepStructure>;
  try { st = stepStructure(text); } catch (e) { ui.info.textContent = `読めません：${e instanceof Error ? e.message : String(e)}`; return; }
  const { faces, mesh } = st;
  const side = (): THREE.Side => (ui.cull.checked ? THREE.FrontSide : THREE.DoubleSide);
  for (const f of faces) {
    const mat = new THREE.MeshLambertMaterial({ color: KIND_COLOR[f.kind], side: side(), clippingPlanes: [clip], polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const m = new THREE.Mesh(faceGeometry(f), mat);
    m.userData['face'] = f;
    groups[f.kind].add(m);
    pickable.push(m);
    for (const l of f.loops) {
      const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(l.map(v3)), new THREE.LineBasicMaterial({ color: 0x15151a, clippingPlanes: [clip] }));
      groups[f.kind].add(line);
    }
  }
  for (const p of mesh.prims) {
    const o = v3(p.o), u = v3(p.u), v = v3(p.v);
    const corners = p.tri ? [o, o.clone().add(u), o.clone().add(v)] : [o, o.clone().add(u), o.clone().add(u).add(v), o.clone().add(v)];
    const color = p.face >= 8 ? 0xffffff : PRIM_COLOR[p.face]!;
    groups.prims.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(corners), new THREE.LineBasicMaterial({ color, depthTest: false, clippingPlanes: [clip] })));
  }
  const { widthM: W, depthM: D, heightM: H } = mesh.size;
  if (mesh.pitRect) {
    const [x0, x1, z0, z1] = mesh.pitRect;
    const water = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, z1 - z0).rotateX(-Math.PI / 2).translate((x0 + x1) / 2, 0.001, (z0 + z1) / 2),
      new THREE.MeshBasicMaterial({ color: 0x3cc8c8, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }));
    groups.water.add(water);
  }
  // 1m の格子（床の高さ 0）
  if (grid) { scene.remove(grid); grid.dispose(); }
  const gs = Math.ceil(Math.max(W, D) + 2);
  grid = new THREE.GridHelper(gs, gs, 0x55555f, 0x2c2c34);
  scene.add(grid);

  // 全体（くぼみ・外側も含む）の範囲
  const all = new THREE.Box3();
  for (const f of faces) for (const l of f.loops) for (const p of l) all.expandByPoint(v3(p));
  height = all.max.y;
  // 格子はいちばん下（くぼみの底）に敷く（床の高さに敷くと、くぼみの上に床があるように見える）
  grid.position.set(0, all.min.y - 0.01, -D / 2);
  ui.cut.min = String(all.min.y);
  ui.cut.max = String(all.max.y + 0.01);
  ui.cut.value = ui.cut.max;
  const center = all.getCenter(new THREE.Vector3());
  controls.target.copy(center);
  camera.position.set(center.x + W * 0.45, center.y + Math.max(W, D) * 0.9, center.z + D * 2.1);
  controls.update();

  const count = (k: StepFace['kind']): number => faces.filter((f) => f.kind === k).length;
  const primCount = new Map<string, number>();
  for (const p of mesh.prims) { const k = p.face >= 8 ? '部屋の中の物' : PRIM_LABEL[p.face]!; primCount.set(k, (primCount.get(k) ?? 0) + 1); }
  labels = [
    { at: new THREE.Vector3(0, H, 0), text: `幅 ${mm(W)}` },
    { at: new THREE.Vector3(W / 2, H, -D / 2), text: `奥行き ${mm(D)}` },
    { at: new THREE.Vector3(W / 2, H / 2, 0), text: `高さ ${mm(H)}` },
  ];
  if (mesh.pitRect) {
    const [x0, x1, z0, z1] = mesh.pitRect;
    labels.push({ at: new THREE.Vector3((x0 + x1) / 2, -mesh.pitDepthM, (z0 + z1) / 2), text: `くぼみ 深さ ${mm(mesh.pitDepthM)}` });
  }
  ui.info.textContent = [
    `部屋の内側  幅 ${mm(W)} × 奥行き ${mm(D)} × 高さ ${mm(H)} mm`,
    mesh.pitRect
      ? `床のくぼみ  深さ ${mm(mesh.pitDepthM)} mm  範囲 x ${mm(mesh.pitRect[0])}〜${mm(mesh.pitRect[1])}・z ${mm(mesh.pitRect[2])}〜${mm(mesh.pitRect[3])} mm（${mm(mesh.pitRect[1] - mesh.pitRect[0])} × ${mm(mesh.pitRect[3] - mesh.pitRect[2])}）`
      : '床のくぼみ  なし',
    `STEP の面  ${faces.length} 枚（部屋 ${count('room')}・くぼみ ${count('pit')}・外側 ${count('outer')}）`,
    `光の計算に使う面  ${mesh.prims.length} 枚（${[...primCount].map(([k, n]) => `${k} ${n}`).join('・')}）`,
    ...mesh.warnings.map((w) => `※ ${w}`),
  ].join('\n');
  ui.pick.textContent = '（面をクリックすると出ます）';
  applyVisibility();
}

function applyVisibility(): void {
  groups.room.visible = ui.showRoom.checked;
  groups.pit.visible = ui.showPit.checked;
  groups.outer.visible = ui.showOuter.checked;
  groups.water.visible = ui.showWater.checked;
  groups.prims.visible = ui.showPrims.checked;
  ui.labels.hidden = !ui.showLabels.checked;
  for (const m of pickable) (m.material as THREE.Material).side = ui.cull.checked ? THREE.FrontSide : THREE.DoubleSide;
  clip.constant = Number(ui.cut.value);
  ui.cutText.textContent = Number(ui.cut.value) >= height ? '（切らない）' : `${mm(Number(ui.cut.value))} mm`;
}

for (const m of ROOM_MODELS) ui.model.add(new Option(m.mesh ? m.id : `${m.id}（読めません）`, m.id));
const q = new URLSearchParams(location.search);
const first = ROOM_MODELS.find((m) => m.id === q.get('model'))?.id ?? ROOM_MODELS[0]?.id;
if (first) { ui.model.value = first; load(first); } else ui.info.textContent = 'STEP がありません（src/private/rooms/ に .step を置く）';
ui.model.addEventListener('change', () => {
  const url = new URL(location.href);
  url.searchParams.set('model', ui.model.value);
  history.replaceState(null, '', url);
  load(ui.model.value);
});
for (const c of [ui.showRoom, ui.showPit, ui.showOuter, ui.showWater, ui.showPrims, ui.showLabels, ui.cull, ui.cut]) c.addEventListener('input', applyVisibility);

// クリックした面の種類・向き・範囲を出す（ドラッグで回したときは出さない）
const ray = new THREE.Raycaster();
let down: [number, number] | null = null;
renderer.domElement.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
  const r = renderer.domElement.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = ray.intersectObjects(pickable.filter((m) => m.parent!.visible), false).find((h) => h.point.y <= clip.constant);
  if (!hit) return;
  const f = hit.object.userData['face'] as StepFace;
  const pts = f.loops.flat();
  const lo = [0, 1, 2].map((k) => Math.min(...pts.map((p) => p[k]!))), hi = [0, 1, 2].map((k) => Math.max(...pts.map((p) => p[k]!)));
  ui.pick.textContent = [
    KIND_LABEL[f.kind],
    `内側の向き  (${f.inward.map((c) => c.toFixed(2)).join(', ')})`,
    `x ${mm(lo[0]!)}〜${mm(hi[0]!)}  y ${mm(lo[1]!)}〜${mm(hi[1]!)}  z ${mm(lo[2]!)}〜${mm(hi[2]!)} mm`,
    `大きさ ${[0, 1, 2].map((k) => mm(hi[k]! - lo[k]!)).join(' × ')} mm${f.loops.length > 1 ? `  穴 ${f.loops.length - 1}` : ''}`,
    `クリックした点  (${mm(hit.point.x)}, ${mm(hit.point.y)}, ${mm(hit.point.z)}) mm`,
  ].join('\n');
});

const spans: HTMLSpanElement[] = [];
function drawLabels(): void {
  const r = renderer.domElement.getBoundingClientRect();
  labels.forEach((l, i) => {
    const s = spans[i] ?? ui.labels.appendChild(document.createElement('span'));
    spans[i] = s;
    const p = l.at.clone().project(camera);
    s.hidden = p.z > 1;
    s.textContent = l.text;
    s.style.left = `${((p.x + 1) / 2) * r.width}px`;
    s.style.top = `${((1 - p.y) / 2) * r.height}px`;
  });
  for (let i = labels.length; i < spans.length; i++) spans[i]!.hidden = true;
}

function resize(): void {
  renderer.setSize(view.clientWidth, view.clientHeight, false);
  // 左のパネルに隠れないよう、画の中心をパネルの幅の半分だけ右へずらす
  const w = view.clientWidth, h = Math.max(1, view.clientHeight), pad = w > 900 ? el('side', HTMLElement).offsetWidth + 12 : 0;
  camera.aspect = w / h;
  camera.setViewOffset(w + pad, h, 0, 0, w, h);
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();
renderer.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
  drawLabels();
});
