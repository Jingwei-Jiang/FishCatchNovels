'use strict';

/* 摸鱼小说 · 侧边栏主逻辑
 * 同一份页面同时用于：真正的 Chrome 侧边栏（?peek 缺省）和 页面右边缘浮层（?peek=1）
 */

const IS_PEEK = new URLSearchParams(location.search).get('peek') === '1';
// 浮层宿主页面的实际配色方案：嵌入文档必须与宿主一致，否则 Chrome 会给 iframe 画不透明底色
const HOST_SCHEME = new URLSearchParams(location.search).get('scheme') === 'dark' ? 'dark' : 'light';
let hostScheme = HOST_SCHEME;

/* 阅读进度：锚点 = 章节 + 段索引 + 段内字符偏移；另存全章字符偏移与滚动比例做兜底 */
const PROGRESS_KEY = 'progress:';
const ME_ID = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const SYNC_ACTIVE_MS = 4000;  // 本页这么短时间内有操作就算“正在读”，远端进度先不跳
const SYNC_EPS_CHARS = 30;    // 位置差在这个字符数以内视为同一处，两边不互相跳

const DEFAULT_SETTINGS = {
  mode: 'overlay', // overlay | panel（显示方式）
  openMode: 'hover', // hover | shortcut（触发方式，互斥；只在网页浮窗下可选悬停）
  lastOverlayOpenMode: 'hover', // 浮窗下用过的触发方式，切回浮窗时恢复
  theme: 'auto', // auto | light | sepia | dark
  fontSize: 18,
  lineHeight: 1.9,
  padding: 22,
  transparent: false, // 面板背景：false 不透明 / true 完全透明
  textOpacity: 100, // 文字透明度（%），只作用于阅读区
  hover: { triggerWidth: 24, hideDelay: 600, width: 380, effect: true }
};

let settings = { ...DEFAULT_SETTINGS, hover: { ...DEFAULT_SETTINGS.hover } };
let myWindowId = null;
let currentBook = null;
let chapterCount = 0;
let currentIndex = 0;
let view = 'shelf';
let imageURLs = new Map();
let coverURLs = [];
let restoreToken = 0;
let pendingRestore = null;
let saveTimer = null;
let settingsSaveTimer = null;
let toastTimer = null;
let scrollRaf = 0;

/* 进度锚点与多实例同步的运行时状态 */
let lastAnchor = null;         // 最近一次采到的锚点（浮层隐藏后布局清零，靠它保存）
let lastCommitted = null;      // 最近一次已提交的锚点
let applyingRemote = false;    // 正在应用别的窗口的进度
let applyLockUntil = 0;        // 应用远端进度期间不写回，避免两边回声
let surfaceVisible = !IS_PEEK; // 浮层是否真的显示在屏幕上
let remotePending = null;      // 待跟随的远端进度
let pendingLanding = null;     // 隐藏期间收到的位置，等显示出来再落位
let followTimer = 0;
let lastUserAt = 0;
const seenVer = new Map();     // 每本书见过的最大进度版本号

const el = {};

function $(id) {
  return document.getElementById(id);
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/* ============================== 初始化 ============================== */

init();

async function init() {
  cacheEls();
  if (IS_PEEK) document.body.classList.add('peek');
  await loadSettings();
  applySettings();
  bindEvents();
  refreshShortcutStatus();
  setupProgressSync();
  if (IS_PEEK) {
    setupPeekBridge();
    setupPeekChrome();
    initWindowId();
  } else {
    connectBackground();
  }
  updateShelfMeta();
  await renderShelf();
  if (IS_PEEK) await resumeLastBook();
}

/** 浮层模式下直接续读上次的书，避免每次都要点一下 */
async function resumeLastBook() {
  try {
    const books = await NovelDB.getBooks();
    const last = books.find((b) => b.lastReadAt);
    if (last) await openBook(last.id);
  } catch (e) { /* 忽略 */ }
}

function cacheEls() {
  el.viewShelf = $('view-shelf');
  el.viewReader = $('view-reader');
  el.topTitle = $('top-title');
  el.topSub = $('top-sub');
  el.btnBack = $('btn-back');
  el.btnToc = $('btn-toc');
  el.btnClose = $('btn-close');
  el.btnSettings = $('btn-settings');
  el.bookList = $('book-list');
  el.shelfEmpty = $('shelf-empty');
  el.btnImport = $('btn-import');
  el.fileInput = $('file-input');
  el.reader = $('reader');
  el.chapterBody = $('chapter-body');
  el.readerInfo = $('reader-info');
  el.btnPrev = $('btn-prev');
  el.btnNext = $('btn-next');
  el.btnNextAtEnd = $('btn-next-at-end');
  el.sheetToc = $('sheet-toc');
  el.sheetSettings = $('sheet-settings');
  el.chapterList = $('chapter-list');
  el.mask = $('mask');
  el.toast = $('toast');
  el.progressToast = $('progress-toast');
  el.valFontsize = $('val-fontsize');
  el.valLineheight = $('val-lineheight');
  el.valPadding = $('val-padding');
  el.valTextOpacity = $('val-text-opacity');
  el.valTrigger = $('val-trigger');
  el.valHide = $('val-hide');
  el.valWidth = $('val-width');
  el.btnCollapse = $('btn-collapse');
  el.peekGrip = $('peek-grip');
}

/* ============================== 设置 ============================== */

async function loadSettings() {
  try {
    const res = await chrome.storage.local.get('settings');
    if (res && res.settings) {
      settings = mergeSettings(res.settings);
    } else {
      // 首次安装：立即落盘默认值（网页浮窗 + 鼠标悬停），内容脚本才知道要开悬停
      await chrome.storage.local.set({ settings });
    }
  } catch (e) { /* 忽略 */ }
}

function mergeSettings(raw) {
  const s = Object.assign({}, DEFAULT_SETTINGS, raw || {});
  s.hover = Object.assign({}, DEFAULT_SETTINGS.hover, (raw && raw.hover) || {});
  s.fontSize = clamp(Number(s.fontSize) || 18, 14, 30);
  s.lineHeight = clamp(Number(s.lineHeight) || 1.9, 1.3, 2.4);
  s.padding = clamp(Number(s.padding) || 22, 8, 48);
  // 旧版是「不透明度」滑块，调低过就沿用成「透明」
  const legacyOpacity = Number(s.opacity);
  if (legacyOpacity > 0 && legacyOpacity < 100) s.transparent = true;
  s.transparent = !!s.transparent;
  s.textOpacity = clamp(Number(s.textOpacity) || 100, 20, 100);
  // 旧版是「边缘悬停」开关，迁移成互斥的悬停模式
  if (raw && raw.hover && raw.hover.enabled) s.openMode = 'hover';
  s.openMode = s.openMode === 'hover' ? 'hover' : 'shortcut';
  s.mode = s.mode === 'panel' ? 'panel' : 'overlay';
  s.lastOverlayOpenMode = s.lastOverlayOpenMode === 'shortcut' ? 'shortcut' : 'hover';
  // 侧边栏只支持快捷键触发：侧边栏+悬停自动收敛到快捷键，并记住浮窗用的是悬停
  if (s.mode === 'panel' && s.openMode === 'hover') {
    s.lastOverlayOpenMode = 'hover';
    s.openMode = 'shortcut';
  }
  delete s.hover.enabled;
  delete s.opacity;
  delete s.font;
  return s;
}

function saveSettings(immediate) {
  clearTimeout(settingsSaveTimer);
  if (immediate) {
    chrome.storage.local.set({ settings }).catch(() => {});
    return;
  }
  settingsSaveTimer = setTimeout(() => {
    chrome.storage.local.set({ settings }).catch(() => {});
  }, 250);
}

/** 设置里显示快捷键状态：未绑定时告诉用户去哪里设，避免以为坏了 */
async function refreshShortcutStatus() {
  const note = $('shortcut-status');
  if (!note) return;
  let shortcut = '';
  try {
    const cmds = await chrome.commands.getAll();
    const cmd = (cmds || []).find((c) => c.name === 'toggle-novel-panel');
    shortcut = (cmd && cmd.shortcut) || '';
  } catch (e) { /* 没有 commands API 的环境忽略 */ }
  note.textContent = shortcut
    ? '当前快捷键：' + shortcut + '。可在 chrome://extensions/shortcuts 修改。'
    : '未设置快捷键（只能用工具栏图标打开）。点上方按钮到 chrome://extensions/shortcuts 设置。';
}

function effectiveTheme() {
  if (settings.theme === 'auto') {
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return settings.theme;
}

function applyTheme() {
  document.documentElement.dataset.theme = effectiveTheme();
}

function applySettings() {
  const root = document.documentElement;
  root.style.setProperty('--font-size', settings.fontSize + 'px');
  root.style.setProperty('--line-height', String(settings.lineHeight));
  root.style.setProperty('--page-pad', settings.padding + 'px');
  root.style.setProperty('--panel-alpha', settings.transparent ? '0' : '1');
  root.style.setProperty('--text-alpha', String(settings.textOpacity / 100));
  root.dataset.panelBg = settings.transparent ? 'transparent' : 'opaque';
  // 显式指定，避免继承宿主页的深色/强制深色；同时与宿主保持一致以拿到透明画布
  root.style.colorScheme = hostScheme;
  applyTheme();
  syncSettingsUI();
  // 改字号 / 行距后按锚点重新落位：仍停在同一句，而不是漂走
  keepReadingPosition();
}

/** 布局变化（字号、宽度）后把视线拉回原来的那一句 */
let reanchorRaf = 0;

function keepReadingPosition() {
  if (view !== 'reader' || !currentBook) return;
  const a = lastAnchor && lastAnchor.ch === currentIndex ? lastAnchor : lastCommitted;
  if (!a || a.ch !== currentIndex) return;
  cancelAnimationFrame(reanchorRaf);
  reanchorRaf = requestAnimationFrame(() => {
    if (view !== 'reader' || !currentBook) return;
    const y = anchorScrollTop(a);
    if (y == null) return;
    const max = Math.max(0, el.reader.scrollHeight - el.reader.clientHeight);
    el.reader.scrollTop = clamp(y, 0, max);
    updateReaderInfo();
  });
}

function syncSettingsUI() {
  document.querySelectorAll('.segmented [data-value]').forEach((btn) => {
    const group = btn.parentElement.dataset.setting;
    const current = group === 'panelbg' ? (settings.transparent ? 'transparent' : 'opaque')
      : group === 'openmode' ? settings.openMode
      : group === 'mode' ? (settings.mode || 'overlay')
      : settings.theme;
    btn.classList.toggle('active', btn.dataset.value === current);
  });
  const fs = $('set-fontsize');
  if (fs) {
    fs.value = settings.fontSize;
    el.valFontsize.textContent = settings.fontSize + 'px';
  }
  const lh = $('set-lineheight');
  if (lh) {
    lh.value = settings.lineHeight;
    el.valLineheight.textContent = settings.lineHeight.toFixed(1);
  }
  const pd = $('set-padding');
  if (pd) {
    pd.value = settings.padding;
    el.valPadding.textContent = settings.padding + 'px';
  }
  const op = $('set-text-opacity');
  if (op) {
    op.value = settings.textOpacity;
    el.valTextOpacity.textContent = settings.textOpacity + '%';
  }
  const wd = $('set-width');
  if (wd) {
    wd.value = settings.hover.width;
    el.valWidth.textContent = settings.hover.width + 'px';
  }
  const tw = $('set-trigger');
  if (tw) {
    tw.value = settings.hover.triggerWidth;
    el.valTrigger.textContent = settings.hover.triggerWidth + 'px';
  }
  const hd = $('set-hide');
  if (hd) {
    hd.value = settings.hover.hideDelay;
    el.valHide.textContent = settings.hover.hideDelay + 'ms';
  }
  const effectSwitch = $('set-hover-effect');
  if (effectSwitch) effectSwitch.checked = settings.hover.effect !== false;
  // 侧边栏形态下，悬停触发不可选（灰掉），并给出说明
  const panelMode = settings.mode === 'panel';
  const hoverBtn = document.querySelector('.segmented[data-setting="openmode"] [data-value="hover"]');
  if (hoverBtn) {
    hoverBtn.disabled = panelMode;
    hoverBtn.title = panelMode ? '侧边栏不支持鼠标悬停触发' : '';
  }
  const hoverNote = $('hover-disabled-note');
  if (hoverNote) hoverNote.hidden = !panelMode;
}

/* ============================== 事件绑定 ============================== */

function bindEvents() {
  el.btnImport.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', () => handleFiles(el.fileInput.files));

  el.btnBack.addEventListener('click', backToShelf);
  el.btnToc.addEventListener('click', openToc);
  el.btnSettings.addEventListener('click', openSettings);
  el.btnClose.addEventListener('click', () => (IS_PEEK ? postHost('peek-close') : requestClosePanel()));

  el.btnPrev.addEventListener('click', () => gotoChapter(currentIndex - 1));
  el.btnNext.addEventListener('click', () => gotoChapter(currentIndex + 1));
  el.btnNextAtEnd.addEventListener('click', () => gotoChapter(currentIndex + 1));

  el.mask.addEventListener('click', closeSheets);
  document.querySelectorAll('[data-close-sheet]').forEach((b) => b.addEventListener('click', closeSheets));

  el.reader.addEventListener('scroll', onReaderScroll, { passive: true });
  document.addEventListener('keydown', onKeyDown);

  // 浮层被拖宽 / 窗口尺寸变化也会重排正文，按锚点拉回原处
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(keepReadingPosition, 120);
  });

  bindSettingsControls();

  window.addEventListener('pagehide', () => { saveProgressNow(); saveSettings(true); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveProgressNow();
    else refreshShortcutStatus();
  });
  window.addEventListener('focus', refreshShortcutStatus);

  // 别的页面（浮层拖宽、另一个窗口改设置）写入后同步到内存，避免下次整包回写覆盖
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = mergeSettings(changes.settings.newValue);
    if (JSON.stringify(next) === JSON.stringify(settings)) return;
    settings = next;
    applySettings();
  });

  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (settings.theme === 'auto') applyTheme();
  });
}

function bindSettingsControls() {
  document.querySelectorAll('.segmented [data-value]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const group = btn.parentElement.dataset.setting;
      if (group === 'panelbg') {
        settings.transparent = btn.dataset.value === 'transparent';
      } else if (group === 'openmode') {
        if (settings.mode === 'panel') return; // 侧边栏只支持快捷键触发
        settings.openMode = btn.dataset.value;
      } else if (group === 'mode') {
        const next = btn.dataset.value === 'panel' ? 'panel' : 'overlay';
        if (next === settings.mode) return;
        if (settings.mode === 'overlay') {
          // 离开浮窗时记住浮窗用过的触发方式，切回来再恢复
          settings.lastOverlayOpenMode = settings.openMode;
        }
        settings.mode = next;
        settings.openMode = next === 'panel'
          ? 'shortcut'
          : (settings.lastOverlayOpenMode || 'hover');
        applySettings();
        saveSettings(true); // 立刻落盘，background 会收起另一种形态的面板
        return;
      } else {
        settings.theme = btn.dataset.value;
      }
      applySettings();
      saveSettings();
    });
  });

  const bindRange = (id, apply) => {
    const input = $(id);
    if (!input) return;
    input.addEventListener('input', () => {
      apply(Number(input.value));
      applySettings();
      saveSettings();
    });
  };

  bindRange('set-fontsize', (v) => { settings.fontSize = v; });
  bindRange('set-lineheight', (v) => { settings.lineHeight = v; });
  bindRange('set-padding', (v) => { settings.padding = v; });
  bindRange('set-text-opacity', (v) => { settings.textOpacity = v; });
  bindRange('set-width', (v) => { settings.hover.width = v; });
  bindRange('set-trigger', (v) => { settings.hover.triggerWidth = v; });
  bindRange('set-hide', (v) => { settings.hover.hideDelay = v; });

  const effectSwitch = $('set-hover-effect');
  if (effectSwitch) {
    effectSwitch.addEventListener('change', () => {
      settings.hover.effect = effectSwitch.checked;
      saveSettings();
    });
  }

  const shortcutsBtn = $('btn-shortcuts');
  if (shortcutsBtn) {
    shortcutsBtn.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ type: 'open-shortcuts-page' });
        toast('已在新标签页打开快捷键设置');
      } catch (e) {
        toast('请手动打开 chrome://extensions/shortcuts');
      }
    });
  }
}

/* ============================== 书架 ============================== */

async function renderShelf() {
  let books = [];
  try {
    books = await NovelDB.getBooks();
  } catch (e) {
    toast('本地数据库打开失败：' + (e.message || e), 4000);
    return;
  }
  coverURLs.forEach((u) => URL.revokeObjectURL(u));
  coverURLs = [];
  el.bookList.innerHTML = '';
  el.shelfEmpty.hidden = books.length > 0;
  for (const book of books) {
    el.bookList.appendChild(buildBookCard(book));
  }
  updateShelfMeta(books.length);
}

function updateShelfMeta(count) {
  if (view !== 'shelf') return;
  el.topTitle.textContent = '书架';
  el.topSub.textContent = count == null ? '' : count ? count + ' 本' : '';
}

function buildBookCard(book) {
  const card = document.createElement('div');
  card.className = 'book-card';
  card.tabIndex = 0;

  const cover = document.createElement('div');
  cover.className = 'book-cover';
  if (book.coverBlob) {
    const url = URL.createObjectURL(book.coverBlob);
    coverURLs.push(url);
    const img = new Image();
    img.src = url;
    img.alt = '';
    cover.appendChild(img);
  } else {
    cover.classList.add('placeholder');
    cover.textContent = (book.title || '书').trim().slice(0, 1);
  }

  const info = document.createElement('div');
  info.className = 'book-info';
  const name = document.createElement('div');
  name.className = 'book-title';
  name.textContent = book.title || '未命名';
  const meta = document.createElement('div');
  meta.className = 'book-meta';
  const parts = [];
  if (book.author) parts.push(book.author);
  parts.push((book.format || 'txt').toUpperCase());
  parts.push((book.chapterCount || 0) + ' 章');
  meta.textContent = parts.join(' · ');
  const prog = document.createElement('div');
  prog.className = 'book-progress';
  const total = book.chapterCount || 1;
  const idx = (book.lastChapter || 0) + 1;
  const pct = Math.round(((book.lastChapter || 0) / total) * 100);
  prog.textContent = book.lastChapter ? '读到 ' + idx + ' / ' + total + ' 章 · ' + pct + '%' : '未开始';
  info.append(name, meta, prog);

  const del = document.createElement('button');
  del.className = 'book-del';
  del.type = 'button';
  del.title = '删除这本书';
  del.textContent = '✕';
  let confirming = false;
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirming) {
      confirming = true;
      del.textContent = '确认';
      del.classList.add('confirm');
      setTimeout(() => {
        if (!confirming) return;
        confirming = false;
        del.textContent = '✕';
        del.classList.remove('confirm');
      }, 2500);
      return;
    }
    confirming = false;
    await NovelDB.deleteBook(book.id);
    if (currentBook && currentBook.id === book.id) {
      currentBook = null;
      setView('shelf');
    }
    await renderShelf();
    toast('已删除');
  });

  card.append(cover, info, del);
  card.addEventListener('click', () => openBook(book.id));
  card.addEventListener('keydown', (e) => {
    if (e.target === card && e.key === 'Enter') openBook(book.id);
  });
  return card;
}

/* ============================== 导入 ============================== */

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  el.btnImport.disabled = true;
  let done = 0;
  let failed = 0;
  for (const file of files) {
    done++;
    try {
      showProgress('正在导入 ' + done + '/' + files.length + '：' + file.name);
      await importFile(file);
    } catch (e) {
      failed++;
      console.error(e);
      toast('导入失败：' + file.name + '（' + (e.message || e) + '）', 4200);
    }
  }
  hideProgress();
  el.btnImport.disabled = false;
  el.fileInput.value = '';
  await renderShelf();
  if (files.length - failed > 0) toast('导入完成，共 ' + (files.length - failed) + ' 本');
}

async function importFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (ext !== 'txt' && ext !== 'epub') {
    throw new Error('只支持 .txt / .epub');
  }
  const id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const buffer = await file.arrayBuffer();

  if (ext === 'txt') {
    const text = NovelZip.decodeText(new Uint8Array(buffer));
    const parsed = parseTxtNovel(text, file.name);
    const book = {
      id,
      title: parsed.title,
      author: '',
      format: 'txt',
      addedAt: Date.now(),
      lastReadAt: 0,
      chapterCount: parsed.chapters.length,
      titles: parsed.chapters.map((c) => c.title),
      size: file.size,
      coverBlob: null,
      lastChapter: 0,
      lastScroll: 0,
      lastRatio: 0
    };
    await NovelDB.putChapters(id, parsed.chapters, (d, t) => showProgress('写入正文 ' + d + '/' + t));
    await NovelDB.putBook(book);
    return book;
  }

  const parsed = await NovelEpub.parse(buffer, file.name, (d, t) => showProgress('解析 EPUB 章节 ' + d + '/' + t));
  const book = {
    id,
    title: parsed.title,
    author: parsed.author,
    format: 'epub',
    addedAt: Date.now(),
    lastReadAt: 0,
    chapterCount: parsed.chapters.length,
    titles: parsed.chapters.map((c) => c.title),
    size: file.size,
    coverBlob: parsed.cover ? new Blob([parsed.cover.bytes], { type: parsed.cover.type }) : null,
    lastChapter: 0,
    lastScroll: 0,
    lastRatio: 0
  };
  await NovelDB.putChapters(id, parsed.chapters, (d, t) => showProgress('写入章节 ' + d + '/' + t));
  await NovelDB.putImages(id, parsed.images, (d, t) => showProgress('保存插图 ' + d + '/' + t));
  await NovelDB.putBook(book);
  return book;
}

/** TXT 解析：识别常见“第X章 / 序章 / Chapter N”标题，识别不到就按长度切分 */
function parseTxtNovel(text, fileName) {
  text = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const headingRe = /^\s*(?:第\s*[0-9零一二三四五六七八九十百千万两〇]{1,12}\s*[章节回卷集篇部][^\n]{0,40}|(?:序章|楔子|引子|前言|序言|尾声|后记|番外)[^\n]{0,40}|Chapter\s+[0-9IVXLC]+[^\n]{0,40}|CHAPTER\s+[0-9IVXLC]+[^\n]{0,40})\s*$/i;

  const marks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line && line.length <= 48 && headingRe.test(line)) {
      marks.push({ i, title: line });
    }
  }

  let title = fileName.replace(/\.txt$/i, '').replace(/[_-]+/g, ' ').trim();
  const chapters = [];

  if (marks.length >= 1) {
    const head = lines.slice(0, marks[0].i).join('\n').trim();
    if (head && head.length <= 60 && !/\n\s*\n/.test(head)) title = head;
    for (let k = 0; k < marks.length; k++) {
      const start = marks[k].i;
      const end = k + 1 < marks.length ? marks[k + 1].i : lines.length;
      const body = lines.slice(start + 1, end).join('\n').trim();
      if (!body) continue;
      chapters.push({ title: marks[k].title, text: body });
    }
  }

  if (!chapters.length) {
    // 没有章节标记：按约 1.2 万字切块
    const CHUNK = 12000;
    let buf = [];
    let len = 0;
    let n = 0;
    const flush = () => {
      const body = buf.join('\n').trim();
      buf = [];
      len = 0;
      if (!body) return;
      n++;
      chapters.push({ title: '第 ' + n + ' 节', text: body });
    };
    for (const line of lines) {
      buf.push(line);
      len += line.length + 1;
      if (len >= CHUNK) flush();
    }
    flush();
  }

  if (!chapters.length) throw new Error('没有解析到正文，可能是空文件');
  return { title, chapters };
}

/* ============================== 阅读 ============================== */

async function openBook(id) {
  const book = await NovelDB.getBook(id);
  if (!book) {
    toast('这本书不见了');
    return;
  }
  currentBook = book;
  chapterCount = book.chapterCount || (book.titles ? book.titles.length : 1) || 1;
  clearTimeout(followTimer);
  remotePending = null;
  pendingLanding = null;
  lastAnchor = null;
  lastCommitted = null;
  // 优先用“最新进度”（别的窗口可能读过），其次才回到 IndexedDB 里的旧字段
  const saved = await readLatestProgress(id, book);
  currentIndex = clamp(saved ? saved.ch : 0, 0, chapterCount - 1);

  imageURLs.forEach((u) => URL.revokeObjectURL(u));
  imageURLs = new Map();
  try {
    const imgs = await NovelDB.getImages(id);
    for (const im of imgs) {
      try {
        imageURLs.set(im.path, URL.createObjectURL(im.blob));
      } catch (e) { /* 忽略单张 */ }
    }
  } catch (e) { /* 忽略 */ }

  setView('reader');
  el.topTitle.textContent = book.title || '阅读';
  el.topSub.textContent = book.author || '';
  lastCommitted = saved || null;
  await renderChapter(currentIndex, {
    anchor: saved,
    ratio: book.lastRatio || 0,
    scrollTop: book.lastScroll || 0,
    open: true
  });
}

function setView(next) {
  view = next;
  el.viewShelf.hidden = next !== 'shelf';
  el.viewReader.hidden = next !== 'reader';
  el.btnBack.hidden = next !== 'reader';
  el.btnToc.hidden = next !== 'reader';
  document.body.classList.toggle('reading', next === 'reader');
  if (next === 'shelf') {
    currentBook = null;
    updateShelfMeta();
  }
}

function backToShelf() {
  return saveProgressNow().then(() => {
    closeSheets();
    clearTimeout(followTimer);
    remotePending = null;
    pendingLanding = null;
    setView('shelf');
    return renderShelf();
  });
}

async function gotoChapter(idx, opts = {}) {
  if (!currentBook) return;
  if (idx < 0 || idx >= chapterCount) return;
  await saveProgressNow();
  await renderChapter(idx, opts);
  saveProgressSoon();
}

async function renderChapter(idx, opts = {}) {
  if (!currentBook) return;
  idx = clamp(idx, 0, chapterCount - 1);
  const token = ++restoreToken;
  let chapter = null;
  try {
    chapter = await NovelDB.getChapter(currentBook.id, idx);
  } catch (e) { /* 忽略 */ }
  if (token !== restoreToken) return;
  if (!chapter) {
    toast('章节读取失败');
    return;
  }

  currentIndex = idx;
  el.chapterBody.innerHTML = '';

  if (chapter.title) {
    const h = document.createElement('h2');
    h.className = 'chapter-title';
    h.textContent = chapter.title;
    el.chapterBody.appendChild(h);
  }

  if (chapter.html) {
    const wrap = document.createElement('div');
    wrap.className = 'chapter-html';
    wrap.innerHTML = chapter.html;
    hydrateImages(wrap);
    el.chapterBody.appendChild(wrap);
  } else {
    const frag = document.createDocumentFragment();
    const lines = (chapter.text || '').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const p = document.createElement('p');
      p.textContent = line;
      frag.appendChild(p);
    }
    el.chapterBody.appendChild(frag);
  }

  updateReaderInfo();

  const targetRatio = opts.ratio || 0;
  const targetTop = opts.scrollTop || 0;
  const anchor = opts.anchor || null;
  const scrollToEnd = !!opts.toEnd;
  const readerEl = el.reader;

  const applyRestore = () => {
    if (token !== restoreToken) return;
    const max = Math.max(0, readerEl.scrollHeight - readerEl.clientHeight);
    if (scrollToEnd) {
      readerEl.scrollTop = max;
    } else if (anchor) {
      // 先按锚点（段 + 段内字符）落回去；锚点失效才退回滚动比例
      const y = anchorScrollTop(anchor);
      if (y == null) readerEl.scrollTop = Math.min(anchor.top || targetTop, max);
      else readerEl.scrollTop = clamp(y, 0, max);
    } else if (targetRatio > 0 && max > 0) {
      readerEl.scrollTop = targetRatio * max;
    } else {
      readerEl.scrollTop = Math.min(targetTop, max);
    }
    lastAnchor = captureAnchor() || anchor;
  };
  pendingRestore = applyRestore;

  readerEl.scrollTop = 0;
  applyRestore();

  // 图片/字体渲染会改变高度，多校正几帧
  let tries = 0;
  const settle = () => {
    if (token !== restoreToken) return;
    applyRestore();
    if (++tries < 8) requestAnimationFrame(settle);
  };
  requestAnimationFrame(settle);
  setTimeout(() => {
    if (token === restoreToken) applyRestore();
  }, 300);
}

function hydrateImages(root) {
  root.querySelectorAll('[data-img]').forEach((node) => {
    const path = node.getAttribute('data-img');
    const url = path ? imageURLs.get(path) : '';
    node.removeAttribute('data-img');
    if (!url) {
      node.remove();
      return;
    }
    node.classList.add('novel-img');
    node.addEventListener('load', () => {
      if (pendingRestore) pendingRestore();
    }, { once: true });
    node.setAttribute('src', url);
  });
}

function updateReaderInfo() {
  if (!el.readerInfo) return;
  const readerEl = el.reader;
  const max = readerEl.scrollHeight - readerEl.clientHeight;
  const pct = max > 8 ? Math.round((readerEl.scrollTop / max) * 100) : 0;
  el.readerInfo.textContent = '第 ' + (currentIndex + 1) + '/' + chapterCount + ' 章' + (pct > 0 ? ' · ' + pct + '%' : '');
}

function onReaderScroll() {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    updateReaderInfo();
    if (applyingRemote) return;
    lastUserAt = Date.now();
    // 滚动时同步采一次锚点：浮层被隐藏后布局清零，靠它把最后位置存下去
    const a = captureAnchor();
    if (a) lastAnchor = a;
  });
  if (!applyingRemote) saveProgressSoon();
}

function saveProgressSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProgressNow, 600);
}

async function saveProgressNow() {
  if (!currentBook || view !== 'reader') return;
  if (Date.now() < applyLockUntil) return; // 正在应用别的窗口的进度，别回声覆盖
  let anchor = captureAnchor();
  if (!anchor && lastAnchor && lastAnchor.ch === currentIndex) anchor = lastAnchor;
  if (!anchor) return;
  anchor.at = Date.now();
  lastAnchor = anchor;
  if (sameAnchor(anchor, lastCommitted)) return; // 位置没变就不发新版本，避免来回覆盖
  lastCommitted = anchor;
  const bookId = currentBook.id;
  currentBook.lastChapter = anchor.ch;
  currentBook.lastScroll = anchor.top;
  currentBook.lastRatio = anchor.ratio;
  currentBook.lastReadAt = anchor.at;
  try {
    await NovelDB.saveProgress(bookId, anchor);
  } catch (e) { /* 忽略 */ }
  publishProgress(bookId, anchor);
}

/* ============================== 进度：锚点与多实例同步 ============================== */

/** 叶子文本块：自身有文字、且不含其它块级子元素（EPUB 的嵌套 div 会一路下沉） */
const BLOCK_TAGS = /^(P|H1|H2|H3|H4|H5|H6|LI|BLOCKQUOTE|PRE|TD|TH|DIV|SECTION|ARTICLE|ASIDE|FIGURE|FIGCAPTION|UL|OL|DL|DT|DD|TABLE|TBODY|TR|CENTER)$/;

function collectBlocks() {
  const out = [];
  const root = el.chapterBody;
  if (!root) return out;
  const walk = (node) => {
    for (const child of node.children) {
      if (!BLOCK_TAGS.test(child.tagName)) continue;
      let hasBlockChild = false;
      for (const g of child.children) {
        if (BLOCK_TAGS.test(g.tagName)) {
          hasBlockChild = true;
          break;
        }
      }
      if (hasBlockChild) walk(child);
      else if ((child.textContent || '').trim()) out.push(child);
    }
  };
  walk(root);
  return out;
}

function blockPrefix(blocks) {
  const prefix = new Array(blocks.length);
  let acc = 0;
  for (let i = 0; i < blocks.length; i++) {
    prefix[i] = acc;
    acc += blocks[i].textContent.length;
  }
  prefix.push(acc);
  return prefix;
}

/** 屏幕上某点对应的文本位置（跨 <p> 也行，靠返回值反查所属块） */
function caretAt(x, y) {
  try {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p && p.offsetNode && p.offsetNode.nodeType === 3) return { node: p.offsetNode, offset: p.offset };
    }
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r && r.startContainer && r.startContainer.nodeType === 3) {
        return { node: r.startContainer, offset: r.startOffset };
      }
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

function blockIndexOf(node, blocks) {
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].contains(node)) return i;
  }
  return -1;
}

function charOffsetIn(block, node, offset) {
  try {
    const range = document.createRange();
    range.selectNodeContents(block);
    range.setEnd(node, offset);
    return range.toString().length;
  } catch (e) {
    return 0;
  }
}

/**
 * 采锚点：取阅读区上部 18% 处那一点对应的字符。
 * 记「段索引 + 段内字符」比记像素稳：换宽度、改字号、EPUB 图片高度变化后还能落回同一句。
 */
function captureAnchor() {
  const readerEl = el.reader;
  if (!readerEl || !currentBook) return null;
  const viewH = readerEl.clientHeight;
  if (viewH < 40) return null; // 浮层隐藏 / 还没布局，等可见时再采
  const max = Math.max(0, readerEl.scrollHeight - viewH);
  const blocks = collectBlocks();
  const anchor = {
    v: 2,
    ch: currentIndex,
    ratio: max > 8 ? Math.round(clamp(readerEl.scrollTop / max, 0, 1) * 1e4) / 1e4 : 0,
    top: Math.round(readerEl.scrollTop),
    at: Date.now()
  };
  if (!blocks.length) return anchor;
  const prefix = blockPrefix(blocks);
  const box = readerEl.getBoundingClientRect();
  // 取行首字符做锚点：行首在换宽度后最稳定，取行中间会随每行字数漂几十个字
  const x = box.left + Math.min(24, Math.max(8, box.width * 0.1));
  // 比还原位置再往下 6px：正好落进目标行的行内，不会卡在行边界上跳到上一行/下一行
  const y = box.top + viewH * 0.18 + 6;
  const caret = caretAt(x, y);
  if (caret) {
    const bi = blockIndexOf(caret.node, blocks);
    if (bi >= 0) {
      const textLen = blocks[bi].textContent.length;
      const o = clamp(charOffsetIn(blocks[bi], caret.node, caret.offset), 0, textLen);
      anchor.p = bi;
      anchor.o = o;
      anchor.co = prefix[bi] + o;
      anchor.r = textLen ? Math.round((o / textLen) * 1e4) / 1e4 : 0;
    }
  }
  return anchor;
}

/** 把段内字符偏移还原成文本节点位置 */
function textPosAt(block, offset) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
  let left = Math.max(0, offset | 0);
  let last = null;
  let node = walker.nextNode();
  while (node) {
    const len = node.data.length;
    if (left <= len) return { node, offset: left };
    left -= len;
    last = node;
    node = walker.nextNode();
  }
  return last ? { node: last, offset: last.data.length } : null;
}

/** 锚点 → 当前布局下的 scrollTop；null 表示这条锚点在当前章节里用不了 */
function anchorScrollTop(anchor) {
  const readerEl = el.reader;
  if (!readerEl) return null;
  const blocks = collectBlocks();
  if (!blocks.length) return null;
  let bi = -1;
  let off = 0;
  if (Number.isInteger(anchor.p) && blocks[anchor.p]) {
    bi = anchor.p;
    off = Math.max(0, anchor.o | 0);
  } else if (Number.isFinite(anchor.co)) {
    // 段数对不上（解析差异）：用全章字符偏移重新定位
    const prefix = blockPrefix(blocks);
    for (let i = 0; i < blocks.length; i++) {
      if (prefix[i + 1] > anchor.co) {
        bi = i;
        off = anchor.co - prefix[i];
        break;
      }
    }
  }
  if (bi < 0) return null;
  const block = blocks[bi];
  const textLen = block.textContent.length;
  if (!off && anchor.r) off = Math.round(textLen * anchor.r); // 段内比例兜底
  let rectTop = null;
  const pos = textPosAt(block, Math.min(off, textLen));
  if (pos && pos.node.data.length) {
    try {
      const r = document.createRange();
      const a = Math.min(pos.offset, Math.max(0, pos.node.data.length - 1));
      r.setStart(pos.node, a);
      r.setEnd(pos.node, Math.min(pos.node.data.length, a + 1));
      const rect = r.getBoundingClientRect();
      if (rect && rect.height > 0) rectTop = rect.top;
    } catch (e) { /* 落到块级兜底 */ }
  }
  if (rectTop == null) rectTop = block.getBoundingClientRect().top;
  const box = readerEl.getBoundingClientRect();
  const targetY = box.top + Math.max(8, readerEl.clientHeight * 0.18);
  const max = Math.max(0, readerEl.scrollHeight - readerEl.clientHeight);
  return clamp(readerEl.scrollTop + (rectTop - targetY), 0, max);
}

function sameAnchor(a, b) {
  if (!a || !b || a.ch !== b.ch) return false;
  if (Number.isInteger(a.p) && Number.isInteger(b.p)) {
    return a.p === b.p && Math.abs((a.o || 0) - (b.o || 0)) <= 2;
  }
  if (Number.isFinite(a.co) && Number.isFinite(b.co)) return Math.abs(a.co - b.co) <= 2;
  return Math.abs((a.ratio || 0) - (b.ratio || 0)) < 0.002;
}

function anchorFromBook(book) {
  if (!book) return null;
  if (book.progress && book.progress.ch != null) return Object.assign({ v: 2 }, book.progress);
  if (book.lastChapter == null) return null;
  return {
    v: 2,
    ch: book.lastChapter,
    ratio: book.lastRatio || 0,
    top: book.lastScroll || 0,
    at: book.lastReadAt || 0
  };
}

/** 读这本书的“最新进度”：storage 里的版本比书上的旧字段新就用它 */
async function readLatestProgress(bookId, book) {
  let rec = null;
  try {
    const key = PROGRESS_KEY + bookId;
    const res = await chrome.storage.local.get(key);
    rec = (res && res[key]) || null;
  } catch (e) { /* 忽略 */ }
  seenVer.set(bookId, Math.max(seenVer.get(bookId) || 0, Number(rec && rec.ver) || 0));
  let best = rec && rec.ch != null ? Object.assign({ v: 2 }, rec) : null;
  const legacy = anchorFromBook(book);
  if (legacy && (!best || (legacy.at || 0) > (best.at || 0) + 1000)) best = legacy;
  if (best) best.ch = clamp(best.ch | 0, 0, chapterCount - 1);
  return best;
}

/** 把本地位置提交给 background，由它分配单调递增的版本号再广播 */
function publishProgress(bookId, anchor) {
  try {
    chrome.runtime.sendMessage({ type: 'progress-commit', bookId, anchor, by: ME_ID }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res && res.ver) {
        seenVer.set(bookId, Math.max(seenVer.get(bookId) || 0, res.ver));
      }
    });
  } catch (e) { /* 扩展被重载等，忽略 */ }
}

function setupProgressSync() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const key of Object.keys(changes)) {
      if (key.indexOf(PROGRESS_KEY) !== 0) continue;
      const rec = changes[key].newValue;
      if (rec) onRemoteProgress(key.slice(PROGRESS_KEY.length), rec);
    }
  });
  // 切回这个标签页 / 重新打开侧边栏：直接用最新进度（用户刚回来，就是希望看到最新）
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    flushLanding();
    pullLatestProgress(true);
  });
}

async function pullLatestProgress(force) {
  if (!currentBook || view !== 'reader') return;
  try {
    const key = PROGRESS_KEY + currentBook.id;
    const res = await chrome.storage.local.get(key);
    const rec = res && res[key];
    if (rec && rec.ver && rec.ver > (seenVer.get(currentBook.id) || 0)) {
      onRemoteProgress(currentBook.id, rec);
      if (force) maybeFollowRemote(true);
    }
  } catch (e) { /* 忽略 */ }
}

function onRemoteProgress(bookId, rec) {
  if (!rec || rec.ch == null) return;
  const ver = Number(rec.ver) || 0;
  const prev = seenVer.get(bookId) || 0;
  if (ver && ver <= prev) return; // 旧版本，一律不认
  if (rec.by === ME_ID) {
    seenVer.set(bookId, Math.max(prev, ver));
    return;
  }
  if (!currentBook || currentBook.id !== bookId || view !== 'reader') {
    seenVer.set(bookId, Math.max(prev, ver)); // 没在读这本：只记版本，下次打开用
    return;
  }
  if (!isBehind(rec)) {
    seenVer.set(bookId, Math.max(prev, ver)); // 已经基本在同一处，没必要跳
    return;
  }
  remotePending = { bookId, rec: Object.assign({ v: 2 }, rec) };
  maybeFollowRemote();
}

function isBehind(rec) {
  const cur = lastAnchor && lastAnchor.ch === currentIndex ? lastAnchor : captureAnchor();
  if (!cur) return false; // 算不出现有位置就不动，宁可下次再说
  if ((rec.ch | 0) !== cur.ch) return true;
  if (Number.isInteger(rec.p) && Number.isInteger(cur.p) && rec.p === cur.p) {
    return Math.abs((rec.o || 0) - (cur.o || 0)) > SYNC_EPS_CHARS;
  }
  if (Number.isFinite(rec.co) && Number.isFinite(cur.co)) {
    return Math.abs(rec.co - cur.co) > SYNC_EPS_CHARS;
  }
  return Math.abs((rec.ratio || 0) - (cur.ratio || 0)) > 0.01;
}

/** 正在读就先不跳；停手 SYNC_ACTIVE_MS 之后再跟随，避免读到一半突然跳走 */
function maybeFollowRemote(force) {
  clearTimeout(followTimer);
  followTimer = 0;
  if (!remotePending) return;
  if (!currentBook || currentBook.id !== remotePending.bookId || view !== 'reader') {
    remotePending = null;
    return;
  }
  if (surfaceHidden()) {
    applyRemoteProgress(true);
    return;
  }
  const idleFor = Date.now() - lastUserAt;
  if (!force && idleFor < SYNC_ACTIVE_MS) {
    followTimer = setTimeout(maybeFollowRemote, SYNC_ACTIVE_MS - idleFor + 60);
    return;
  }
  applyRemoteProgress(false);
}

function surfaceHidden() {
  return IS_PEEK ? !surfaceVisible : document.hidden;
}

async function applyRemoteProgress(hidden) {
  const p = remotePending;
  remotePending = null;
  if (!p) return;
  const rec = p.rec;
  const pendingVer = Number(rec.ver) || 0;
  // 等待期间本地又提交了更新的位置（说明用户还在这边读）：这条旧进度作废，别来回跳
  if (pendingVer && pendingVer < (seenVer.get(p.bookId) || 0)) return;
  const ch = clamp(rec.ch | 0, 0, chapterCount - 1);
  seenVer.set(p.bookId, Math.max(seenVer.get(p.bookId) || 0, pendingVer));
  lastCommitted = rec; // 已经在这处，别马上又提交一遍同样的位置
  lastAnchor = rec;
  if (hidden) {
    // 看不见的时候只更新状态：浮层隐藏后布局清零，落位留到显示出来再做
    pendingLanding = { ch, anchor: rec, render: ch !== currentIndex };
    return;
  }
  applyingRemote = true;
  applyLockUntil = Date.now() + 1200;
  try {
    if (ch !== currentIndex) {
      await renderChapter(ch, { anchor: rec });
    } else {
      const y = anchorScrollTop(rec);
      if (y != null) el.reader.scrollTop = clamp(y, 0, Math.max(0, el.reader.scrollHeight - el.reader.clientHeight));
      updateReaderInfo();
      lastAnchor = captureAnchor() || rec;
    }
  } finally {
    setTimeout(() => { applyingRemote = false; }, 80);
  }
}

/** 隐藏期间攒下的落位，等真正显示出来再执行（浮层打开时用） */
function flushLanding() {
  if (!pendingLanding || !currentBook || view !== 'reader' || surfaceHidden()) return;
  const land = pendingLanding;
  pendingLanding = null;
  if (land.render || land.ch !== currentIndex) renderChapter(land.ch, { anchor: land.anchor });
  else {
    const y = anchorScrollTop(land.anchor);
    if (y != null) el.reader.scrollTop = clamp(y, 0, Math.max(0, el.reader.scrollHeight - el.reader.clientHeight));
    updateReaderInfo();
  }
}

/* ============================== 翻页 / 键盘 ============================== */

function turnPage(dir) {
  const readerEl = el.reader;
  const max = Math.max(0, readerEl.scrollHeight - readerEl.clientHeight);
  const step = Math.max(60, Math.round(readerEl.clientHeight * 0.86));
  if (dir > 0) {
    if (max <= 4 || readerEl.scrollTop >= max - 4) {
      gotoChapter(currentIndex + 1);
      return;
    }
    readerEl.scrollTop = Math.min(max, readerEl.scrollTop + step);
  } else {
    if (readerEl.scrollTop <= 2) {
      gotoChapter(currentIndex - 1, { toEnd: true });
      return;
    }
    readerEl.scrollTop = Math.max(0, readerEl.scrollTop - step);
  }
  updateReaderInfo();
  saveProgressSoon();
}

function onKeyDown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    handleEscape();
    return;
  }

  const tag = (e.target && e.target.tagName ? e.target.tagName : '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (view !== 'reader') return;
  if (!el.sheetToc.hidden || !el.sheetSettings.hidden) return;
  lastUserAt = Date.now(); // 有键盘操作就算“正在读”，远端进度先别跳

  if (e.key === ' ' || e.code === 'Space') {
    e.preventDefault();
    turnPage(e.shiftKey ? -1 : 1);
    return;
  }
  if (e.key === 'ArrowRight' || e.key === 'PageDown') {
    e.preventDefault();
    turnPage(1);
    return;
  }
  if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
    e.preventDefault();
    turnPage(-1);
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    el.reader.scrollTop += 120;
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    el.reader.scrollTop -= 120;
  }
}

async function handleEscape() {
  if (!el.sheetToc.hidden || !el.sheetSettings.hidden) {
    closeSheets();
    return;
  }
  if (IS_PEEK) {
    postHost('peek-close');
    return;
  }
  await requestClosePanel();
}

/* ============================== 目录 / 设置面板 ============================== */

function openToc() {
  if (!currentBook) return;
  el.sheetSettings.hidden = true;
  el.sheetToc.hidden = false;
  el.mask.hidden = false;
  renderToc();
}

function renderToc() {
  const frag = document.createDocumentFragment();
  const titles = currentBook && currentBook.titles ? currentBook.titles : [];
  for (let i = 0; i < chapterCount; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chapter-row' + (i === currentIndex ? ' active' : '');
    btn.textContent = titles[i] || '第 ' + (i + 1) + ' 章';
    btn.addEventListener('click', () => {
      closeSheets();
      gotoChapter(i);
    });
    frag.appendChild(btn);
  }
  el.chapterList.innerHTML = '';
  el.chapterList.appendChild(frag);
  const active = el.chapterList.querySelector('.chapter-row.active');
  if (active) active.scrollIntoView({ block: 'center' });
}

function openSettings() {
  el.sheetToc.hidden = true;
  el.sheetSettings.hidden = false;
  el.mask.hidden = false;
  syncSettingsUI();
}

function closeSheets() {
  el.sheetToc.hidden = true;
  el.sheetSettings.hidden = true;
  el.mask.hidden = true;
}

/* ============================== 关闭 / 与后台通信 ============================== */

function connectBackground() {
  if (!chrome.windows || !chrome.windows.getCurrent) return;
  chrome.windows.getCurrent().then((w) => {
    myWindowId = w.id;
    connectPort(w.id);
  }).catch(() => {});
}

/** 长连接断了（service worker 被回收）就重连并重新 hello，background 才能记住侧边栏是开着的 */
function connectPort(winId) {
  try {
    const port = chrome.runtime.connect({ name: 'novel-panel' });
    port.postMessage({ type: 'hello', windowId: winId });
    port.onDisconnect.addListener(() => {
      setTimeout(() => {
        if (myWindowId != null) connectPort(myWindowId);
      }, 1000);
    });
  } catch (e) { /* 忽略 */ }
}

function initWindowId() {
  if (!chrome.windows || !chrome.windows.getCurrent) return;
  chrome.windows.getCurrent().then((w) => {
    myWindowId = w.id;
  }).catch(() => {});
}

async function requestClosePanel() {
  await saveProgressNow();
  try {
    const res = await chrome.runtime.sendMessage({ type: 'close-panel', windowId: myWindowId });
    if (res && res.ok) return;
  } catch (e) { /* 继续兜底 */ }
  try {
    window.close();
  } catch (e) { /* 无法关闭 */ }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'panel-self-close') {
    try {
      window.close();
    } catch (e) { /* 忽略 */ }
  }
});

/* ============================== 浮层模式 ============================== */

let peekPostAt = 0;

function postHost(type, payload) {
  if (window.parent === window) return;
  try {
    const msg = Object.assign({ source: 'novel-frame', type }, payload || {});
    window.parent.postMessage(msg, '*');
  } catch (e) { /* 忽略 */ }
}

function setupPeekBridge() {
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.source !== 'novel-host') return;
    // 宿主页的配色方案变化时（例如站点切主题），同步嵌入文档，保持画布透明
    if (d.type === 'peek-scheme') {
      hostScheme = d.scheme === 'dark' ? 'dark' : 'light';
      document.documentElement.style.colorScheme = hostScheme;
      return;
    }
    if (d.type === 'peek-show') {
      surfaceVisible = true;
      flushLanding();
      pullLatestProgress(true);
      return;
    }
    if (d.type === 'peek-hide') {
      surfaceVisible = false;
      saveProgressNow(); // 收起前把位置落盘（此时布局可能已经清零，靠 lastAnchor）
      maybeFollowRemote();
    }
  });
  document.addEventListener('mousemove', () => {
    const now = Date.now();
    if (now - peekPostAt < 200) return;
    peekPostAt = now;
    postHost('peek-mouseenter');
  });
  document.addEventListener('mouseleave', () => postHost('peek-mouseleave'));
  postHost('peek-ready');
}

function setupPeekChrome() {
  if (el.peekGrip) el.peekGrip.hidden = false;
  if (el.btnCollapse) {
    el.btnCollapse.hidden = false;
    el.btnCollapse.addEventListener('click', () => postHost('peek-collapse'));
  }
  const grip = el.peekGrip;
  if (grip) {
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try {
        grip.setPointerCapture(e.pointerId);
      } catch (err) { /* 忽略 */ }
      const startScreenX = e.screenX;
      const startWidth = window.innerWidth;
      const onMove = (ev) => {
        const w = startWidth - (ev.screenX - startScreenX);
        postHost('peek-resize', { width: w });
      };
      const onUp = () => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onUp);
        grip.removeEventListener('pointercancel', onUp);
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp);
      grip.addEventListener('pointercancel', onUp);
    });
  }
}

/* ============================== 提示 ============================== */

function toast(msg, ms = 2200) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, ms);
}

function showProgress(msg) {
  el.progressToast.textContent = msg;
  el.progressToast.hidden = false;
}

function hideProgress() {
  el.progressToast.hidden = true;
}
