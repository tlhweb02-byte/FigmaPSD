/**
 * 极简的 Figma 插件 API 内存模拟，只覆盖 PSD 导入（src/psd-import/main）用到的部分。
 * 用于在 Node 中跑「PSD → IR → 规划 → 创建节点」完整流程。
 */
type Font = { family: string; style: string };

let nextId = 1;
const loadedFonts = new Set<string>();
const fontKey = (f: Font) => `${f.family}\u0000${f.style}`;

function requireLoaded(f: Font) {
  if (!loadedFonts.has(fontKey(f))) throw new Error(`Font not loaded: ${f.family} ${f.style}`);
}

export class MockNode {
  readonly id = `mock:${nextId++}`;
  children: MockNode[] = [];
  parent: MockNode | null = null;
  removed = false;
  name = '';
  x = 0;
  y = 0;
  width = 100;
  height = 100;
  visible = true;
  opacity = 1;
  blendMode: string;
  fills: unknown[] = [];
  strokes: unknown[] = [];
  effects: unknown[] = [];
  clipsContent = false;
  isMask = false;
  maskType = 'ALPHA';
  strokeWeight = 1;
  strokeAlign = 'INSIDE';
  strokeJoin = 'MITER';
  strokeCap = 'NONE';
  dashPattern: number[] = [];
  topLeftRadius = 0;
  topRightRadius = 0;
  bottomRightRadius = 0;
  bottomLeftRadius = 0;
  rotation = 0;
  private paths: { windingRule: string; data: string }[] = [];

  constructor(readonly type: string) {
    this.blendMode = type === 'GROUP' || type === 'FRAME' ? 'PASS_THROUGH' : 'NORMAL';
  }

  appendChild(n: MockNode) {
    this.insertChild(this.children.length, n);
  }
  insertChild(i: number, n: MockNode) {
    if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1);
    n.parent = this;
    this.children.splice(i, 0, n);
  }
  resize(w: number, h: number) {
    this.width = w;
    this.height = h;
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
    this.removed = true;
  }
  clone(): MockNode {
    const c = new MockNode(this.type);
    Object.assign(c, { ...this, id: c.id, parent: null, children: [] });
    for (const child of this.children) c.appendChild(child.clone());
    return c;
  }

  /** 坐标原点：FRAME 建立坐标系，GROUP 不建立（与 Figma 一致）。 */
  get absoluteTransform(): [[number, number, number], [number, number, number]] {
    let x = this.x;
    let y = this.y;
    let p = this.parent;
    while (p && p.type !== 'PAGE') {
      if (p.type === 'FRAME') {
        x += p.x;
        y += p.y;
      }
      p = p.parent;
    }
    return [
      [1, 0, x],
      [0, 1, y],
    ];
  }

  /** 像 Figma 一样把路径数据平移到以 (0,0) 为左上角。 */
  set vectorPaths(v: { windingRule: string; data: string }[]) {
    const nums = v.flatMap((p) => p.data.split(/[\s,]+/).filter((t) => t && !/^[A-Za-z]$/.test(t)).map(Number));
    const xs = nums.filter((_, i) => i % 2 === 0);
    const ys = nums.filter((_, i) => i % 2 === 1);
    const dx = Math.min(...xs);
    const dy = Math.min(...ys);
    this.paths = v.map((p) => {
      let axis = 0;
      const data = p.data
        .split(' ')
        .map((t) => {
          if (/^[A-Za-z]$/.test(t)) {
            axis = 0;
            return t;
          }
          const n = Number(t) - (axis === 0 ? dx : dy);
          axis = 1 - axis;
          return String(Math.round(n * 1000) / 1000);
        })
        .join(' ');
      return { ...p, data };
    });
    this.width = Math.max(...xs) - dx;
    this.height = Math.max(...ys) - dy;
  }
  get vectorPaths() {
    return this.paths;
  }

  // ---- 文本 ----
  characters = '';
  textAlignHorizontal = 'LEFT';
  private _autoResize = 'NONE';
  private _fontName: Font = { family: 'Inter', style: 'Regular' };
  ranges: { kind: string; start: number; end: number; value: unknown }[] = [];
  get fontName() {
    return this._fontName;
  }
  set fontName(f: Font) {
    requireLoaded(f);
    this._fontName = f;
  }
  get textAutoResize() {
    return this._autoResize;
  }
  set textAutoResize(v: string) {
    this._autoResize = v;
    if (v === 'WIDTH_AND_HEIGHT') {
      this.width = this.estimateWidth();
      this.height = this.firstFontSize() * 1.2 * this.lineCount();
    } else if (v === 'HEIGHT') {
      this.height = this.firstFontSize() * 1.2 * this.lineCount();
    }
  }
  private range(kind: string, start: number, end: number, value: unknown) {
    if (start < 0 || end > this.characters.length || end <= start) throw new Error(`bad range ${start}-${end}`);
    this.ranges.push({ kind, start, end, value });
  }
  setRangeFontName(s: number, e: number, f: Font) {
    requireLoaded(f);
    this.range('fontName', s, e, f);
  }
  setRangeFontSize(s: number, e: number, v: number) {
    this.range('fontSize', s, e, v);
  }
  setRangeFills(s: number, e: number, v: unknown) {
    this.range('fills', s, e, v);
  }
  setRangeLetterSpacing(s: number, e: number, v: unknown) {
    this.range('letterSpacing', s, e, v);
  }
  setRangeLineHeight(s: number, e: number, v: unknown) {
    this.range('lineHeight', s, e, v);
  }
  setRangeTextDecoration(s: number, e: number, v: unknown) {
    this.range('textDecoration', s, e, v);
  }
  setRangeTextCase(s: number, e: number, v: unknown) {
    this.range('textCase', s, e, v);
  }
  rangeValue(kind: string): unknown {
    return [...this.ranges].reverse().find((r) => r.kind === kind)?.value;
  }
  private firstFontSize() {
    return (this.rangeValue('fontSize') as number) ?? 12;
  }
  private lineCount() {
    return Math.max(1, this.characters.split(/\n|\u2028/).length);
  }
  private estimateWidth() {
    const longest = Math.max(...this.characters.split(/\n|\u2028/).map((l) => l.length));
    return longest * this.firstFontSize() * 0.6;
  }
  /** 字形范围：文本框内顶部留 0.2em，宽度按字符估算。 */
  get absoluteRenderBounds() {
    if (this.type !== 'TEXT') return null;
    const t = this.absoluteTransform;
    const fs = this.firstFontSize();
    return { x: t[0][2], y: t[1][2] + fs * 0.2, width: this.estimateWidth(), height: fs * 0.8 * this.lineCount() };
  }
}

export interface MockFigma {
  figma: unknown;
  page: MockNode;
  messages: unknown[];
  storage: Map<string, unknown>;
  availableFonts: Font[];
}

export function installFigmaMock(availableFonts: Font[]): MockFigma {
  const page = new MockNode('PAGE');
  const messages: unknown[] = [];
  const storage = new Map<string, unknown>();
  const byId = new Map<string, MockNode>();
  const make = (type: string) => {
    const n = new MockNode(type);
    byId.set(n.id, n);
    page.appendChild(n);
    return n;
  };
  let imageCount = 0;

  const figma = {
    currentPage: {
      get children() {
        return page.children;
      },
      selection: [] as MockNode[],
      appendChild: (n: MockNode) => page.appendChild(n),
    },
    viewport: { scrollAndZoomIntoView() {} },
    ui: { postMessage: (m: unknown) => messages.push(m) },
    clientStorage: {
      getAsync: async (k: string) => storage.get(k),
      setAsync: async (k: string, v: unknown) => void storage.set(k, v),
    },
    notify() {},
    listAvailableFontsAsync: async () => availableFonts.map((fontName) => ({ fontName })),
    loadFontAsync: async (f: Font) => {
      if (!availableFonts.some((a) => a.family === f.family && a.style === f.style)) throw new Error('font unavailable');
      loadedFonts.add(fontKey(f));
    },
    getNodeByIdAsync: async (id: string) => byId.get(id) ?? null,
    setCurrentPageAsync: async () => {},
    createFrame: () => make('FRAME'),
    createRectangle: () => make('RECTANGLE'),
    createEllipse: () => make('ELLIPSE'),
    createVector: () => make('VECTOR'),
    createText: () => make('TEXT'),
    createImage: (bytes: Uint8Array) => {
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('createImage needs bytes');
      return { hash: `img${++imageCount}` };
    },
    group(nodes: MockNode[], parent: MockNode, index?: number) {
      if (!nodes.length) throw new Error('Cannot group zero nodes');
      const g = new MockNode('GROUP');
      byId.set(g.id, g);
      parent.insertChild(index ?? parent.children.length, g);
      for (const n of nodes) g.appendChild(n);
      return g;
    },
  };
  (globalThis as unknown as { figma: unknown }).figma = figma;
  return { figma, page, messages, storage, availableFonts };
}
