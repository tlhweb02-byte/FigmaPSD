// 移植自 psd-bridge（MIT，Copyright (c) 2026 Midwood Road LLC）https://github.com/rhettjthomas/psd-bridge @5248dc4
// 许可证全文见 src/psd-import/LICENSE-psd-bridge；本项目的改动：报告文案汉化、接入「浣客·图层搬家」消息协议。
export interface ImportSettings {
  editableText: boolean;
  editableVectors: boolean;
  importHidden: boolean;
  rebuildShadows: boolean;
  flattenGroups: boolean;
}

export const DEFAULT_SETTINGS: ImportSettings = {
  editableText: true,
  editableVectors: true,
  importHidden: true,
  rebuildShadows: true,
  flattenGroups: false,
};

export const SETTINGS_KEY = 'figma2psd-import-settings';
export const FONT_MAP_KEY = 'figma2psd-import-font-map';

/** Merge stored settings over defaults, ignoring unknown or mistyped keys. */
export function normalizeSettings(stored: unknown): ImportSettings {
  const out = { ...DEFAULT_SETTINGS };
  if (stored && typeof stored === 'object') {
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof ImportSettings)[]) {
      const v = (stored as Record<string, unknown>)[key];
      if (typeof v === 'boolean') out[key] = v;
    }
  }
  return out;
}
