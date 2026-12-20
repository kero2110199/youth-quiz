'use strict';
/*
  قارئ ملفات Excel (xlsx) بسيط من غير أي مكتبة خارجية — بيقرأ أول شيت بس ويرجّع صفوف نصية.
  كمان فيه قارئ CSV.
*/
const zlib = require('zlib');

function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('الملف مش ملف Excel صالح');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    entries.set(name, { method, data: buf.slice(dataStart, dataStart + compSize) });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readEntry(entries, name) {
  const e = entries.get(name);
  if (!e) return null;
  try {
    return e.method === 0 ? e.data : zlib.inflateRawSync(e.data);
  } catch (_) { return null; }
}

const decode = (s) => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
  .replace(/&amp;/g, '&');

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml))) {
    const parts = [];
    const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tre.exec(m[1]))) parts.push(decode(t[1]));
    out.push(parts.join(''));
  }
  return out;
}

function colIndex(ref) {
  const letters = String(ref).replace(/[^A-Z]/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheet(xml, shared) {
  const rows = [];
  if (!xml) return rows;
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const cells = [];
    const cellRe = /<c\b([^>]*)\/>|<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1] || cm[2] || '';
      const body = cm[3] || '';
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      let value = '';
      if (type === 's') {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        value = v !== undefined ? (shared[Number(v)] || '') : '';
      } else if (type === 'inlineStr') {
        const parts = [];
        const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let t;
        while ((t = tre.exec(body))) parts.push(decode(t[1]));
        value = parts.join('');
      } else {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        value = v !== undefined ? decode(v) : '';
      }
      const idx = ref ? colIndex(ref) : cells.length;
      cells[idx] = String(value).trim();
    }
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
    rows.push(cells);
  }
  return rows;
}

function readXlsx(buf) {
  const entries = unzip(buf);
  const shared = parseSharedStrings(readEntry(entries, 'xl/sharedStrings.xml')?.toString('utf8'));
  // أول شيت من workbook.xml (لو مش لاقيينه بنقرأ sheet1)
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const wb = readEntry(entries, 'xl/workbook.xml')?.toString('utf8');
  const rels = readEntry(entries, 'xl/_rels/workbook.xml.rels')?.toString('utf8');
  if (wb && rels) {
    const first = (wb.match(/<sheet\b[^>]*r:id="([^"]+)"/) || [])[1];
    if (first) {
      const relRe = new RegExp('<Relationship[^>]*Id="' + first + '"[^>]*Target="([^"]+)"');
      const target = (rels.match(relRe) || [])[1];
      if (target) sheetPath = 'xl/' + target.replace(/^\/?xl\//, '').replace(/^\.\//, '');
    }
  }
  const xml = readEntry(entries, sheetPath)?.toString('utf8');
  if (!xml) throw new Error('مفيش شيت في الملف');
  return parseSheet(xml, shared);
}

function readCsv(text) {
  const clean = String(text).replace(/^\uFEFF/, '');
  const sep = clean.indexOf('\t') >= 0 && clean.indexOf(',') < 0 ? '\t' : (clean.indexOf(';') >= 0 && clean.indexOf(',') < 0 ? ';' : ',');
  const rows = [];
  let row = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQ) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === sep) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell.length || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows;
}

module.exports = { readXlsx, readCsv, unzip };
