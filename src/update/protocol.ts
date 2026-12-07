/**
 * 热更新：启动器（src/loader.ts，打进 code.js，以后不再变）与插件界面之间的消息（upd: 前缀）。
 *
 * 启动器每次打开插件时，在「内置版本」和「已下载的新版本」里挑版本号更高的运行；
 * 界面负责检查、下载、校验新版本，交给启动器存进 figma.clientStorage，重启插件后生效。
 *
 * 这份协议由已经装到用户电脑上的启动器实现，只能加字段、不能改已有字段的含义。
 */
export const UPDATE_PREFIX = 'upd:';

/** 启动器协议版本：启动器有不兼容的改动时加 1（新版本可以据此要求重新安装） */
export const LOADER_VERSION = 1;

/** 下载好的新版本（存在 figma.clientStorage） */
export interface UpdatePackage {
  version: string; // 不带 v，如 1.9.1
  app: string; // 主线程代码（构建产物 app.js）
  ui: string; // 界面（构建产物 ui.html）
}

export interface UpdateEnv {
  loader: number; // LOADER_VERSION
  builtin: string; // 安装包自带的版本
  running: string; // 当前运行的版本
  source: 'builtin' | 'update';
  cached: string | null; // 已下载、还没生效（或正在运行）的新版本
  manifest: string; // 安装包 manifest.json 的 SHA-256：新版本改了 manifest（如联网权限）就只能重新下载安装
  fallback?: string; // 上次运行新版本失败、已退回内置版本时，失败的那个版本号
}

export type UpdateUIToMain =
  | { type: 'upd:hello' } // 界面已加载：顺便告诉启动器「这个版本能正常启动」
  | { type: 'upd:store'; pkg: UpdatePackage }
  | { type: 'upd:restart' }
  | { type: 'upd:reset' }; // 删除下载的新版本，下次打开回到内置版本

export type UpdateMainToUI =
  | { type: 'upd:env'; env: UpdateEnv }
  | { type: 'upd:stored'; version: string }
  | { type: 'upd:store-failed'; message: string };

/** 比较版本号 a、b（1.9.0 这种格式，可带 v）：a 新返回正数 */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
