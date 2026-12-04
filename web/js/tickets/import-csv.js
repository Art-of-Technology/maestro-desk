export const ticketImportColumns = ['email', 'subject', 'category', 'tags', 'internal_note', 'cipiti_chat_id'];

// CSV permits commas and newlines inside quoted cells, and doubles embedded quotes.
export function parseTicketCSV(text) {
  if (new TextEncoder().encode(text).length > 1024 * 1024) throw Error('Use a CSV smaller than 1 MB.');
  text = text.replace(/^\uFEFF/, '');
  const records = []; let row = [], cell = '', quoted = false, closed = false;
  const endCell = () => { row.push(cell); cell = ''; closed = false; };
  const endRow = () => { endCell(); if (row.some(value => value.trim())) records.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') { quoted = false; closed = true; }
      else cell += ch;
    } else if (ch === ',' || ch === '\n' || ch === '\r') {
      if (ch === ',') endCell();
      else { endRow(); if (ch === '\r' && text[i + 1] === '\n') i++; }
    } else if (ch === '"' && !cell && !closed) quoted = true;
    else {
      if (closed || ch === '"') throw Error('Invalid CSV quoting. Save the file as CSV and try again.');
      cell += ch;
    }
    if (records.length > 101) throw Error('Import up to 100 tickets at a time.');
  }
  if (quoted) throw Error('A quoted cell is missing its closing quote.');
  if (cell || row.length || closed) endRow();
  const headers = (records.shift() || []).map(value => value.trim().toLowerCase());
  if (!headers.includes('email') || !headers.includes('subject')) throw Error('The CSV needs email and subject columns.');
  if (new Set(headers).size !== headers.length || headers.some(value => !ticketImportColumns.includes(value))) {
    throw Error('Use the template column names, with each column appearing once.');
  }
  if (!records.length || records.length > 100) throw Error('Include between 1 and 100 tickets.');
  return records.map((values, index) => {
    if (values.length !== headers.length) throw Error(`Row ${index + 1}: the number of cells does not match the headings.`);
    const item = Object.fromEntries(ticketImportColumns.map(name => [name, '']));
    headers.forEach((name, i) => { item[name] = values[i].trim(); });
    item.tags = item.tags.split(';').map(tag => tag.trim()).filter(Boolean);
    return item;
  });
}
