/* 摸鱼小说 · 页面内容脚本
 *
 * 负责“网页内贴边浮层”阅读模式（主模式）：
 *  - 快捷键 / 工具栏图标 / 设置按钮 → background 发消息 toggle / show
 *  - 可选：鼠标移到网页右边缘自动出现，移开自动隐藏
 *  - 浮层左边缘可拖动调宽，可收起到右边缘的小标签
 *  - Esc 在浮层内由浮层页面自己处理
 *
 * 为什么主模式不是 chrome.sidePanel：
 *   1. 侧边栏是并排的独立 WebContents，无法透出网页，透明度只能是“和面板底色混合”；
 *   2. sidePanel.open() 只允许在用户手势里调用，鼠标悬停不算手势。
 *   用扩展页 iframe 覆盖在网页上，才能做出真正的背景透明、直接透出网页的效果。
 */
'use strict';

(function () {
  if (!claimInstance()) return;

  /** 顶层页面只初始化一次；重复注入时交给已有实例恢复节点，返回 false */
  function claimInstance() {
    if (window.top !== window) return false; // 只处理顶层页面
    // manifest 注入和 background 兜底注入可能命中同一个页面，避免双份浮层与监听
    if (window.__novelPeekInjected) {
      // SPA/局部渲染可能把节点摘掉，或 document 被重写：让已有实例把节点挂回去
      if (typeof window.__novelPeekRecover === 'function') {
        try { window.__novelPeekRecover(); } catch (e) { /* 忽略 */ }
      }
      return false;
    }
    window.__novelPeekInjected = true;
    return true;
  }

  const DEFAULT_HOVER = { triggerWidth: 24, hideDelay: 600, width: 380, effect: true };
  const HOST_ID = 'novel-peek-host';
  const TAB_ID = 'novel-peek-tab';

  let hover = Object.assign({}, DEFAULT_HOVER);
  /** 悬停模式是否开启（与快捷键模式互斥；侧边栏形态下恒为 false） */
  let hoverOn = false;
  /** 当前是否是侧边栏形态（此时页面里不应保留任何浮层入口） */
  let panelMode = false;
  /** mousemove 监听是否已经挂上，避免侧边栏模式残留悬停监听 */
  let hoverListening = false;
  let host = null;
  let frame = null;
  let visible = false;
  let hideTimer = null;
  let showBusy = false;
  let armed = true; // 防止“刚隐藏又立刻弹出”的死循环
  let frameReady = false;
  let loadTimer = null;
  let widthSaveTimer = null;
  let edgeTab = null;
  let tabHideTimer = null;
  let styleEl = null;
  let hostObserver = null;
  let lastHref = location.href;

  function injectStyle() {
    if (styleEl && styleEl.isConnected) return;
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-novel-peek', '1');
    styleEl.textContent = `
      #${HOST_ID} {
        position: fixed; top: 0; right: 0; height: 100vh;
        z-index: 2147483647; display: none;
        pointer-events: none; opacity: 0;
        transform: translateX(14px);
        transition: opacity .16s ease, transform .16s ease;
      }
      #${HOST_ID}.novel-peek-visible {
        opacity: 1; transform: none; pointer-events: auto;
      }
      #${HOST_ID} > iframe {
        width: 100%; height: 100%; border: 0; display: block;
        background: transparent;
        /* 画布配色由 app 侧按宿主页显式设置，这里别再继承深色 */
        color-scheme: normal;
      }
      #${TAB_ID} {
        position: fixed; right: 0; top: 50%;
        width: 24px; height: 66px;
        transform: translateY(-50%);
        display: flex; align-items: center; justify-content: center;
        border-radius: 10px 0 0 10px;
        background: rgba(38, 40, 46, 0.88);
        color: #f0f1f3;
        font: 12px/1 -apple-system, "Microsoft YaHei", "PingFang SC", sans-serif;
        letter-spacing: 2px;
        writing-mode: vertical-rl;
        box-shadow: -2px 0 10px rgba(0, 0, 0, 0.18);
        z-index: 2147483647;
        cursor: pointer;
        opacity: 0;
        pointer-events: none;
        user-select: none;
        transition: opacity .2s ease;
      }
      #${TAB_ID}.novel-peek-tab-visible {
        opacity: 1; pointer-events: auto;
      }
    `;
    (document.head || document.documentElement).appendChild(styleEl);
  }

  /** 页面局部渲染可能把浮层节点摘掉：挂回去，不重建 iframe，阅读状态不丢 */
  function ensureHostAttached() {
    if (!host || host.isConnected) return;
    const parent = document.body || document.documentElement;
    if (parent) parent.appendChild(host);
  }

  /** 只观察 html/body 的直接子节点：范围有限，能覆盖“整块重绘把浮层删掉”的站点 */
  function startHostWatch() {
    if (hostObserver || typeof MutationObserver === 'undefined') return;
    hostObserver = new MutationObserver(() => {
      ensureHostAttached();
      if (effectOn) enableOrb(); // 光球节点被页面重绘删掉时一并挂回
    });
    try {
      hostObserver.observe(document.documentElement, { childList: true });
      if (document.body) hostObserver.observe(document.body, { childList: true });
    } catch (e) { /* 忽略 */ }
  }

  function bindDocumentHooks() {
    if (document.__novelPeekHooks) return;
    document.__novelPeekHooks = true;
    document.addEventListener('visibilitychange', onVisibilityChange);
    // 常见 pjax/局部导航库的 DOM 事件（自定义事件 content script 也能收到）
    ['pjax:end', 'pjax:success', 'turbolinks:load', 'swup:contentReplaced'].forEach((name) => {
      document.addEventListener(name, onPossibleNav);
    });
  }

  function onVisibilityChange() {
    if (document.hidden) hide(true);
  }

  /** 局部导航之后：节点挂回去、document 级监听补回来 */
  function onPossibleNav() {
    lastHref = location.href;
    ensureHostAttached();
    bindDocumentHooks();
    if (!visible) armed = true;
  }

  /** 宿主页当前实际使用的配色方案：嵌入文档要跟它一致，iframe 画布才会透明 */
  function hostColorScheme() {
    try {
      const raw = (getComputedStyle(document.documentElement).colorScheme || 'normal').trim();
      if (raw.includes('dark') && !raw.includes('light')) return 'dark';
      if (raw.includes('light') && !raw.includes('dark')) return 'light';
      // normal 按规范只支持浅色；light dark 才跟随系统
      if (raw.includes('light') && raw.includes('dark')) {
        return window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
      return 'light';
    } catch (e) {
      return 'light';
    }
  }

  function ensureFrame() {
    if (host) return;
    injectStyle();
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.width = hover.width + 'px';
    const scheme = hostColorScheme();
    frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('sidepanel.html?peek=1&resume=1&scheme=' + scheme);
    frame.dataset.scheme = scheme;
    frame.setAttribute('title', '小说浮层');
    frame.setAttribute('allowtransparency', 'true');
    frame.style.colorScheme = 'normal';
    frame.style.backgroundColor = 'transparent';
    host.appendChild(frame);
    (document.body || document.documentElement).appendChild(host);
    startHostWatch();
  }

  function sendToFrame(type, payload) {
    if (!frame || !frame.contentWindow) return;
    try {
      const msg = Object.assign({ source: 'novel-host', type: type }, payload || {});
      frame.contentWindow.postMessage(msg, '*');
    } catch (e) { /* 忽略 */ }
  }

  async function panelIsOpen() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'panel-state' });
      return !!(res && res.open);
    } catch (e) {
      return false; // 扩展被重载等情况，静默当作未打开
    }
  }

  async function maybeShow(force) {
    if (visible || showBusy) return;
    showBusy = true;
    try {
      if (!force && (await panelIsOpen())) return;
      hideEdgeTab();
      ensureFrame();
      ensureHostAttached();
      // 宿主页可能在隐藏期间换了配色，重新打开时同步一次
      const scheme = hostColorScheme();
      if (frame && frame.dataset.scheme !== scheme) {
        frame.dataset.scheme = scheme;
        sendToFrame('peek-scheme', { scheme: scheme });
      }
      host.style.width = hover.width + 'px';
      host.style.display = 'block';
      // 强制 reflow 后再加类，保证过渡动画生效
      void host.offsetWidth;
      host.classList.add('novel-peek-visible');
      visible = true;
      armed = false;
      if (effectOn && orbState === 'follow') {
        orbTargetAlpha = 0;
        orbKick();
      }
      sendToFrame('peek-show');
      // 少数站点（严格 CSP）不允许嵌入扩展页面，检测不到就收起
      clearTimeout(loadTimer);
      if (!frameReady) {
        loadTimer = setTimeout(() => {
          if (!frameReady && visible) {
            hide(true);
            console.warn('[摸鱼小说] 该页面可能禁止嵌入扩展浮层，请改用侧边栏模式或刷新页面。');
          }
        }, 3000);
      }
    } catch (e) {
      // 扩展被重载 / 页面上不允许创建 iframe 等，静默失败
      hide(true);
    } finally {
      showBusy = false;
    }
  }

  function hide(instant) {
    clearTimeout(hideTimer);
    hideTimer = null;
    if (effectOn && orb) {
      orbTargetAlpha = 0;
      orbKick();
    }
    if (!visible) return;
    visible = false;
    if (host) {
      host.classList.remove('novel-peek-visible');
      if (instant) {
        host.style.display = 'none';
      } else {
        setTimeout(() => {
          if (!visible && host) host.style.display = 'none';
        }, 200);
      }
    }
    sendToFrame('peek-hide');
    armed = false;
  }

  function scheduleHide(delay) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => hide(false), Math.max(0, delay));
  }

  /* ---------- 收起到右边缘的小标签 ---------- */

  function showEdgeTab() {
    injectStyle();
    if (!edgeTab) {
      edgeTab = document.createElement('div');
      edgeTab.id = TAB_ID;
      edgeTab.textContent = '小说';
      edgeTab.title = '打开小说浮层';
      edgeTab.addEventListener('click', () => {
        hideEdgeTab();
        if (panelMode) return; // 侧边栏形态下不再打开浮层
        maybeShow(true);
      });
      (document.documentElement || document.body).appendChild(edgeTab);
    }
    edgeTab.classList.add('novel-peek-tab-visible');
    clearTimeout(tabHideTimer);
    tabHideTimer = setTimeout(hideEdgeTab, 20000); // 20 秒后自动收起，避免长期挂在页面上
  }

  function hideEdgeTab() {
    clearTimeout(tabHideTimer);
    tabHideTimer = null;
    if (edgeTab) edgeTab.classList.remove('novel-peek-tab-visible');
  }

  function collapseToEdge() {
    hide(true);
    showEdgeTab();
  }

  /* ---------- 拖拽调宽 ---------- */

  function applyWidth(width) {
    const w = Math.min(760, Math.max(300, Math.round(width)));
    hover.width = w;
    if (host) host.style.width = w + 'px';
    clearTimeout(widthSaveTimer);
    widthSaveTimer = setTimeout(() => {
      chrome.storage.local.get('settings').then((res) => {
        const s = (res && res.settings) || {};
        s.hover = Object.assign({}, DEFAULT_HOVER, s.hover, { width: w });
        return chrome.storage.local.set({ settings: s });
      }).catch(() => {});
    }, 400);
  }

  /* ---------- 悬停光球（仅「网页浮窗 + 鼠标悬停」） ---------- */

  const ORB_ID = 'novel-hover-orb';
  const RING_ID = 'novel-hover-ring';
  const ORB_BASE = 84; // 元素固定 84px，大小只靠 transform: scale 改，避免触发布局
  const ORB_RANGE = 340; // 距右边缘多远开始浮现（纯位置判定，不看速度）

  let effectOn = false;
  let effectStyle = null;
  let orb = null;
  let ring = null;
  let orbRaf = 0;
  let orbState = 'idle'; // idle | follow | ripple
  let orbX = 0;
  let orbY = 0;
  let orbTargetX = 0;
  let orbTargetY = 0;
  let orbScale = 0.42;
  let orbTargetScale = 0.42;
  let orbAlpha = 0;
  let orbTargetAlpha = 0;
  let lastMoveX = null;
  let lastMoveY = null;
  let rippleT = 0;
  let rippleX = 0;
  let rippleY = 0;
  let rippleBase = 1;
  let leaveBound = false;

  function enableOrb() {
    if (!effectOn) {
      // 触摸设备、chrome:// 等页面直接跳过
      if (!window.matchMedia || matchMedia('(hover: none)').matches) return;
      if (!/^(https?|file):$/.test(location.protocol)) return;
      effectOn = true;
    }
    if (!effectStyle) {
      effectStyle = document.createElement('style');
      effectStyle.setAttribute('data-novel-effect', '1');
      effectStyle.textContent = `
        #${ORB_ID}, #${RING_ID} {
          position: fixed; left: 0; top: 0;
          width: ${ORB_BASE}px; height: ${ORB_BASE}px;
          border-radius: 50%; pointer-events: none;
          will-change: transform, opacity;
          opacity: 0;
          z-index: 2147483646;
          contain: layout style paint;
          transform: translate3d(-200px, -200px, 0) scale(.4);
        }
        #${ORB_ID} {
          background: #a9d6f6;
          border: 1px solid rgba(104, 170, 222, .35);
        }
        #${RING_ID} {
          border: 2px solid rgba(122, 186, 236, .6);
        }
      `;
      (document.head || document.documentElement).appendChild(effectStyle);
    }
    if (effectStyle && !effectStyle.isConnected) {
      (document.head || document.documentElement).appendChild(effectStyle);
    }
    if (!orb) {
      ring = document.createElement('div');
      ring.id = RING_ID;
      orb = document.createElement('div');
      orb.id = ORB_ID;
      (document.documentElement || document.body).appendChild(ring);
      (document.documentElement || document.body).appendChild(orb);
    } else {
      if (ring && !ring.isConnected) (document.documentElement || document.body).appendChild(ring);
      if (!orb.isConnected) (document.documentElement || document.body).appendChild(orb);
    }
    if (!leaveBound) {
      document.documentElement.addEventListener('mouseleave', onOrbLeave);
      leaveBound = true;
    }
  }

  function disableOrb() {
    effectOn = false;
    if (orbRaf) cancelAnimationFrame(orbRaf);
    orbRaf = 0;
    orbState = 'idle';
    if (leaveBound) {
      document.documentElement.removeEventListener('mouseleave', onOrbLeave);
      leaveBound = false;
    }
    // 关掉后页面里不留节点/样式，也不留效果专用监听
    if (orb && orb.parentNode) orb.parentNode.removeChild(orb);
    if (ring && ring.parentNode) ring.parentNode.removeChild(ring);
    if (effectStyle && effectStyle.parentNode) effectStyle.parentNode.removeChild(effectStyle);
    orb = null;
    ring = null;
    effectStyle = null;
    orbAlpha = 0;
    orbTargetAlpha = 0;
  }

  function onOrbLeave() {
    orbTargetAlpha = 0;
    orbTargetScale = 0.5;
    orbKick();
  }

  function orbPlace(node, x, y, s) {
    if (!node) return;
    node.style.transform = 'translate3d(' + (x - ORB_BASE / 2) + 'px,' + (y - ORB_BASE / 2) + 'px,0) scale(' + s + ')';
  }

  function orbFrame(now) {
    orbRaf = 0;
    const dt = Math.min(64, Math.max(8, now - (orbFrame.last || now)));
    orbFrame.last = now;
    if (!effectOn || !orb) return;

    if (orbState === 'ripple') {
      rippleT += dt / 520;
      const p = Math.min(1, rippleT);
      const e = 1 - Math.pow(1 - p, 3);
      if (ring) {
        orbPlace(ring, rippleX, rippleY, 0.6 + 1.8 * e);
        ring.style.opacity = String((1 - p) * 0.7);
      }
      orbPlace(orb, rippleX, rippleY, rippleBase * (1 - 0.3 * e));
      orb.style.opacity = String(orbAlpha * (1 - p));
      if (p >= 1) {
        orbState = 'idle';
        orb.style.opacity = '0';
        if (ring) ring.style.opacity = '0';
        return;
      }
      orbRaf = requestAnimationFrame(orbFrame);
      return;
    }

    orbX += (orbTargetX - orbX) * 0.28;
    orbY += (orbTargetY - orbY) * 0.28;
    orbScale += (orbTargetScale - orbScale) * 0.24;
    orbAlpha += (orbTargetAlpha - orbAlpha) * 0.22;

    // 收敛后停掉 rAF：鼠标停住时光球保持，不再每帧空转
    if (Math.abs(orbTargetAlpha - orbAlpha) < 0.004
      && Math.abs(orbTargetScale - orbScale) < 0.004
      && Math.abs(orbTargetX - orbX) < 0.5
      && Math.abs(orbTargetY - orbY) < 0.5) {
      orbAlpha = orbTargetAlpha;
      orbScale = orbTargetScale;
      orbX = orbTargetX;
      orbY = orbTargetY;
      if (orbTargetAlpha === 0) orbState = 'idle';
      orbPlace(orb, orbX, orbY, orbScale);
      orb.style.opacity = String(orbAlpha);
      return;
    }

    if (orbAlpha < 0.02 && orbTargetAlpha === 0) {
      orbAlpha = 0;
      orb.style.opacity = '0';
      orbState = 'idle';
      if (ring) ring.style.opacity = '0';
      return;
    }
    orbPlace(orb, orbX, orbY, orbScale);
    orb.style.opacity = String(orbAlpha);
    orbRaf = requestAnimationFrame(orbFrame);
  }

  function orbKick() {
    if (orbRaf) return;
    orbFrame.last = 0;
    orbRaf = requestAnimationFrame(orbFrame);
  }

  /** 纯位置判定：越靠近右边缘越实；停在区域内会一直保持，不看移动速度 */
  function feedOrb(x, y) {
    if (!effectOn || !orb || visible) return;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    if (!vw) return;
    const dist = vw - x;
    const prox = dist < -20 || dist >= ORB_RANGE
      ? 0
      : Math.max(0, Math.min(1, 1 - dist / ORB_RANGE));
    if (prox > 0.02) {
      if (orbState !== 'follow') {
        orbX = x;
        orbY = y;
        orbScale = 0.42;
        orbAlpha = 0.03;
      } else if (Math.abs(x - orbX) + Math.abs(y - orbY) > 140) {
        // 高速甩动时采样点很稀，直接贴到最新位置，避免圆球拖在半路
        orbX = x;
        orbY = y;
      }
      orbState = 'follow';
      orbTargetX = x + 12 * prox; // 向边缘吸附一点，形成被牵引的感觉
      orbTargetY = y;
      orbTargetScale = 0.42 + 0.78 * prox;
      orbTargetAlpha = 0.16 + 0.42 * prox;
      orbKick();
    } else if (orbState === 'follow') {
      orbTargetAlpha = 0;
      orbKick();
    }
  }

  /** 进入触发区、浮窗打开时：水滴涟漪扩散 + 圆球淡出 */
  function playOrbRipple(x, y) {
    if (!effectOn || !orb) return;
    rippleX = x;
    rippleY = y;
    rippleBase = orbScale || 0.7;
    orbAlpha = Math.max(orbAlpha, 0.3);
    orbX = x; // 涟漪以真实触发点为圆心，不能用手感滞后的圆球位置
    orbY = y;
    rippleT = 0;
    orbState = 'ripple';
    if (ring) ring.style.opacity = '0.7';
    orbKick();
  }

  function triggerHoverAt(x, y) {
    if (visible || !armed) return;
    armed = false; // 本次已触发，离开触发区两倍宽度后才允许再次自动弹出
    playOrbRipple(x, y);
    maybeShow(false);
  }

  /* ---------- 鼠标 ---------- */

  function onMouseMove(e) {
    if (!hoverOn) return;
    const w = window.innerWidth || document.documentElement.clientWidth;
    if (!w) return;
    const edge = w - hover.triggerWidth;
    const x = e.clientX;
    const y = e.clientY;
    const prevX = lastMoveX;
    const prevY = lastMoveY;
    lastMoveX = x;
    lastMoveY = y;
    feedOrb(x, y);

    if (x >= edge) {
      if (!visible && armed) {
        // 触发判定用真实事件点：只有本次采样跨过边界才算到达；
        // 高速甩动时采样稀疏，用相邻两点插值出边界上的落点，避免涟漪画在半路
        let ty = y;
        if (prevX != null && x !== prevX) {
          const t = (edge - prevX) / (x - prevX);
          if (t >= 0 && t <= 1) ty = prevY + (y - prevY) * t;
        }
        triggerHoverAt(edge, ty);
      }
      return;
    }

    // 指针离开触发区两倍宽度后，重新允许自动弹出
    if (x < w - hover.triggerWidth * 2) armed = true;
    if (visible) scheduleHide(hover.hideDelay);
  }

  /** 指针直接甩出窗口时，用离开点补一次“是否真的到过触发区”的判定 */
  function onHoverMouseOut(e) {
    if (!hoverOn || visible || !armed) return;
    if (e.relatedTarget) return; // 只是在页面元素之间移动
    const w = window.innerWidth || document.documentElement.clientWidth;
    if (!w) return;
    const edge = w - hover.triggerWidth;
    if (e.clientX >= edge) triggerHoverAt(edge, e.clientY);
    lastMoveX = null;
    lastMoveY = null;
  }

  window.addEventListener('message', onFrameMessage);

  function onFrameMessage(e) {
    const d = e.data;
    if (!d || d.source !== 'novel-frame') return;
    if (!frame || e.source !== frame.contentWindow) return; // 只接受自己 iframe 的消息
    handleFrameEvent(d);
  }

  function handleFrameEvent(d) {
    switch (d.type) {
      case 'peek-mouseenter': onFrameMouseEnter(); break;
      case 'peek-mouseleave': onFrameMouseLeave(); break;
      case 'peek-ready': onFrameReady(); break;
      case 'peek-close': hide(true); break;
      case 'peek-collapse': collapseToEdge(); break;
      case 'peek-resize': onFrameResize(d.width); break;
      default: break;
    }
  }

  function onFrameMouseEnter() {
    clearTimeout(hideTimer);
    hideTimer = null;
    if (effectOn && orb) {
      orbTargetAlpha = 0;
      orbKick();
    }
  }

  function onFrameMouseLeave() {
    if (hoverOn) scheduleHide(hover.hideDelay);
  }

  function onFrameReady() {
    frameReady = true;
    clearTimeout(loadTimer);
  }

  function onFrameResize(width) {
    if (width) applyWidth(width);
  }

  /** 只在悬停真正生效时挂 mousemove；切到快捷键/侧边栏后一个监听都不留 */
  function syncHoverListener() {
    if (hoverOn === hoverListening) return;
    hoverListening = hoverOn;
    if (hoverOn) {
      window.addEventListener('mousemove', onMouseMove, { passive: true, capture: true });
      window.addEventListener('mouseout', onHoverMouseOut, { passive: true, capture: true });
    } else {
      window.removeEventListener('mousemove', onMouseMove, { capture: true });
      window.removeEventListener('mouseout', onHoverMouseOut, { capture: true });
      lastMoveX = null;
      lastMoveY = null;
    }
  }

  window.addEventListener('resize', () => hide(true), { passive: true });
  window.addEventListener('popstate', onPossibleNav);
  window.addEventListener('pageshow', onPossibleNav);
  bindDocumentHooks();
  // pushState/hash 导航没有原生事件：有浮层后低频查一下 URL，顺带兜底节点被摘掉
  setInterval(pollHostAttachment, 800);

  function pollHostAttachment() {
    if (!host) return;
    if (location.href !== lastHref) onPossibleNav();
    else ensureHostAttached();
  }

  /* ---------- 来自 background 的指令 ---------- */

  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  function onRuntimeMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'toggle-peek') {
      respondTogglePeek(sendResponse);
      return true;
    }
    if (msg.type === 'show-peek') {
      respondShowPeek(sendResponse);
      return true;
    }
    if (msg.type === 'hide-peek') {
      hide(true);
      hideEdgeTab();
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'peek-state') {
      sendResponse({ visible: visible });
      return true;
    }
  }

  async function respondTogglePeek(sendResponse) {
    if (visible) {
      hide(false);
      sendResponse({ visible: false });
      return;
    }
    await maybeShow(true);
    sendResponse({ visible: visible });
  }

  async function respondShowPeek(sendResponse) {
    await maybeShow(true);
    sendResponse({ ok: visible, visible: visible });
  }

  /* ---------- 设置同步 ---------- */

  chrome.storage.onChanged.addListener(onSettingsChanged);

  function onSettingsChanged(changes, area) {
    if (area !== 'local' || !changes.settings) return;
    const wasHover = hoverOn;
    applySettings(changes.settings.newValue);
    // 只有从悬停模式切走时才收起，改字号等设置不该关掉正在看的浮层
    if (wasHover && !hoverOn) hide(true);
  }

  function applySettings(settings) {
    const h = (settings && settings.hover) || DEFAULT_HOVER;
    hover = Object.assign({}, DEFAULT_HOVER, h);
    panelMode = !!(settings && settings.mode === 'panel');
    if (!settings || settings.mode == null) {
      // 没存过设置 / 只有旧 hover 字段：按新默认（网页浮窗 + 鼠标悬停）
      hoverOn = settings ? settings.openMode !== 'shortcut' : true;
    } else {
      const legacyHover = settings.openMode == null && !!(settings.hover && settings.hover.enabled);
      // 侧边栏形态不支持悬停触发，直接当快捷键处理
      hoverOn = !panelMode && (settings.openMode === 'hover' || legacyHover);
    }
    syncHoverListener();
    if (panelMode) hideEdgeTab(); // 侧边栏形态下不残留“小说”边缘标签
    // 光球只在浮窗 + 悬停时启用；关掉开关会移除节点和效果监听
    if (hoverOn && hover.effect !== false) enableOrb();
    else disableOrb();
    if (host) host.style.width = hover.width + 'px';
  }

  chrome.storage.local.get('settings').then((res) => {
    applySettings(res && res.settings);
  }).catch(() => {});

  // 重复注入时由顶部守卫调用：把节点挂回、补回 document 级监听，不重复初始化
  window.__novelPeekRecover = () => {
    ensureHostAttached();
    bindDocumentHooks();
  };
})();
