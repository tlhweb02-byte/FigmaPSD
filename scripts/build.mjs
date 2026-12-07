// 构建：
//   app.js   ← src/code.ts（Figma 主线程，含 PSD → Figma 导入的节点构建）；也是热更新下发的主线程代码
//   code.js  ← src/loader.ts（启动器）+ app.js（作为内置版本包在 __rakoBuiltinApp 里）；manifest 的 main 指向它
//   ui.html  ← src/ui.html + src/psd-import/ui/entry.ts 打包后内联
// Figma 以单个 HTML 字符串加载插件 UI，不能引用相对路径脚本，所以导入脚本必须内联进 ui.html。
// 热更新（src/update/）：rako.im 下发 app.js + ui.html，启动器存起来、下次打开时运行，见 README「热更新」。
import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const PLACEHOLDER = '/*__PSD_IMPORT_BUNDLE__*/';

const template = () => readFile('src/ui.html', 'utf8');

async function builtinVersion() {
  const m = (await template()).match(/const VERSION = 'v(\d+\.\d+\.\d+)'/);
  if (!m) throw new Error("src/ui.html 里找不到 const VERSION = 'vX.Y.Z'");
  return m[1];
}

async function writeUiHtml(js) {
  const html0 = await template();
  if (!html0.includes(PLACEHOLDER)) throw new Error(`src/ui.html 缺少占位符 ${PLACEHOLDER}`);
  // 用函数做替换，避免打包结果里的 "$" 被当成替换模式
  const html = html0.replace(PLACEHOLDER, () => js.replace(/<\/script/gi, '<\\/script'));
  await writeFile('ui.html', html);
  console.log(`[build] ui.html ${(html.length / 1024).toFixed(0)} KB  ${new Date().toLocaleTimeString()}`);
}

// app.js、启动器各自构建完后拼 code.js（watch 模式下任一方变化都重拼）
let appJs = null;
let loaderJs = null;
async function writeCodeJs() {
  if (appJs === null || loaderJs === null) return;
  const code = `(function () {\nfunction __rakoBuiltinApp(__html__) {\n${appJs}\n}\n${loaderJs}\n})();\n`;
  await writeFile('code.js', code);
  console.log(`[build] code.js ${(code.length / 1024).toFixed(0)} KB（启动器 + 内置 v${await builtinVersion()}）`);
}

const onEnd = (fn) => ({
  name: 'on-end',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      await fn(result.outputFiles[0].text);
    });
  },
});

const appOptions = {
  entryPoints: ['src/code.ts'],
  bundle: true,
  outfile: 'app.js',
  format: 'iife',
  target: 'es2020',
  write: false,
  logLevel: 'info',
  plugins: [onEnd(async (js) => {
    appJs = js;
    await writeFile('app.js', js);
    await writeCodeJs();
  })],
};

const manifestSha = createHash('sha256').update(await readFile('manifest.json')).digest('hex');
const loaderOptions = {
  entryPoints: ['src/loader.ts'],
  bundle: true,
  outfile: 'loader.js',
  format: 'iife',
  target: 'es2020',
  write: false,
  logLevel: 'info',
  // 内置版本号取自 src/ui.html 的 VERSION；改版本号后 watch 模式要重启
  define: {
    __BUILTIN_VERSION__: JSON.stringify(await builtinVersion()),
    __MANIFEST_SHA__: JSON.stringify(manifestSha),
  },
  plugins: [onEnd(async (js) => {
    loaderJs = js;
    await writeCodeJs();
  })],
};

const uiOptions = {
  entryPoints: ['src/psd-import/ui/entry.ts'],
  bundle: true,
  outfile: 'psd-import-ui.js',
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  minify: !watch,
  write: false,
  logLevel: 'info',
  plugins: [onEnd(writeUiHtml)],
};

if (watch) {
  const ctxs = await Promise.all([appOptions, loaderOptions, uiOptions].map((o) => esbuild.context(o)));
  await Promise.all(ctxs.map((c) => c.watch()));
  console.log('[build] 监听中…（修改 src/ui.html 后请保存任意 .ts 触发重建；改 manifest.json 或版本号后请重启）');
} else {
  await Promise.all([appOptions, loaderOptions, uiOptions].map((o) => esbuild.build(o)));
}
