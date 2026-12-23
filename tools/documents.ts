import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import { action, page } from "./action.ts";
import { loadFile, localPath, offsetArg, pathArg } from "./workspace.ts";

function format(path: string) {
  const ext = extname(path).toLowerCase();
  if (![".docx", ".xlsx", ".pdf"].includes(ext)) throw new Error("仅支持 DOCX、XLSX 和 PDF。");
  return ext;
}

async function extract(ext: string, buffer: Buffer) {
  if (ext === ".docx") {
    const { default: mammoth } = await import("mammoth");
    return (await mammoth.extractRawText({ buffer })).value;
  }
  if (ext === ".pdf") {
    const { extractText } = await import("unpdf");
    const result = await extractText(new Uint8Array(buffer), { mergePages: true });
    if (!result.text.trim()) throw new Error("未提取到文字，扫描件需要 OCR。");
    return result.text;
  }
  const { default: Excel } = await import("exceljs");
  const book = new Excel.Workbook();
  await book.xlsx.load(new Uint8Array(buffer).buffer);
  const lines: string[] = [];
  for (const sheet of book.worksheets) {
    lines.push("[" + sheet.name + "]");
    sheet.eachRow((row, n) => {
      const values: string[] = [];
      row.eachCell((cell, i) => { values[i - 1] = cell.text; });
      lines.push(n + "\t" + values.join("\t"));
    });
  }
  return lines.join("\n");
}

async function pdf(text: string) {
  const { PDFDocument } = await import("pdf-lib");
  const { default: fontkit } = await import("@pdf-lib/fontkit");
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const path = process.env.MY_AGENT_PDF_FONT || join(process.env.SystemRoot || "C:\\Windows", "Fonts", "simhei.ttf");
  const bytes = await readFile(path).catch(() => { throw new Error("请通过 MY_AGENT_PDF_FONT 指定支持中文的 TTF 字体。"); });
  const font = await doc.embedFont(bytes, { subset: true });
  const chars = new Set(font.getCharacterSet());
  let sheet = doc.addPage(), y = 780;
  function line(value: string) {
    if (y < 60) { sheet = doc.addPage(); y = 780; }
    if (value) sheet.drawText(value, { x: 50, y, font, size: 12 });
    y -= 20;
  }
  for (const paragraph of text.replaceAll("\t", "    ").split("\n")) {
    let current = "", width = 0;
    for (const ch of paragraph) {
      if (!chars.has(ch.codePointAt(0)!)) throw new Error("PDF 字体缺少字符 " + ch + "，请更换字体或内容。");
      const w = font.widthOfTextAtSize(ch, 12);
      if (width + w > 490) { line(current); current = ""; width = 0; }
      current += ch;
      width += w;
    }
    line(current);
  }
  return doc.save();
}

async function render(ext: string, content: string) {
  const text = content.replace(/\r\n?/g, "\n");
  if (ext === ".pdf") return pdf(text);
  if (ext === ".docx") {
    const { Document, Paragraph, Packer } = await import("docx");
    const children = text.split("\n").map(s => new Paragraph(s));
    return Packer.toBuffer(new Document({ sections: [{ children }] }));
  }
  const { default: Excel } = await import("exceljs");
  const book = new Excel.Workbook();
  const sheet = book.addWorksheet("数据", { views: [{ state: "frozen", ySplit: 1 }] });
  for (const line of text.split("\n")) {
    const values = line.split("\t");
    if (values.length > 256 || values.some(s => s.length > 32767)) throw new Error("表格最多 256 列，每格最多 32767 字符。");
    sheet.addRow(values.map(s => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(s) && s.length <= 15 ? Number(s) : s));
  }
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach(column => { column.width = 22; });
  return new Uint8Array(await book.xlsx.writeBuffer());
}

export function documentTools(root: string) {
  return [
    action("read_document", "读取办公文档", "读取 DOCX、XLSX 表格或 PDF 文字，按 nextOffset 继续。", obj({ path: pathArg, offset: offsetArg }),
      async ({ path, offset }) => page(await extract(format(path), await loadFile(await localPath(root, path), 12 * 1024 * 1024)), offset)),
    action("create_document", "生成办公文档", "按扩展名新建 DOCX、PDF（每行一段）或 XLSX（制表符分列，换行分行）。不覆盖。",
      obj({ path: pathArg, content: str({ minLength: 1, maxLength: 60000 }) }),
      async ({ path, content }, signal) => {
        const ext = format(path);
        const dest = await localPath(root, path, true);
        const data = await render(ext, content);
        signal.throwIfAborted();
        await writeFile(dest, data, { flag: "wx", signal });
        return { created: path, bytes: data.length };
      }),
  ];
}
