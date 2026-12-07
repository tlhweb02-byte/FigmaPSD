/**
 * PSD → Figma 导入：主线程消息处理（只处理带 `psdi:` 前缀的消息）。
 * 负责设置/字体映射存储、字体匹配与加载、按批构建 Figma 节点。PSD 解析与像素编码在 UI 端完成。
 * 流程参考 psd-bridge 的 src/code.ts（MIT）。
 */
import { MSG_PREFIX, type MainToUI, type UIToMain } from '../core/messages';
import { FONT_MAP_KEY, normalizeSettings, SETTINGS_KEY } from '../core/settings';
import { groupFamilies, type FontMap } from '../core/fonts';
import { Importer } from './importer';
import { loadFonts } from './text';
import { buildCatalog, resolveFont } from './resolve-fonts';

let importer: Importer | null = null;

function post(msg: MainToUI) {
  figma.ui.postMessage(msg);
}

async function savedFontMap(): Promise<FontMap> {
  return ((await figma.clientStorage.getAsync(FONT_MAP_KEY)) as FontMap | undefined) ?? {};
}

async function resolveFonts(fonts: { postScriptName: string; sample: string }[]) {
  // 每次重新读取字体列表：用户安装/启用新字体后点「重新检测」即可生效
  const available = (await figma.listAvailableFontsAsync()).map((f) => f.fontName);
  const catalog = buildCatalog(available);
  const fontMap = await savedFontMap();
  post({
    type: 'psdi:fonts',
    matches: fonts.map((f) => resolveFont(f.postScriptName, f.sample, catalog, fontMap)),
    families: groupFamilies(available),
    fontMap,
  });
}

async function selectNode(id: string) {
  const node = await figma.getNodeByIdAsync(id);
  if (!node || node.removed || node.type === 'DOCUMENT' || node.type === 'PAGE') {
    figma.notify('该图层已不在文件中。');
    return;
  }
  let page: BaseNode | null = node;
  while (page && page.type !== 'PAGE') page = page.parent;
  if (page && page !== figma.currentPage) await figma.setCurrentPageAsync(page as PageNode);
  figma.currentPage.selection = [node as SceneNode];
  figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
}

async function handle(msg: UIToMain) {
  switch (msg.type) {
    case 'psdi:init':
      post({
        type: 'psdi:init',
        settings: normalizeSettings(await figma.clientStorage.getAsync(SETTINGS_KEY)),
        fontMap: await savedFontMap(),
      });
      break;
    case 'psdi:save-settings':
      await figma.clientStorage.setAsync(SETTINGS_KEY, normalizeSettings(msg.settings));
      break;
    case 'psdi:save-font-map':
      await figma.clientStorage.setAsync(FONT_MAP_KEY, msg.fontMap);
      break;
    case 'psdi:debug-tree':
      console.log(`[PSD→Figma] 解析得到的图层树\n${msg.text}`);
      break;
    case 'psdi:resolve-fonts':
      await resolveFonts(msg.fonts);
      break;
    case 'psdi:import-begin': {
      importer?.abort();
      importer = null;
      post({ type: 'psdi:progress', done: 0, total: msg.totalLayers, label: '正在加载字体…' });
      // 所有字体一次性预加载；未加载的字体在设置文字时会抛错
      const fonts = await loadFonts(msg.fonts, msg.skippedFonts);
      importer = new Importer(msg.doc, msg.settings, msg.totalLayers, [...msg.preflight, ...fonts.report], fonts.resolved);
      post({ type: 'psdi:progress', done: 0, total: msg.totalLayers, label: '正在放置图层…' });
      break;
    }
    case 'psdi:layers-batch': {
      if (!importer) throw new Error('导入尚未开始。');
      importer.addBatch(msg.layers);
      const { done, total } = importer;
      post({ type: 'psdi:progress', done, total, label: `正在放置图层 ${done} / ${total}` });
      post({ type: 'psdi:batch-ack' });
      break;
    }
    case 'psdi:import-end': {
      if (!importer) throw new Error('导入尚未开始。');
      const report = importer.finish(msg.report);
      importer = null;
      post({ type: 'psdi:report', report });
      figma.notify(`PSD 导入完成：${report.imported} 个图层`);
      break;
    }
    case 'psdi:import-abort':
      importer?.abort();
      importer = null;
      break;
    case 'psdi:select-node':
      await selectNode(msg.nodeId);
      break;
  }
}

// 严格按顺序处理：import-begin 要等字体加载完，之后的图层批次不能抢先执行
let queue: Promise<void> = Promise.resolve();

/** 是 PSD 导入消息则处理并返回 true，否则返回 false（交给原有导出逻辑）。 */
export function handleImportMessage(msg: { type?: unknown }): boolean {
  if (typeof msg?.type !== 'string' || !msg.type.startsWith(MSG_PREFIX)) return false;
  const m = msg as UIToMain;
  queue = queue.then(async () => {
    try {
      await handle(m);
    } catch (err) {
      console.error('[PSD→Figma]', err);
      if (m.type.startsWith('psdi:import') || m.type === 'psdi:layers-batch') {
        importer?.abort();
        importer = null;
      }
      post({ type: 'psdi:error', message: err instanceof Error ? err.message : String(err) });
    }
  });
  return true;
}
