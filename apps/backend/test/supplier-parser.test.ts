import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import XLSX from 'xlsx';
import { decimal, normalize, parseFile, prepareRows, profileSchema, type Profile } from '../src/suppliers/parser.js';

const profile = (overrides: Record<string, unknown> = {}): Profile => profileSchema.parse({
  profile_name: 'Synthetic', sheet: 'Sheet1', header_row: 1,
  mapping: { brand: 0, article: 1, name: 2, purchase_price: 3, stock: 4, currency: 5 },
  decimal_separator: '.', encoding: 'utf8', delimiter: ',', default_currency: '', ...overrides,
});
function workbook(sheet: XLSX.WorkSheet, type: 'xlsx' | 'xls' = 'xlsx') {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
  return XLSX.write(book, { type: 'buffer', bookType: type });
}
const rows = [
  ['Brand', 'Article', 'Name', 'Price', 'Stock', 'Currency'],
  ['ACME', '00123', 'Synthetic', '12.340001', '0', 'USD'],
  ['OTHER', '00123', 'Unknown stock', '0', '', 'UAH'],
];

describe('bounded supplier file parsing and conservative identity', { concurrency: false, timeout: 90_000 }, () => {
  it('reads literal XLS, XLSX and CSV preserving leading zeros and unknown/zero stock', async () => {
    for (const type of ['csv', 'xls', 'xlsx'] as const) {
      const content = type === 'csv' ? Buffer.from(rows.map(r => r.join(',')).join('\n')) : workbook(XLSX.utils.aoa_to_sheet(rows), type);
      const parsed = await parseFile(content, `synthetic.${type}`, profile());
      assert.equal(parsed.error, undefined, type + ': ' + parsed.error);
      assert.equal(parsed.rows.length, 2);
      const ready = prepareRows(parsed.rows, profile(), 'composite', null);
      assert.ok(ready.every(row => row.error === null), JSON.stringify(ready));
      assert.equal(ready[0]!.data.article, '00123');
      assert.equal(ready[0]!.data.purchase_price, '12.340001');
      assert.equal(ready[0]!.data.stock, '0');
      assert.equal(ready[1]!.data.stock, null);
      assert.notEqual(ready[0]!.identity, ready[1]!.identity);
    }
  });

  it('retains formatted numeric identifiers and rejects unsafe long numeric identifiers', async () => {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet.B2 = { t: 'n', v: 123, z: '000000' };
    sheet.B3 = { t: 'n', v: 9007199254740992 };
    const parsed = await parseFile(workbook(sheet), 'numeric.xlsx', profile());
    assert.equal(parsed.error, undefined);
    const prepared = prepareRows(parsed.rows, profile(), 'composite', null);
    assert.equal(prepared[0]!.data.article, '000123');
    assert.equal(prepared[0]!.raw_fields[1], '123');
    assert.match(prepared[1]!.error ?? '', /идентификатор/);
  });

  it('preserves optional separator codes exactly in each format and leaves empty or unmapped codes null', async () => {
    const code = ' \t00012-AB / 07.\u00a0 ';
    const values = [[...rows[0]!, 'Code with separators'], [...rows[1]!, code], [...rows[2]!, '']];
    const mapped = profile({ mapping: { ...profile().mapping, article_with_separators: 6 } });
    for (const type of ['csv', 'xls', 'xlsx'] as const) {
      const content = type === 'csv' ? Buffer.from(values.map(row => row.join(',')).join('\n')) : workbook(XLSX.utils.aoa_to_sheet(values), type);
      const parsed = await parseFile(content, `separator-codes.${type}`, mapped);
      assert.equal(parsed.error, undefined);
      const ready = prepareRows(parsed.rows, mapped, 'composite', null);
      const ignored = prepareRows(parsed.rows, profile(), 'composite', null);
      assert.ok(ready.every(row => row.error === null));
      assert.equal(ready[0]!.data.article_with_separators, code);
      assert.equal(ready[0]!.raw_fields[6], code);
      assert.equal(ready[1]!.data.article_with_separators, null);
      assert.ok(ignored.every(row => row.data.article_with_separators === null));
      assert.equal(ready[0]!.identity, ignored[0]!.identity);
      assert.equal(ready[0]!.article_search, ignored[0]!.article_search);
    }
  });

  it('uses numeric zero masks for mapped separator codes and rejects unsafe values, formulas and Excel errors only when mapped', async () => {
    const values = [['Brand', 'Article', 'Name', 'Price', 'Stock', 'Currency', 'Code with separators'],
      ...['001', '002', '003', '004'].map(article => ['ACME', article, 'Synthetic', '1', '0', 'USD', ''])];
    const sheet = XLSX.utils.aoa_to_sheet(values);
    sheet.G2 = { t: 'n', v: 123, z: '000000' };
    sheet.G3 = { t: 'n', v: 9007199254740992 };
    sheet.G4 = { t: 'n', v: 123, f: '1+122' };
    sheet.G5 = { t: 'e', v: 7 };
    const config = profile({ mapping: { ...profile().mapping, article_with_separators: 6 } });
    const parsed = await parseFile(workbook(sheet), 'separator-cells.xlsx', config);
    assert.equal(parsed.error, undefined);
    const ready = prepareRows(parsed.rows, config, 'composite', null);
    assert.equal(ready[0]!.data.article_with_separators, '000123');
    assert.equal(ready[0]!.raw_fields[6], '123');
    assert.equal(ready[0]!.error, null);
    assert.match(ready[1]!.error ?? '', /Небезопасный числовой идентификатор article_with_separators/);
    assert.match(ready[2]!.error ?? '', /Формула\/ошибка в колонке article_with_separators/);
    assert.match(ready[3]!.error ?? '', /Формула\/ошибка в колонке article_with_separators/);
    assert.ok(prepareRows(parsed.rows, profile(), 'composite', null).every(row => row.error === null));
  });

  it('does not use separator codes for identity, article search or duplicate resolution', async () => {
    const config = profile({ mapping: { ...profile().mapping, article_with_separators: 6 } });
    const content = Buffer.from('Brand,Article,Name,Price,Stock,Currency,Code\nACME,00123,Part,1,0,USD,00-123\nACME,00123,Part,1,0,USD,00 123');
    const parsed = await parseFile(content, 'separator-duplicates.csv', config);
    const ready = prepareRows(parsed.rows, config, 'composite', null);
    assert.equal(ready[0]!.identity, ready[1]!.identity);
    assert.equal(ready[0]!.article_search, '00123');
    assert.equal(ready[1]!.article_search, '00123');
    assert.ok(ready.every(row => row.error?.includes('Неоднозначный повтор ключа')));
  });

  it('rejects mapped formulas even when a cached value exists, without evaluating them', async () => {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet.D2 = { t: 'n', v: 12, f: '1+11' };
    sheet.D3 = { t: 'n', f: 'WEBSERVICE("https://example.invalid/never-fetch")' };
    const parsed = await parseFile(workbook(sheet), 'formula.xlsx', profile());
    assert.equal(parsed.error, undefined);
    const prepared = prepareRows(parsed.rows, profile(), 'composite', null);
    assert.match(prepared[0]!.error ?? '', /Формула/);
    assert.match(prepared[1]!.error ?? '', /Формула/);
  });

  it('keeps raw strings apart from normalization and does not conflate lookalike identifiers', async () => {
    const values = ['00123', 'O0123', '001I3', '00113', 'AB-01', 'AB01'];
    const content = Buffer.from([rows[0]!.join(','), ...values.map(article => [' acme ', article, 'Part', '1', '0', 'USD'].join(','))].join('\n'));
    const parsed = await parseFile(content, 'identity.csv', profile());
    const prepared = prepareRows(parsed.rows, profile(), 'composite', null);
    assert.equal(new Set(prepared.map(row => row.identity)).size, values.length);
    assert.equal(prepared[0]!.data.brand, ' acme ');
    assert.equal(prepared[0]!.raw_fields[0], ' acme ');
    assert.equal(normalize('  abc  '), 'ABC');
    assert.notEqual(normalize('O01'), normalize('001'));
    assert.notEqual(normalize('I01'), normalize('101'));
  });

  it('keeps identity stable under price/name/order changes and rejects all duplicate occurrences', async () => {
    const first = await parseFile(Buffer.from(rows.map(r => r.join(',')).join('\n')), 'first.csv', profile());
    const changed = [rows[0]!, ['OTHER', '00123', 'Changed name', '35', '8', 'UAH'], ['ACME', '00123', 'Other name', '95', '9', 'USD']];
    const next = await parseFile(Buffer.from(changed.map(r => r.join(',')).join('\n')), 'next.csv', profile());
    const initial = prepareRows(first.rows, profile(), 'composite', null);
    const updated = prepareRows(next.rows, profile(), 'composite', null);
    assert.equal(initial[0]!.identity, updated[1]!.identity);
    assert.equal(initial[1]!.identity, updated[0]!.identity);
    const duplicated = prepareRows([first.rows[0]!, { ...first.rows[0]!, row_number: 4 }], profile(), 'composite', null);
    assert.ok(duplicated.every(row => row.error?.includes('повтор')));
  });

  it('treats supplier IDs as case-sensitive opaque values while preserving zeros', async () => {
    const config = profile({ mapping: { supplier_id: 0, name: 1 } });
    const parsed = await parseFile(Buffer.from('ID,Name\nabc,First\nABC,Second\n00099,Third'), 'ids.csv', config);
    assert.equal(parsed.error, undefined);
    const prepared = prepareRows(parsed.rows, config, 'supplier_id', null);
    assert.equal(new Set(prepared.map(row => row.identity)).size, 3);
    assert.ok(prepared.every(row => row.error === null), JSON.stringify(prepared));
    assert.equal(prepared[2]!.data.supplier_id, '00099');
  });

  it('requires explicit price currency and uses exact bounded decimal strings', async () => {
    assert.equal(decimal('', '.'), null);
    assert.equal(decimal('0', '.'), '0');
    assert.equal(decimal('000012.340001', '.'), '12.340001');
    assert.equal(decimal('12,340001', ','), '12.340001');
    for (const value of ['-1', '1e3', '12,345.67', '12 345', '1.1234567', '123456789012345']) assert.throws(() => decimal(value, '.'));
    const raw = await parseFile(Buffer.from('Brand,Article,Name,Price,Stock,Currency\nACME,001,Part,12,0,'), 'currency.csv', profile());
    assert.match(prepareRows(raw.rows, profile(), 'composite', null)[0]!.error ?? '', /валюта/);
    const explicit = prepareRows(raw.rows, profile({ default_currency: 'UAH' }), 'composite', null);
    assert.equal(explicit[0]!.error, null);
    assert.equal(explicit[0]!.data.currency, 'UAH');
  });

  it('reads an explicitly selected legacy CSV encoding and delimiter', async () => {
    const content = Buffer.concat([
      Buffer.from('Brand;Article;Name;Price;Stock;Currency\nACME;00001;'),
      Buffer.from([0xc0, 0xe1]), // CP1251: Аб
      Buffer.from(';12,34;0;USD'),
    ]);
    const config = profile({ encoding: 'windows-1251', delimiter: ';', decimal_separator: ',' });
    const parsed = await parseFile(content, 'legacy.csv', config);
    assert.equal(parsed.error, undefined);
    const prepared = prepareRows(parsed.rows, config, 'composite', null);
    assert.equal(prepared[0]!.data.name, 'Аб');
    assert.equal(prepared[0]!.data.purchase_price, '12.34');
    assert.equal(prepared[0]!.data.article, '00001');
  });

  it('parses CSV as literal data with quoted delimiters and multiline fields, rejecting damaged records', async () => {
    const config = profile();
    const content = Buffer.from('Brand,Article,Name,Price,Stock,Currency\nACME,0001,"Part, with ""quotes""\nand newline",12.34,0,USD');
    const parsed = await parseFile(content, 'quoted.csv', config);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]!.raw_fields[2], 'Part, with "quotes"\nand newline');
    for (const body of ['A,B\n"unclosed,B', 'A,B\none,two,three', 'A,B\n"closed"junk,B']) {
      assert.ok((await parseFile(Buffer.from(body), 'damaged.csv', config)).error);
    }
    const literal = await parseFile(Buffer.from('Header\n<table><tr><td>001</td></tr></table>'), 'literal.csv', config);
    assert.equal(literal.rows[0]!.raw_fields[0], '<table><tr><td>001</td></tr></table>');
  });

  it('reports corrupt workbooks, missing sheets, binary CSV and excessive dimensions', async () => {
    assert.ok((await parseFile(Buffer.from('not a workbook'), 'broken.xlsx')).error);
    assert.ok((await parseFile(Buffer.from('not a workbook'), 'broken.xls')).error);
    assert.ok((await parseFile(Buffer.from([0, 0, 0, 0]), 'binary.csv')).error);
    const normal = workbook(XLSX.utils.aoa_to_sheet(rows));
    assert.ok((await parseFile(normal, 'normal.xlsx', profile({ sheet: 'Missing' }))).error);
    const oversized: XLSX.WorkSheet = { A1: { t: 's', v: 'Header' }, A150003: { t: 's', v: 'Beyond limit' }, '!ref': 'A1:A150003' };
    assert.ok((await parseFile(workbook(oversized), 'oversized.xlsx')).error);
  });
});
