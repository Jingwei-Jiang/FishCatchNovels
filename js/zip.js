/* 摸鱼小说 · 极简 ZIP 读取器（只读，支持 store / deflate，ZIP64 基本支持）
 *
 * 不依赖任何第三方库：解压使用浏览器原生 DecompressionStream('deflate-raw')，
 * 配合 chrome-extension 页面天然离线可用。
 */
'use strict';

(function (global) {
  const SIG_EOCD = 0x06054b50;
  const SIG_EOCD64 = 0x06064b50;
  const SIG_EOCD64_LOC = 0x07064b50;
  const SIG_CENTRAL = 0x02014b50;
  const SIG_LOCAL = 0x04034b50;

  const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
  const utf8Loose = new TextDecoder('utf-8');

  function decodeText(u8) {
    // 先按 UTF-8 严格解码，失败再退回 GB18030（兼容 GBK / GB2312）
    try {
      return utf8Fatal.decode(u8);
    } catch (e) {
      try {
        return new TextDecoder('gb18030').decode(u8);
      } catch (e2) {
        return utf8Loose.decode(u8);
      }
    }
  }

  function normalizeName(name) {
    return String(name || '').replace(/\\/g, '/').replace(/^\.\//, '');
  }

  async function inflateRaw(u8) {
    if (!u8.length) return new Uint8Array(0);
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持 DecompressionStream，无法解压 EPUB（需要 Chrome 103+）');
    }
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }

  class ZipArchive {
    constructor(bytes, view, entries) {
      this.data = bytes;
      this.view = view;
      this.entries = entries; // name -> entry
      this.lower = new Map();
      for (const [name, info] of entries) this.lower.set(name.toLowerCase(), info);
    }

    static async open(buffer) {
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

      // 1. 找 End of Central Directory（从尾部往前扫）
      let eocd = -1;
      const stop = Math.max(0, bytes.length - 65557);
      for (let i = bytes.length - 22; i >= stop; i--) {
        if (view.getUint32(i, true) === SIG_EOCD) {
          eocd = i;
          break;
        }
      }
      if (eocd < 0) throw new Error('不是有效的 ZIP / EPUB 文件');

      let total = view.getUint16(eocd + 10, true);
      let cdSize = view.getUint32(eocd + 12, true);
      let cdOffset = view.getUint32(eocd + 16, true);

      // 2. ZIP64
      if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        const loc = eocd - 20;
        if (loc >= 0 && view.getUint32(loc, true) === SIG_EOCD64_LOC) {
          const z64 = Number(view.getBigUint64(loc + 8, true));
          if (z64 >= 0 && z64 + 56 <= bytes.length && view.getUint32(z64, true) === SIG_EOCD64) {
            total = Number(view.getBigUint64(z64 + 32, true));
            cdSize = Number(view.getBigUint64(z64 + 40, true));
            cdOffset = Number(view.getBigUint64(z64 + 48, true));
          }
        }
      }

      // 3. 读中央目录
      const entries = new Map();
      let p = cdOffset;
      const cdEnd = Math.min(bytes.length, cdOffset + cdSize);
      for (let n = 0; n < total && p + 46 <= cdEnd; n++) {
        if (view.getUint32(p, true) !== SIG_CENTRAL) break;
        const flags = view.getUint16(p + 8, true);
        const method = view.getUint16(p + 10, true);
        let compSize = view.getUint32(p + 20, true);
        let uncompSize = view.getUint32(p + 24, true);
        const nameLen = view.getUint16(p + 28, true);
        const extraLen = view.getUint16(p + 30, true);
        const commentLen = view.getUint16(p + 32, true);
        let localOffset = view.getUint32(p + 42, true);
        const name = normalizeName(utf8Loose.decode(bytes.subarray(p + 46, p + 46 + nameLen)));

        // ZIP64 extra 字段
        if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
          let ep = p + 46 + nameLen;
          const epEnd = ep + extraLen;
          while (ep + 4 <= epEnd) {
            const id = view.getUint16(ep, true);
            const size = view.getUint16(ep + 2, true);
            if (id === 0x0001) {
              let q = ep + 4;
              if (uncompSize === 0xffffffff && q + 8 <= epEnd) {
                uncompSize = Number(view.getBigUint64(q, true));
                q += 8;
              }
              if (compSize === 0xffffffff && q + 8 <= epEnd) {
                compSize = Number(view.getBigUint64(q, true));
                q += 8;
              }
              if (localOffset === 0xffffffff && q + 8 <= epEnd) {
                localOffset = Number(view.getBigUint64(q, true));
                q += 8;
              }
              break;
            }
            ep += 4 + size;
          }
        }

        if (name && !name.endsWith('/')) {
          entries.set(name, {
            name,
            method,
            flags,
            compSize,
            uncompSize,
            localOffset,
            isUtf8: !!(flags & 0x0800)
          });
        }
        p += 46 + nameLen + extraLen + commentLen;
      }

      if (!entries.size) throw new Error('ZIP 内没有可读取的文件');
      return new ZipArchive(bytes, view, entries);
    }

    /** 支持大小写不敏感的兜底查找 */
    find(name) {
      const n = normalizeName(name);
      return this.entries.get(n) || this.lower.get(n.toLowerCase()) || null;
    }

    has(name) {
      return !!this.find(name);
    }

    names() {
      return Array.from(this.entries.keys());
    }

    async bytes(name) {
      const info = typeof name === 'string' ? this.find(name) : name;
      if (!info) return null;
      const view = this.view;
      const lh = info.localOffset;
      if (lh + 30 > this.data.length || view.getUint32(lh, true) !== SIG_LOCAL) {
        throw new Error('ZIP 数据损坏：' + info.name);
      }
      const nameLen = view.getUint16(lh + 26, true);
      const extraLen = view.getUint16(lh + 28, true);
      const start = lh + 30 + nameLen + extraLen;
      const data = this.data.subarray(start, start + info.compSize);
      if (info.method === 0) return data;
      if (info.method === 8) return inflateRaw(data);
      throw new Error('不支持的 ZIP 压缩方式（' + info.method + '）：' + info.name);
    }

    async text(name) {
      const info = typeof name === 'string' ? this.find(name) : name;
      if (!info) return null;
      const u8 = await this.bytes(info);
      return u8 ? decodeText(u8) : null;
    }
  }

  global.NovelZip = { open: (buffer) => ZipArchive.open(buffer), decodeText };
})(typeof window !== 'undefined' ? window : globalThis);
