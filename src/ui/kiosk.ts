// kiosk（展示）で room の絵を出すときの、確かめるための表示（src/main.ts の kioskRoom）。
// 絵だけを画面いっぱいに出し、キーで重ねる：P = パラメーターのパネル、F = FPS、W = 気象データ。
// Ctrl（Mac は ⌘）+ Shift + P で、パネルを別のウィンドウに出す（操作用のモニターに置く。もう一度押すか、そのウィンドウを閉じると戻る）
// M で「移動」の帯を上に出し、そこをドラッグして展示のウィンドウそのものを動かす（もう一度 M か Esc で終わり。アプリのときだけ動く）

export interface KioskHud {
  /** FPS の表示（隠れているときは書き換えなくてよい） */
  fps: HTMLElement;
  /** 気象データの表示 */
  weather: HTMLElement;
}

const PANEL_WINDOW = 'soracity-panel';
// lil-gui はスライダーを動かす間、パネルのある画面（window）の mousemove・mouseup を聞く。
// パネルを別のウィンドウに移したときは、そのウィンドウの動きをこちらの window に渡して、スライダーを動かせるようにする
const FORWARDED = ['mousemove', 'mouseup'] as const;

/** @param panel パネル（lil-gui の入れ物）。重ねるときも、別のウィンドウに出すときも、これを動かす */
export function mountKiosk(panel: HTMLElement): KioskHud {
  const home = panel.parentElement!;
  // 左上に縦に並べる（FPS の下に気象データ。重ならないように）
  const column = document.createElement('div');
  column.id = 'kiosk-hud';
  document.body.appendChild(column);
  const box = (id: string): HTMLElement => {
    const e = document.createElement('div');
    e.id = id;
    e.className = 'kiosk-hud';
    e.hidden = true;
    column.appendChild(e);
    return e;
  };
  const fps = box('kiosk-fps');
  const weather = box('kiosk-wx');
  // 移動の帯：出している間だけ、ウィンドウをつかめる（index.html の #kiosk-move。-webkit-app-region: drag）
  const mover = document.createElement('div');
  mover.id = 'kiosk-move';
  mover.textContent = 'ここをドラッグしてウィンドウを動かす（M か Esc で終わり）';
  mover.hidden = true;
  document.body.appendChild(mover);
  let moving = false;
  const setMoving = (on: boolean): void => {
    moving = on;
    mover.hidden = !on;
    document.body.classList.toggle('kiosk-move', on);
  };

  let pw: Window | null = null;
  const forward = (e: MouseEvent): void => { window.dispatchEvent(new MouseEvent(e.type, e)); };
  const bringBack = (): void => {
    if (panel.parentElement !== home) home.appendChild(panel);
    pw = null;
  };
  const openWindow = (): void => {
    const w = window.open('', PANEL_WINDOW, 'width=440,height=1000');
    if (!w) return;
    pw = w;
    const d = w.document;
    // 同じ見た目にする（index.html の style と、lil-gui が足した style を写す）
    d.head.replaceChildren(...[...document.querySelectorAll('style, link[rel="stylesheet"]')].map((s) => s.cloneNode(true)));
    d.title = 'Soracity パネル';
    d.body.className = 'mode-room panel-window';
    const wrap = d.createElement('div');
    wrap.className = 'room-ui';
    const side = d.createElement('div');
    side.className = 'room-side';
    wrap.appendChild(side);
    d.body.replaceChildren(wrap);
    side.appendChild(panel);
    for (const t of FORWARDED) w.addEventListener(t, forward);
    w.addEventListener('pagehide', bringBack);
    document.body.classList.remove('kiosk-panel');
  };
  // 展示の画面を読み込み直す・閉じるときは、別のウィンドウも閉じる（中のパネルは、こちらの画面の一部なので動かなくなる）
  addEventListener('pagehide', () => pw?.close());

  addEventListener('keydown', (e) => {
    if (e.altKey || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 'p') {
      e.preventDefault();
      if (pw && !pw.closed) { pw.close(); bringBack(); } else openWindow();
      return;
    }
    if (e.ctrlKey || e.metaKey) return;
    if (k === 'escape' && moving) setMoving(false);
    else if (k === 'm') setMoving(!moving);
    else if (k === 'p') {
      // 別のウィンドウに出しているときは、そちらを前に出す
      if (pw && !pw.closed) pw.focus();
      else document.body.classList.toggle('kiosk-panel');
    } else if (k === 'f') fps.hidden = !fps.hidden;
    else if (k === 'w') weather.hidden = !weather.hidden;
    else return;
    e.preventDefault();
  });
  return { fps, weather };
}
