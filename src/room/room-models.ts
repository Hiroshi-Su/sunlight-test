// 読み込んだ部屋の形（STEP）の一覧。src/private/rooms/ に置いた .step / .stp を読む（公開しないフォルダ。ないときは四角い部屋だけ）。
// 部品ごとに分かれた STEP（壁・窓枠・ガラス・床など）は、src/private/rooms/<名前>/ のフォルダにまとめて置くと、1 つの部屋として読む（id は「<名前>/」）。
// ファイルを置けば、room モードのパネルの「部屋の形」に出る。読み方は src/room/step.ts
import { type RoomMesh, roomMeshFromStep } from './step.ts';
import { testRoom } from './test-rooms.ts';

export interface RoomModel {
  /** ファイル名、またはフォルダ名 + '/'（保存する値・URL の ?model= に使う） */
  id: string;
  mesh: RoomMesh | null;
  /** 読めなかったときの理由 */
  error?: string;
}

const files = import.meta.glob<string>('../private/rooms/*.{step,stp,STEP,STP}', { query: '?raw', import: 'default', eager: true });
const partFiles = import.meta.glob<string>('../private/rooms/*/*.{step,stp,STEP,STP}', { query: '?raw', import: 'default', eager: true });

/** id ごとの STEP の文字列（フォルダの部屋は、ファイル名の順に並べた一覧） */
const sources = new Map<string, string | string[]>();
/** 部品ごとの部屋の、部品の名前（ファイル名から拡張子を除いたもの。sources の一覧と同じ順） */
const partNames = new Map<string, string[]>();
for (const [path, text] of Object.entries(files)) sources.set(path.split('/').pop()!, text);
for (const [path, text] of Object.entries(partFiles).sort(([a], [b]) => a.localeCompare(b))) {
  const id = `${path.split('/').at(-2)!}/`;
  const list = sources.get(id);
  if (Array.isArray(list)) list.push(text);
  else sources.set(id, [text]);
  const name = path.split('/').pop()!.replace(/\.(step|stp)$/i, '');
  partNames.set(id, [...(partNames.get(id) ?? []), name]);
}

export const ROOM_MODELS: RoomModel[] = [...sources]
  .map(([id, text]): RoomModel => {
    try {
      return { id, mesh: roomMeshFromStep(text, partNames.get(id)) };
    } catch (e) {
      return { id, mesh: null, error: e instanceof Error ? e.message : String(e) };
    }
  })
  .sort((a, b) => a.id.localeCompare(b.id));

/** 部屋の形の id から、STEP の文字列（部屋の形だけを見るページ用。フォルダの部屋は一覧。見つからないときは null） */
export function roomStepText(id: string): string | string[] | null {
  return sources.get(id) ?? null;
}

const testCache: Record<string, RoomMesh | null> = {};

/** 部屋の形の id から、読み込んだ面の一覧（四角い部屋・見つからない・読めないときは null） */
export function roomMesh(id: string): RoomMesh | null {
  // 重さを測るための試しの部屋（?model=test:…。src/room/test-rooms.ts）
  if (id.startsWith('test:')) return (testCache[id] ??= testRoom(id, ROOM_MODELS.find((m) => m.mesh?.shell)?.mesh ?? null));
  return ROOM_MODELS.find((m) => m.id === id)?.mesh ?? null;
}
