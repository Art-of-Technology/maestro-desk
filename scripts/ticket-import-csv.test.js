import { test, expect } from 'bun:test';
import { parseTicketCSV } from '../web/js/tickets/import-csv.js';

test('Excel BOM, quoted commas, escaped quotes, multiline notes and semicolon tags', () => {
  const rows = parseTicketCSV('\uFEFFemail,subject,tags,internal_note\r\na@example.test,"Hello, ""Jodi""",follow-up;cipiti,"line one\nline two"\r\n\r\n');
  expect(rows).toEqual([{ email: 'a@example.test', subject: 'Hello, "Jodi"', category: '', tags: ['follow-up','cipiti'], internal_note: 'line one\nline two', cipiti_chat_id: '' }]);
});
test('rejects malformed, ambiguous, empty and oversized CSVs', () => {
  for (const csv of ['email,subject\na@example.test,"unclosed', 'email,subject\na@example.test,"closed"extra',
    'email,subject\na@example.test,un"quoted', 'email,email,subject\na,b,c', 'email,subject,other\na,b,c',
    'email,subject\na,b,c', 'email\na@example.test', 'email,subject', 'email,subject\n' + 'a'.repeat(1024*1024),
    'email,subject\n' + Array.from({length:101},(_,i)=>`a${i}@example.test,Follow up`).join('\n')]) expect(() => parseTicketCSV(csv)).toThrow();
});
test('accepts 100 rows, reordered headings and empty optional cells', () => {
  expect(parseTicketCSV('subject,email\n' + Array.from({length:100},(_,i)=>`Follow up,a${i}@example.test`).join('\n'))).toHaveLength(100);
  expect(parseTicketCSV('email,subject,internal_note\na@example.test,Follow up,""')[0].internal_note).toBe('');
});
