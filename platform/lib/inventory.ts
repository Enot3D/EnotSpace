import { optional, text } from '../components/forms';
import type { Contract } from './api';

export const passportFields = [
  ['manufacturer', 'Производитель'], ['brand', 'Бренд'], ['material_type', 'Тип материала'],
  ['color', 'Цвет'], ['hex_color', 'HEX-код'], ['sku', 'Артикул'], ['lot', 'Партия'],
  ['barcode', 'Заводской штрихкод'], ['diameter_mm', 'Диаметр, мм'], ['tare_g', 'Тара, г'],
  ['density_g_ml', 'Плотность, г/мл'], ['net_mass_g', 'Масса смолы, г'], ['opened_on', 'Дата вскрытия'],
  ['expires_on', 'Срок годности'], ['location', 'Место хранения'], ['comments', 'Комментарии'],
  ['data_source', 'Источник характеристик'],
] as const;

export type Passport = { name: string } & Partial<Record<(typeof passportFields)[number][0], string | null>>;
export type Category = 'spool' | 'resin_container';
export type Line = {
  material_id: string; category: Category; passport: Passport;
  initial: string; current?: string | null; purchase_cents?: number | null; count: number;
};
export type Supplier = { id: string; name: string; contact?: string; notes?: string };
export type Receipt = {
  id: string; supplier_id: string | null; purchased_on: string | null; reference: string | null;
  created_at: string; lines: Line[];
};
export type Unit = {
  id: string; material_id: string; receipt_id?: string; category: Category; name: string; brand?: string;
  color?: string; barcode?: string; location?: string; passport: Partial<Passport>; initial: string;
  on_hand: string; reserved: string; revision: number; purchase_cents?: number; unit_cost_cents?: string;
  gram_cost_cents?: string; printer_id?: string; slot?: string; has_photo: boolean;
  purchased_on?: string; supplier?: string;
};
export type Events = {
  id: string; unit_id?: string; kind: string; quantity: string; actor: string;
  created_at: string; detail: Record<string, string | null>;
};
export type UnitPage = { items: Unit[]; has_more: boolean };
export type Balance = Contract['MaterialView'] & {
  count: number; tracked: string; undistributed: string; undistributed_reserved: string;
  minimum: string; production_demand: string; purchase_needed: string;
};
export type Overview = { value_cents?: number; materials: Balance[] };
export type Catalog = { brands: string[]; templates: { id: string; name: string; data?: Line }[] };

export const unitLabel = (category: Category) => category === 'spool' ? 'г' : 'мл';
export const measure = (value: string | number) => Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 3 });

export function readPassport(data: FormData): Passport {
  return { name: text(data, 'name'), ...Object.fromEntries(passportFields.map(([key]) => [key, optional(data, key)])) };
}

export async function importInventory(file: File, materials: Balance[]): Promise<Line[]> {
  if (file.size > 1024 * 1024) throw new Error('Размер файла должен быть до 1 МБ.');
  let rows: string[][];
  if (file.name.toLowerCase().endsWith('.xlsx')) {
    const { readSheet } = await import('read-excel-file/browser');
    rows = (await readSheet(file)).map(row => row.map(cell => cell instanceof Date ?
      cell.toISOString().slice(0, 10) : String(cell ?? '')));
  } else {
    const { default: Papa } = await import('papaparse');
    const result = Papa.parse<string[]>(await file.text(), { skipEmptyLines: 'greedy' });
    if (result.errors.some(error => error.code !== 'UndetectableDelimiter')) throw new Error('Проверьте формат CSV.');
    rows = result.data;
  }
  const headers = rows.shift()?.map(value => value.trim()) ?? [];
  if (!['material', 'name', 'initial'].every(key => headers.includes(key))) {
    throw new Error('В заголовке файла нужны столбцы material, name и initial.');
  }
  return rows.filter(row => row.some(value => value.trim())).map((row, index) => {
    const get = (key: string) => row[headers.indexOf(key)]?.trim() ?? '';
    const materialsFound = materials.filter(item => item.id === get('material') || item.name === get('material'));
    const [material] = materialsFound;
    if (materialsFound.length !== 1 || material.unit === 'pcs' || !get('name') || !get('initial')) {
      throw new Error(`Строка ${index + 2}. Укажите однозначное название или ID материала, название паспорта и количество.`);
    }
    const passport = { name: get('name'), ...Object.fromEntries(passportFields
      .map(([key]) => [key, get(key)]).filter(([, value]) => value)) };
    const number = (key: string) => get(key).replace(',', '.');
    const count = Number(get('count') || 1);
    const cost = Number(number('purchase_cents'));
    if (!Number.isInteger(count) || count < 1 || !Number.isSafeInteger(cost) || cost < 0 ||
        !/^\d+(\.\d{1,3})?$/.test(number('initial')) || Number(number('initial')) <= 0 ||
        (number('current') && !/^\d+(\.\d{1,3})?$/.test(number('current')))) {
      throw new Error(`Строка ${index + 2}. Проверьте количество, остаток и стоимость в копейках.`);
    }
    return {
      material_id: material.id, category: material.unit === 'g' ? 'spool' : 'resin_container',
      initial: number('initial'), current: number('current') || null, passport, count,
      purchase_cents: get('purchase_cents') ? cost : null,
    };
  });
}
