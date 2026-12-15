import { expect, test } from 'bun:test';
import { filterTemplates, templateCategories } from '../web/js/tickets/template-search.js';

const templates = [
  { id: '1', name: 'Refund update', category: ' Payments ', text: 'Your refund is processing.' },
  { id: '2', name: 'Verification', category: 'Account', text: 'Upload your documents.' },
  { id: '3', name: 'Welcome', category: null, text: 'Hello {name}' },
  { id: '4', name: 'Unassigned', category: '  ' },
];

test('search matches name, category and body, ignoring case and extra spaces', () => {
  expect(filterTemplates(templates, '  PAYMENTS   refund ')).toEqual([templates[0]]);
  expect(filterTemplates(templates, 'documents')).toEqual([templates[1]]);
  expect(filterTemplates(templates, 'verification')).toEqual([templates[1]]);
  expect(filterTemplates(templates, 'missing')).toEqual([]);
  expect(filterTemplates(templates, ' ')).toEqual(templates);
});

test('category and search combine without changing source order or identity', () => {
  expect(filterTemplates(templates, 'refund', 'Account')).toEqual([]);
  expect(filterTemplates(templates, '', 'Payments')[0]).toBe(templates[0]);
  expect(filterTemplates(templates, '', 'Uncategorised')).toEqual(templates.slice(2));
  expect(templateCategories(templates)).toEqual(['Account', 'Payments', 'Uncategorised']);
  expect(templates[0].category).toBe(' Payments ');
  expect(filterTemplates([])).toEqual([]);
  expect(filterTemplates([{ name: 'Example', category: 'all' }], '', 'all')).toHaveLength(1);
});

test('new-conversation templates search subject and body with the same rules', () => {
  const starters = [
    { id: 'a', name: 'Follow-up', category: ' Payments ', subject: 'Withdrawal status', body: 'Your bank transfer is pending.' },
    { id: 'b', name: 'Account help', category: '', subject: 'Verification', body: 'Please upload proof of address.' },
  ];
  expect(filterTemplates(starters, 'WITHDRAWAL transfer', 'Payments')).toEqual([starters[0]]);
  expect(filterTemplates(starters, 'proof address')).toEqual([starters[1]]);
  expect(filterTemplates(starters, 'proof', 'Payments')).toEqual([]);
});

test('orders templates for a ticket: suggested, then the customer language, then any, then others', async () => {
  const { arrangeTemplatesForTicket, topicWords } = await import('../web/js/tickets/template-search.js');
  const library = [
    { id: 'en', name: 'Welcome', category: 'General', text: 'Hello {name}', language: 'English' },
    { id: 'any', name: 'Verification', category: 'Account', text: 'Please upload your documents.' },
    { id: 'es-w', name: 'Retiro pendiente', category: 'Pagos', text: 'Su retiro está en revisión.', language: 'Spanish' },
    { id: 'es-b', name: 'Bono', category: 'Promociones', text: 'Las condiciones del bono.', language: 'Spanish' },
    { id: 'en-w', name: 'Withdrawal pending', category: 'Payments', text: 'Your withdrawal is under review.', language: 'English' },
    { id: 'any-w', name: 'Payment timings', category: 'Payments', text: 'A withdrawal is reviewed within one day by our payments team.' },
  ];
  const ids = rows => rows.map(row => row.template.id);
  // No ticket context: source order within language groups, nothing suggested.
  const plain = arrangeTemplatesForTicket(library);
  expect(ids(plain)).toEqual(library.map(t => t.id));
  expect(plain.some(row => row.suggested)).toBe(false);
  // Language only: the customer's language first, then any-language, then the rest.
  expect(ids(arrangeTemplatesForTicket(library, { language: 'Spanish' }))).toEqual(['es-w', 'es-b', 'any', 'any-w', 'en', 'en-w']);
  // Topic overlap marks suggestions; another language is never suggested.
  const english = arrangeTemplatesForTicket(library, { language: 'English', text: 'My withdrawal is still pending, where are my payments?' });
  expect(ids(english).slice(0, 2)).toEqual(['en-w', 'any-w']);
  expect(english.filter(row => row.suggested).map(row => row.template.id)).toEqual(['en-w', 'any-w']);
  expect(english.find(row => row.template.id === 'es-w').suggested).toBe(false);
  expect(english.find(row => row.template.id === 'en-w').languageMatch).toBe(true);
  expect(ids(english)).toHaveLength(library.length);
  // Customer language unknown: tagged templates can still be suggested and are not pushed down.
  const unknown = arrangeTemplatesForTicket(library, { language: null, text: 'withdrawal pending payments' });
  expect(unknown.filter(row => row.suggested).map(row => row.template.id)).toEqual(['en-w', 'any-w']);
  expect(ids(unknown).slice(2)).toEqual(['en', 'any', 'es-w', 'es-b']);
  // One shared body word, or only filler words, is not enough.
  expect(arrangeTemplatesForTicket(library, { text: 'please upload' }).some(row => row.suggested)).toBe(false);
  expect(arrangeTemplatesForTicket(library, { text: 'hello thanks please help with this' }).some(row => row.suggested)).toBe(false);
  // At most three suggestions, and the library itself is not reordered.
  const many = Array.from({ length: 6 }, (_, i) => ({ id: 'w' + i, name: 'Withdrawal pending ' + i, text: '' }));
  expect(arrangeTemplatesForTicket(many, { text: 'withdrawal pending' }).filter(row => row.suggested)).toHaveLength(3);
  expect(library[0].id).toBe('en');
  expect([...topicWords('The bet on Withdrawal-2024, please')]).toEqual(['withdrawal', '2024']);
});
