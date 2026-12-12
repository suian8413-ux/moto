/**
 * One-time generator for the container-document fixtures used by the offline tests and
 * the real-acceptance script (A19). Deterministic: same input bytes on every run.
 *
 * The ZIP writer here is deliberately tiny (stored + deflate, CRC-32, no ZIP64) — it only
 * has to produce archives that a real Office/EPUB producer could also have produced, so
 * the readers under test (parse/zip.ts) see genuinely standard containers.
 *
 * Usage: node scripts/build-container-fixtures.mjs
 */
import { deflateRawSync } from "node:zlib";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "apps/server/src/operations/galagame/__fixtures__/mini-containers",
);

// ── minimal ZIP writer ────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const time =
    ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() / 2) & 0x1f);
  const day =
    (((date.getFullYear() - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0xf) << 5) |
    (date.getDate() & 0x1f);
  return { time, day };
}

/** entries: [{ name, data(Buffer|string), store?: boolean }] */
export function buildZip(entries, { timestamp = new Date(2026, 11, 11, 12, 0, 0) } = {}) {
  const { time, day } = dosDateTime(timestamp);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const method = entry.store ? 0 : 8;
    const payload = entry.store ? data : deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + payload.length;
  }
  const centralStart = offset;
  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

// ── DOCX fixture ──────────────────────────────────────────────────────────────
const DOCX_CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const DOCX_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

function wp(text, { style, outline } = {}) {
  const props = [];
  if (style) props.push(`<w:pStyle w:val="${style}"/>`);
  if (outline !== undefined) props.push(`<w:outlineLvl w:val="${outline}"/>`);
  const pPr = props.length ? `<w:pPr>${props.join("")}</w:pPr>` : "";
  const runs = text
    .split("\n")
    .map(
      (segment, index) =>
        `${index > 0 ? "<w:br/>" : ""}<w:r><w:t xml:space="preserve">${segment}</w:t></w:r>`,
    )
    .join("");
  return `<w:p>${pPr}${runs}</w:p>`;
}

const DOCX_BODY = [
  wp("GalaGame 学习指南", { style: "Title" }),
  wp("这份手册用于验证 DOCX 摄取：段落按文档顺序阅读，标题来自样式与大纲级别。", {}),
  wp("安装与运行", { style: "Heading1" }),
  wp(
    "PostgreSQL &amp; Drizzle 提供持久化，pg-boss 独占后台调度。导入器对项目目录完全只读，不写入任何字节。",
    {},
  ),
  wp("数据模型", { style: "标题 1" }),
  wp("gala_files 记录每个被索引文件的 sha256 与行数；gala_chunks 是检索的最小单位。", {}),
  wp("第一行内容\n第二行内容", {}),
  wp("故障排查", { outline: "1" }),
  wp("如果导入失败，检查 rootPath 是否存在以及文件是否超出大小上限。", {}),
];
const DOCX_TABLE = `<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>字段</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>类型</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>project_id</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>uuid</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>`;
const DOCX_DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${DOCX_BODY.join("")}${DOCX_TABLE}<w:sectPr/></w:body>
</w:document>`;

// ── EPUB fixture ──────────────────────────────────────────────────────────────
const EPUB_CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;

const EPUB_OPF = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:9d1bb1de-6e28-5d3a-9a52-1f0cf1d1e5aa</dc:identifier>
    <dc:title>GalaGame 学习手册</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="nav"/><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="ch3"/></spine>
</package>`;

const EPUB_NAV = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>目录</title></head>
<body><h1>目录</h1>
<nav epub:type="toc" xmlns:epub="http://www.idpf.org/2007/ops"><ol>
<li><a href="ch1.xhtml">第一章 起点</a></li>
<li><a href="ch2.xhtml">第二章 检索</a></li>
</ol></nav></body></html>`;

const EPUB_CH1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章 起点</title></head>
<body><h1>第一章 起点</h1>
<p>导入器只读遍历项目目录，扫描结果只进内存与数据库，从不写回被学习的文件夹。</p>
<p>指纹用 sha256 计算：内容不变则索引可复用，内容变更则证据标记为过期。</p></body></html>`;

const EPUB_CH2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第二章 检索</title></head>
<body><h1>第二章 检索</h1>
<p>gala_chunks 存储每个分块的 token，GIN 索引负责倒排召回，BM25 与字段权重负责排序。</p>
<h2>中文检索</h2>
<p>中文检索需要分词：连续 CJK 字符切成 bigram，检索命中可以解释到具体 token。</p>
<p>证据必须可回读：引用给出文件、行号与哈希，任何一者对不上都算失效。</p></body></html>`;

// A spine item whose text is noise only: the extractor must skip it and say so.
const EPUB_CH3 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>附录（无正文）</title>
<style>p { margin: 0; }</style></head>
<body><script>var unused = 1;</script></body></html>`;

// ── write fixtures ────────────────────────────────────────────────────────────
mkdirSync(OUT_DIR, { recursive: true });

const docx = buildZip([
  { name: "[Content_Types].xml", data: DOCX_CONTENT_TYPES },
  { name: "_rels/.rels", data: DOCX_RELS },
  { name: "word/document.xml", data: DOCX_DOCUMENT },
]);
writeFileSync(path.join(OUT_DIR, "sample.docx"), docx);

const epub = buildZip([
  { name: "mimetype", data: "application/epub+zip", store: true },
  { name: "META-INF/container.xml", data: EPUB_CONTAINER },
  { name: "OEBPS/content.opf", data: EPUB_OPF },
  { name: "OEBPS/nav.xhtml", data: EPUB_NAV },
  { name: "OEBPS/ch1.xhtml", data: EPUB_CH1 },
  { name: "OEBPS/ch2.xhtml", data: EPUB_CH2 },
  { name: "OEBPS/ch3.xhtml", data: EPUB_CH3 },
]);
writeFileSync(path.join(OUT_DIR, "sample.epub"), epub);

// A real error-path specimen: bytes that are NOT a zip at all.
writeFileSync(path.join(OUT_DIR, "broken.docx"), Buffer.from("definitely not a zip archive", "utf8"));

// A genuinely well-formed minimal PDF (one page, one line of text). Extraction does not
// exist yet, so it must surface as an honest "not implemented" file — this specimen keeps
// that path tested against a real PDF, not a fake.
function buildMinimalPdf() {
  const header = "%PDF-1.4\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    "4 0 obj\n<< /Length 62 >>\nstream\nBT /F1 14 Tf 72 770 Td (GalaGame PDF specimen) Tj ET\nendstream\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  const offsets = [];
  let cursor = header.length;
  for (const object of objects) {
    offsets.push(cursor);
    cursor += object.length;
  }
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  return Buffer.from(header + objects.join("") + xref + trailer, "latin1");
}
writeFileSync(path.join(OUT_DIR, "specimen.pdf"), buildMinimalPdf());

// A multi-page document PDF with a deliberately larger title font on each page, so the
// font-size heading heuristic has something real to detect. Three pages, deterministic.
function buildMultiPagePdf() {
  const pages = [
    {
      title: "Introduction to Retrieval",
      body: [
        "Retrieval is the process of finding relevant text for a query.",
        "An inverted index maps each token to the documents containing it.",
        "Ranking assigns higher scores to closer matches.",
      ],
    },
    {
      title: "Chunking Strategies",
      body: [
        "Long documents are split into chunks before indexing.",
        "Chunk boundaries should follow the document structure.",
        "Overlapping chunks can lose less context at the seams.",
      ],
    },
    {
      title: "Citation Coordinates",
      body: [
        "A citation names a file and an exact line range.",
        "Line numbers refer to the extracted text, not the raw bytes.",
        "Page labels let a reader find the original page.",
      ],
    },
  ];
  const header = "%PDF-1.4\n";
  // Objects live in a numbered table; the physical order MUST match the numbering or
  // the xref offsets point at the wrong objects (pdfjs then falls back to scanning
  // and its recovery promises leak past the caller).
  // Layout: 1 catalog, 2 pages, then per page (page, content), then fonts, then the
  // outline chain (root + one item per page pointing at that page's title line).
  const fontStart = 3 + pages.length * 2;
  const outlineRoot = fontStart + 2;
  const outlineFirst = outlineRoot + 1;
  const objectCount = outlineFirst - 1 + pages.length;
  const objects = new Array(objectCount).fill(null);
  objects[0] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines ${outlineRoot} 0 R >>\nendobj\n`;
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`;
  pages.forEach((page, index) => {
    const pageObjectNumber = 3 + index * 2;
    const contentNumber = pageObjectNumber + 1;
    const lines = [
      "BT /F2 18 Tf 60 780 Td (" + escapePdf(page.title) + ") Tj ET",
      ...page.body.map(
        (line, bodyIndex) =>
          "BT /F1 11 Tf 60 " + (740 - bodyIndex * 20) + " Td (" + escapePdf(line) + ") Tj ET",
      ),
    ];
    const stream = lines.join("\n");
    objects[pageObjectNumber - 1] =
      `${pageObjectNumber} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contentNumber} 0 R /Resources << /Font << /F1 ${fontStart} 0 R /F2 ${fontStart + 1} 0 R >> >> >>\nendobj\n`;
    objects[contentNumber - 1] =
      `${contentNumber} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`;
  });
  objects[fontStart - 1] =
    `${fontStart} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`;
  objects[fontStart] =
    `${fontStart + 1} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n`;
  objects[outlineRoot - 1] =
    `${outlineRoot} 0 obj\n<< /Type /Outlines /First ${outlineFirst} 0 R /Last ${outlineFirst + pages.length - 1} 0 R /Count ${pages.length} >>\nendobj\n`;
  pages.forEach((page, index) => {
    const itemNumber = outlineFirst + index;
    const prev = index > 0 ? ` /Prev ${itemNumber - 1} 0 R` : "";
    const next = index < pages.length - 1 ? ` /Next ${itemNumber + 1} 0 R` : "";
    const destPage = 3 + index * 2;
    objects[itemNumber - 1] =
      `${itemNumber} 0 obj\n<< /Title (${escapePdf(page.title)}) /Parent ${outlineRoot} 0 R${prev}${next} /Dest [${destPage} 0 R /XYZ 60 780 null] >>\nendobj\n`;
  });
  const offsets = [];
  let cursor = header.length;
  for (const object of objects) {
    offsets.push(cursor);
    cursor += object.length;
  }
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  return Buffer.from(header + objects.join("") + xref + trailer, "latin1");
}

function escapePdf(text) {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

writeFileSync(path.join(OUT_DIR, "sample.pdf"), buildMultiPagePdf());
writeFileSync(
  path.join(OUT_DIR, "broken.pdf"),
  Buffer.from("%PDF-1.4\nthis file is truncated and invalid", "utf8"),
);

console.log(`fixtures written to ${OUT_DIR}`);
for (const name of [
  "sample.docx",
  "sample.epub",
  "broken.docx",
  "sample.pdf",
  "broken.pdf",
  "specimen.pdf",
]) {
  console.log(`  ${name}: ${statSync(path.join(OUT_DIR, name)).size} bytes`);
}
