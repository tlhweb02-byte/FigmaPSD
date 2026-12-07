/**
 * Figma 插件核心主进程 (src/code.ts)
 */

import { handleExportPSD } from './exporter';
import { handleImportMessage } from './psd-import/main';
import { handleAccountMessage } from './account/main';

figma.showUI(__html__, { width: 420, height: 640, themeColors: true });

// 用户上次使用的导出设置（倍率 / 图层结构 / ZIP），跨会话记忆
const SETTINGS_KEY = "figma2psd-settings";

figma.clientStorage
  .getAsync(SETTINGS_KEY)
  .then((settings) => {
    if (settings) figma.ui.postMessage({ type: "settings", settings });
  })
  .catch(() => {});

function updateSelection(): void {
  const selection = figma.currentPage.selection;
  const artboards = [];

  for (const node of selection) {
    if (
      node.type === "FRAME" ||
      node.type === "COMPONENT" ||
      node.type === "INSTANCE" ||
      node.type === "SECTION" ||
      node.type === "GROUP"
    ) {
      artboards.push({
        id: node.id,
        name: node.name,
        type: node.type,
        width: Math.round(node.width),
        height: Math.round(node.height)
      });
    }
  }

  figma.ui.postMessage({
    type: "selection-changed",
    artboards: artboards,
    hasSelection: artboards.length > 0
  });
}

figma.on("selectionchange", () => {
  updateSelection();
});

updateSelection();

figma.ui.onmessage = async (msg: any) => {
  // rako.im 账号（acct: 前缀）、PSD → Figma 导入（psdi: 前缀）的消息由各自模块处理
  if (handleAccountMessage(msg)) return;
  if (handleImportMessage(msg)) return;

  if (msg.type === "get-selection") {
    updateSelection();
  } else if (msg.type === "save-settings") {
    figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings).catch(() => {});
  } else if (msg.type === "export-psd") {
    try {
      await handleExportPSD(msg.nodeId, msg.scale, msg.exportMode);
    } catch (err: any) {
      figma.ui.postMessage({
        type: "error",
        message: "导出过程发生错误: " + (err.message || err)
      });
    }
  }
};
