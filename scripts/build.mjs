// 构建：
//   code.js  ← src/code.ts（Figma 主线程，含 PSD → Figma 导入的节点构建）
//   ui.html  ← src/ui.html + src/psd-import/ui/entry.ts 打包后内联
// Figma 以单个 HTML 字符串加载插件 UI，不能引用相对路径脚本，所以导入脚本必须内联进 ui.html。
import * as esbuild from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const PLACEHOLDER = '/*__PSD_IMPORT_BUNDLE__*/';

async function writeUiHtml(js) {
  const template = await readFile('src/ui.html', 'utf8');
  if (!template.includes(PLACEHOLDER)) throw new Error(`src/ui.html 缺少占位符 ${PLACEHOLDER}`);
  // 用函数做替换，避免打包结果里的 "$" 被当成替换模式
  const html = template.replace(PLACEHOLDER, () => js.replace(/<\/script/gi, '<\\/script'));
  await writeFile('ui.html', html);
  console.log(`[build] ui.html ${(html.length / 1024).toFixed(0)} KB  ${new Date().toLocaleTimeString()}`);
}

const inlineUi = {
  name: 'inline-ui',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      await writeUiHtml(result.outputFiles[0].text);
    });
  },
};

const codeOptions = {
  entryPoints: ['src/code.ts'],
  bundle: true,
  outfile: 'code.js',
  target: 'es2020',
  logLevel: 'info',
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
  plugins: [inlineUi],
};

if (watch) {
  const [code, ui] = await Promise.all([esbuild.context(codeOptions), esbuild.context(uiOptions)]);
  await Promise.all([code.watch(), ui.watch()]);
  console.log('[build] 监听中…（修改 src/ui.html 后请保存任意 .ts 触发重建）');
} else {
  await Promise.all([esbuild.build(codeOptions), esbuild.build(uiOptions)]);
}
