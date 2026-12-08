import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRODUCT_SAMPLE_HEADERS,
  PRODUCT_SAMPLE_ROWS,
  PRODUCT_EXPORT_HEADERS,
  PRODUCT_IMPORT_COLUMNS,
  buildProductDropdownOptionRows,
  buildProductSampleSheets,
  formatAssociatedProductsForExport,
} from './products.excel.js';

test('products.excel uses the Product Master cascade headers on Sheet 1', () => {
  assert.deepEqual(PRODUCT_SAMPLE_HEADERS, [
    'Product Classification',
    'Product Category',
    'Method',
    'Brand - Manufacturer',
    'Model - Variant',
    'UOM',
    'Track Inventory By',
    'Expiry Applicable',
  ]);
  assert.ok(PRODUCT_SAMPLE_ROWS.length >= 2);
  assert.equal(PRODUCT_SAMPLE_ROWS[0].length, PRODUCT_SAMPLE_HEADERS.length);
});

test('products.excel maps Product Classification / Product Category for import', () => {
  const fields = PRODUCT_IMPORT_COLUMNS.map((c) => c.field);
  assert.ok(fields.includes('productClassification'));
  assert.ok(fields.includes('productCategoryKind'));
  assert.ok(fields.includes('productCategory'));
  assert.ok(fields.includes('brand'));
  assert.ok(fields.includes('model'));
});

test('products.excel builds Sheet 2 dropdown options for each pick-list field', () => {
  const rows = buildProductDropdownOptionRows();
  const byField = rows.reduce((acc, [field]) => {
    acc[field] = (acc[field] || 0) + 1;
    return acc;
  }, {});
  assert.equal(byField['Product Classification'], 2);
  assert.equal(byField['Product Category'], 6);
  assert.ok(byField.Method > 10);
  assert.ok(byField.UOM > 5);
  assert.equal(byField['Track Inventory By'], 3);
  assert.equal(byField['Expiry Applicable'], 2);
});

test('products.excel builds a two-sheet sample workbook definition', () => {
  const sheets = buildProductSampleSheets();
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].name, 'Sample');
  assert.equal(sheets[1].name, 'Dropdown Options');
  assert.deepEqual(sheets[0].headers, PRODUCT_SAMPLE_HEADERS);
  assert.ok(sheets[1].rows.length > 20);
});

test('products.excel export headers include associated product columns', () => {
  assert.ok(PRODUCT_EXPORT_HEADERS.includes('Associated Product Codes'));
  assert.ok(PRODUCT_EXPORT_HEADERS.includes('Associated Product Names'));
  assert.equal(
    PRODUCT_EXPORT_HEADERS[PRODUCT_EXPORT_HEADERS.length - 2],
    'Associated Product Codes'
  );
  assert.equal(
    PRODUCT_EXPORT_HEADERS[PRODUCT_EXPORT_HEADERS.length - 1],
    'Associated Product Names'
  );
});

test('formatAssociatedProductsForExport joins codes and names', () => {
  const rows = [
    { code: 'CON0001', name: 'Probe A', brand: 'Acme', model: 'P1' },
    { code: 'PER0002', name: '', brand: 'Acme', model: 'Cable' },
  ];
  assert.equal(formatAssociatedProductsForExport(rows, 'code'), 'CON0001; PER0002');
  assert.equal(formatAssociatedProductsForExport(rows, 'name'), 'Probe A; Acme — Cable');
});
