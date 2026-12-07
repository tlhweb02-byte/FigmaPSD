/**
 * PSD → Figma 导入端到端验证（Node，无需 Figma）。
 *
 * 模拟 UI 端：ag-psd 读取 PSD → psdToIR → planImport → 逐层解码像素（PNG 编码用原始字节代替）
 * 再通过真实的 psdi: 消息协议驱动主线程 handleImportMessage，最后检查 Figma 模拟节点树。
 *
 * 运行：node test-env/validate-psd-import.js
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  getLayerImageData,
  getLayerMaskImageData,
  getLayerRealMaskImageData,
  initializeCanvas,
  readPsd,
  writePsd,
  type Layer,
  type Psd,
} from 'ag-psd';
import { installFigmaMock, type MockNode } from './figma-mock';
import { handleImportMessage } from '../../src/psd-import/main';
import { psdToIR } from '../../src/psd-import/core/psd-reader';
import { planImport } from '../../src/psd-import/core/plan';
import { DEFAULT_SETTINGS, type ImportSettings } from '../../src/psd-import/core/settings';
import { collectFontUsage, type FontName } from '../../src/psd-import/core/fonts';
import { enableCmykReading } from '../../src/psd-import/core/color-modes';
import type { FontResolution, MainToUI } from '../../src/psd-import/core/messages';
import type { ImportReport, ReportItem } from '../../src/psd-import/core/model';
import { buildCatalog, resolveFont } from '../../src/psd-import/main/resolve-fonts';

const ROOT = process.env.REPO_ROOT ?? process.cwd();

const FIGMA_FONTS: FontName[] = [
  { family: 'Inter', style: 'Regular' },
  { family: 'Inter', style: 'Bold' },
  { family: 'Source Han Sans CN', style: 'Regular' },
  { family: 'Source Han Sans CN', style: 'Medium' },
  { family: 'Source Han Sans CN', style: 'Bold' },
  { family: 'PingFang SC', style: 'Regular' },
  { family: 'PingFang SC', style: 'Semibold' },
  { family: 'Microsoft YaHei', style: 'Regular' },
  { family: 'Microsoft YaHei', style: 'Bold' },
  { family: 'Agency FB', style: 'Regular' },
];

let failures = 0;
let checks = 0;
function check(cond: unknown, msg: string) {
  checks++;
  if (!cond) {
    failures++;
    console.log(`  ✗ ${msg}`);
  }
}
function near(a: number, b: number, eps = 0.01) {
  return Math.abs(a - b) <= eps;
}

const mock = installFigmaMock(FIGMA_FONTS);
const tick = () => new Promise((r) => setTimeout(r, 0));

async function waitFor<T extends MainToUI['type']>(type: T): Promise<Extract<MainToUI, { type: T }>> {
  for (let i = 0; i < 500; i++) {
    const idx = mock.messages.findIndex((m) => (m as MainToUI).type === type || (m as MainToUI).type === 'psdi:error');
    if (idx >= 0) {
      const [m] = mock.messages.splice(idx, 1) as MainToUI[];
      if (m.type === 'psdi:error') throw new Error(`主线程报错：${m.message}`);
      return m as Extract<MainToUI, { type: T }>;
    }
    await tick();
  }
  throw new Error(`等待 ${type} 超时`);
}

/** 模拟 UI 端的完整导入流程，返回导入报告。 */
async function importPsd(buffer: Uint8Array, fileName: string, settings: ImportSettings = DEFAULT_SETTINGS) {
  mock.messages.length = 0;
  // 预检 + 字体匹配
  const pre = psdToIR(readPsd(buffer, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true }), fileName);
  const usage = collectFontUsage(pre.doc.layers);
  let matches: FontResolution[] = [];
  if (usage.length) {
    handleImportMessage({ type: 'psdi:resolve-fonts', fonts: usage.map((u) => ({ postScriptName: u.postScriptName, sample: u.sample })) } as never);
    matches = (await waitFor('psdi:fonts')).matches;
  }
  const fonts: Record<string, FontName> = {};
  for (const m of matches) if (m.font) fonts[m.postScriptName] = m.font;

  // 正式导入
  const psd = readPsd(buffer, { skipCompositeImageData: true, skipThumbnail: true, useRawData: true });
  const { doc, report: readReport, sources } = psdToIR(psd, fileName);
  const plan = planImport(doc, settings);
  const { layers: _all, ...docInfo } = doc;
  const encodeReport: ReportItem[] = [];
  handleImportMessage({
    type: 'psdi:import-begin',
    doc: docInfo,
    settings,
    totalLayers: plan.layers.length,
    preflight: [...readReport, ...plan.report],
    fonts,
    skippedFonts: [],
  } as never);

  const fakePng = (d: { data: ArrayLike<number> }) => Uint8Array.from(Array.prototype.slice.call(d.data, 0, 64).concat([1]));
  for (let i = 0; i < plan.layers.length; i += 7) {
    const batch = plan.layers.slice(i, i + 7);
    for (const layer of batch) {
      const src = layer.action === 'clip' ? undefined : (sources[layer.id] as Layer);
      if (!src) continue;
      if (layer.action === 'raster') {
        const px = getLayerImageData(src);
        if (px) layer.image = { width: px.width, height: px.height, png: fakePng(px) };
        else encodeReport.push({ level: 'skipped', layerName: layer.name, reason: 'no pixels' });
      }
      if (layer.mask && (layer.action !== 'raster' || layer.image?.png)) {
        const px = layer.mask.source === 'realMask' ? getLayerRealMaskImageData(src) : getLayerMaskImageData(src);
        layer.mask = { ...layer.mask, image: { width: px?.width ?? 1, height: px?.height ?? 1, png: px ? fakePng(px) : new Uint8Array([0]) } };
      }
    }
    // 结构化克隆，模拟 postMessage
    handleImportMessage({ type: 'psdi:layers-batch', layers: structuredClone(batch) } as never);
    await waitFor('psdi:batch-ack');
  }
  handleImportMessage({ type: 'psdi:import-end', report: encodeReport } as never);
  const { report } = await waitFor('psdi:report');
  return { report, plan, matches, roots: (mock.figma as { currentPage: { selection: MockNode[] } }).currentPage.selection };
}

function walk(n: MockNode, fn: (n: MockNode, depth: number) => void, depth = 0) {
  fn(n, depth);
  for (const c of n.children) walk(c, fn, depth + 1);
}
function find(root: MockNode, pred: (n: MockNode) => boolean): MockNode | undefined {
  let hit: MockNode | undefined;
  walk(root, (n) => {
    if (!hit && pred(n)) hit = n;
  });
  return hit;
}
function dump(root: MockNode) {
  const lines: string[] = [];
  walk(root, (n, d) =>
    lines.push(`${'  '.repeat(d)}${n.type} "${n.name}" (${round(n.x)},${round(n.y)} ${round(n.width)}×${round(n.height)})${n.isMask ? ' mask' : ''}${n.visible ? '' : ' hidden'}${n.type === 'TEXT' ? ` "${n.characters}"` : ''}`),
  );
  return lines.join('\n');
}
const round = (v: number) => Math.round(v * 100) / 100;
const failedPlacement = (r: ImportReport) => r.items.filter((i) => /放置失败|Failed/.test(i.reason));

// =====================================================================
// 1. 字体匹配
// =====================================================================
function testFonts() {
  console.log('▶ 字体匹配');
  const cat = buildCatalog(FIGMA_FONTS);
  const r = (ps: string, sample = '') => resolveFont(ps, sample, cat, {});
  let m = r('SourceHanSansCN-Medium');
  check(m.source === 'exact' && m.font?.family === 'Source Han Sans CN' && m.font.style === 'Medium', `SourceHanSansCN-Medium 应精确匹配，得到 ${JSON.stringify(m)}`);
  m = r('MicrosoftYaHei-Bold');
  check(m.source !== 'missing' && m.font?.family === 'Microsoft YaHei' && m.font.style === 'Bold', `MicrosoftYaHei-Bold 应匹配到微软雅黑 Bold，得到 ${JSON.stringify(m)}`);
  m = r('AgencyFB-Reg');
  check(m.source === 'local' && m.font?.family === 'Agency FB' && m.font.style === 'Regular', `AgencyFB-Reg 应通过本机字体表反查匹配，得到 ${JSON.stringify(m)}`);
  m = r('SourceHanSansCN-Heavy', '你好');
  check(m.source === 'missing' && m.font?.family === 'Source Han Sans CN' && m.font.style === 'Bold', `缺失字重应推荐同族最接近字重，得到 ${JSON.stringify(m)}`);
  m = r('FZLTHJW--GB1-0', '方正兰亭');
  check(m.source === 'missing' && m.font?.family === 'PingFang SC', `缺失的中文字体应推荐中文字体，得到 ${JSON.stringify(m)}`);
  m = r('Futura-Bold', 'Hello');
  check(m.source === 'missing' && m.font?.family === 'Inter' && m.font.style === 'Bold', `缺失的西文字体应推荐 Inter 同字重，得到 ${JSON.stringify(m)}`);
  m = resolveFont('Futura-Bold', '', cat, { 'Futura-Bold': { family: 'Agency FB', style: 'Regular' } });
  check(m.source === 'saved' && m.font?.family === 'Agency FB', `记住的替换应优先使用，得到 ${JSON.stringify(m)}`);
}

// =====================================================================
// 2. 仓库里由本插件导出的 PSD（往返：Figma → PSD → Figma）
// =====================================================================
async function testRoundTrip(file: string) {
  console.log(`▶ 往返导入 ${file}`);
  const buf = readFileSync(path.join(ROOT, file));
  const psd = readPsd(buf, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  const { report, roots } = await importPsd(buf, path.basename(file));
  check(failedPlacement(report).length === 0, `不应有放置失败：${JSON.stringify(failedPlacement(report))}`);
  const root = roots[0];
  check(root && root.type === 'FRAME' && root.width === psd.width && root.height === psd.height, `根 Frame 应为文档尺寸 ${psd.width}×${psd.height}`);

  const texts: Layer[] = [];
  const all: Layer[] = [];
  const collect = (ls: Layer[] | undefined) => (ls ?? []).forEach((l) => (all.push(l), l.text && texts.push(l), collect(l.children)));
  collect(psd.children);
  for (const t of texts) {
    const node = find(root, (n) => n.type === 'TEXT' && n.name === t.name);
    check(node, `文字图层「${t.name}」应成为 TEXT 节点`);
    if (!node) continue;
    check(node.characters === t.text!.text.replace(/\r/g, '\n'), `「${t.name}」文字内容应一致`);
    const size = node.rangeValue('fontSize') as number;
    check(near(size, t.text!.style!.fontSize!, 0.01), `「${t.name}」字号应为 ${t.text!.style!.fontSize}，得到 ${size}`);
    const font = node.rangeValue('fontName') as FontName;
    check(font && font.family !== 'Inter', `「${t.name}」字体应匹配到 PSD 字体 ${t.text!.style!.font?.name}，得到 ${JSON.stringify(font)}`);
    if (t.right! > t.left! && t.bottom! > t.top!) {
      // 有像素范围：字形顶部应落在 PSD 图层像素顶部
      const ink = node.absoluteRenderBounds!;
      check(near(ink.y - root.y, t.top!, 0.02), `「${t.name}」字形顶部应对齐 PSD 图层顶部 ${t.top}，得到 ${round(ink.y - root.y)}`);
    } else {
      // 没有像素范围（如未附带预览像素的 PSD）：按 transform 基线估算，文本框顶 ≈ 基线 - 0.9em
      const ty = t.text!.transform![5];
      const top = node.absoluteTransform[1][2] - root.y;
      check(near(top, ty - 0.9 * t.text!.style!.fontSize!, 0.02), `「${t.name}」无像素范围时应按基线 ${ty} 定位，得到框顶 ${round(top)}`);
    }
  }
  for (const l of all.filter((x) => !x.children && !x.text)) {
    const node = find(root, (n) => n.name === l.name && n.type === 'RECTANGLE');
    check(node, `位图图层「${l.name}」应成为带图片填充的矩形`);
    if (node) {
      const abs = node.absoluteTransform;
      check(near(abs[0][2] - root.x, l.left!) && near(abs[1][2] - root.y, l.top!), `「${l.name}」位置应为 (${l.left},${l.top})，得到 (${abs[0][2] - root.x},${abs[1][2] - root.y})`);
      check((node.fills[0] as { type: string })?.type === 'IMAGE', `「${l.name}」应为图片填充`);
    }
  }
  for (const g of all.filter((x) => x.children)) {
    check(find(root, (n) => n.type === 'GROUP' && n.name === g.name), `组「${g.name}」应成为 GROUP`);
  }
  return root;
}

// =====================================================================
// 3. 合成 PSD：形状 / 蒙版 / 剪贴 / 阴影 / 多样式文字 / 隐藏层 / 调整层
// =====================================================================
function solid(w: number, h: number, rgba: [number, number, number, number]) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width: w, height: h, data };
}
function rectKnots(l: number, t: number, r: number, b: number) {
  return [
    [l, t],
    [r, t],
    [r, b],
    [l, b],
  ].map(([x, y]) => ({ linked: true, points: [x, y, x, y, x, y] }));
}

function syntheticPsd(): Psd {
  return {
    width: 300,
    height: 200,
    children: [
      { name: '背景', left: 0, top: 0, imageData: solid(300, 200, [240, 240, 240, 255]) },
      {
        name: '圆角矩形',
        left: 20,
        top: 20,
        right: 120,
        bottom: 80,
        imageData: solid(100, 60, [255, 0, 0, 255]),
        vectorFill: { type: 'color', color: { r: 255, g: 0, b: 0 } },
        vectorMask: { paths: [{ open: false, fillRule: 'non-zero', knots: rectKnots(20, 20, 120, 80) }] },
        vectorOrigination: {
          keyDescriptorList: [
            {
              keyOriginType: 2,
              keyOriginRRectRadii: { topLeft: { units: 'Pixels', value: 8 }, topRight: { units: 'Pixels', value: 8 }, bottomRight: { units: 'Pixels', value: 8 }, bottomLeft: { units: 'Pixels', value: 8 } },
              keyOriginShapeBoundingBox: { top: { units: 'Pixels', value: 20 }, left: { units: 'Pixels', value: 20 }, bottom: { units: 'Pixels', value: 80 }, right: { units: 'Pixels', value: 120 } },
              keyOriginBoxCorners: [
                { x: 20, y: 20 },
                { x: 120, y: 20 },
                { x: 120, y: 80 },
                { x: 20, y: 80 },
              ],
              transform: [1, 0, 0, 1, 0, 0],
            },
          ],
        },
        effects: {
          dropShadow: [{ enabled: true, color: { r: 0, g: 0, b: 0 }, opacity: 0.5, angle: 90, distance: { units: 'Pixels', value: 4 }, size: { units: 'Pixels', value: 10 }, choke: { units: 'Pixels', value: 0 }, blendMode: 'multiply', useGlobalLight: false }],
        },
      },
      {
        name: '三角形',
        left: 150,
        top: 20,
        right: 210,
        bottom: 80,
        imageData: solid(60, 60, [0, 0, 255, 255]),
        vectorFill: { type: 'color', color: { r: 0, g: 0, b: 255 } },
        vectorMask: {
          paths: [{ open: false, fillRule: 'non-zero', knots: [[180, 20], [210, 80], [150, 80]].map(([x, y]) => ({ linked: true, points: [x, y, x, y, x, y] })) }],
        },
      },
      {
        name: '组',
        opened: true,
        children: [
          {
            name: '照片',
            left: 20,
            top: 100,
            imageData: solid(80, 60, [0, 128, 0, 255]),
            mask: { left: 20, top: 100, right: 100, bottom: 160, defaultColor: 0, imageData: solid(80, 60, [255, 255, 255, 255]) },
          },
          { name: '被剪贴的层', left: 30, top: 110, imageData: solid(40, 30, [255, 255, 0, 255]), clipping: true },
        ],
      },
      {
        name: '标题',
        left: 130,
        top: 132,
        imageData: solid(90, 22, [0, 0, 0, 255]),
        text: {
          text: '你好 World',
          transform: [1, 0, 0, 1, 130, 150],
          style: { font: { name: 'SourceHanSansCN-Bold' }, fontSize: 24, fillColor: { r: 0, g: 0, b: 0 } },
          styleRuns: [
            { length: 3, style: { font: { name: 'SourceHanSansCN-Bold' }, fontSize: 24, fillColor: { r: 255, g: 0, b: 0 } } },
            { length: 5, style: { font: { name: 'Inter-Regular' }, fontSize: 18, fillColor: { r: 0, g: 0, b: 255 }, tracking: 50 } },
          ],
        },
      },
      { name: '隐藏层', hidden: true, left: 250, top: 150, imageData: solid(20, 20, [0, 0, 0, 255]) },
    ],
  } as Psd;
}

async function testSynthetic() {
  console.log('▶ 合成 PSD（形状/蒙版/剪贴/阴影/多样式文字/隐藏层）');
  const buf = new Uint8Array(writePsd(syntheticPsd(), { noBackground: true }));
  const { report, roots } = await importPsd(buf, 'synthetic.psd');
  const root = roots[0];
  check(failedPlacement(report).length === 0, `不应有放置失败：${JSON.stringify(failedPlacement(report))}`);

  const rr = find(root, (n) => n.name === '圆角矩形' && n.type === 'RECTANGLE');
  check(rr, '圆角矩形应成为原生 RECTANGLE');
  if (rr) {
    check(rr.x === 20 && rr.y === 20 && rr.width === 100 && rr.height === 60, `圆角矩形位置尺寸应为 20,20 100×60，得到 ${rr.x},${rr.y} ${rr.width}×${rr.height}`);
    check(rr.topLeftRadius === 8 && rr.bottomRightRadius === 8, `圆角应为 8，得到 ${rr.topLeftRadius}`);
    const fill = rr.fills[0] as { type: string; color: { r: number } };
    check(fill?.type === 'SOLID' && near(fill.color.r, 1), '圆角矩形应为红色纯色填充');
    const fx = rr.effects[0] as { type: string; offset: { x: number; y: number }; radius: number };
    check(fx?.type === 'DROP_SHADOW' && near(fx.offset.y, 4) && near(fx.offset.x, 0) && near(fx.radius, 10), `投影应还原（y=4, blur=10），得到 ${JSON.stringify(fx)}`);
  }

  const tri = find(root, (n) => n.name === '三角形');
  check(tri?.type === 'VECTOR', `三角形应成为 VECTOR，得到 ${tri?.type}`);
  if (tri) check(near(tri.x, 150) && near(tri.y, 20) && near(tri.width, 60) && near(tri.height, 60), `三角形位置应为 150,20 60×60，得到 ${tri.x},${tri.y} ${tri.width}×${tri.height}`);

  const photo = find(root, (n) => n.type === 'GROUP' && n.name === '照片');
  check(photo && photo.children[0]?.isMask && photo.children[0].maskType === 'LUMINANCE', '带图层蒙版的「照片」应成为 [亮度蒙版, 内容] 组');
  const clip = find(root, (n) => n.type === 'GROUP' && /剪贴组/.test(n.name));
  check(clip && clip.children[0]?.isMask && clip.children[0].name === '剪贴形状', '剪贴蒙版应生成以基底副本为蒙版的组');
  check(clip && find(clip, (n) => n.name === '被剪贴的层'), '被剪贴的层应在剪贴组内');

  const title = find(root, (n) => n.type === 'TEXT' && n.name === '标题');
  check(title, '文字「标题」应成为 TEXT');
  if (title) {
    const names = title.ranges.filter((r) => r.kind === 'fontName').map((r) => `${r.start}-${r.end}:${(r.value as FontName).family} ${(r.value as FontName).style}`);
    check(names.includes('0-3:Source Han Sans CN Bold') && names.includes('3-8:Inter Regular'), `应按样式段设置字体，得到 ${names.join(', ')}`);
    const ls = title.ranges.find((r) => r.kind === 'letterSpacing')?.value as { value: number };
    check(ls && near(ls.value, 5), `字距 50/1000em 应转为 5%，得到 ${JSON.stringify(ls)}`);
    const ink = title.absoluteRenderBounds!;
    check(near(ink.x - root.x, 130, 0.02) && near(ink.y - root.y, 132, 0.02), `文字字形应对齐 PSD 像素范围 (130,132)，得到 (${round(ink.x - root.x)},${round(ink.y - root.y)})`);
  }

  const hidden = find(root, (n) => n.name === '隐藏层');
  check(hidden && hidden.visible === false, '隐藏层应导入且保持隐藏');

  // 关闭「导入隐藏图层」「可编辑文字」「可编辑形状」
  const off = await importPsd(buf, 'synthetic.psd', { ...DEFAULT_SETTINGS, importHidden: false, editableText: false, editableVectors: false });
  const root2 = off.roots[0];
  check(!find(root2, (n) => n.name === '隐藏层'), '关闭「导入隐藏图层」后不应导入隐藏层');
  check(find(root2, (n) => n.name === '标题')?.type === 'RECTANGLE', '关闭「可编辑文字」后文字应作为图片导入');
  check(find(root2, (n) => n.name === '圆角矩形')?.type === 'RECTANGLE' && (find(root2, (n) => n.name === '圆角矩形')!.fills[0] as { type: string }).type === 'IMAGE', '关闭「可编辑形状」后形状应作为图片导入');
  return root;
}

// =====================================================================
// 4. 多画板：每个画板成为独立的顶层 Frame
// =====================================================================
async function testArtboards() {
  console.log('▶ 多画板 PSD');
  const psd: Psd = {
    width: 500,
    height: 300,
    children: [
      { name: '画板 A', artboard: { rect: { left: 0, top: 0, right: 200, bottom: 300 }, backgroundType: 1 }, children: [{ name: 'A 内容', left: 10, top: 10, imageData: solid(50, 50, [255, 0, 0, 255]) }] },
      { name: '画板 B', artboard: { rect: { left: 300, top: 0, right: 500, bottom: 300 }, backgroundType: 1 }, children: [{ name: 'B 内容', left: 310, top: 20, imageData: solid(50, 50, [0, 0, 255, 255]) }] },
    ],
  } as Psd;
  const buf = new Uint8Array(writePsd(psd, { noBackground: true }));
  const { roots } = await importPsd(buf, 'artboards.psd');
  check(roots.length === 2 && roots.every((r) => r.type === 'FRAME' && r.parent?.type === 'PAGE'), `应生成 2 个顶层画板 Frame，得到 ${roots.length}`);
  const b = roots.find((r) => r.name === '画板 B');
  check(b && b.width === 200 && b.height === 300, '画板 B 尺寸应为 200×300');
  const bc = b && find(b, (n) => n.name === 'B 内容');
  check(bc && bc.x === 10 && bc.y === 20, `画板内图层应换算为画板内坐标 (10,20)，得到 (${bc?.x},${bc?.y})`);
}

// =====================================================================
// 5. 真实 PS 文件的文字框数据（TextFrameSet → text.textPath）
//    Photoshop 为点文字、段落文字、路径文字都会记录文字框，ag-psd 一律写到 textPath；
//    只有路径文字（type 2）才应栅格化，否则真实 PSD 的文字全部变成图片。
// =====================================================================
function testTextFrames() {
  console.log('▶ 真实 PS 文字框（textPath）');
  const textLayer = (name: string, type: number | undefined, shapeType: 'point' | 'box') =>
    ({
      name,
      left: 10,
      top: 10,
      right: 110,
      bottom: 40,
      text: {
        text: name,
        transform: [1, 0, 0, 1, 10, 34],
        shapeType,
        boxBounds: shapeType === 'box' ? [0, 0, 100, 30] : undefined,
        style: { font: { name: 'SourceHanSansCN-Medium' }, fontSize: 24 },
        warp: { style: 'none', value: 0, perspective: 0, perspectiveOther: 0, rotate: 'horizontal' },
        textPath: type === undefined ? undefined : { data: { type, frameMatrix: [1, 0, 0, 1, 0, 0], textRange: [-1, -1], pathData: {} } },
      },
    }) as Layer;
  const psd = {
    width: 200,
    height: 100,
    children: [textLayer('点文字', 0, 'point'), textLayer('段落文字', 1, 'box'), textLayer('路径文字', 2, 'point'), textLayer('无文字框', undefined, 'point')],
  } as Psd;
  const { doc } = psdToIR(psd, 'frames.psd');
  const plan = planImport(doc, DEFAULT_SETTINGS);
  const action = (n: string) => plan.layers.find((l) => l.name === n)?.action;
  check(action('点文字') === 'text', `点文字（type 0）应为可编辑文字，得到 ${action('点文字')}`);
  check(action('段落文字') === 'text', `段落文字（type 1）应为可编辑文字，得到 ${action('段落文字')}`);
  check(action('无文字框') === 'text', `没有文字框数据时应为可编辑文字，得到 ${action('无文字框')}`);
  check(action('路径文字') === 'raster', `路径文字（type 2）应作为像素导入，得到 ${action('路径文字')}`);
}

async function main() {
  enableCmykReading();
  // Node 没有 canvas：像素解码只需要 ImageData 容器，createCanvas 不应被调用
  initializeCanvas(
    () => {
      throw new Error('测试环境不支持 canvas');
    },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData,
  );
  testFonts();
  testTextFrames();
  const sample = await testRoundTrip('sample-output.psd');
  console.log(dump(sample).replace(/^/gm, '    '));
  await testRoundTrip('test-env/out/position-cjk-center.psd');
  await testRoundTrip('test-env/out/merge-e2e.psd');
  await testRoundTrip('test-env/out/position-box.psd');
  const syn = await testSynthetic();
  console.log(dump(syn).replace(/^/gm, '    '));
  await testArtboards();
  console.log(`\n${checks - failures}/${checks} 项通过${failures ? `，${failures} 项失败` : ''}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
