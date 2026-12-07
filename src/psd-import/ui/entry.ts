/**
 * UI 端入口（打包后内联进 ui.html）。
 *
 * 1. 「Figma → PSD / PSD → Figma」标签切换；
 * 2. PSD 导入面板（panel.ts）；
 * 3. rako.im 账号登录（../../account/ui.ts），登录后才显示 1、2；
 * 4. 热更新（../../update/ui.ts）：检查、下载 rako.im 上的新版本；
 * 5. ag-psd 兜底：导出功能通过 CDN 加载 ag-psd（全局 agPsd）。CDN 加载失败（如网络受限）时，
 *    用这里打包进来的同版本 ag-psd 补上，导出功能也能离线使用。
 */
import * as agPsd from 'ag-psd';
import { initImportPanel } from './panel';
import { initAccount } from '../../account/ui';
import { initUpdater } from '../../update/ui';

const w = window as unknown as { agPsd?: unknown };
if (typeof w.agPsd === 'undefined') w.agPsd = agPsd;

const tabs = [
  { tab: document.getElementById('tab-export') as HTMLButtonElement, panel: document.getElementById('panel-export') as HTMLElement },
  { tab: document.getElementById('tab-import') as HTMLButtonElement, panel: document.getElementById('panel-import') as HTMLElement },
];

function select(index: number, focus = false) {
  tabs.forEach(({ tab, panel }, i) => {
    const on = i === index;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    panel.hidden = !on;
  });
  if (focus) tabs[index].tab.focus();
}

tabs.forEach(({ tab }, i) => {
  tab.addEventListener('click', () => select(i));
  tab.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      select((i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length, true);
    }
  });
});

initImportPanel({
  /** 导入进行中锁定标签，避免切走后看不到进度 */
  lockTabs: (locked) => tabs.forEach(({ tab }) => (tab.disabled = locked && tab.getAttribute('aria-selected') !== 'true')),
});

initAccount();
initUpdater();
