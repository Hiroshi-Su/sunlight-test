import type { RoomPerfReport } from '../room/perf.ts';
import type { Backend } from '../stage.ts';

/** 計測は必要な間だけ有効にする。GPUを待たず、非同期で結果を表示する。 */
export function mountRoomPerf() {
  const box = document.createElement('pre');
  box.id = 'room-perf';
  box.hidden = true;
  document.body.appendChild(box);
  addEventListener('keydown', (e) => {
    if (e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, select, textarea, [contenteditable]:not([contenteditable="false"])')) return;
    if (e.key.toLowerCase() !== 't') return;
    e.preventDefault();
    box.hidden = !box.hidden;
    box.textContent = '処理時間を計測中…（Tで終了）';
  });
  return {
    get enabled(): boolean { return !box.hidden; },
    update(report: { gpu: RoomPerfReport; cpuUpdate: number; cpuSubmit: number }, fps: number, backend: Backend): void {
      const { gpu } = report;
      box.textContent = [
        `処理時間（Tで終了／再開で履歴をリセット） ${backend}`,
        `FPS ${fps.toFixed(1)} ／ フレーム間隔 ${(1000 / Math.max(1, fps)).toFixed(2)} ms`,
        `CPU 部屋の更新 ${report.cpuUpdate.toFixed(2)} ms ／ 描画命令 ${report.cpuSubmit.toFixed(2)} ms`,
        'CPU値はGPUの実行時間を含みません',
        ...(gpu.shader ? [`シェーダー ${gpu.shader.specialized ? '切り替えを数にした版（軽い）' : '値を読む版（重い。切り替えを数にした版を作っている途中か、作れなかった）'}／作った回数 ${gpu.shader.builds}（最後：${gpu.shader.lastChange}）`] : []),
        ...(gpu.supported ? [
          `GPU 実行時の平均 / 最大 ms（直近120回）${gpu.approximate ? ' ※Macでは参考値' : ''}`,
          ...gpu.rows.map((r) => `${r.label}\n  ${!r.active ? '今回省略' : r.stats ? `${r.stats.avg.toFixed(2)} / ${r.stats.max.toFixed(2)} ms` : '計測中…'}`),
          '隔フレームの処理は実行した回のみ計測。区間の合計≠フレーム時間。',
        ] : ['この環境ではGPU区間計測に非対応（CPUのみ表示）']),
        'H・shell・海面の光は最終描画等に含まれます。',
        '光の軌跡・ガイド・画面合成はGPU区間の対象外。',
      ].join('\n');
    },
  };
}
