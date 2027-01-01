import * as pdfjsLib from "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs";

const normalizeSpace = s => String(s || "").replace(/\s+/g, " ").trim();

// Mã lỗi sau khi đã ghép text
const CODE_FULL = /\b(\d{3}-\d{3}|\d{3}-[xX]{3}|OF-\d{2,3}|SC\d{3}(?:-\d{2})?|E\d{3,4}(?:-\d{4})?|C-?\d{4}|F\d{3,4}|U\d{3,4})\b/i;

function inferModel(filename, firstPageText = "") {
  const text = (filename + " " + firstPageText).toUpperCase();
  if (/C2263|C2265/.test(text)) return "DC-V C2263 / C2265";
  if (/5570|4570/.test(text)) return "AP 5570 / 4570";
  if (/4070|5070/.test(text)) return "AP/DC-V 4070 / 5070";
  if (/3065|3060|2060/.test(text)) return "AP/DC-V 3065 / 3060 / 2060";
  if (/IM\s*C|IMC/.test(text)) return "IM C Series";
  if (/MP\s*C|MPC/.test(text)) return "MP C Series";
  return filename.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim() || "Chưa phân loại";
}

function groupByRows(items, tolerance = 4) {
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.y - b.y) > tolerance) return b.y - a.y;
    return a.x - b.x;
  });
  const rows = [];
  for (const item of sorted) {
    let row = rows.find(r => Math.abs(r.y - item.y) <= tolerance);
    if (!row) {
      row = { y: item.y, items: [] };
      rows.push(row);
    }
    row.items.push(item);
  }
  return rows.map(r => r.items.sort((a, b) => a.x - b.x));
}

function rowText(row) {
  // Ghép sát các token gần nhau (x sát nhau) để tránh tách "024" "-" "965"
  let out = "";
  let prev = null;
  for (const t of row) {
    const s = t.str;
    if (!s) continue;
    if (prev == null) {
      out = s;
    } else {
      const gap = t.x - (prev.x + (prev.width || 0));
      // Khoảng cách nhỏ → ghép sát (không space), lớn → thêm space
      out += (gap < 2.5 ? "" : " ") + s;
    }
    prev = t;
  }
  return normalizeSpace(out);
}

function isGarbageDesc(desc) {
  if (!desc || desc.length < 3) return true;
  // Toàn số / dấu
  if (/^[\d\s.,\-–—]+$/.test(desc)) return true;
  // Quá nhiều số 3 chữ số liên tiếp
  if ((desc.match(/\b\d{3}\b/g) || []).length >= 4) return true;
  // Có Version + dài
  if (/\bVersion\s*[\d.]+\b/i.test(desc) && desc.length > 25) return true;
  // Ít chữ cái
  const letters = (desc.match(/[a-zA-ZÀ-ỹ]/g) || []).length;
  if (letters < 3) return true;
  return false;
}

function cleanDesc(desc) {
  if (!desc) return "";
  desc = desc.replace(/\.{2,}.*$/, "");           // dots TOC
  desc = desc.replace(/\s+\d{1,4}\s*$/, "");      // số trang cuối
  desc = desc.replace(/(\s*\b\d{3}\b\s*){3,}/g, " "); // dãy 345 346 347
  desc = desc.replace(/\bVersion\s*[\d.]+\b.*$/i, "");
  desc = desc.replace(/\bDC-?V\s*C\d{4}\s*\/\s*C\d{4}\b.*$/i, "");
  return normalizeSpace(desc);
}

function extractFromLine(text) {
  const m = text.match(CODE_FULL);
  if (!m) return null;

  const code = m[1].toUpperCase();
  // Phần sau mã lỗi
  const after = text.slice(text.indexOf(m[1]) + m[1].length);
  let desc = cleanDesc(after);

  // Phần trước (đôi khi mô tả nằm trước? hiếm) — bỏ
  if (isGarbageDesc(desc)) return null;

  return { code, description: desc };
}

const CAUSE_HEADERS = /^(cause|nguyên\s*nhân|detection|possible\s*cause|symptom|error\s*description)/i;
const REMEDY_HEADERS = /^(remedy|action|procedure|solution|khắc\s*phục|corrective\s*action|how\s*to|countermeasure|repair|check\s*point)/i;

function parseRows(rows, model, sourceId, pageNo) {
  const found = [];
  let chain = "";
  let current = null;
  let section = "desc";

  for (const row of rows) {
    const text = rowText(row);
    if (!text || text.length < 2) continue;

    const chainMatch = text.match(/\bCHAIN\s*(\d{1,3})\b/i);
    if (chainMatch) chain = chainMatch[1].padStart(2, "0");

    const extracted = extractFromLine(text);

    if (extracted) {
      if (current) found.push(current);

      const tocLike = /\.{3,}/.test(text) || (text.match(/\b\d{3}\b/g) || []).length >= 4;

      current = {
        id: `${sourceId}:${pageNo}:${extracted.code}:${found.length}`,
        sourceId,
        model,
        code: extracted.code,
        description: extracted.description,
        cause: "",
        remedy: "",
        chain,
        page: pageNo,
        _score: tocLike ? 15 : 40
      };
      section = tocLike ? "lock" : "desc";
      continue;
    }

    if (!current || section === "lock") continue;

    // Bỏ dòng toàn số
    if ((text.match(/\b\d{3}\b/g) || []).length >= 5) continue;
    if (/^[\d\s.,\-]+$/.test(text)) continue;

    if (CAUSE_HEADERS.test(text)) {
      section = "cause";
      if (text.length < 28) continue;
    } else if (REMEDY_HEADERS.test(text)) {
      section = "remedy";
      if (text.length < 28) continue;
    }

    if (section === "cause") {
      if (current.cause.length < 1200) {
        current.cause = normalizeSpace(current.cause + " " + text);
        current._score += 20;
      }
    } else if (section === "remedy") {
      if (current.remedy.length < 1500) {
        current.remedy = normalizeSpace(current.remedy + " " + text);
        current._score += 50;
      }
    } else if (section === "desc") {
      if (current.description.length < 90 && /[a-zA-Z]{3,}/.test(text)) {
        const extra = cleanDesc(text);
        if (!isGarbageDesc(extra)) {
          current.description = normalizeSpace(current.description + " " + extra);
        }
      } else if (current.cause.length < 400 && /[a-zA-Z]{3,}/.test(text)) {
        current.cause = normalizeSpace(current.cause + " " + text);
        section = "cause";
      }
    }
  }

  if (current) found.push(current);

  for (const item of found) {
    // Nếu description vẫn rác → đánh điểm thấp
    if (isGarbageDesc(item.description)) {
      item._score = -100;
      item.description = item.code; // tạm
    }
    if (!item.cause || item.cause.length < 5 || isGarbageDesc(item.cause)) {
      item.cause = item.description;
    }
    if (!item.remedy || item.remedy.length < 5) {
      item.remedy = "Chưa tách được bước xử lý riêng từ PDF. Vui lòng mở trang " + item.page + " của file nguồn để xem chi tiết.";
    } else {
      item._score += 100;
    }
    item.cause = item.cause.replace(/\s{2,}/g, " ").trim();
    item.remedy = item.remedy.replace(/\s{2,}/g, " ").trim();
    item.description = item.description.replace(/\s{2,}/g, " ").trim();
  }

  return found.filter(r => r._score > -50);
}

export async function parsePDF(file, onProgress = () => {}) {
  const data = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const sourceId = `${file.name}:${file.size}:${file.lastModified}`;
  const records = [];
  let firstText = "";
  let totalChars = 0;

  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
    const page = await pdf.getPage(pageNo);
    const content = await page.getTextContent();
    const items = content.items
      .filter(x => typeof x.str === "string" && x.str.trim())
      .map(x => ({
        str: x.str,
        x: x.transform[4],
        y: x.transform[5],
        width: x.width || 0
      }));

    const pageStr = items.map(x => x.str).join(" ");
    totalChars += pageStr.length;
    if (pageNo === 1) firstText = pageStr;

    const rows = groupByRows(items);
    records.push(...parseRows(rows, inferModel(file.name, firstText), sourceId, pageNo));
    onProgress(pageNo, pdf.numPages);
  }

  if (totalChars < 40) {
    throw new Error(`File "${file.name}" là bản scan dạng hình ảnh (không có dữ liệu text). Vui lòng dùng file PDF đã OCR.`);
  }

  const model = inferModel(file.name, firstText);
  records.forEach(r => { r.model = model; });

  // Chọn bản tốt nhất mỗi mã
  const unique = new Map();
  for (const r of records) {
    const key = r.code + "|" + r.model;
    const prev = unique.get(key);
    if (!prev || (r._score || 0) > (prev._score || 0)) {
      unique.set(key, r);
    }
  }

  const finalRecords = [...unique.values()].map(r => {
    delete r._score;
    return r;
  });

  return {
    records: finalRecords,
    source: {
      id: sourceId,
      name: file.name,
      model,
      pages: pdf.numPages,
      importedAt: Date.now(),
      count: finalRecords.length
    }
  };
}
