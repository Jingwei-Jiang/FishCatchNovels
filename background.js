/* 摸鱼小说 · background service worker
 *
 * 职责：
 *  1. 快捷键 / 工具栏图标：按设置打开网页浮层（默认）或原生侧边栏
 *  2. 接收浮层/侧边栏的消息：关闭侧边栏、查询面板状态、打开快捷键设置页
 *  3. 记录侧边栏打开状态，避免浮层和侧边栏同时出现
 *  4. 页面里没有 content script 时（扩展刚安装/更新），按需注入一次
 */
'use strict';

const PANEL_PORT = 'novel-panel';

/** 已知打开的侧边栏窗口 id 集合 */
const openWindows = new Set();
/** 最近一次聚焦的窗口，快捷键触发时用作目标窗口（避免 await 丢失手势） */
let lastWindowId = chrome.windows.WINDOW_ID_CURRENT;
/** 缓存的打开方式，commands 回调里必须同步读取；启动瞬间为未知态 */
let cachedMode = null;
/** 触发方式：shortcut（快捷键）/ hover（鼠标悬停），互斥；未知态不抑制快捷键 */
let cachedOpenMode = null;

function readMode(settings) {
  return settings && settings.mode === 'panel' ? 'panel' : 'overlay';
}

function readOpenMode(settings) {
  // 新装/没存过设置时默认是「网页浮窗 + 鼠标悬停」
  if (!settings) return 'hover';
  const wantsHover = settings.openMode === 'hover'
    || (settings.openMode == null
      && (settings.mode == null || (settings.hover && settings.hover.enabled)));
  // 悬停只对网页浮层有意义，侧边栏形态一律按快捷键处理
  if (!wantsHover || settings.mode === 'panel') return 'shortcut';
  return 'hover';
}

try {
  chrome.storage.local.get('settings').then((res) => {
    const s = res && res.settings;
    cachedMode = readMode(s);
    cachedOpenMode = readOpenMode(s);
  }).catch(() => {});
} catch (e) { /* 忽略 */ }

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const s = changes.settings.newValue;
  const prevMode = cachedMode;
  cachedMode = readMode(s);
  cachedOpenMode = readOpenMode(s);
  // 显示方式变了：把另一种形态已经打开的面板收起来，避免浮窗和侧边栏同时出现
  if (prevMode !== cachedMode) {
    if (cachedMode === 'panel') hideAllOverlays();
    else closeAllPanels();
  }
});

chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== chrome.windows.WINDOW_ID_NONE) lastWindowId = id;
});

// 尽量缓存一个真实窗口 id，快捷键里就不需要 await（await 会消耗用户手势）
try {
  chrome.windows.getLastFocused().then((w) => {
    if (w && w.id != null) lastWindowId = w.id;
  }).catch(() => {});
} catch (e) { /* 忽略 */ }

function setupPanelBehavior() {
  // 图标点击由 onClicked 自己处理，这样浮层模式才能生效
  try {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  } catch (e) { /* 忽略 */ }
}
setupPanelBehavior();
chrome.runtime.onInstalled.addListener(setupPanelBehavior);
chrome.runtime.onStartup.addListener(setupPanelBehavior);

// Chrome 141+ 的事件，能更准确地同步打开状态
if (chrome.sidePanel.onOpened) {
  chrome.sidePanel.onOpened.addListener((info) => {
    if (info && info.windowId != null) openWindows.add(info.windowId);
  });
}
if (chrome.sidePanel.onClosed) {
  chrome.sidePanel.onClosed.addListener((info) => {
    if (info && info.windowId != null) openWindows.delete(info.windowId);
  });
}

// 侧边栏页面会建立长连接，断开即代表面板已关闭
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT) return;
  let winId = null;
  port.onMessage.addListener((msg) => {
    if (msg && msg.type === 'hello' && msg.windowId != null) {
      winId = msg.windowId;
      openWindows.add(winId);
    }
  });
  port.onDisconnect.addListener(() => {
    if (winId != null) openWindows.delete(winId);
  });
});

async function closePanel(winId) {
  const id = winId != null ? winId : lastWindowId;
  if (chrome.sidePanel.close) {
    try {
      await chrome.sidePanel.close({ windowId: id });
      openWindows.delete(id);
      return { ok: true, via: 'api' };
    } catch (e) {
      /* 落到下面的兜底方案 */
    }
  }
  // 兜底：让面板页面自己 window.close()（老版本 Chrome 没有 sidePanel.close）
  try {
    await chrome.runtime.sendMessage({ type: 'panel-self-close', windowId: id });
  } catch (e) {
    /* 面板可能已经不在了 */
  }
  return { ok: true, via: 'fallback' };
}

/** 关掉所有网页里的浮层（切到侧边栏形态时用） */
async function hideAllOverlays() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (e) { /* 忽略 */ }
  await Promise.all(tabs.map((tab) => (
    tab && tab.id != null
      ? chrome.tabs.sendMessage(tab.id, { type: 'hide-peek' }).catch(() => {})
      : null
  )));
}

/** 关掉所有已知的侧边栏（切到网页浮层形态时用） */
async function closeAllPanels() {
  const ids = new Set(openWindows);
  if (lastWindowId != null) ids.add(lastWindowId);
  await Promise.all(Array.from(ids).map((id) => closePanel(id)));
}

async function getActiveTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  } catch (e) { /* 忽略 */ }
  if (!tabs || !tabs.length) {
    try {
      tabs = await chrome.tabs.query({ active: true });
    } catch (e) { /* 忽略 */ }
  }
  return tabs && tabs[0] ? tabs[0] : null;
}

/** 给当前页面发消息；页面还没注入过 content script 时补注入一次再试 */
async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (e2) {
      return null;
    }
  }
}

async function toggleOverlay() {
  const tab = await getActiveTab();
  if (!tab || tab.id == null) return false;
  const res = await sendToTab(tab.id, { type: 'toggle-peek' });
  if (!res) {
    // chrome://、应用商店、PDF 等页面无法注入，退回侧边栏
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    } catch (e) { /* 没有手势，可能失败 */ }
    return false;
  }
  // 浮层打开时，顺手关掉同窗口的原生侧边栏，避免两个面板同时出现
  if (res.visible && openWindows.has(tab.windowId)) {
    closePanel(tab.windowId);
  }
  return true;
}

function toggleNativePanel(winId) {
  if (openWindows.has(winId)) {
    closePanel(winId);
    return;
  }
  // 必须同步调用 open()，任何 await 都会消耗掉用户手势
  chrome.sidePanel.open({ windowId: winId }).then(() => {
    openWindows.add(winId);
  }).catch(() => {
    chrome.sidePanel.open({ windowId: chrome.windows.WINDOW_ID_CURRENT }).catch(() => {});
  });
}

function isRestrictedUrl(tab) {
  const url = (tab && tab.url) || '';
  if (!url) return false;
  if (!/^(https?|file):/i.test(url)) return true;
  return /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-novel-panel') return;
  const mode = cachedMode || 'overlay';
  // 只有「网页浮层 + 鼠标悬停」才不响应快捷键；侧边栏形态快捷键始终可用
  if (mode === 'overlay' && cachedOpenMode === 'hover') return;
  const winId = tab && tab.windowId != null ? tab.windowId : lastWindowId;
  // chrome:// 等页面注入不了浮层，直接走侧边栏，也避免 await 消耗用户手势
  if (mode === 'panel' || isRestrictedUrl(tab)) {
    toggleNativePanel(winId);
  } else {
    toggleOverlay();
  }
});

chrome.action.onClicked.addListener((tab) => {
  const winId = tab && tab.windowId != null ? tab.windowId : lastWindowId;
  if (cachedMode === 'panel' || isRestrictedUrl(tab)) {
    toggleNativePanel(winId);
  } else {
    toggleOverlay();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'close-panel') {
    const winId = msg.windowId != null ? msg.windowId : (sender.tab ? sender.tab.windowId : lastWindowId);
    closePanel(winId).then((r) => sendResponse(r));
    return true;
  }

  if (msg.type === 'panel-state') {
    const winId = sender.tab ? sender.tab.windowId : msg.windowId;
    sendResponse({ open: openWindows.has(winId) });
    return true;
  }

  if (msg.type === 'open-shortcuts-page') {
    try {
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false });
    }
    return true;
  }

  if (msg.type === 'progress-commit') {
    commitProgress(msg).then((r) => sendResponse(r));
    return true;
  }
});

/* ---------- 阅读进度：在 service worker 里串行发版本号，保证“最新”可判定 ---------- */

/** 单调递增的进度版本号；跨 service worker 重启也不会回退（退回 Date.now() 也只会更大） */
let progressSeq = 0;

async function commitProgress(msg) {
  const bookId = String(msg.bookId || '');
  const anchor = msg.anchor;
  if (!bookId || !anchor || typeof anchor !== 'object' || anchor.ch == null) return { ok: false };
  const ver = Math.max(Date.now(), progressSeq + 1);
  progressSeq = ver;
  const rec = Object.assign({}, anchor, { ver, at: Date.now(), by: String(msg.by || '') });
  const key = 'progress:' + bookId;
  try {
    await chrome.storage.local.set({ [key]: rec });
  } catch (e) {
    return { ok: false };
  }
  return { ok: true, ver };
}
