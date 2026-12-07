/**
 * 「PSD → Figma」导入面板（UI iframe）。
 *
 * 负责：选择文件、导入选项、字体匹配、预检/导入报告、进度与取消，以及 PSD 解析和像素编码
 * （ag-psd 需要浏览器 canvas，主线程没有）。图层按批发给主线程，由主线程创建 Figma 节点。
 * 导入流程（结构预读 → 预检 → 按需解码像素 → 分批确认发送）移植自 psd-bridge 的 src/ui/ui.ts（MIT）。
 */
import {
  getLayerImageData,
  getLayerMaskImageData,
  getLayerRealMaskImageData,
  readPsd,
  type Layer,
  type PatternInfo,
  type ReadOptions,
} from 'ag-psd';
import { BATCH_BYTE_LIMIT, LAYER_BATCH_SIZE, type FontResolution, type MainToUI, type UIToMain } from '../core/messages';
import type { ImportReport, IRDocument, ReportItem } from '../core/model';
import { planImport, type PlannedLayer } from '../core/plan';
import { formatTree, psdToIR } from '../core/psd-reader';
import { DEFAULT_SETTINGS, type ImportSettings } from '../core/settings';
import { collectFontUsage, type FamilyStyles, type FontMap, type FontName, type FontUsage } from '../core/fonts';
import { enableCmykReading } from '../core/color-modes';
import { encodeMask, encodePixels } from './encode';

const TOGGLES: { key: keyof ImportSettings; label: string; help: string }[] = [
  { key: 'editableText', label: '可编辑文字', help: '文字图层转为 Figma 文本；关闭则作为图片导入' },
  { key: 'editableVectors', label: '可编辑形状', help: '形状图层转为 Figma 矢量 / 矩形 / 椭圆；关闭则作为图片导入' },
  { key: 'importHidden', label: '导入隐藏图层', help: '隐藏图层也会导入，并在 Figma 中保持隐藏' },
  { key: 'rebuildShadows', label: '还原阴影', help: '投影、内阴影转为 Figma 效果' },
  { key: 'flattenGroups', label: '平铺图层', help: '不建图层组，所有图层直接放进 Frame（带蒙版的组、画板仍保留）' },
];

/** 只读图层结构（预检用，速度快） */
const STRUCTURE_ONLY: ReadOptions = {
  skipThumbnail: true,
  skipCompositeImageData: true,
  skipLayerImageData: true,
  skipLinkedFilesData: true,
};

/** 保留压缩通道数据、逐层解码，避免大 PSD 一次性全部解码占满内存 */
const LAZY_PIXELS: ReadOptions = {
  skipThumbnail: true,
  skipCompositeImageData: true,
  skipLinkedFilesData: true,
  useRawData: true,
};

class ImportCanceled extends Error {}

interface FontRow {
  usage: FontUsage;
  res: FontResolution | null;
  family: string;
  style: string;
  remember: boolean;
  editing: boolean;
}

export interface PanelHooks {
  lockTabs(locked: boolean): void;
}

export function initImportPanel(hooks: PanelHooks) {
  // ag-psd 默认拒绝 CMYK 文档；解码能力本身是有的，打开即可（颜色按无配置文件换算，报告会说明）
  enableCmykReading();

  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const panel = $('panel-import');
  const dropzone = $('imp-dropzone');
  const fileInput = $<HTMLInputElement>('imp-file-input');
  const fileCard = $('imp-file-card');
  const settingsRoot = $<HTMLFieldSetElement>('imp-settings');
  const fontsSection = $('imp-fonts-section');
  const fontList = $('imp-font-list');
  const familyList = $('imp-family-list');
  const resultEl = $('imp-result');
  const reportEl = $('imp-report');
  const importBtn = $<HTMLButtonElement>('imp-import-btn');
  const importLabel = $('imp-import-label');
  const cancelBtn = $<HTMLButtonElement>('imp-cancel-btn');
  const progressBlock = $('imp-progress-block');

  let settings: ImportSettings = { ...DEFAULT_SETTINGS };
  let fontMap: FontMap = {};
  let currentFile: File | null = null;
  let preflight: { doc: IRDocument; report: ReportItem[] } | null = null;
  let fontRows: FontRow[] = [];
  let families = new Map<string, string[]>();
  let fontsPending = false;
  let importing = false;
  let reading = false;
  let cancelRequested = false;
  let importStarted = 0;
  let ackWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  let lastReport: { title: string; items: ReportItem[]; counts: string } | null = null;

  const post = (msg: UIToMain, transfer: Transferable[] = []) => parent.postMessage({ pluginMessage: msg }, '*', transfer);
  const nextFrame = () => new Promise((r) => setTimeout(r, 0));
  const waitForAck = () =>
    new Promise<void>((resolve, reject) => {
      ackWaiter = { resolve, reject };
    });

  // ---------------- 导入选项 ----------------
  function renderToggles() {
    settingsRoot.replaceChildren(
      ...TOGGLES.map((t) => {
        const row = document.createElement('label');
        row.className = 'switch-row';
        const text = document.createElement('span');
        text.className = 'text';
        const title = document.createElement('span');
        title.className = 'title';
        title.textContent = t.label;
        const help = document.createElement('span');
        help.className = 'helper';
        help.textContent = t.help;
        text.append(title, help);
        const sw = document.createElement('span');
        sw.className = 'switch';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('role', 'switch');
        input.checked = settings[t.key];
        const track = document.createElement('span');
        track.className = 'track';
        track.setAttribute('aria-hidden', 'true');
        sw.append(input, track);
        row.append(text, sw);
        input.addEventListener('change', () => {
          settings = { ...settings, [t.key]: input.checked };
          post({ type: 'psdi:save-settings', settings });
          renderFonts();
          renderPreflight();
        });
        return row;
      }),
    );
  }

  // ---------------- 字体匹配 ----------------
  const fontChoiceValid = (r: FontRow) => !!families.get(r.family)?.includes(r.style);
  const fontsNeeded = () => settings.editableText && fontRows.length > 0;
  const fontsReady = () => !fontsNeeded() || (!fontsPending && fontRows.every((r) => r.res && fontChoiceValid(r)));

  function requestFonts() {
    if (!fontRows.length) return;
    fontsPending = true;
    post({ type: 'psdi:resolve-fonts', fonts: fontRows.map((r) => ({ postScriptName: r.usage.postScriptName, sample: r.usage.sample })) });
    renderFonts();
  }

  function onFonts(matches: FontResolution[], fams: FamilyStyles[], map: FontMap) {
    fontsPending = false;
    fontMap = map;
    families = new Map(fams.map((f) => [f.family, f.styles]));
    familyList.replaceChildren(
      ...fams.map((f) => {
        const o = document.createElement('option');
        o.value = f.family;
        return o;
      }),
    );
    const byName = new Map(matches.map((m) => [m.postScriptName, m]));
    for (const row of fontRows) {
      const res = byName.get(row.usage.postScriptName) ?? null;
      row.res = res;
      row.family = res?.font?.family ?? '';
      row.style = res?.font?.style ?? '';
      row.editing = res?.source === 'missing';
    }
    renderFonts();
  }

  const SOURCE_BADGE: Record<FontResolution['source'], [string, string]> = {
    exact: ['已匹配', 'ok'],
    local: ['本机字体', 'ok'],
    saved: ['已记住', 'ok'],
    missing: ['需替换', 'warn'],
  };

  function renderFonts() {
    fontsSection.hidden = !fontsNeeded();
    if (fontsSection.hidden) {
      updateImportButton();
      return;
    }
    const missing = fontRows.filter((r) => r.res?.source === 'missing').length;
    $('imp-fonts-count').textContent = fontsPending ? '检测中…' : `${fontRows.length} 个字体${missing ? `，${missing} 个需替换` : ''}`;

    fontList.replaceChildren(
      ...fontRows.map((row) => {
        const li = document.createElement('li');
        li.className = 'font-row';
        const head = document.createElement('div');
        head.className = 'head';
        const ps = document.createElement('span');
        ps.className = 'ps';
        ps.textContent = row.usage.postScriptName;
        ps.title = `用于：${row.usage.layers.join('、')}${row.usage.sample ? `\n示例：${row.usage.sample}` : ''}`;
        head.append(ps);
        if (row.res) {
          const [label, cls] = SOURCE_BADGE[row.res.source];
          const badge = document.createElement('span');
          badge.className = `badge ${cls}`;
          badge.textContent = label;
          head.append(badge);
        }
        const used = document.createElement('span');
        used.className = 'used';
        used.textContent = `${row.usage.layers.length} 个图层`;
        head.append(used);
        li.append(head);

        if (!row.res) return li;
        if (!row.editing) {
          const target = document.createElement('div');
          target.className = 'target';
          target.textContent = `→ ${row.family} ${row.style}  `;
          const edit = document.createElement('button');
          edit.type = 'button';
          edit.className = 'btn btn-link';
          edit.textContent = '修改';
          edit.disabled = importing;
          edit.addEventListener('click', () => {
            row.editing = true;
            renderFonts();
          });
          target.append(edit);
          li.append(target);
          return li;
        }

        const pick = document.createElement('div');
        pick.className = 'pick';
        const fam = document.createElement('input');
        fam.className = 'input';
        fam.setAttribute('list', 'imp-family-list');
        fam.placeholder = '字体族，如 PingFang SC';
        fam.value = row.family;
        fam.disabled = importing;
        fam.setAttribute('aria-label', `${row.usage.postScriptName} 的替换字体族`);
        const style = document.createElement('select');
        style.className = 'select';
        style.disabled = importing;
        style.setAttribute('aria-label', `${row.usage.postScriptName} 的替换字重`);
        const fillStyles = () => {
          const styles = families.get(row.family) ?? [];
          fam.classList.toggle('invalid', !styles.length);
          style.replaceChildren(
            ...styles.map((s) => {
              const o = document.createElement('option');
              o.value = o.textContent = s;
              return o;
            }),
          );
          if (styles.length && !styles.includes(row.style)) {
            row.style = styles.find((s) => /^(regular|normal|book)$/i.test(s)) ?? styles[0];
          }
          style.value = row.style;
        };
        fillStyles();
        fam.addEventListener('input', () => {
          row.family = fam.value.trim();
          fillStyles();
          updateImportButton();
        });
        style.addEventListener('change', () => {
          row.style = style.value;
          updateImportButton();
        });
        pick.append(fam, style);

        const remember = document.createElement('label');
        remember.className = 'remember';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = row.remember;
        cb.disabled = importing;
        cb.addEventListener('change', () => (row.remember = cb.checked));
        remember.append(cb, document.createTextNode('记住此替换，下次自动使用'));
        li.append(pick, remember);
        return li;
      }),
    );
    updateImportButton();
  }

  /** 生成导入用的字体表，并把需要记住的替换写入字体映射。 */
  function resolveFontChoices(): { fonts: Record<string, FontName>; fontMap: FontMap } {
    const fonts: Record<string, FontName> = {};
    const map: FontMap = { ...fontMap };
    for (const r of fontRows) {
      if (!fontChoiceValid(r)) continue;
      const choice = { family: r.family, style: r.style };
      fonts[r.usage.postScriptName] = choice;
      const changed = r.res?.source === 'missing' || r.res?.font?.family !== r.family || r.res?.font?.style !== r.style;
      if (r.remember && changed) map[r.usage.postScriptName] = choice;
    }
    return { fonts, fontMap: map };
  }

  // ---------------- 状态 / 按钮 / 进度 ----------------
  function updateImportButton() {
    const busy = importing || reading;
    importBtn.classList.toggle('is-loading', busy);
    importBtn.setAttribute('aria-busy', String(busy));
    $('imp-spinner').hidden = !busy;
    $('imp-icon').style.display = busy ? 'none' : '';
    cancelBtn.hidden = !importing;
    settingsRoot.disabled = busy;
    dropzone.classList.toggle('is-disabled', busy);
    ($('imp-change-file') as HTMLButtonElement).disabled = busy;
    ($('imp-rescan-fonts') as HTMLButtonElement).disabled = busy || fontsPending;

    const invalid = fontsNeeded() ? fontRows.filter((r) => r.res && !fontChoiceValid(r)).length : 0;
    importBtn.disabled = busy || !preflight || !fontsReady();
    importLabel.textContent = importing
      ? '正在导入…'
      : reading
        ? '正在读取 PSD…'
        : !preflight
          ? '请先选择 PSD 文件'
          : fontsNeeded() && fontsPending
            ? '正在检测字体…'
            : invalid
              ? `请为 ${invalid} 个字体选择可用的替换字体`
              : '导入到 Figma';
  }

  function setProgress(fraction: number | null, title = '') {
    progressBlock.hidden = fraction === null;
    if (fraction === null) return;
    const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
    $('imp-progress-title').textContent = title;
    $('imp-progress-pct').textContent = `${pct}%`;
    $('imp-progress-fill').style.transform = `scaleX(${pct / 100})`;
    $('imp-progress-track').setAttribute('aria-valuenow', String(pct));
  }

  function setImporting(on: boolean) {
    importing = on;
    hooks.lockTabs(on);
    cancelBtn.disabled = false;
    cancelBtn.textContent = '取消';
    renderFonts();
  }

  // ---------------- 结果提示 ----------------
  const RESULT_ICON = { success: 'i-check-circle', warning: 'i-alert', danger: 'i-x-circle', info: 'i-info' } as const;

  function svgIcon(id: string, cls = 'icon') {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#' + id);
    svg.appendChild(use);
    return svg;
  }

  function showResult(kind: keyof typeof RESULT_ICON, title: string, desc?: string) {
    resultEl.className = `alert ${kind}`;
    const content = document.createElement('div');
    content.className = 'content';
    const t = document.createElement('p');
    t.className = 'title';
    t.textContent = title;
    content.append(t);
    if (desc) {
      const d = document.createElement('p');
      d.className = 'desc';
      d.textContent = desc;
      content.append(d);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'icon-btn';
    close.setAttribute('aria-label', '关闭提示');
    close.append(svgIcon('i-x'));
    close.addEventListener('click', hideResult);
    resultEl.replaceChildren(svgIcon(RESULT_ICON[kind]), content, close);
    resultEl.hidden = false;
    resultEl.scrollIntoView({ block: 'nearest' });
  }

  function hideResult() {
    resultEl.hidden = true;
    resultEl.replaceChildren();
  }

  // ---------------- 报告 ----------------
  function renderReport(title: string, items: ReportItem[], imported?: number, durationMs?: number) {
    const approx = items.filter((i) => i.level === 'approximated');
    const skipped = items.filter((i) => i.level === 'skipped');
    const counts = [
      imported !== undefined ? `导入 ${imported}` : '',
      `近似 ${approx.length}`,
      `跳过 ${skipped.length}`,
      durationMs !== undefined ? formatDuration(durationMs) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    lastReport = { title, items, counts };
    reportEl.hidden = false;
    $('sec-imp-report').textContent = title;
    $('imp-report-counts').textContent = counts;
    $('imp-report-hint').hidden = !items.some((i) => i.nodeId);

    const groups = [
      { level: 'approximated', label: '近似还原', icon: 'i-alert', list: approx },
      { level: 'skipped', label: '未导入', icon: 'i-info', list: skipped },
    ].filter((g) => g.list.length);

    if (!groups.length) {
      const ok = document.createElement('p');
      ok.className = 'helper';
      ok.textContent = imported !== undefined ? '所有图层都已按原样导入。' : '没有需要注意的图层，可以直接导入。';
      $('imp-report-groups').replaceChildren(ok);
      return;
    }

    $('imp-report-groups').replaceChildren(
      ...groups.map((g) => {
        const details = document.createElement('details');
        details.className = `report-group ${g.level}`;
        // 导入后条目不多时默认展开，方便逐个检查
        details.open = imported !== undefined && g.list.length <= 8;
        const summary = document.createElement('summary');
        summary.append(svgIcon(g.icon), document.createTextNode(`${g.label}（${g.list.length}）`), svgIcon('i-chevron-down', 'icon chevron'));
        const ul = document.createElement('ul');
        ul.className = 'report-list';
        for (const item of g.list) {
          const li = document.createElement('li');
          const el = document.createElement(item.nodeId ? 'button' : 'div');
          el.className = 'report-item';
          if (item.nodeId) {
            const id = item.nodeId;
            (el as HTMLButtonElement).type = 'button';
            el.title = '在画布中选中';
            el.addEventListener('click', () => post({ type: 'psdi:select-node', nodeId: id }));
          }
          const name = document.createElement('span');
          name.className = 'layer';
          name.textContent = item.layerName;
          const reason = document.createElement('span');
          reason.className = 'reason';
          reason.textContent = item.reason;
          el.append(name, reason);
          li.append(el);
          ul.append(li);
        }
        details.append(summary, ul);
        return details;
      }),
    );
  }

  function renderPreflight() {
    if (!preflight || importing) return;
    const plan = planImport(preflight.doc, settings);
    renderReport('预检报告', [...preflight.report, ...plan.report]);
  }

  function reportText(): string {
    if (!lastReport) return '';
    const lines = [`浣客·图层搬家 PSD → Figma ${lastReport.title}`, currentFile?.name ?? '', lastReport.counts, ''];
    for (const [level, label] of [['approximated', '近似还原'], ['skipped', '未导入']] as const) {
      const list = lastReport.items.filter((i) => i.level === level);
      if (!list.length) continue;
      lines.push(`${label}（${list.length}）`);
      for (const i of list) lines.push(`- ${i.layerName}：${i.reason}`);
      lines.push('');
    }
    return lines.join('\n').trim();
  }

  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Figma 的 iframe 常禁用 Clipboard API，退回 execCommand
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  // ---------------- 读取文件 ----------------
  async function loadFile(file: File) {
    if (importing || reading) return;
    preflight = null;
    currentFile = null;
    fontRows = [];
    hideResult();
    reportEl.hidden = true;

    if (!/\.ps[db]$/i.test(file.name)) {
      renderFonts();
      showResult('danger', '不是 Photoshop 文件', `「${file.name}」不是 .psd 或 .psb 文件。`);
      return;
    }

    dropzone.hidden = true;
    fileCard.hidden = false;
    $('imp-file-name').textContent = file.name;
    $('imp-file-meta').textContent = `正在读取 ${formatBytes(file.size)}…`;
    reading = true;
    renderFonts();
    await nextFrame();

    try {
      const t0 = performance.now();
      const psd = readPsd(await file.arrayBuffer(), STRUCTURE_ONLY);
      const { doc, report } = psdToIR(psd, file.name);
      const tree = formatTree(doc);
      console.log(`[PSD→Figma] 解析用时 ${Math.round(performance.now() - t0)} ms\n${tree}`, { doc, report });
      post({ type: 'psdi:debug-tree', text: tree });

      preflight = { doc, report };
      currentFile = file;
      fontRows = collectFontUsage(doc.layers).map((usage) => ({ usage, res: null, family: '', style: '', remember: true, editing: false }));
      $('imp-file-meta').textContent = `${doc.width} × ${doc.height} px · ${doc.layers.length} 个图层 · ${formatBytes(file.size)}`;
      requestFonts();
      renderPreflight();
    } catch (err) {
      console.error('[PSD→Figma] 解析失败', err);
      $('imp-file-meta').textContent = formatBytes(file.size);
      showResult('danger', '无法读取该 PSD', parseErrorMessage(file.name, err));
    } finally {
      reading = false;
      renderFonts();
    }
  }

  function parseErrorMessage(name: string, err: unknown): string {
    const detail = err instanceof Error ? err.message : String(err);
    if (/signature/i.test(detail)) return `「${name}」不是有效的 Photoshop 文档，请在 Photoshop 中重新存储后再试。`;
    if (/memory|allocation|array buffer/i.test(detail)) return `「${name}」太大，无法载入。请关闭其他插件，或删除/合并不需要的图层后再试。`;
    if (/bitsperchannel/i.test(detail)) return `「${name}」的位深度无法读取，请在 Photoshop 中选择 图像 > 模式 > 8 位/通道 后重新存储。`;
    if (/color mode not supported/i.test(detail)) return `「${name}」的颜色模式无法读取（${detail.split(':').pop()?.trim()}），请在 Photoshop 中转为 RGB 后重新存储。`;
    return `读取失败：${detail}`;
  }

  // ---------------- 导入 ----------------
  async function runImport() {
    if (!currentFile || !preflight || importing || reading || !fontsReady()) return;
    const file = currentFile;
    cancelRequested = false;
    importStarted = performance.now();
    hideResult();
    setImporting(true);
    setProgress(0, '正在读取图层…');
    await nextFrame();

    let begun = false;
    try {
      const psd = readPsd(await file.arrayBuffer(), LAZY_PIXELS);
      const { doc, report: readReport, sources } = psdToIR(psd, file.name);
      const patterns = new PatternCache(psd.patterns ?? []);
      const plan = planImport(doc, settings);
      const { layers: _all, ...docInfo } = doc;
      const encodeReport: ReportItem[] = [];
      const choices = fontsNeeded() ? resolveFontChoices() : { fonts: {}, fontMap };
      if (fontsNeeded()) {
        fontMap = choices.fontMap;
        post({ type: 'psdi:save-font-map', fontMap });
      }

      post({
        type: 'psdi:import-begin',
        doc: docInfo,
        settings,
        totalLayers: plan.layers.length,
        preflight: [...readReport, ...plan.report],
        fonts: choices.fonts,
        skippedFonts: [],
      });
      begun = true;

      let batch: PlannedLayer[] = [];
      let transfer: ArrayBuffer[] = [];
      let bytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        const ack = waitForAck();
        post({ type: 'psdi:layers-batch', layers: batch }, transfer);
        batch = [];
        transfer = [];
        bytes = 0;
        await ack;
      };

      const total = plan.layers.length;
      for (let i = 0; i < total; i++) {
        if (cancelRequested) throw new ImportCanceled();
        const layer = plan.layers[i];
        setProgress(i / Math.max(1, total), `正在导入图层 ${i + 1} / ${total} · ${layer.name}`);
        const src = layer.action === 'clip' ? undefined : sources[layer.id];
        const pngs = src ? await encodeLayer(src, layer, doc, patterns, encodeReport) : [];
        for (const png of pngs) {
          transfer.push(png.buffer as ArrayBuffer);
          bytes += png.byteLength;
        }
        batch.push(layer);
        if (batch.length >= LAYER_BATCH_SIZE || bytes >= BATCH_BYTE_LIMIT) await flush();
      }
      await flush();
      if (cancelRequested) throw new ImportCanceled();

      setProgress(1, '正在整理图层组…');
      cancelBtn.disabled = true;
      post({ type: 'psdi:import-end', report: encodeReport });
    } catch (err) {
      if (begun) post({ type: 'psdi:import-abort', message: String(err) });
      setProgress(null);
      setImporting(false);
      if (err instanceof ImportCanceled) {
        showResult('info', '导入已取消', '文件中没有添加任何内容。');
        renderPreflight();
        return;
      }
      console.error('[PSD→Figma] 导入失败', err);
      showResult('danger', '导入中断', `${err instanceof Error ? err.message : String(err)}。文件中没有添加任何内容。`);
    }
  }

  /** 解码一个图层的像素和蒙版并编码为 PNG，挂到计划图层上，然后释放原始数据。返回需要转移的 PNG。 */
  async function encodeLayer(
    src: Layer,
    layer: PlannedLayer,
    docSize: { width: number; height: number },
    patterns: PatternCache,
    report: ReportItem[],
  ): Promise<Uint8Array[]> {
    const out: Uint8Array[] = [];
    const fail = (what: string, err: unknown) =>
      report.push({ level: 'skipped', layerName: layer.name, reason: `${what}解码失败：${err instanceof Error ? err.message : String(err)}` });
    try {
      if (layer.action === 'vector') {
        const fill = layer.shape?.fill;
        if (fill?.type === 'pattern') {
          const img = await patterns.get(fill.patternId);
          if (img) {
            layer.shape = { ...layer.shape!, fill: { ...fill, image: img } };
            out.push(img.png);
          } else {
            // 没有图案像素时退回为图层渲染像素
            layer.action = 'raster';
            report.push({ level: 'approximated', layerName: layer.name, reason: `PSD 中找不到图案「${fill.name}」，形状已作为像素导入。` });
          }
        }
      }

      if (layer.action === 'raster') {
        try {
          const pixels = getLayerImageData(src);
          if (pixels) {
            const enc = await encodePixels(pixels);
            layer.image = { width: enc.width, height: enc.height, png: enc.png, downscaled: enc.downscaled };
            out.push(enc.png);
          } else {
            report.push({ level: 'skipped', layerName: layer.name, reason: 'PSD 中没有该图层的像素数据。' });
          }
        } catch (err) {
          fail('像素', err);
        }
      }

      if (layer.mask && (layer.action !== 'raster' || layer.image?.png)) {
        try {
          const pixels = layer.mask.source === 'realMask' ? getLayerRealMaskImageData(src) : getLayerMaskImageData(src);
          // 组没有自身的像素范围，组蒙版可能需要覆盖整个画布
          const cover = layer.action === 'group' ? { left: 0, top: 0, width: docSize.width, height: docSize.height } : layer.bounds;
          const enc = await encodeMask(pixels, layer.mask.bounds, cover, layer.mask.defaultColor);
          layer.mask = {
            ...layer.mask,
            bounds: enc.bounds,
            image: { width: enc.width, height: enc.height, png: enc.png, downscaled: enc.downscaled },
          };
          out.push(enc.png);
        } catch (err) {
          fail('图层蒙版', err);
          layer.mask = undefined;
        }
      }
    } finally {
      delete src.rawData;
    }
    return out;
  }

  function onReport(report: ImportReport) {
    setProgress(null);
    setImporting(false);
    const approx = report.items.filter((i) => i.level === 'approximated').length;
    const skipped = report.items.filter((i) => i.level === 'skipped').length;
    showResult(
      approx || skipped ? 'warning' : 'success',
      `已导入 ${report.imported} 个图层`,
      approx || skipped ? `${approx} 项近似还原、${skipped} 项未导入，详见下方导入报告` : '已在画布中选中导入结果',
    );
    renderReport('导入报告', report.items, report.imported, performance.now() - importStarted);
  }

  // ---------------- 消息 ----------------
  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data?.pluginMessage as MainToUI | undefined;
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('psdi:')) return;
    switch (msg.type) {
      case 'psdi:init':
        settings = msg.settings;
        fontMap = msg.fontMap;
        renderToggles();
        renderFonts();
        break;
      case 'psdi:fonts':
        onFonts(msg.matches, msg.families, msg.fontMap);
        break;
      case 'psdi:batch-ack':
        ackWaiter?.resolve();
        ackWaiter = null;
        break;
      case 'psdi:progress':
        // 逐层进度由 UI 自己显示；主线程只在发送第一个图层前报告「加载字体」阶段
        if (importing && msg.done === 0 && /字体/.test(msg.label)) setProgress(0, msg.label);
        break;
      case 'psdi:report':
        onReport(msg.report);
        break;
      case 'psdi:error':
        ackWaiter?.reject(new Error(msg.message));
        ackWaiter = null;
        if (importing) {
          setProgress(null);
          setImporting(false);
        }
        fontsPending = false;
        renderFonts();
        showResult('danger', '出错了', msg.message);
        break;
    }
  });

  // ---------------- 事件绑定 ----------------
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void loadFile(file);
    fileInput.value = '';
  });
  $('imp-change-file').addEventListener('click', () => fileInput.click());

  // 整个导入面板都可以拖入文件
  panel.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!importing && !reading) dropzone.classList.add('dragover');
  });
  panel.addEventListener('dragleave', (e) => {
    if (!panel.contains(e.relatedTarget as Node | null)) dropzone.classList.remove('dragover');
  });
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files[0];
    if (file) void loadFile(file);
  });
  // 拖到面板以外时不要让浏览器直接打开文件
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  importBtn.addEventListener('click', () => void runImport());
  cancelBtn.addEventListener('click', () => {
    cancelRequested = true;
    cancelBtn.disabled = true;
    cancelBtn.textContent = '正在停止…';
  });
  $('imp-rescan-fonts').addEventListener('click', () => requestFonts());
  $('imp-copy-report').addEventListener('click', async () => {
    const ok = await copyText(reportText());
    showResult(ok ? 'success' : 'danger', ok ? '报告已复制' : '复制失败，请手动选中报告文字复制');
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !panel.hidden && !importBtn.disabled) {
      e.preventDefault();
      void runImport();
    }
  });

  renderToggles();
  renderFonts();
  post({ type: 'psdi:init' });
}

/** 每个 Photoshop 图案只编码一次；每次使用都拿到一份独立的字节副本用于转移。 */
class PatternCache {
  private readonly encoded = new Map<string, Promise<{ png: Uint8Array; width: number; height: number } | null>>();
  constructor(private readonly patterns: PatternInfo[]) {}

  async get(id: string) {
    if (!this.encoded.has(id)) {
      const p = this.patterns.find((x) => x.id === id);
      this.encoded.set(
        id,
        p
          ? encodePixels({ width: p.bounds.w, height: p.bounds.h, data: p.data }).then((e) => ({ png: e.png, width: e.width, height: e.height }))
          : Promise.resolve(null),
      );
    }
    const img = await this.encoded.get(id)!;
    return img && { ...img, png: img.png.slice() };
  }
}

function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}
