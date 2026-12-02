// kiosk の tri：5760×1080（FHD 3 面ぶん）で描いた絵を 3 つに切り、3840×2160 の 4 分割の左上・右上・左下に写す（右下は黒）。
// 4K を 4 分割して出す機器で、3 台のプロジェクター（左・真ん中・右）に出すときに使う。計算は 1 回で、写すのは GPU の画像のコピーだけ
//
//   描いた絵（5760×1080）   ①②③          →   3840×2160   ① ②
//                                                          ③ （黒）
//
// L キーで、プロジェクターの位置合わせ用のテスト模様に切り替える（3 面を通して続く方眼・真ん中の高さの線・面の番号）。もう一度 L で絵に戻る（T は処理時間の表示に使っている）

export interface TriOutput {
  /** 描き終えた直後に呼ぶ（WebGL・WebGPU の canvas は、描いたフレームの中でしか中身を読めない） */
  draw(): void;
}

const PW = 1920, PH = 1080;
/** 面 i（0〜2）の、出す画面（3840×2160）の中の左上 */
const tileAt = (i: number): [number, number] => [(i % 2) * PW, Math.floor(i / 2) * PH];

/**
 * @param sources 写す canvas（部屋の絵と、その上に重ねる光の軌跡。同じ縦横比の絵として重ねる）
 * @param centerOnly true を返すときは、描いた絵（16:9）を正面の面（②）だけに写す（① と ③ は黒）
 * @param fit true を返すときは、絵の縦横比を変えずに 3 面（5760×1080）の真ん中に置き、両端を黒にする（32:9 の絵なら左右 960 px ずつ黒）
 */
export function mountTriOutput(sources: () => HTMLCanvasElement[], fit: () => boolean = () => false, centerOnly: () => boolean = () => false): TriOutput {
  // centerOnly と fit が両方 true なら、② の中に比率そのままで入れる（32:9 の絵なら 1920×540、上下 270 px ずつ黒）
  const out = document.createElement('canvas');
  out.id = 'tri-output';
  out.width = 3840;
  out.height = 2160;
  document.body.appendChild(out);
  document.body.classList.add('kiosk-tri');
  const ctx = out.getContext('2d', { alpha: false })!;
  ctx.imageSmoothingQuality = 'high';

  let test = false;
  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== 'l') return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    test = !test;
    e.preventDefault();
  });

  // テスト模様：5760×1080 の 1 枚の絵として描き（線が面の境目を越えてつながる）、それを 3 つに切って写すのと同じ位置に描く
  function drawTest(): void {
    for (let i = 0; i < 3; i++) {
      const [ox, oy] = tileAt(i);
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox, oy, PW, PH);
      ctx.clip();
      // 5760×1080 の座標の x = i * PW の所が、この面の左端
      ctx.translate(ox - i * PW, oy);
      ctx.fillStyle = '#101418';
      ctx.fillRect(i * PW, 0, PW, PH);
      // 方眼：120 px ごと（細い線）、480 px ごと（太い線）
      for (let x = 0; x <= 3 * PW; x += 120) {
        ctx.fillStyle = x % 480 === 0 ? '#9aa4ae' : '#3a434c';
        ctx.fillRect(x - (x % 480 === 0 ? 2 : 1), 0, x % 480 === 0 ? 4 : 2, PH);
      }
      for (let y = 0; y <= PH; y += 120) {
        ctx.fillStyle = y % 480 === 0 ? '#9aa4ae' : '#3a434c';
        ctx.fillRect(0, y - (y % 480 === 0 ? 2 : 1), 3 * PW, y % 480 === 0 ? 4 : 2);
      }
      // 真ん中の高さ（540）の線と、上下の端から 60 px の線（3 面で高さをそろえる目安）
      ctx.fillStyle = '#ffd23c';
      ctx.fillRect(0, PH / 2 - 3, 3 * PW, 6);
      ctx.fillStyle = '#ff5a5a';
      ctx.fillRect(0, 57, 3 * PW, 6);
      ctx.fillRect(0, PH - 63, 3 * PW, 6);
      // 斜めの線（全体の左上 → 右下、左下 → 右上）。面の境目で折れずにつながれば、横の位置と大きさが合っている
      ctx.strokeStyle = '#3cd2ff';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(0, 0); ctx.lineTo(3 * PW, PH);
      ctx.moveTo(0, PH); ctx.lineTo(3 * PW, 0);
      ctx.stroke();
      // 面の枠と番号
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 8;
      ctx.strokeRect(i * PW + 4, 4, PW - 8, PH - 8);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 260px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(['①', '②', '③'][i]!, i * PW + PW / 2, PH / 2 - 230);
      ctx.font = '48px system-ui, sans-serif';
      ctx.fillText(`${['左', '真ん中', '右'][i]}（x ${i * PW}〜${(i + 1) * PW}）　L で絵に戻る`, i * PW + PW / 2, PH / 2 + 230);
      ctx.restore();
    }
  }

  return {
    draw(): void {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, out.width, out.height);
      if (test) { drawTest(); return; }
      for (const src of sources()) {
        if (src.width < 3 || src.height < 1) continue;
        // 正面（②）だけ：描いた絵（16:9）をそのまま ② に写す
        if (centerOnly()) {
          const [dx, dy] = tileAt(1);
          const k = fit() ? Math.min(PW / src.width, PH / src.height) : 0;
          const w = k ? src.width * k : PW, h = k ? src.height * k : PH;
          ctx.drawImage(src, 0, 0, src.width, src.height, dx + (PW - w) / 2, dy + (PH - h) / 2, w, h);
          continue;
        }
        // 3 面を並べた帯（5760×1080）の上で、絵を置く範囲 [x0, x0 + w]（fit でなければ帯いっぱい）
        const w = fit() ? Math.min(3 * PW, PH * src.width / src.height) : 3 * PW;
        const x0 = (3 * PW - w) / 2;
        const k = src.width / w; // 帯の 1 px あたりの絵の画素
        for (let i = 0; i < 3; i++) {
          // ① 左上・② 右上・③ 左下。この面が受け持つ帯の範囲と、絵の範囲の重なりだけ写す
          const a = Math.max(i * PW, x0), b = Math.min((i + 1) * PW, x0 + w);
          if (b <= a) continue;
          const [dx, dy] = tileAt(i);
          ctx.drawImage(src, (a - x0) * k, 0, (b - a) * k, src.height, dx + (a - i * PW), dy, b - a, PH);
        }
      }
    },
  };
}
