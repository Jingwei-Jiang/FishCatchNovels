/* 摸鱼小说 · TXT 解析器（纯函数，无外部依赖）
 *
 * 识别常见「第X章 / 序章 / Chapter N」标题切分章节；
 * 识别不到章节标题时按约 1.2 万字切块。由 app.js 在导入 TXT 时调用。
 */
'use strict';

(function (global) {
  const HEADING_RE = /^\s*(?:第\s*[0-9零一二三四五六七八九十百千万两〇]{1,12}\s*[章节回卷集篇部][^\n]{0,40}|(?:序章|楔子|引子|前言|序言|尾声|后记|番外)[^\n]{0,40}|Chapter\s+[0-9IVXLC]+[^\n]{0,40}|CHAPTER\s+[0-9IVXLC]+[^\n]{0,40})\s*$/i;

  function findHeadingLines(lines) {
    const marks = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line && line.length <= 48 && HEADING_RE.test(line)) {
        marks.push({ i, title: line });
      }
    }
    return marks;
  }

  function chunkLines(lines) {
    // 没有章节标记：按约 1.2 万字切块
    const CHUNK = 12000;
    const chapters = [];
    let buf = [];
    let len = 0;
    let n = 0;
    function flush() {
      const body = buf.join('\n').trim();
      buf = [];
      len = 0;
      if (!body) return;
      n++;
      chapters.push({ title: '第 ' + n + ' 节', text: body });
    }
    for (const line of lines) {
      buf.push(line);
      len += line.length + 1;
      if (len >= CHUNK) flush();
    }
    flush();
    return chapters;
  }

  /** TXT 解析入口：返回 { title, chapters }，chapters 元素为 { title, text } */
  function parseTxt(text, fileName) {
    text = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const marks = findHeadingLines(lines);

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
      for (const ch of chunkLines(lines)) chapters.push(ch);
    }

    if (!chapters.length) throw new Error('没有解析到正文，可能是空文件');
    return { title, chapters };
  }

  global.NovelTxt = { parse: parseTxt };
})(typeof window !== 'undefined' ? window : globalThis);
