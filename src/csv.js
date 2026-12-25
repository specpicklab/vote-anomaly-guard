/**
 * Tiny dependency-free CSV reader (RFC 4180 style quoting, CRLF/LF, BOM).
 * Returns { headers, records } where each record is an object keyed by header.
 * Delimiter auto-detects among comma, tab and semicolon from the header line.
 */

export function parseCsv(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('parseCsv expects a string');
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r\n|\n|\r/).find((line) => line.trim() !== '') ?? '';
  const delimiter = options.delimiter ?? detectDelimiter(firstLine);
  const table = parseDelimited(src, delimiter);

  const cleaned = table.filter((row) => row.some((cell) => cell.trim() !== ''));
  if (cleaned.length === 0) return { headers: [], records: [] };

  const headers = cleaned[0].map((h) => h.trim());
  const records = [];
  for (let i = 1; i < cleaned.length; i++) {
    const record = {};
    for (let k = 0; k < headers.length; k++) {
      if (headers[k] === '') continue;
      record[headers[k]] = (cleaned[i][k] ?? '').trim();
    }
    records.push(record);
  }
  return { headers, records };
}

function detectDelimiter(headerLine) {
  let best = ',';
  let bestCount = -1;
  for (const d of [',', '\t', ';']) {
    const count = headerLine.split(d).length - 1;
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return bestCount > 0 ? best : ',';
}

function parseDelimited(src, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false; // a quote only opens a quoted field at the start of a field

  const endField = () => {
    row.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted && field === '') {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      endField();
    } else if (ch === '\n') {
      endRow();
    } else if (ch === '\r') {
      if (src[i + 1] === '\n') continue; // handled by the following \n
      endRow();
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (field !== '' || row.length > 0) endRow();
  return rows;
}
