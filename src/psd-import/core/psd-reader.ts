// 移植自 psd-bridge（MIT，Copyright (c) 2026 Midwood Road LLC）https://github.com/rhettjthomas/psd-bridge @5248dc4
// 许可证全文见 src/psd-import/LICENSE-psd-bridge；本项目的改动：报告文案汉化、接入「浣客·图层搬家」消息协议。
/**
 * ag-psd `Psd` → IR. Runs in the UI iframe (ag-psd needs the browser canvas).
 * Only reads data; pixel encoding happens separately so this stays unit-testable.
 */
import type { Color, Layer, LayerEffectShadow, LayerTextData, Psd } from 'ag-psd';
import { mapBlendMode } from './blend';
import { toRGBA } from './color';
import { convertPaths } from './paths';
import { readShape } from './shapes';
import type { Bounds, IRDocument, IRLayer, IRShadow, IRText, IRTextRun, LayerKind, ReportItem, RGBA } from './model';
import { combineOpacity, shadowBlurAndSpread, shadowOffset, transformScale } from './units';

// ag-psd's ColorMode is a const enum, which isolated builds can't import.
const COLOR_MODE_GRAYSCALE = 1;
const COLOR_MODE_RGB = 3;
const COLOR_MODE_CMYK = 4;

const UNSUPPORTED_EFFECTS = [
  ['outerGlow', '外发光'],
  ['innerGlow', '内发光'],
  ['bevel', '斜面和浮雕'],
  ['satin', '光泽'],
  ['solidFill', '颜色叠加'],
  ['gradientOverlay', '渐变叠加'],
  ['patternOverlay', '图案叠加'],
  ['stroke', '描边'],
] as const;

export interface ReadResult {
  doc: IRDocument;
  report: ReportItem[];
  /** Source ag-psd layers indexed by IR id, for decoding pixels later. */
  sources: Layer[];
}

export { toRGBA };

export function psdToIR(psd: Psd, fileName: string): ReadResult {
  const layers: IRLayer[] = [];
  const report: ReportItem[] = [];
  const sources: Layer[] = [];
  const globalAngle = psd.imageResources?.globalAngle ?? 120;
  const docName = fileName.replace(/\.ps[db]$/i, '');

  const colorMode =
    psd.colorMode === COLOR_MODE_RGB ? 'RGB'
    : psd.colorMode === COLOR_MODE_CMYK ? 'CMYK'
    : psd.colorMode === COLOR_MODE_GRAYSCALE ? 'Grayscale'
    : psd.colorMode === undefined ? 'RGB'
    : 'Other';
  const bitsPerChannel = psd.bitsPerChannel ?? 8;
  if (colorMode === 'CMYK') {
    report.push({
      level: 'approximated',
      layerName: docName,
      reason: 'CMYK 文档已按无色彩配置文件方式转为 RGB，高饱和颜色偏差最明显。需要准确颜色请先在 Photoshop 中转为 RGB。',
    });
  } else if (colorMode !== 'RGB') {
    report.push({ level: 'approximated', layerName: docName, reason: `${colorMode} 文档已转为 RGB，颜色可能有偏差。` });
  }
  if (bitsPerChannel !== 8) {
    report.push({ level: 'approximated', layerName: docName, reason: `${bitsPerChannel} 位文档；需要准确颜色请先在 Photoshop 中转为 8 位/通道。` });
  }

  const visit = (src: Layer, parentId: number | null): number => {
    const id = layers.length;
    const kind = layerKind(src);
    const name = src.name || `图层 ${id + 1}`;
    const blend = mapBlendMode(src.blendMode, kind === 'group');
    if (blend.fallback) {
      report.push({ level: 'approximated', layerName: name, reason: `混合模式「${src.blendMode}」在 Figma 中没有对应项，已改为正常。` });
    }

    const layer: IRLayer = {
      id,
      parentId,
      name,
      kind,
      bounds: layerBounds(src),
      visible: !src.hidden,
      opacity: combineOpacity(src.opacity, src.fillOpacity),
      blendMode: blend.mode,
      sourceBlendMode: blend.fallback ? src.blendMode : undefined,
      clipped: !!src.clipping,
      shadows: [],
      unsupportedEffects: [],
    };
    layers.push(layer);
    sources.push(src);

    readMasks(src, layer, psd, report);

    const fx = src.effects;
    if (fx && !fx.disabled) {
      const shadows = [
        ...(fx.dropShadow ?? []).map((s) => toShadow(s, 'DROP_SHADOW', globalAngle)),
        ...(fx.innerShadow ?? []).map((s) => toShadow(s, 'INNER_SHADOW', globalAngle)),
      ];
      layer.shadows = shadows.filter((s): s is IRShadow => s !== null);
      for (const [key, label] of UNSUPPORTED_EFFECTS) {
        const e = fx[key];
        const list = Array.isArray(e) ? e : e ? [e] : [];
        if (list.some((x) => x.enabled !== false && x.present !== false)) layer.unsupportedEffects.push(label);
      }
      if (layer.unsupportedEffects.length) {
        report.push({ level: 'skipped', layerName: name, reason: `以下图层样式未导入：${layer.unsupportedEffects.join('、')}。` });
      }
    }

    if (src.artboard && kind === 'group') {
      const r = src.artboard.rect;
      layer.artboard = {
        bounds: edgesToBounds(r.left, r.top, r.right, r.bottom),
        background: artboardBackground(src.artboard.backgroundType, src.artboard.color),
      };
    }

    switch (kind) {
      case 'group':
        layer.children = (src.children ?? []).map((c) => visit(c, id));
        break;
      case 'adjustment':
        report.push({ level: 'skipped', layerName: name, reason: '调整图层不会导入，请在 Photoshop 中先合并到下方图层。' });
        break;
      case 'smartObject':
        layer.image = { width: layer.bounds.width, height: layer.bounds.height };
        report.push({ level: 'approximated', layerName: name, reason: '智能对象已作为一张平面图片导入。' });
        break;
      case 'text':
        layer.text = readText(src.text!);
        if (layer.text.warped) {
          report.push({ level: 'approximated', layerName: name, reason: '变形文字或路径文字已作为像素导入。' });
        } else if (layer.text.vertical) {
          report.push({ level: 'approximated', layerName: name, reason: '直排文字已作为像素导入。' });
        }
        break;
      case 'shape':
        layer.shape = readShape(src, psd);
        layer.image = { width: layer.bounds.width, height: layer.bounds.height };
        break;
      case 'pixel':
        layer.image = { width: layer.bounds.width, height: layer.bounds.height };
        break;
    }

    if (kind === 'pixel' && (layer.bounds.width <= 0 || layer.bounds.height <= 0)) {
      report.push({ level: 'skipped', layerName: name, reason: '空图层（无像素）。' });
    }
    return id;
  };

  const rootIds = (psd.children ?? []).map((c) => visit(c, null));

  return {
    doc: { name: docName, width: psd.width, height: psd.height, colorMode, bitsPerChannel, rootIds, layers },
    report,
    sources,
  };
}

function readMasks(src: Layer, layer: IRLayer, psd: Psd, report: ReportItem[]) {
  // With both mask types, ag-psd puts the vector-derived raster in `mask` and the user's pixel mask in `realMask`.
  const fromVector = !!src.mask?.fromVectorData;
  const pixelMask = fromVector ? src.realMask : src.mask;
  const source = fromVector ? 'realMask' : 'mask';
  if (pixelMask) {
    const bounds = edgesToBounds(pixelMask.left, pixelMask.top, pixelMask.right, pixelMask.bottom);
    if (pixelMask.disabled) {
      report.push({ level: 'skipped', layerName: layer.name, reason: '已停用的图层蒙版未导入。' });
    } else if ((bounds.width > 0 && bounds.height > 0) || pixelMask.defaultColor) {
      layer.mask = { bounds, defaultColor: pixelMask.defaultColor ?? 0, source };
      if (pixelMask.userMaskFeather) {
        report.push({ level: 'approximated', layerName: layer.name, reason: '图层蒙版的羽化未应用。' });
      }
      if (pixelMask.userMaskDensity !== undefined && pixelMask.userMaskDensity < 1) {
        report.push({ level: 'approximated', layerName: layer.name, reason: '图层蒙版浓度按 100% 导入。' });
      }
    } else {
      // An empty mask with a black default hides the whole layer.
      layer.visible = false;
      report.push({ level: 'approximated', layerName: layer.name, reason: '图层蒙版遮住了全部内容，已按隐藏导入。' });
    }
  }

  const vm = src.vectorMask;
  if (vm && layer.kind !== 'shape') {
    if (vm.disable) {
      report.push({ level: 'skipped', layerName: layer.name, reason: '已停用的矢量蒙版未导入。' });
      return;
    }
    const invertFrom = vm.fillStartsWithAllPixels ? { left: 0, top: 0, width: psd.width, height: psd.height } : undefined;
    const vec = convertPaths(vm.paths ?? [], { invertFrom });
    if (vec) {
      layer.vectorMask = vec;
      if (vec.warning) report.push({ level: 'approximated', layerName: layer.name, reason: `矢量蒙版：${vec.warning}` });
    }
  }
}

// Photoshop artboardBackgroundType values.
const ARTBOARD_WHITE = 1;
const ARTBOARD_BLACK = 2;
const ARTBOARD_TRANSPARENT = 3;

export function artboardBackground(type: number | undefined, color: Color | undefined): RGBA | null {
  switch (type ?? ARTBOARD_WHITE) {
    case ARTBOARD_WHITE:
      return { r: 1, g: 1, b: 1, a: 1 };
    case ARTBOARD_BLACK:
      return { r: 0, g: 0, b: 0, a: 1 };
    case ARTBOARD_TRANSPARENT:
      return null;
    default:
      return color ? toRGBA(color) : { r: 1, g: 1, b: 1, a: 1 };
  }
}

export function layerKind(l: Layer): LayerKind {
  if (l.children !== undefined) return 'group';
  if (l.adjustment) return 'adjustment';
  if (l.text) return 'text';
  if (l.placedLayer) return 'smartObject';
  if (l.vectorFill || (l.vectorMask && l.vectorStroke)) return 'shape';
  return 'pixel';
}

function layerBounds(l: Layer): Bounds {
  return edgesToBounds(l.left, l.top, l.right, l.bottom);
}

function edgesToBounds(left = 0, top = 0, right = left, bottom = top): Bounds {
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function toShadow(s: LayerEffectShadow, type: IRShadow['type'], globalAngle: number): IRShadow | null {
  if (s.enabled === false || s.present === false) return null;
  const angle = s.useGlobalLight ? globalAngle : s.angle ?? globalAngle;
  const size = s.size?.value ?? 0;
  const { radius, spread } = shadowBlurAndSpread(size, s.choke?.value ?? 0);
  const color = toRGBA(s.color);
  color.a *= s.opacity ?? 1;
  return {
    type,
    color,
    offset: shadowOffset(angle, s.distance?.value ?? 0),
    radius,
    spread,
    blendMode: mapBlendMode(s.blendMode, false).mode,
  };
}

function readText(t: LayerTextData): IRText {
  const tf = t.transform ?? [1, 0, 0, 1, 0, 0];
  const scale = transformScale(tf);
  const hScale = Math.hypot(tf[0], tf[1]);
  const rotation = (Math.atan2(tf[1], tf[0]) * 180) / Math.PI;
  const warnings = new Set<string>();
  if (Math.abs(hScale - scale) > 1e-3 * scale) warnings.add('文字经过非等比缩放，已按垂直缩放比例导入。');

  // ag-psd already turns paragraph breaks into \n; \u0003 is Photoshop's soft line break.
  const content = t.text.replace(/\u0003/g, '\u2028');
  const base = t.style ?? {};
  const runs: IRTextRun[] = [];
  let pos = 0;
  const styleRuns = t.styleRuns?.length ? t.styleRuns : [{ length: content.length, style: base }];
  for (const r of styleRuns) {
    const st = { ...base, ...r.style };
    const start = Math.min(content.length, pos);
    const end = Math.min(content.length, pos + r.length);
    pos += r.length;
    if (end <= start) continue;
    if (st.fauxBold || st.fauxItalic) warnings.add('仿粗体/仿斜体在 Figma 中没有对应项。');
    if ((st.horizontalScale ?? 1) !== 1 || (st.verticalScale ?? 1) !== 1) warnings.add('字符水平/垂直缩放未应用。');
    if (st.baselineShift) warnings.add('基线偏移未应用。');
    if (st.fontBaseline) warnings.add('上标/下标未应用。');
    if (st.strokeFlag) warnings.add('文字描边未应用。');
    runs.push({
      start,
      end,
      postScriptName: st.font?.name,
      fontSize: st.fontSize !== undefined ? st.fontSize * scale : undefined,
      color: st.fillColor ? toRGBA(st.fillColor) : undefined,
      tracking: st.tracking,
      leading: st.autoLeading === false && st.leading !== undefined ? st.leading * scale : undefined,
      underline: st.underline || undefined,
      strikethrough: st.strikethrough || undefined,
      caps: st.fontCaps === 2 ? 'UPPER' : st.fontCaps === 1 ? 'SMALL_CAPS' : undefined,
    });
  }

  const justs = [t.paragraphStyle?.justification, ...(t.paragraphStyleRuns ?? []).map((r) => r.style.justification)].filter(
    (j): j is NonNullable<typeof j> => !!j,
  );
  const just = t.paragraphStyleRuns?.[0]?.style.justification ?? t.paragraphStyle?.justification ?? 'left';
  if (new Set(justs.map(alignOf)).size > 1) warnings.add('多个段落对齐方式不同，统一使用第一段的对齐方式。');
  const align = alignOf(just);

  const kind = t.shapeType === 'box' ? 'box' : 'point';
  const box = t.boxBounds;
  const apply = (x: number, y: number) => ({ x: tf[0] * x + tf[2] * y + tf[4], y: tf[1] * x + tf[3] * y + tf[5] });
  const origin = kind === 'box' && box ? apply(box[0], box[1]) : apply(0, 0);
  const warped = (!!t.warp?.style && t.warp.style !== 'none') || isOnPathText(t);

  return {
    content,
    kind,
    boxWidth: kind === 'box' && box ? (box[2] - box[0]) * hScale : undefined,
    boxHeight: kind === 'box' && box ? (box[3] - box[1]) * scale : undefined,
    origin,
    scale,
    rotation: Math.abs(rotation) < 0.01 ? 0 : rotation,
    align,
    runs,
    warped,
    vertical: t.orientation === 'vertical',
    warnings: [...warnings],
  };
}

/**
 * 是否为路径文字（本项目修正，原版 psd-bridge 以 `!!t.textPath` 判断）。
 *
 * Photoshop 在引擎数据 TextFrameSet 里为每个文字框都记一条（点文字、段落文字、路径文字都有），
 * ag-psd 读取时把它们一律写进 `text.textPath`。因此真实 PS 文件里几乎所有文字图层都带 textPath，
 * 不能据此判断——否则所有文字都会被当作路径文字栅格化。只有框类型为 2（沿路径排列）才是路径文字。
 */
export function isOnPathText(t: LayerTextData): boolean {
  return t.textPath?.data?.type === 2;
}

function alignOf(j: string): IRText['align'] {
  return j === 'center' ? 'CENTER' : j === 'right' ? 'RIGHT' : j.startsWith('justify') ? 'JUSTIFIED' : 'LEFT';
}

/** Plain-text tree for logs and the inspect CLI. Top layer printed first, like Photoshop. */
export function formatTree(doc: IRDocument): string {
  const lines = [`${doc.name}  ${doc.width}×${doc.height}  ${doc.colorMode} ${doc.bitsPerChannel}-bit  (${doc.layers.length} layers)`];
  const walk = (ids: number[], depth: number) => {
    for (const id of [...ids].reverse()) {
      const l = doc.layers[id];
      const flags = [
        l.artboard ? 'artboard' : '',
        l.visible ? '' : 'hidden',
        l.opacity < 1 ? `${Math.round(l.opacity * 100)}%` : '',
        l.blendMode !== 'NORMAL' && l.blendMode !== 'PASS_THROUGH' ? l.blendMode.toLowerCase() : '',
        l.clipped ? 'clipped' : '',
        l.mask ? 'mask' : '',
        l.vectorMask ? 'vmask' : '',
        l.shadows.length ? `${l.shadows.length} shadow` : '',
      ].filter(Boolean);
      const b = l.bounds;
      lines.push(
        `${'  '.repeat(depth + 1)}${kindIcon(l.kind)} ${l.name}  [${b.left},${b.top} ${b.width}×${b.height}]${flags.length ? '  ' + flags.join(' ') : ''}`,
      );
      if (l.children) walk(l.children, depth + 1);
    }
  };
  walk(doc.rootIds, 0);
  return lines.join('\n');
}

function kindIcon(k: LayerKind): string {
  return { group: '▾', pixel: '▪', shape: '◆', text: 'T', smartObject: '◫', adjustment: '◐' }[k];
}
