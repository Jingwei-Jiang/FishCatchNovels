/* 摸鱼小说 · EPUB 解析（纯前端，基于 zip.js + DOMParser）
 *
 * 解析出：书名、作者、封面、章节（HTML）以及章节引用的图片（原始字节）。
 * 图片在本项目里会被存进 IndexedDB，渲染时用 Blob URL 显示。
 */
'use strict';

(function (global) {
  function safeDecode(href) {
    try {
      return decodeURIComponent(href);
    } catch (e) {
      return href;
    }
  }

  function stripHash(href) {
    const i = href.indexOf('#');
    return i < 0 ? href : href.slice(0, i);
  }

  function dirname(p) {
    const i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
  }

  /** 把 href 解析成 ZIP 内的绝对路径；外部链接返回空串 */
  function resolvePath(baseDir, href) {
    href = stripHash(safeDecode(String(href || '').trim()));
    if (!href) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return '';
    const out = href.startsWith('/') ? [] : (baseDir ? baseDir.split('/').filter(Boolean) : []);
    for (const seg of href.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    return out.join('/');
  }

  /** 按 localName 找元素（兼容带命名空间前缀的 OPF） */
  function byLocal(root, local) {
    const out = [];
    const all = root.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      if (all[i].localName === local) out.push(all[i]);
    }
    return out;
  }

  function firstByLocal(root, local) {
    const all = root.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      if (all[i].localName === local) return all[i];
    }
    return null;
  }

  function guessImageType(path) {
    const ext = (path.split('.').pop() || '').toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'svg') return 'image/svg+xml';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    return 'application/octet-stream';
  }

  function cleanDocument(doc) {
    doc.querySelectorAll('script, style, link, meta, iframe, object, embed, form, input, button, audio, video, source, track, noscript')
      .forEach((n) => n.remove());
    doc.querySelectorAll('*').forEach((el) => {
      const attrs = Array.from(el.attributes || []);
      for (const attr of attrs) {
        const name = attr.name;
        if (/^on/i.test(name) || name === 'style' || name === 'class' || name === 'id' || name === 'width' || name === 'height') {
          el.removeAttribute(name);
        }
      }
    });
  }

  async function parse(buffer, fileName, onProgress) {
    const zip = await global.NovelZip.open(buffer);

    // ---- 1. container.xml → OPF 路径 ----
    let opfPath = '';
    try {
      const containerXml = await zip.text('META-INF/container.xml');
      if (containerXml) {
        const cdoc = new DOMParser().parseFromString(containerXml, 'application/xml');
        const rootfile = firstByLocal(cdoc, 'rootfile');
        if (rootfile) opfPath = rootfile.getAttribute('full-path') || '';
      }
    } catch (e) { /* 忽略 */ }
    if (!opfPath || !zip.has(opfPath)) {
      const found = zip.names().find((n) => /\.opf$/i.test(n));
      if (found) opfPath = found;
    }
    if (!opfPath) throw new Error('EPUB 结构异常：找不到 OPF 文件');

    const opfText = await zip.text(opfPath);
    const opf = new DOMParser().parseFromString(opfText, 'application/xml');
    if (opf.getElementsByTagName('parsererror').length) {
      throw new Error('EPUB 的 OPF 文件解析失败');
    }
    const baseDir = dirname(opfPath);

    // ---- 2. 元数据 / manifest / spine ----
    let title = '';
    let author = '';
    for (const el of byLocal(opf, 'title')) {
      if ((el.namespaceURI || '').includes('dc') || el.nodeName.toLowerCase().startsWith('dc:')) {
        title = (el.textContent || '').trim();
        break;
      }
    }
    for (const el of byLocal(opf, 'creator')) {
      if ((el.namespaceURI || '').includes('dc') || el.nodeName.toLowerCase().startsWith('dc:')) {
        author = (el.textContent || '').trim();
        break;
      }
    }

    const manifest = new Map(); // id -> {path, type, props}
    const mediaTypes = new Map(); // path -> type
    for (const item of byLocal(opf, 'item')) {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (!id || !href) continue;
      const path = resolvePath(baseDir, href);
      if (!path) continue;
      const info = {
        path,
        type: (item.getAttribute('media-type') || '').toLowerCase(),
        props: item.getAttribute('properties') || ''
      };
      manifest.set(id, info);
      mediaTypes.set(path, info.type);
    }

    const spineItems = [];
    const spineEl = firstByLocal(opf, 'spine');
    if (spineEl) {
      for (const ref of byLocal(spineEl, 'itemref')) {
        const info = manifest.get(ref.getAttribute('idref'));
        if (info) spineItems.push(info);
      }
    }
    if (!spineItems.length) {
      throw new Error('EPUB 结构异常：spine 中没有章节');
    }

    // ---- 3. 目录标题（nav 或 NCX） ----
    const tocTitles = new Map();
    for (const info of manifest.values()) {
      if (!/nav/.test(info.props)) continue;
      try {
        const navText = await zip.text(info.path);
        if (!navText) continue;
        const navDoc = new DOMParser().parseFromString(navText, 'text/html');
        navDoc.querySelectorAll('a[href]').forEach((a) => {
          const p = resolvePath(dirname(info.path), a.getAttribute('href'));
          const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (p && t && !tocTitles.has(p)) tocTitles.set(p, t);
        });
      } catch (e) { /* 忽略 */ }
      break;
    }
    if (!tocTitles.size) {
      for (const info of manifest.values()) {
        if (info.type !== 'application/x-dtbncx+xml' && !/\.ncx$/i.test(info.path)) continue;
        try {
          const ncxText = await zip.text(info.path);
          if (!ncxText) continue;
          const ncx = new DOMParser().parseFromString(ncxText, 'application/xml');
          for (const np of byLocal(ncx, 'navPoint')) {
            const labelEl = byLocal(np, 'text')[0];
            const contentEl = byLocal(np, 'content')[0];
            const label = labelEl ? (labelEl.textContent || '').trim() : '';
            const src = contentEl ? contentEl.getAttribute('src') : '';
            if (!label || !src) continue;
            const p = resolvePath(dirname(info.path), src);
            if (p && !tocTitles.has(p)) tocTitles.set(p, label);
          }
        } catch (e) { /* 忽略 */ }
        break;
      }
    }

    // ---- 4. 逐章解析 ----
    const chapters = [];
    const imagePaths = new Set();
    let index = 0;

    for (const info of spineItems) {
      index++;
      if (!zip.has(info.path)) continue;
      let doc;
      try {
        const htmlText = await zip.text(info.path);
        if (!htmlText) continue;
        doc = new DOMParser().parseFromString(htmlText, 'text/html');
      } catch (e) {
        continue;
      }

      cleanDocument(doc);

      const chapterImages = [];
      // 普通 <img>
      doc.querySelectorAll('img').forEach((img) => {
        const src = img.getAttribute('src') || img.getAttribute('xlink:href') || img.getAttribute('data-src') || '';
        if (!src) {
          img.remove();
          return;
        }
        const p = resolvePath(dirname(info.path), src);
        if (!p) {
          img.remove();
          return;
        }
        img.removeAttribute('src');
        img.removeAttribute('data-src');
        img.setAttribute('data-img', p);
        if (!img.getAttribute('alt')) img.setAttribute('alt', '插图');
        chapterImages.push(p);
      });
      // SVG 里的 <image>
      doc.querySelectorAll('svg').forEach((svg) => {
        const imageEl = svg.querySelector('image');
        if (!imageEl) return;
        const href = imageEl.getAttribute('href') || imageEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
        const p = href ? resolvePath(dirname(info.path), href) : '';
        if (!p) {
          svg.remove();
          return;
        }
        const img = doc.createElement('img');
        img.setAttribute('data-img', p);
        img.setAttribute('alt', '插图');
        svg.replaceWith(img);
        chapterImages.push(p);
      });
      // 外链去掉，避免点一下把整页跳走
      doc.querySelectorAll('a').forEach((a) => {
        a.removeAttribute('href');
        a.removeAttribute('target');
      });

      const body = doc.body;
      const html = body ? body.innerHTML.trim() : '';
      if (!html) continue;
      const plain = body ? (body.textContent || '').replace(/\s+/g, '') : '';
      if (plain.length < 8 && chapterImages.length === 0) continue; // 空白页 / 版权页

      let chapterTitle = tocTitles.get(info.path) || '';
      if (!chapterTitle && body) {
        const h = body.querySelector('h1, h2, h3, h4');
        const t = h ? (h.textContent || '').replace(/\s+/g, ' ').trim() : '';
        if (t && t.length <= 80) chapterTitle = t;
      }
      if (!chapterTitle) chapterTitle = '第 ' + (chapters.length + 1) + ' 节';

      chapters.push({ title: chapterTitle, html });
      chapterImages.forEach((p) => imagePaths.add(p));

      if (onProgress && index % 4 === 0) {
        onProgress(index, spineItems.length);
        await new Promise((r) => setTimeout(r, 0)); // 让出主线程
      }
    }

    if (!chapters.length) throw new Error('EPUB 中没有解析到可阅读的章节');

    // ---- 5. 封面 ----
    let coverPath = '';
    for (const metaEl of byLocal(opf, 'meta')) {
      if ((metaEl.getAttribute('name') || '').toLowerCase() === 'cover') {
        const info = manifest.get(metaEl.getAttribute('content'));
        if (info) coverPath = info.path;
      }
    }
    if (!coverPath) {
      for (const info of manifest.values()) {
        if (/cover-image/.test(info.props)) {
          coverPath = info.path;
          break;
        }
      }
    }
    if (!coverPath) {
      const cand = Array.from(manifest.values()).find((m) => /cover/i.test(m.path) && /^image\//.test(m.type));
      if (cand) coverPath = cand.path;
    }

    // ---- 6. 收集图片字节 ----
    const images = [];
    const wanted = new Set(imagePaths);
    if (coverPath) wanted.add(coverPath);
    for (const p of wanted) {
      try {
        const bytes = await zip.bytes(p);
        if (!bytes || !bytes.length) continue;
        images.push({ path: p, bytes, type: mediaTypes.get(p) || guessImageType(p) });
      } catch (e) { /* 单张图片失败不影响阅读 */ }
    }

    let cover = null;
    if (coverPath) cover = images.find((im) => im.path === coverPath) || null;

    return {
      title: title || fileName.replace(/\.epub$/i, ''),
      author: author || '',
      chapters,
      images,
      cover
    };
  }

  global.NovelEpub = { parse };
})(typeof window !== 'undefined' ? window : globalThis);
