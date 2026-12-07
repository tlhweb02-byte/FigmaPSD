/**
 * PSD → Figma 导入的 UI ⇄ 主线程消息协议。
 *
 * 所有消息类型都带 `psdi:` 前缀，和原有的 Figma → PSD 导出消息（export-psd / status / error …）
 * 互不干扰：主线程 code.ts 按前缀分发，UI 端导入脚本只处理带前缀的消息。
 * 协议结构参考 psd-bridge 的 src/core/messages.ts（MIT）。
 */
import type { ImportReport, IRDocument, ReportItem } from './model';
import type { PlannedLayer } from './plan';
import type { ImportSettings } from './settings';
import type { FamilyStyles, FontMap, FontName } from './fonts';

export type DocInfo = Omit<IRDocument, 'layers'>;

export const MSG_PREFIX = 'psdi:';

/** 主线程对一个 PostScript 字体名的匹配结果。 */
export interface FontResolution {
  postScriptName: string;
  /** 匹配到的 Figma 字体；missing 时为建议替换字体（可能为 null）。 */
  font: FontName | null;
  /**
   * exact：按名称直接匹配；local：通过本机字体表（src/font-map.ts）反查匹配；
   * saved：使用上次记住的替换；missing：Figma 中找不到，需要用户确认替换字体。
   */
  source: 'exact' | 'local' | 'saved' | 'missing';
}

/** UI → 主线程 */
export type UIToMain =
  | { type: 'psdi:init' }
  | { type: 'psdi:save-settings'; settings: ImportSettings }
  | { type: 'psdi:save-font-map'; fontMap: FontMap }
  | { type: 'psdi:debug-tree'; text: string }
  /** 用 Figma 可用字体匹配 PSD 中的 PostScript 字体名；sample 用于给中文文字推荐中文字体。 */
  | { type: 'psdi:resolve-fonts'; fonts: { postScriptName: string; sample: string }[] }
  | {
      type: 'psdi:import-begin';
      doc: DocInfo;
      settings: ImportSettings;
      totalLayers: number;
      preflight: ReportItem[];
      /** 每个 PostScript 名最终使用的 Figma 字体 */
      fonts: Record<string, FontName>;
      /** 用户选择跳过的字体（使用默认字体并写入报告） */
      skippedFonts: string[];
    }
  /** 图层按文档顺序分批发送（父级在前，同级自下而上） */
  | { type: 'psdi:layers-batch'; layers: PlannedLayer[] }
  | { type: 'psdi:import-end'; report: ReportItem[] }
  | { type: 'psdi:import-abort'; message: string }
  | { type: 'psdi:select-node'; nodeId: string };

/** 主线程 → UI */
export type MainToUI =
  | { type: 'psdi:init'; settings: ImportSettings; fontMap: FontMap }
  | { type: 'psdi:fonts'; matches: FontResolution[]; families: FamilyStyles[]; fontMap: FontMap }
  | { type: 'psdi:batch-ack' }
  | { type: 'psdi:progress'; done: number; total: number; label: string }
  | { type: 'psdi:report'; report: ImportReport }
  | { type: 'psdi:error'; message: string };

/** 每批最多发送的图层数，保证大文件导入时界面仍能响应 */
export const LAYER_BATCH_SIZE = 20;
/** 每批最多携带的 PNG 字节数，避免几张超大图层同时占满内存 */
export const BATCH_BYTE_LIMIT = 48 * 1024 * 1024;
