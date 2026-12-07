// PSD → Figma 导入端到端验证入口：用 esbuild 打包 test-env/psd-import/validate.ts 后在 Node 中运行。
// 用法：node test-env/validate-psd-import.js
const esbuild = require('esbuild');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.join(os.tmpdir(), `validate-psd-import-${process.pid}.js`);
esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'psd-import', 'validate.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  outfile: out,
  logLevel: 'warning',
});
try {
  execFileSync(process.execPath, [out], { stdio: 'inherit', env: { ...process.env, REPO_ROOT: path.resolve(__dirname, '..') } });
} catch (e) {
  process.exit(e.status || 1);
}
