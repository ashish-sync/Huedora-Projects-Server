/**
 * Product master excel — sample matches ProductMasterPage cascade fields.
 * Sheet 1 = import rows; Sheet 2 = dropdown / allowed values.
 */
import {
  DEFAULT_UOMS,
  SUPPLEMENTAL_UOMS,
  MEDICAL_DEVICE_PRODUCT_CATEGORIES,
} from './logistics.constants.js';

/** Form-aligned columns for import sample download (Sheet 1). */
export const PRODUCT_SAMPLE_HEADERS = [
  'Product Classification',
  'Product Category',
  'Method',
  'Brand - Manufacturer',
  'Model - Variant',
  'UOM',
  'Track Inventory By',
  'Expiry Applicable',
];

/** Export includes the cascade fields plus useful system columns. */
export const PRODUCT_EXPORT_HEADERS = [
  'Product Classification',
  'Product Category',
  'Method',
  'Brand - Manufacturer',
  'Model - Variant',
  'Display Name',
  'Product Code',
  'UOM',
  'Track Inventory By',
  'Expiry Applicable',
  'Reorder Level',
  'Status',
  'Associated Product Codes',
  'Associated Product Names',
];

/** Join associated product labels for Excel cells (semicolon-separated). */
export function formatAssociatedProductsForExport(products = [], field = 'code') {
  return (products || [])
    .map((p) => {
      if (field === 'name') {
        const name = String(p?.name || '').trim();
        if (name) return name;
        const brand = String(p?.brand || p?.manufacturer || '').trim();
        const model = String(p?.model || p?.partNumber || '').trim();
        if (brand && model) return `${brand} — ${model}`;
        return model || brand || '';
      }
      return String(p?.[field] || '').trim();
    })
    .filter(Boolean)
    .join('; ');
}

export const PRODUCT_HEADERS = PRODUCT_EXPORT_HEADERS;

export const PRODUCT_SAMPLE_ROWS = [
  [
    'Medical',
    'Consumable',
    'Medical Consumable',
    'MediGel',
    '250ml',
    'Bottle (BTL)',
    'Batch',
    'Yes',
  ],
  [
    'Medical',
    'Device',
    'BMD',
    'CarePlus',
    'ProScan X1',
    'Each (EA)',
    'Serial Number',
    'No',
  ],
];

/** Product Category kinds (UI cascade). */
export const PRODUCT_CATEGORY_KIND_OPTIONS = [
  'Device',
  'Peripheral',
  'Document',
  'Consumable',
  'Spare Part',
  'Other',
];

/** Methods available per stored product type (keep in sync with client productMasterConfig). */
export const PRODUCT_METHODS_BY_TYPE = {
  'Medical Device': [...MEDICAL_DEVICE_PRODUCT_CATEGORIES],
  'Non-Medical Device': [
    'IT Equipment',
    'Office Equipment',
    'Facility Equipment',
    'Safety Equipment',
    'Furniture',
    'Other',
  ],
  Peripheral: [
    'Computer Peripheral',
    'Network Peripheral',
    'Medical Peripheral',
    'Printing Peripheral',
    'Other',
  ],
  Consumable: [
    'Medical Consumable',
    'Laboratory Consumable',
    'Office Consumable',
    'Chemical / Reagent',
    'PPE',
    'Other',
  ],
  'Spare Part': [
    'Mechanical Part',
    'Electronic Part',
    'Wear Part',
    'Consumable Kit',
    'Other',
  ],
  Document: [
    'Agreement',
    'Invoice',
    'Warranty',
    'Manual',
    'Certificate',
    'Form / Template',
    'Other',
  ],
  Other: ['General', 'Packaging', 'Marketing', 'Other'],
};

export const PRODUCT_TRACKING_SAMPLE_OPTIONS = ['Quantity', 'Batch', 'Serial Number'];
export const PRODUCT_EXPIRY_SAMPLE_OPTIONS = ['Yes', 'No'];
export const PRODUCT_CLASSIFICATION_OPTIONS = ['Medical', 'Non-Medical'];

function uomSampleLabels() {
  return [...DEFAULT_UOMS, ...SUPPLEMENTAL_UOMS].map((u) => `${u.name} (${u.code})`);
}

/**
 * Sheet 2 rows: Field | Allowed value | Notes
 * Users copy values into Sheet 1 before uploading.
 */
export function buildProductDropdownOptionRows() {
  const rows = [];
  const push = (field, value, notes = '') => {
    rows.push([field, value, notes]);
  };

  for (const v of PRODUCT_CLASSIFICATION_OPTIONS) {
    push('Product Classification', v, 'Medical vs Non-Medical');
  }
  for (const v of PRODUCT_CATEGORY_KIND_OPTIONS) {
    push(
      'Product Category',
      v,
      v === 'Device' ? 'Pairs with Classification → Medical/Non-Medical Device' : ''
    );
  }
  for (const [productType, methods] of Object.entries(PRODUCT_METHODS_BY_TYPE)) {
    for (const method of methods) {
      push('Method', method, `For ${productType}`);
    }
  }
  for (const v of uomSampleLabels()) {
    push('UOM', v, 'Name (CODE) — must exist in UOM master');
  }
  for (const v of PRODUCT_TRACKING_SAMPLE_OPTIONS) {
    push('Track Inventory By', v, '');
  }
  for (const v of PRODUCT_EXPIRY_SAMPLE_OPTIONS) {
    push('Expiry Applicable', v, 'Consumables usually Yes; Devices usually No');
  }

  // Free-text reminder (no enum)
  push('Brand - Manufacturer', '(free text)', 'Required');
  push('Model - Variant', '(free text)', 'Required');

  return rows;
}

export const PRODUCT_SAMPLE_OPTION_HEADERS = [
  'Field',
  'Allowed value (use exactly)',
  'Notes',
];

/** Multi-sheet sample workbook definition for GET /products/sample. */
export function buildProductSampleSheets() {
  return [
    {
      name: 'Sample',
      headers: PRODUCT_SAMPLE_HEADERS,
      rows: PRODUCT_SAMPLE_ROWS,
    },
    {
      name: 'Dropdown Options',
      headers: PRODUCT_SAMPLE_OPTION_HEADERS,
      rows: buildProductDropdownOptionRows(),
    },
  ];
}

export const PRODUCT_IMPORT_COLUMNS = [
  {
    labels: ['Product Classification', 'Classification'],
    field: 'productClassification',
    optional: true,
  },
  {
    labels: ['Product Category', 'Category Kind', 'Category'],
    field: 'productCategoryKind',
    optional: true,
  },
  {
    // Legacy first-column product type (older samples)
    labels: ['Product Type', 'Type'],
    field: 'productType',
    optional: true,
  },
  {
    labels: ['Method'],
    field: 'productCategory',
    optional: true,
  },
  { labels: ['Product Code', 'Code'], field: 'code', optional: true },
  {
    labels: ['Brand - Manufacturer', 'Brand / Manufacturer', 'Brand'],
    field: 'brand',
    required: true,
  },
  {
    labels: ['Model - Variant', 'Model / Variant', 'Model/Variant/Name', 'Model', 'Variant'],
    field: 'model',
    required: true,
  },
  {
    labels: ['Display Name', 'Product Name', 'Name'],
    field: 'name',
    optional: true,
  },
  {
    labels: ['UOM', 'Unit of Measure (UOM)', 'Select UOM', 'UOM Name', 'UOM Code'],
    field: 'uom',
    optional: true,
  },
  {
    labels: [
      'Track Inventory By',
      'Inventory Tracking',
      'Tracking',
      'Tracking Kind',
    ],
    field: 'trackingKind',
    optional: true,
  },
  // Blank cell: the category decides for a new product (Consumables Yes), and an existing one keeps its value
  { labels: ['Expiry Applicable'], field: 'expiryApplicable', type: 'bool', defaultValue: null },
  {
    labels: ['Reorder Level', 'Minimum Stock Level', 'Min Stock'],
    field: 'reorderLevel',
    type: 'number',
    defaultValue: 0,
  },
  {
    labels: ['Status', 'Active'],
    field: 'isActive',
    type: 'bool',
    defaultValue: true,
  },
];
