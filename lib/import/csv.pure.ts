// Đọc CSV (RFC 4180): ô trong ngoặc kép được chứa dấu phân cách, xuống dòng và "" thay cho ". Dấu phân cách là phẩy hoặc chấm phẩy (Excel
// tiếng Việt xuất chấm phẩy), nhận theo dòng tiêu đề. Dòng trống bị bỏ qua nhưng vẫn được đếm, để số dòng khớp với tệp người dùng mở.

export interface CsvRow {
  /** Số dòng trong tệp (dòng tiêu đề = 1); ô có xuống dòng thì là dòng bắt đầu. */
  line: number;
  cells: string[];
}

/** null: ngoặc kép không đóng, hoặc có chữ ngay sau ngoặc đóng. */
export function parseCsv(input: string): CsvRow[] | null {
  const src = input.replace(/^\u{feff}/u, "");
  const header = src.split(/\r?\n/, 1)[0]!;
  const separator = header.split(";").length > header.split(",").length ? ";" : ",";
  const rows: CsvRow[] = [];
  let line = 1;
  let start = 1;
  let cells: string[] = [];
  let cell = "";
  let state: "plain" | "quoted" | "closed" = "plain";
  const endCell = () => {
    cells.push(cell.trim());
    cell = "";
    state = "plain";
  };
  const endRow = () => {
    endCell();
    if (cells.some((c) => c !== "")) rows.push({ line: start, cells });
    cells = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (state === "quoted") {
      if (ch === "\n") line++;
      if (ch !== '"') cell += ch;
      else if (src[i + 1] === '"') {
        cell += '"';
        i++;
      } else state = "closed";
      continue;
    }
    if (ch === separator) endCell();
    else if (ch === "\n") {
      endRow();
      start = ++line;
    } else if (ch === "\r" && src[i + 1] === "\n") continue;
    else if (state === "closed") return null;
    else if (ch === '"' && cell.trim() === "") {
      cell = "";
      state = "quoted";
    } else cell += ch;
  }
  // `state` đổi bên trong endCell nên TypeScript không thấy; ép về kiểu gốc.
  if ((state as string) === "quoted") return null;
  endRow();
  return rows;
}
