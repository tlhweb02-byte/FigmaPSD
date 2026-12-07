/**
 * 热更新：界面部分——打开插件时向 rako.im 查询最新版本，有新版本就下载、校验，交给启动器保存。
 *
 * - 版本信息：GET https://rako.im/api/plugin/update/figma2psd（PIM 仓库 plugin_api.py），
 *   内容就是网站上同步好的插件文件（tools/sync_figma_plugins.py），网站同步新版本 = 发布更新；
 * - 下载 app.js（主线程代码）和 ui.html（界面），按大小和 SHA-256 校验后发给启动器（src/loader.ts）存进
 *   figma.clientStorage，下次打开插件生效，也可以点「重启插件」马上生效；
 * - 新版本改了 manifest.json（如联网权限）或者要求更新的启动器时，热更新不了，只提示去网站重新下载；
 * - 不需要登录；检查失败（离线等）不打扰用户。
 */
import { API_BASE } from '../account/ui';
import { compareVersions, type UpdateEnv, type UpdateMainToUI, type UpdateUIToMain } from './protocol';

const PLUGIN = 'figma2psd';
const DOWNLOAD_PAGE = 'https://rako.im/figma';
const TIMEOUT_MS = 60000;

interface RemoteFile {
  url: string;
  sha256: string;
  size: number;
}

interface UpdateInfo {
  version: string;
  app: RemoteFile;
  ui: RemoteFile;
  manifest_sha256: string;
  min_loader?: number;
  notes?: string;
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function sha256Hex(data: ArrayBuffer): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null; // 极少数环境没有 WebCrypto：只校验大小
  const digest = await subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function download(file: RemoteFile): Promise<string> {
  const res = await fetchWithTimeout(new URL(file.url, API_BASE).href);
  const buf = await res.arrayBuffer();
  if (buf.byteLength !== file.size) throw new Error('文件大小不对，可能没有下载完整');
  const hash = await sha256Hex(buf);
  if (hash !== null && hash !== file.sha256.toLowerCase()) throw new Error('文件校验失败');
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

export function initUpdater() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const bar = $('upd-bar');
  const text = $('upd-text');
  const action = $<HTMLButtonElement>('upd-action');
  const link = $<HTMLAnchorElement>('upd-link');
  const close = $<HTMLButtonElement>('upd-close');
  const spinner = $('upd-spinner');

  let checked = false;

  const post = (msg: UpdateUIToMain) => parent.postMessage({ pluginMessage: msg }, '*');

  function show(kind: 'info' | 'ready' | 'reinstall' | 'warning', message: string, busy = false) {
    bar.dataset.kind = kind;
    text.textContent = message;
    spinner.hidden = !busy;
    action.hidden = kind !== 'ready';
    link.hidden = kind !== 'reinstall';
    close.hidden = busy;
    bar.hidden = false;
  }

  function hide() {
    bar.hidden = true;
  }

  async function check(env: UpdateEnv) {
    let info: UpdateInfo;
    try {
      info = await (await fetchWithTimeout(`${API_BASE}/update/${PLUGIN}`)).json();
    } catch {
      return; // 离线或网站维护：不打扰
    }
    if (!info || typeof info.version !== 'string') return;
    const have = env.cached && compareVersions(env.cached, env.running) > 0 ? env.cached : env.running;
    if (compareVersions(info.version, have) <= 0) {
      if (have !== env.running) show('ready', `新版本 v${have} 已下载，下次打开插件自动使用`);
      return;
    }
    if (info.version === env.fallback) return; // 这个版本在本机启动失败过，不再反复下载；等下一个版本
    if (info.manifest_sha256 !== env.manifest || (info.min_loader || 1) > env.loader) {
      show('reinstall', `新版本 v${info.version} 需要重新下载安装`);
      return;
    }
    show('info', `正在下载新版本 v${info.version}…`, true);
    try {
      const [app, ui] = await Promise.all([download(info.app), download(info.ui)]);
      if (!ui.includes(`v${info.version}`)) throw new Error('界面文件与版本号不符');
      post({ type: 'upd:store', pkg: { version: info.version, app, ui } });
    } catch (err) {
      console.warn('[热更新] 下载新版本失败', err);
      hide(); // 下次打开再试
    }
  }

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data?.pluginMessage as UpdateMainToUI | undefined;
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('upd:')) return;
    if (msg.type === 'upd:env') {
      if (msg.env.fallback) show('warning', `新版本 v${msg.env.fallback} 启动失败，已退回 v${msg.env.running}`);
      if (!checked) {
        checked = true;
        void check(msg.env);
      }
    } else if (msg.type === 'upd:stored') {
      show('ready', `新版本 v${msg.version} 已就绪，下次打开插件自动使用`);
    } else if (msg.type === 'upd:store-failed') {
      console.warn('[热更新]', msg.message);
      hide();
    }
  });

  action.addEventListener('click', () => post({ type: 'upd:restart' }));
  link.href = DOWNLOAD_PAGE;
  close.addEventListener('click', hide);

  post({ type: 'upd:hello' });
}
