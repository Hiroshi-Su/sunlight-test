// Electron（main / preload）と描画側で共有する型
import type { AppMode, SiteConfig, VisualsConfig } from './config.ts';
import type { LiveWeather } from './met-norway.ts';

export interface Heartbeat {
  fps: number;
  heapMB: number | null;
  sun: { az: number; alt: number };
  entersWindow: boolean;
  lit: number;
  /** 1 フレームの GPU 時間の平均（ms）。計測できない環境では null */
  gpuMs: number | null;
}

export interface Bootstrap {
  mode: AppMode;
  site: SiteConfig;
  visuals: VisualsConfig;
  /** config/room.json の中身（なければ null。中身の確かめは描画側で寛容に行う） */
  room: unknown;
  /** メイン側で取った今の天気（取りに行かない設定・まだ取れていない・古すぎるときは null） */
  weather: LiveWeather | null;
}

export type ReportData = Record<string, unknown>;

export interface SoracityBridge {
  mode: AppMode;
  config: SiteConfig;
  visuals: VisualsConfig;
  /** config/visuals.json に書き込む（main 側で検証する） */
  saveVisuals(cfg: VisualsConfig): Promise<void>;
  /** room モードの設定（config/room.json の中身） */
  room: unknown;
  /** config/room.json に書き込む */
  saveRoom(file: unknown): Promise<void>;
  heartbeat(data: Heartbeat): void;
  /** モードを切り替える（main 側でウィンドウを作り直す。展示モードは枠なしウィンドウになるため） */
  setMode(mode: AppMode): void;
  report(type: string, data?: ReportData): void;
  /** 起動したときの今の天気（Bootstrap.weather） */
  weather: LiveWeather | null;
  /** 今の天気が変わったときに呼ぶ（メイン側から 1 分ごとと、新しい予報を取れたとき） */
  onWeather(cb: (w: LiveWeather | null) => void): void;
}

export const IPC = {
  bootstrap: 'bootstrap',
  heartbeat: 'heartbeat',
  report: 'report',
  saveVisuals: 'save-visuals',
  saveRoom: 'save-room',
  setMode: 'set-mode',
  weather: 'weather',
} as const;

declare global {
  interface Window {
    soracity?: SoracityBridge;
  }
}
