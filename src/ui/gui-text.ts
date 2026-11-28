import type { Controller } from 'lil-gui';

/**
 * 表示だけの文字の欄（disable した文字の欄）を、収まらないときに折り返す表示にする。
 * lil-gui の文字の欄は 1 行の入力欄なので、長い文は切れてしまう。入力欄を隠し、同じ文字を折り返せる箱に出す（値が変わったら追う）
 */
export function wrapText<C extends Controller>(c: C): C {
  const input = c.domElement.querySelector('input');
  if (!input) return c;
  const box = document.createElement('div');
  box.className = 'wrap-text';
  input.style.display = 'none';
  input.after(box);
  const update = c.updateDisplay.bind(c);
  c.updateDisplay = (): C => {
    update();
    box.textContent = String(c.getValue());
    return c;
  };
  c.updateDisplay();
  return c;
}
