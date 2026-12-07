/**
 * 启动器（打进 code.js 最外层）：让已经安装的插件不用重新下载就能更新。
 *
 * code.js = 启动器 + 内置版本（__rakoBuiltinApp，即 src/code.ts 的构建产物，构建时包进来）。
 * 每次打开插件：
 * 1. 读 figma.clientStorage 里下载好的新版本（界面 src/update/ui.ts 从 rako.im 下载、校验后交过来）；
 * 2. 它比内置版本新就运行它（主线程代码 + 界面 HTML 都换成新的），否则运行内置版本；
 * 3. 新版本启动后界面会发 upd:hello；如果某次启动直到下次打开都没收到（新版本坏了），自动删掉它、退回内置版本。
 *
 * 启动器装到用户电脑上后就不会再变（只有重新下载安装包才会换），所以这里尽量少写逻辑，
 * 检查更新、下载、校验、提示都放在可以被更新的界面里。改这里要非常谨慎，并保持 upd: 协议兼容。
 */
import { compareVersions, LOADER_VERSION, type UpdateEnv, type UpdateMainToUI, type UpdatePackage, type UpdateUIToMain } from './update/protocol';

declare function __rakoBuiltinApp(html: string): void;
declare const __BUILTIN_VERSION__: string;
declare const __MANIFEST_SHA__: string;

const PKG_KEY = 'rako-update';
const BOOT_KEY = 'rako-update-boot'; // { version, ok }：新版本是否成功启动过
const MAX_SIZE = 8 * 1024 * 1024;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

interface BootRecord {
  version: string;
  ok: boolean;
}

function isPackage(v: unknown): v is UpdatePackage {
  const p = v as UpdatePackage | null;
  return (
    !!p &&
    typeof p.version === 'string' &&
    VERSION_RE.test(p.version) &&
    typeof p.app === 'string' &&
    typeof p.ui === 'string' &&
    p.app.length > 0 &&
    p.ui.length > 0 &&
    p.app.length <= MAX_SIZE &&
    p.ui.length <= MAX_SIZE
  );
}

const storage = figma.clientStorage;
let launched = false; // 已经运行过某个版本：出错兜底时不能再运行一遍
const safe = <T>(p: Promise<T>, fallback: T) => p.catch(() => fallback);

async function boot() {
  const [stored, bootRec] = await Promise.all([
    safe(storage.getAsync(PKG_KEY), undefined),
    safe(storage.getAsync(BOOT_KEY) as Promise<BootRecord | undefined>, undefined),
  ]);
  let pkg: UpdatePackage | null = isPackage(stored) && compareVersions(stored.version, __BUILTIN_VERSION__) > 0 ? stored : null;
  let fallback: string | undefined;

  // 上次启动这个新版本后界面一直没报平安：认为它坏了，删掉、退回内置版本
  if (pkg && bootRec && bootRec.version === pkg.version && bootRec.ok === false) {
    fallback = pkg.version;
    pkg = null;
  }
  // 内置版本已经不比下载的旧（用户重新安装了新包），或下载的坏了：清掉，省空间
  if (!pkg && stored !== undefined) {
    await safe(storage.deleteAsync(PKG_KEY), undefined);
    await safe(storage.deleteAsync(BOOT_KEY), undefined);
  }

  const env: UpdateEnv = {
    loader: LOADER_VERSION,
    builtin: __BUILTIN_VERSION__,
    running: __BUILTIN_VERSION__,
    source: 'builtin',
    cached: pkg ? pkg.version : null,
    manifest: __MANIFEST_SHA__,
    fallback,
  };

  let started = false;
  if (pkg) {
    await safe(storage.setAsync(BOOT_KEY, { version: pkg.version, ok: false } as BootRecord), undefined);
    try {
      // 新版本的主线程代码；__html__ 换成新版本的界面
      const run = new Function('__html__', pkg.app);
      launched = true;
      run(pkg.ui);
      started = true;
      env.running = pkg.version;
      env.source = 'update';
    } catch (err) {
      console.error('[热更新] 新版本启动失败，改用内置版本', err);
      env.fallback = pkg.version;
      env.cached = null;
      await safe(storage.deleteAsync(PKG_KEY), undefined);
      await safe(storage.deleteAsync(BOOT_KEY), undefined);
    }
  }
  if (!started) {
    launched = true;
    __rakoBuiltinApp(__html__);
  }

  listen(env);
}

function listen(env: UpdateEnv) {
  const post = (msg: UpdateMainToUI) => figma.ui.postMessage(msg);
  // 用 on 而不是 onmessage =：插件自己的 figma.ui.onmessage 照常工作，两边都只认自己的消息
  figma.ui.on('message', (msg: UpdateUIToMain) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('upd:')) return;
    if (msg.type === 'upd:hello') {
      if (env.source === 'update') storage.setAsync(BOOT_KEY, { version: env.running, ok: true } as BootRecord).catch(() => {});
      post({ type: 'upd:env', env });
    } else if (msg.type === 'upd:store') {
      const pkg = msg.pkg;
      if (!isPackage(pkg)) {
        post({ type: 'upd:store-failed', message: '新版本文件不完整' });
        return;
      }
      storage
        .setAsync(PKG_KEY, { version: pkg.version, app: pkg.app, ui: pkg.ui })
        .then(() => storage.deleteAsync(BOOT_KEY))
        .then(() => {
          env.cached = pkg.version;
          post({ type: 'upd:stored', version: pkg.version });
        })
        .catch((err) => post({ type: 'upd:store-failed', message: '保存新版本失败：' + (err?.message || err) }));
    } else if (msg.type === 'upd:restart') {
      figma.closePlugin(env.cached ? `已更新到 v${env.cached}，请重新打开插件（⌥⌘P / Ctrl+Alt+P 可快速重新运行）` : undefined);
    } else if (msg.type === 'upd:reset') {
      Promise.all([storage.deleteAsync(PKG_KEY), storage.deleteAsync(BOOT_KEY)])
        .catch(() => {})
        .then(() => {
          env.cached = null;
          post({ type: 'upd:env', env });
        });
    }
  });
}

boot().catch((err) => {
  console.error('[热更新] 启动器出错', err);
  if (launched) return;
  launched = true;
  try {
    __rakoBuiltinApp(__html__);
  } catch (e) {
    figma.closePlugin('插件启动失败：' + ((e as Error)?.message || e));
  }
});
