import { describe, expect, it } from 'vitest';
import {
  PRODUCT_SAMPLE_HEADERS,
  PRODUCT_SAMPLE_ROWS,
  PRODUCT_IMPORT_COLUMNS,
  buildProductDropdownOptionRows,
  buildProductSampleSheets,
} from './products.excel.js';

describe('products.excel sample', () => {
  it('uses the Product Master cascade headers on Sheet 1', () => {
    expect(PRODUCT_SAMPLE_HEADERS).toEqual([
      'Product Classification',
      'Product Category',
      'Method',
      'Brand - Manufacturer',
      'Model - Variant',
      'UOM',
      'Track Inventory By',
      'Expiry Applicable',
    ]);
    expect(PRODUCT_SAMPLE_ROWS.length).toBeGreaterThanOrEqual(2);
    expect(PRODUCT_SAMPLE_ROWS[0]).toHaveLength(PRODUCT_SAMPLE_HEADERS.length);
  });

  it('maps Product Classification / Product Category for import', () => {
    const fields = PRODUCT_IMPORT_COLUMNS.map((c) => c.field);
    expect(fields).toContain('productClassification');
    expect(fields).toContain('productCategoryKind');
    expect(fields).toContain('productCategory');
    expect(fields).toContain('brand');
    expect(fields).toContain('model');
  });

  it('builds Sheet 2 dropdown options for each pick-list field', () => {
    const rows = buildProductDropdownOptionRows();
    const byField = rows.reduce((acc, [field]) => {
      acc[field] = (acc[field] || 0) + 1;
      return acc;
    }, {});
    expect(byField['Product Classification']).toBe(2);
    expect(byField['Product Category']).toBe(6);
    expect(byField.Method).toBeGreaterThan(10);
    expect(byField.UOM).toBeGreaterThan(5);
    expect(byField['Track Inventory By']).toBe(3);
    expect(byField['Expiry Applicable']).toBe(2);
  });

  it('builds a two-sheet sample workbook definition', () => {
    const sheets = buildProductSampleSheets();
    expect(sheets).toHaveLength(2);
    expect(sheets[0].name).toBe('Sample');
    expect(sheets[1].name).toBe('Dropdown Options');
    expect(sheets[0].headers).toEqual(PRODUCT_SAMPLE_HEADERS);
    expect(sheets[1].rows.length).toBeGreaterThan(20);
  });
});
