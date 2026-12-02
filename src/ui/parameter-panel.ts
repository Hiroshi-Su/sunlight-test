/** 通常の room / visuals の調整欄を、映像の上に重ねる右パネルにする。 */
export function mountParameterPanel(panel: HTMLElement): void {
  panel.classList.add('parameter-panel');
  panel.hidden = true;
  const toggle = document.createElement('button');
  toggle.className = 'parameter-panel-toggle';
  toggle.setAttribute('aria-controls', panel.id);
  const update = (): void => {
    toggle.textContent = panel.hidden ? 'パラメーターを開く（P）' : 'パラメーターを閉じる（P）';
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
  };
  const flip = (): void => {
    panel.hidden = !panel.hidden;
    update();
  };
  toggle.addEventListener('click', flip);
  addEventListener('keydown', (e) => {
    if (e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, select, textarea, [contenteditable]:not([contenteditable="false"])')) return;
    if (e.key.toLowerCase() !== 'p') return;
    e.preventDefault();
    flip();
  });
  update();
  document.body.appendChild(toggle);
}
