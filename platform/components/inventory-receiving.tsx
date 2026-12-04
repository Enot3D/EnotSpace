'use client';

import { useState } from 'react';
import { cents, dateTime, rub, short, write } from '../lib/api';
import { importInventory, measure, passportFields, readPassport, unitLabel } from '../lib/inventory';
import type { Balance, Catalog, Line, Passport, Receipt, Supplier } from '../lib/inventory';
import type { Workspace } from '../lib/workspace';
import { CommandForm, optional, text } from './forms';
import { Scanner } from './inventory-tools';
import { ActionLink, Empty, ErrorNotice, Field, Input, Select } from './ui';

export function PassportFields({ seed, brands = [], barcode }: { seed?: Partial<Passport>; brands?: string[]; barcode?: string }) {
  return <>
    <Input title="Название" name="name" defaultValue={seed?.name} required maxLength={160} />
    <details className="platform-details" open={barcode ? true : undefined}><summary>Характеристики и место хранения</summary>
      <div className="fields">
        {passportFields.map(([key, title]) => {
          const numeric = ['diameter_mm', 'tare_g', 'density_g_ml', 'net_mass_g'].includes(key);
          const isDate = key.endsWith('_on');
          return <Input key={key === 'barcode' ? barcode || key : key} title={title} name={key}
            type={numeric ? 'number' : isDate ? 'date' : 'text'} min={numeric ? 0 : undefined}
            step={numeric ? '.001' : undefined} pattern={key === 'hex_color' ? '#[0-9a-fA-F]{6}' : undefined}
            maxLength={key === 'comments' ? 1000 : key === 'data_source' ? 500 : key === 'barcode' ? 100 : 120}
            list={key === 'brand' && brands.length ? 'inventory-brands' : undefined}
            defaultValue={key === 'barcode' && barcode ? barcode : seed?.[key] ?? undefined} />;
        })}
        {!!brands.length && <datalist id="inventory-brands">{brands.map(brand => <option key={brand} value={brand} />)}</datalist>}
      </div>
    </details>
  </>;
}

export function Receiving({ scope, materials, catalog, suppliers, receipts, distribution, reload }: {
  scope: Workspace; materials: Balance[]; catalog: Catalog; suppliers: Supplier[]; receipts: Receipt[];
  distribution: boolean; reload: () => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [seed, setSeed] = useState<Line>();
  const [version, setVersion] = useState(0);
  const [barcode, setBarcode] = useState('');
  const [repeat, setRepeat] = useState<Receipt>();
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<string[]>([]);
  const endpoint = scope.base + '/inventory';
  const base = `/space/${scope.slug}/warehouse`;
  const stock = materials.filter(item => item.unit !== 'pcs');
  const [materialId, setMaterialId] = useState('');
  const material = stock.find(item => item.id === materialId);
  const count = lines.reduce((total, row) => total + row.count, 0);

  function loadSeed(line?: Line) {
    setSeed(line);
    setMaterialId(line?.material_id ?? '');
    setVersion(value => value + 1);
  }

  function add(incoming: Line[]) {
    if (!incoming.length) throw new Error('Укажите хотя бы одну позицию.');
    if (count + incoming.reduce((total, item) => total + item.count, 0) > 200) {
      throw new Error('В документе может быть до 200 единиц материала.');
    }
    setLines(current => [...current, ...incoming]);
  }

  return <>
    {!!result.length && <section className="platform-card"><h2>Записано {result.length} ед.</h2>
      <p>Откройте карточку, чтобы добавить фото и распечатать этикетку.</p>
      <div className="actions">{result.slice(0, 5).map(id => <ActionLink key={id} href={base + '/' + id}>{short(id)}</ActionLink>)}
        <ActionLink href={base + '/spools'}>Все катушки</ActionLink><ActionLink href={base + '/resins'}>Все фотополимеры</ActionLink>
      </div></section>}
    {!stock.length && <Empty>Добавьте вид материала в разделе «Справочник».</Empty>}
    {!!stock.length && <section className="platform-card"><h2>{distribution ? 'Распределить ранее учтённый остаток' : 'Новое поступление'}</h2>
      {distribution && <p>Операция создаёт паспорта и сохраняет общий остаток. Доступен свободный нераспределённый материал.</p>}
      <Select title="Заполнить из шаблона" value="" onChange={event => loadSeed(catalog.templates.find(row => row.id === event.target.value)?.data)}
        options={[[ '', 'Выберите шаблон' ], ...catalog.templates.map((row): [string, string] => [row.id, row.name])]} />
      {!distribution && !!receipts.length && <Select title="Повторить закупку" value={repeat?.id ?? ''} options={[
        ['', 'Выберите поступление'], ...receipts.map((row): [string, string] => [row.id, row.reference || dateTime(row.created_at)]),
      ]} onChange={event => {
        const previous = receipts.find(row => row.id === event.target.value);
        setRepeat(previous);
        setLines(previous?.lines.map(line => ({
          ...line, passport: { ...line.passport, lot: null, opened_on: null, expires_on: null },
        })) ?? []);
      }} />}
      <Scanner barcode label="Сканировать заводской штрихкод" onScan={value => {
        if (value.length > 100) { setError(new Error('Этот код слишком длинный для заводского штрихкода.')); return; }
        setError(undefined);
        setBarcode(value);
        const match = catalog.templates.find(row => row.data?.passport.barcode === value)?.data;
        if (match) loadSeed(match);
      }} />
      <CommandForm key={version} label="Добавить позицию" execute={async data => {
        if (!material) throw new Error('Выберите вид материала.');
        add([{
          material_id: material.id, category: material.unit === 'g' ? 'spool' : 'resin_container',
          initial: text(data, 'initial'), current: distribution ? optional(data, 'current') : null,
          count: Number(text(data, 'count')), passport: readPassport(data),
          purchase_cents: optional(data, 'cost') === null ? null : cents(data.get('cost')),
        }]);
      }}>
        <Select title="Вид материала на складе" value={materialId} required onChange={event => setMaterialId(event.target.value)}
          options={[[ '', 'Выберите материал' ], ...stock.map((row): [string, string] => [row.id, `${row.name} (${row.unit === 'g' ? 'г' : 'мл'})`])]} />
        <PassportFields seed={seed?.passport} brands={catalog.brands} barcode={barcode} />
        <Input title={`Начальное нетто-количество${material ? material.unit === 'g' ? ', г' : ', мл' : ''}`}
          name="initial" type="number" step=".001" min=".001" defaultValue={seed?.initial} required />
        {distribution && <Input title="Текущий остаток" name="current" type="number" step=".001" min="0" />}
        <Input title="Стоимость одной единицы, ₽" name="cost" type="number" min="0" step=".01"
          defaultValue={seed?.purchase_cents == null ? undefined : seed.purchase_cents / 100} />
        <Input title="Количество одинаковых единиц" name="count" type="number" min="1" max="200" defaultValue="1" required />
      </CommandForm>
      <Field title="Импорт CSV или Excel (.xlsx)"><input type="file" accept=".csv,.xlsx" onChange={async event => {
        const input = event.currentTarget;
        const file = input.files?.[0];
        if (!file) return;
        try { setError(undefined); add(await importInventory(file, stock)); }
        catch (failure) { setError(failure); }
        finally { input.value = ''; }
      }} /></Field>
      <a download="enot-inventory.csv" href={'data:text/csv;charset=utf-8,' + encodeURIComponent('\ufeffmaterial,name,initial,count,purchase_cents,brand,color,barcode\nPLA,PLA чёрный,1000,2,100000,,Чёрный,\n')}>
        Скачать шаблон CSV
      </a>
      <ErrorNotice error={error} />
    </section>}
    {count > 0 && <section className="platform-card"><h2>Позиции документа</h2>
      <ul className="platform-list">{lines.map((line, index) => <li key={index}>
        <strong>{line.passport.name}</strong> · {line.count} шт. × {measure(line.current ?? line.initial)} {unitLabel(line.category)}
        {' · '}{rub(line.purchase_cents)}
        <button type="button" className="button" onClick={() => setLines(current => current.filter((_, i) => i !== index))}>Убрать</button>
      </li>)}</ul>
      <CommandForm key={repeat?.id} label={distribution ? 'Распределить остаток' : 'Подтвердить приход'}
        execute={async data => {
          const response = await write<{ unit_ids: string[] }>(endpoint + '/receipts', scope.user, {
            source: distribution ? 'existing' : 'purchase', lines,
            reference: optional(data, 'reference'), purchased_on: optional(data, 'date'), supplier_id: optional(data, 'supplier'),
          });
          setResult(response.unit_ids);
        }}
        onSuccess={() => { setLines([]); setRepeat(undefined); reload(); }}>
        {!distribution && <>
          <Input title="Документ или номер закупки" name="reference" maxLength={160} />
          <Input title="Дата закупки" name="date" type="date" />
          <Select title="Поставщик" name="supplier" defaultValue={repeat?.supplier_id ?? ''} options={[
            ['', 'Не указан'], ...suppliers.map((row): [string, string] => [row.id, row.name]),
          ]} />
        </>}
      </CommandForm>
    </section>}
    {!distribution && <section className="platform-card"><h2>История поступлений</h2>
      {!receipts.length && <Empty>Поступлений пока нет.</Empty>}
      <ul className="platform-list">{receipts.map(receipt => <li key={receipt.id}>
        <strong>{receipt.reference || short(receipt.id)}</strong> · {receipt.purchased_on || dateTime(receipt.created_at)}
        {' · '}{suppliers.find(item => item.id === receipt.supplier_id)?.name ?? 'Поставщик не указан'}
        <ul>{receipt.lines.map((line, index) => <li key={index}>{line.passport.name} · {line.count} шт. · {rub(line.purchase_cents)}</li>)}</ul>
      </li>)}</ul>
    </section>}
  </>;
}
