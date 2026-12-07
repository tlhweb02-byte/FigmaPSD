/**
 * PSD 字体（PostScript 名）→ Figma 字体。纯函数，主线程调用，Node 测试也可直接使用。
 *
 * 匹配顺序：
 * 1. psd-bridge 的 matchFont：按「族名+风格」归一化后精确匹配，其次是用户记住的替换；
 * 2. 本机字体表反查：src/font-map.ts 记录了本机字体「族名/风格 → PostScript 名」，
 *    反过来就能把 PSD 中的 PostScript 名（如 AgencyFB-Reg、MicrosoftYaHei-Bold）还原成族名/风格；
 * 3. 仍找不到：给出建议替换字体（同族最接近的字重 → 中文文字推荐常见中文字体 → Inter），
 *    标记为 missing，由用户在界面里确认或修改。
 */
import { FONT_PS_NAME_MAP } from '../../font-map';
import {
  buildFontIndex,
  DEFAULT_FONT,
  matchFont,
  normalizeFontKey,
  parsePostScriptName,
  type FontIndex,
  type FontMap,
  type FontName,
} from '../core/fonts';
import type { FontResolution } from '../core/messages';

/** 中文文字找不到原字体时优先推荐的字体族（按顺序取第一个 Figma 中可用的）。 */
const CJK_FALLBACK_FAMILIES = [
  'PingFang SC',
  'Source Han Sans SC',
  'Source Han Sans CN',
  'Noto Sans SC',
  'Noto Sans CJK SC',
  'Microsoft YaHei',
  'Hiragino Sans GB',
  'HarmonyOS Sans SC',
  'Alibaba PuHuiTi',
  '思源黑体',
  '微软雅黑',
];

const CJK_RE = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/;

let reverseLocal: Map<string, FontName[]> | null = null;

/** PostScript 名（归一化）→ 本机字体表中的 族名/风格 列表。 */
function localReverseMap(): Map<string, FontName[]> {
  if (reverseLocal) return reverseLocal;
  const map = new Map<string, FontName[]>();
  for (const [family, styles] of Object.entries(FONT_PS_NAME_MAP)) {
    for (const [style, ps] of Object.entries(styles)) {
      const key = normalizeFontKey(ps);
      let list = map.get(key);
      if (!list) map.set(key, (list = []));
      list.push({ family, style });
    }
  }
  reverseLocal = map;
  return map;
}

/** 风格名 → 近似字重（100–900），斜体另计。 */
export function styleWeight(style: string): number {
  const k = normalizeFontKey(style).replace(/italic|oblique/g, '');
  const table: [RegExp, number][] = [
    [/^(thin|hairline|w1)$/, 100],
    [/^(extralight|ultralight|w2)$/, 200],
    [/^(light|w3)$/, 300],
    [/^(medium|w5)$/, 500],
    [/^(semibold|demibold|semi|demi|w6)$/, 600],
    [/^(bold|w7)$/, 700],
    [/^(extrabold|ultrabold|w8)$/, 800],
    [/^(black|heavy|w9)$/, 900],
  ];
  for (const [re, w] of table) if (re.test(k)) return w;
  return 400;
}

const isItalic = (style: string) => /italic|oblique/i.test(style);

/** 在一个字体族的风格里挑与 wanted 最接近的（风格名相同 > 字重最接近且斜体一致）。 */
function closestStyle(styles: string[], wanted: string): string {
  const key = normalizeFontKey(wanted);
  const same = styles.find((s) => normalizeFontKey(s) === key);
  if (same) return same;
  const w = styleWeight(wanted);
  const it = isItalic(wanted);
  return [...styles].sort((a, b) => {
    const da = Math.abs(styleWeight(a) - w) + (isItalic(a) === it ? 0 : 1000);
    const db = Math.abs(styleWeight(b) - w) + (isItalic(b) === it ? 0 : 1000);
    return da - db;
  })[0];
}

export interface FontCatalog {
  index: FontIndex;
  /** 归一化族名 → { 原族名, 风格列表 } */
  families: Map<string, { family: string; styles: string[] }>;
}

export function buildCatalog(available: FontName[]): FontCatalog {
  const families = new Map<string, { family: string; styles: string[] }>();
  for (const f of available) {
    const key = normalizeFontKey(f.family);
    let entry = families.get(key);
    if (!entry) families.set(key, (entry = { family: f.family, styles: [] }));
    if (!entry.styles.includes(f.style)) entry.styles.push(f.style);
  }
  return { index: buildFontIndex(available), families };
}

/** 给找不到的字体推荐一个替换字体。 */
export function suggestFont(postScriptName: string, sample: string, catalog: FontCatalog): FontName | null {
  const parsed = parsePostScriptName(postScriptName);
  const famKey = normalizeFontKey(parsed.family).replace(/(psmt|mt|std|pro)$/, '');

  // 同族（族名归一化后相同或互为前缀，如 SourceHanSansCN ↔ Source Han Sans CN）
  let fam = catalog.families.get(famKey);
  if (!fam && famKey.length >= 4) {
    for (const [k, v] of catalog.families) {
      if (k.startsWith(famKey) || famKey.startsWith(k)) {
        fam = v;
        break;
      }
    }
  }
  if (fam) return { family: fam.family, style: closestStyle(fam.styles, parsed.style) };

  if (CJK_RE.test(sample) || CJK_RE.test(postScriptName)) {
    for (const name of CJK_FALLBACK_FAMILIES) {
      const f = catalog.families.get(normalizeFontKey(name));
      if (f) return { family: f.family, style: closestStyle(f.styles, parsed.style) };
    }
  }

  const inter = catalog.families.get(normalizeFontKey(DEFAULT_FONT.family));
  if (inter) return { family: inter.family, style: closestStyle(inter.styles, parsed.style) };
  const first = catalog.families.values().next();
  return first.done ? null : { family: first.value.family, style: first.value.styles[0] };
}

export function resolveFont(
  postScriptName: string,
  sample: string,
  catalog: FontCatalog,
  saved: FontMap,
): FontResolution {
  const m = matchFont(postScriptName, catalog.index, saved);
  if (m.source !== 'missing') return { postScriptName, font: m.font, source: m.source };

  const candidates = localReverseMap().get(normalizeFontKey(postScriptName)) ?? [];
  for (const cand of candidates) {
    const hit = catalog.index.byKey.get(normalizeFontKey(cand.family + cand.style));
    if (hit) return { postScriptName, font: hit, source: 'local' };
  }
  // 本机字体表里的风格名可能是本地化名称（如「粗体」），族名对上时按 PostScript 名里的风格找最接近的
  const psStyle = parsePostScriptName(postScriptName).style;
  for (const cand of candidates) {
    const fam = catalog.families.get(normalizeFontKey(cand.family));
    if (fam) return { postScriptName, font: { family: fam.family, style: closestStyle(fam.styles, psStyle) }, source: 'local' };
  }

  return { postScriptName, font: suggestFont(postScriptName, sample, catalog), source: 'missing' };
}
