'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { dateTime, read, rub, short, write, type Contract } from '../lib/api';
import { measure, passportFields, readPassport, unitLabel } from '../lib/inventory';
import type { Balance, Catalog, Events, Overview, Receipt, Supplier, Unit, UnitPage } from '../lib/inventory';
import type { Workspace } from '../lib/workspace';
import { CommandForm, optional, text } from './forms';
import { Receiving, PassportFields } from './inventory-receiving';
import { compressPhoto, Label, Scanner } from './inventory-tools';
import { inventorySections as tabs, inventoryIdPattern as uuidPattern } from '../lib/inventory-routes';
import { Warehouse } from './resources';
import { ActionLink, Empty, ErrorNotice, Field, Heading, Input, Loading, Select, useLoad } from './ui';

const financialTabs = new Set(['receipts', 'purchases', 'suppliers']);
const units: Record<string, string> = { g: 'г', ml: 'мл', pcs: 'шт.' };
const movementNames: Record<string, string> = {
  receipt: 'Приход', distribution: 'Распределение', reserve: 'Резерв', release: 'Возврат резерва',
  consume: 'Расход', weighing: 'Взвешивание', correction: 'Корректировка', transfer: 'Перемещение',
  assign: 'Установка', unassign: 'Снятие', passport: 'Изменение паспорта',
};
const base = (scope: Workspace) => `/space/${scope.slug}/warehouse`;
const api = (scope: Workspace) => scope.base + '/inventory';
const list = <T,>(scope: Workspace, resource: string, signal?: AbortSignal) =>
  read<T>(api(scope) + resource, scope.user, signal);
const send = <T,>(scope: Workspace, resource: string, body: object, method?: 'POST' | 'PUT') =>
  write<T>(api(scope) + resource, scope.user, body, method);

export function SmartInventory({ scope, view = '' }: { scope: Workspace; view?: string }) {
  const title = tabs.find(([key]) => key === view)?.[1];
  return <div className="inventory">
    <Heading title="Склад" />
    <nav aria-label="Разделы склада" className="inventory-tabs">
      {tabs.filter(([key]) => scope.finance || !financialTabs.has(key)).map(([key, name]) =>
        <a key={key} href={base(scope) + (key ? '/' + key : '')} aria-current={key === view ? 'page' : undefined}>{name}</a>)}
    </nav>
    {uuidPattern.test(view) ? <UnitCard scope={scope} id={view} /> :
      !title && view !== 'new' ? <Empty>Раздел склада не найден.</Empty> :
      financialTabs.has(view) && !scope.finance ? <Empty>У вашей роли нет доступа к разделу.</Empty> :
      view === 'movements' ? <MovementPage scope={scope} /> :
      view === 'suppliers' ? <SupplierPage scope={scope} /> :
      <InventorySection scope={scope} view={view} />}
  </div>;
}

function InventorySection({ scope, view }: { scope: Workspace; view: string }) {
  const overview = useLoad(signal => list<Overview>(scope, '/overview', signal), [scope.base]);
  if (overview.loading) return <Loading />;
  if (!overview.data) return <ErrorNotice error={overview.error} />;
  const { materials, value_cents } = overview.data;
  if (view === 'spools' || view === 'resins') return <UnitList scope={scope} materials={materials} category={view === 'spools' ? 'spool' : 'resin_container'} />;
  if (view === 'count') return <><FindByCode scope={scope} />
    {scope.finance && <Intake scope={scope} materials={materials} distribution />}
    <UnitList scope={scope} materials={materials} /></>;
  if (view === 'catalog' || view === 'new') return <><Warehouse scope={scope} creating={view === 'new'} />
    <Templates scope={scope} materials={materials} /></>;
  if (view === 'receipts') return <Intake scope={scope} materials={materials} />;
  if (view === 'purchases') return <Purchases scope={scope} materials={materials} reload={overview.reload} />;
  return <>
    <div className="inventory-metrics">
      <section className="platform-card"><h2>Паспорта материалов</h2><strong>{materials.reduce((sum, row) => sum + row.count, 0)}</strong></section>
      {value_cents != null && <section className="platform-card"><h2>Стоимость запасов</h2><strong>{rub(value_cents)}</strong></section>}
      <section className="platform-card"><h2>Ниже минимального запаса</h2><strong>{materials.filter(row => Number(row.purchase_needed) > 0).length}</strong></section>
    </div>
    <FindByCode scope={scope} />
    <section className="platform-card"><div className="section-head"><h2>Остатки и резервы</h2>
      {scope.finance && <div className="actions">
        <ActionLink href={base(scope) + '/receipts'} primary>Записать поступление</ActionLink>
        <ActionLink href={base(scope) + '/new'}>Добавить вид материала</ActionLink>
      </div>}
    </div>
      {!materials.length && <Empty>Материалов пока нет.</Empty>}
      <ul className="platform-list">{materials.map(row => <li key={row.id}><strong>{row.name}</strong>
        <p>Остаток {measure(row.on_hand)} {units[row.unit]} · В резерве {measure(row.reserved)} {units[row.unit]}
          {' · '}Без паспорта {measure(row.undistributed)} {units[row.unit]}</p>
      </li>)}</ul>
    </section>
  </>;
}

function FindByCode({ scope }: { scope: Workspace }) {
  const router = useRouter();
  const [error, setError] = useState<unknown>();
  function open(raw: string) {
    const id = raw.trim().split('/').filter(Boolean).at(-1) ?? '';
    if (!uuidPattern.test(id)) { setError(new Error('Наведите камеру на QR-код ENOT или введите ID из этикетки.')); return; }
    setError(undefined);
    router.push(base(scope) + '/' + id);
  }
  return <section className="platform-card"><h2>Открыть по QR-коду</h2>
    <Scanner onScan={open} />
    <form className="inventory-inline" onSubmit={event => {
      event.preventDefault();
      open(text(new FormData(event.currentTarget), 'code'));
    }}>
      <Input title="ID или ссылка с этикетки" name="code" required />
      <button type="submit" className="button">Открыть карточку</button>
    </form>
    <ErrorNotice error={error} />
  </section>;
}

function UnitList({ scope, materials, category }: { scope: Workspace; materials: Balance[]; category?: Unit['category'] }) {
  const [filters, setFilters] = useState('');
  const [offset, setOffset] = useState(0);
  const printerFilter = useLoad(signal => read<Contract['PrinterView'][]>(scope.base + '/printers?limit=100', scope.user, signal), [scope.base]);
  const query = '?' + new URLSearchParams({ ...(category && { category }), offset: String(offset) }) + filters;
  const result = useLoad(signal => list<UnitPage>(scope, '/units' + query, signal), [scope.base, query]);
  return <section className="platform-card"><h2>{category === 'spool' ? 'Катушки' : category === 'resin_container' ? 'Фотополимеры' : 'Единицы материала'}</h2>
    <form className="inventory-filters" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const query = new URLSearchParams();
      for (const [key, value] of form) if (value) query.set(key, String(value));
      setFilters('&' + query);
      setOffset(0);
    }}>
      <Input title="Поиск по названию, коду или партии" name="q" maxLength={160} />
      <Input title="Бренд" name="brand" maxLength={120} />
      <Input title="Цвет" name="color" maxLength={100} />
      <Input title="Место хранения" name="location" maxLength={160} />
      <Select title="Материал" name="material_id" options={[[ '', 'Все' ], ...materials.map((row): [string, string] => [row.id, row.name])]} />
      <Select title="Принтер" name="printer_id" options={[[ '', 'Все' ], ...(printerFilter.data ?? []).map((row): [string, string] => [row.id, row.name])]} />
      <Select title="Сортировка" name="sort" options={[[ 'recent', 'Новые сверху' ], [ 'name', 'По названию' ], [ 'balance', 'По остатку' ]]} />
      <button className="button" type="submit">Применить фильтры</button>
    </form>
    <ErrorNotice error={result.error ?? printerFilter.error} />
    {result.loading ? <Loading /> : result.data?.items.length ? <div className="inventory-grid">
      {result.data.items.map(unit => <article key={unit.id} className="inventory-unit">
        <h3><a href={base(scope) + '/' + unit.id}>{unit.name}</a></h3>
        <p>{[unit.brand, unit.passport.material_type, unit.color].filter(Boolean).join(' · ') || short(unit.id)}</p>
        <strong>{measure(unit.on_hand)} {unitLabel(unit.category)}</strong>
        <p>Резерв {measure(unit.reserved)} {unitLabel(unit.category)}</p>
        <small>{[unit.location, printerFilter.data?.find(row => row.id === unit.printer_id)?.name, unit.slot].filter(Boolean).join(' · ')}</small>
      </article>)}
    </div> : result.data && <Empty>Материалы не найдены.</Empty>}
    <Pagination offset={offset} setOffset={setOffset} more={result.data?.has_more} />
  </section>;
}

function Pagination({ offset, setOffset, more }: { offset: number; setOffset: (offset: number) => void; more?: boolean }) {
  return offset || more ? <div className="actions">
    <button className="button" type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))}>Назад</button>
    <button className="button" type="button" disabled={!more} onClick={() => setOffset(offset + 25)}>Далее</button>
  </div> : null;
}

function UnitCard({ scope, id }: { scope: Workspace; id: string }) {
  const [offset, setOffset] = useState(0);
  const result = useLoad(signal => list<Unit & { history: Events[]; has_more_history: boolean }>(
    scope, `/units/${id}?offset=${offset}`, signal), [scope.base, id, offset]);
  const printers = useLoad(signal => read<Contract['PrinterView'][]>(scope.base + '/printers?limit=100', scope.user, signal), [scope.base]);
  if (!result.data) return result.loading ? <Loading /> : <ErrorNotice error={result.error} />;
  const unit = result.data;
  const path = '/units/' + id;
  const save = (suffix: string, body: object, method?: 'POST' | 'PUT') =>
    send(scope, path + suffix, { revision: unit.revision, ...body }, method);
  const passport = { ...unit.passport, name: unit.name, brand: unit.brand, barcode: unit.barcode, color: unit.color, location: unit.location };
  const quantity = unitLabel(unit.category);
  const printer = printers.data?.find(row => row.id === unit.printer_id);

  return <>
    <section className="platform-card"><h2>{unit.name}</h2>
      <p>{short(id)} · {unit.category === 'spool' ? 'Катушка' : 'Фотополимер'}</p>
      <div className="inventory-metrics">
        <div><small>Остаток</small><strong>{measure(unit.on_hand)} {quantity}</strong></div>
        <div><small>Резерв</small><strong>{measure(unit.reserved)} {quantity}</strong></div>
        <div><small>Начальное количество</small><strong>{measure(unit.initial)} {quantity}</strong></div>
      </div>
      {unit.has_photo && <UnitPhoto scope={scope} id={id} revision={unit.revision} />}
      <dl className="inventory-passport">
        {passportFields.filter(([key]) => passport[key]).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{passport[key]}</dd></div>)}
        {unit.printer_id && <div><dt>Принтер и слот</dt><dd>{printer?.name ?? short(unit.printer_id)} · {unit.slot}</dd></div>}
        {unit.purchased_on && <div><dt>Закупка</dt><dd>{unit.purchased_on}</dd></div>}
        {unit.supplier && <div><dt>Поставщик</dt><dd>{unit.supplier}</dd></div>}
        {unit.purchase_cents != null && <div><dt>Закупочная стоимость</dt><dd>{rub(unit.purchase_cents)}</dd></div>}
        {unit.gram_cost_cents != null && <div><dt>Стоимость грамма</dt><dd>{rub(Number(unit.gram_cost_cents))}</dd></div>}
        {unit.category === 'resin_container' && passport.density_g_ml &&
          <div><dt>Масса остатка по плотности</dt><dd>{measure(Number(unit.on_hand) * Number(passport.density_g_ml))} г</dd></div>}
      </dl>
      <Label path={base(scope) + '/' + id} id={id} name={unit.name} subtitle={
        [unit.passport.material_type || (unit.category === 'spool' ? 'Филамент' : 'Фотополимер'), unit.color, unit.brand].filter(Boolean).join(' · ')} />
    </section>
    <div className="inventory-grid">
      <section className="platform-card"><h2>Взвешивание и остаток</h2>
        {unit.passport.tare_g != null && (unit.category === 'spool' || unit.passport.density_g_ml) &&
          <CommandForm label="Записать взвешивание" onSuccess={result.reload}
            execute={data => save('/adjustments', { gross_g: text(data, 'gross'), reason: text(data, 'reason') })}>
            <p>Нетто = вес брутто − тара {measure(unit.passport.tare_g)} г{unit.category === 'resin_container' ? ', затем перевод в мл по плотности' : ''}.</p>
            <Input title="Вес брутто, г" name="gross" type="number" step=".001" min={unit.passport.tare_g} required />
            <Input title="Причина взвешивания" name="reason" maxLength={500} required />
          </CommandForm>}
        <CommandForm label="Скорректировать остаток" onSuccess={result.reload}
          execute={data => save('/adjustments', { balance: text(data, 'balance'), reason: text(data, 'reason') })}>
          <Input title={`Фактический остаток, ${quantity}`} name="balance" type="number" step=".001" min={unit.reserved} required />
          <Input title="Причина корректировки" name="reason" maxLength={500} required />
        </CommandForm>
      </section>
      <section className="platform-card"><h2>Хранение и установка</h2>
        <CommandForm label="Переместить" onSuccess={result.reload}
          execute={data => save('/location', { location: optional(data, 'location'), reason: text(data, 'reason') }, 'PUT')}>
          <Input title="Новое место хранения" name="location" defaultValue={unit.location ?? undefined} maxLength={120} />
          <Input title="Причина перемещения" name="reason" maxLength={500} required />
        </CommandForm>
        <ErrorNotice error={printers.error} />
        {printers.data && <CommandForm label="Подтвердить установку" onSuccess={result.reload}
          execute={data => save('/assignment', { printer_id: data.get('printer'), slot: text(data, 'slot') }, 'PUT')}>
          <Select title="Принтер" name="printer" defaultValue={unit.printer_id ?? ''} required options={[
            ['', 'Выберите принтер'], ...printers.data.filter(row => row.technology === (unit.category === 'spool' ? 'fdm' : 'sla'))
              .map((row): [string, string] => [row.id, row.name]),
          ]} />
          <Input title="Слот подачи" name="slot" defaultValue={unit.slot ?? '1'} maxLength={40} required />
          <p>Если слот занят, предыдущий материал будет снят.</p>
        </CommandForm>}
        {unit.printer_id && <CommandForm label="Снять с принтера" onSuccess={result.reload}
          execute={() => save('/assignment', {}, 'PUT')}><span /></CommandForm>}
      </section>
    </div>
    {scope.finance && <details className="platform-card platform-details"><summary>Редактировать паспорт и фото</summary>
      <CommandForm label="Сохранить паспорт" onSuccess={result.reload}
        execute={data => save('/passport', { passport: readPassport(data) }, 'PUT')}>
        <PassportFields seed={passport} />
      </CommandForm>
      <CommandForm label="Загрузить фото" onSuccess={result.reload} execute={async data => {
        const file = data.get('photo');
        if (!(file instanceof File) || !file.size) throw new Error('Выберите фотографию.');
        return save('/photo', { jpeg: await compressPhoto(file) }, 'PUT');
      }}>
        <Field title="Фотография материала"><input type="file" name="photo" accept="image/*" required /></Field>
      </CommandForm>
    </details>}
    <section className="platform-card"><h2>История материала</h2><MovementList rows={unit.history} scope={scope} />
      <Pagination offset={offset} setOffset={setOffset} more={unit.has_more_history} />
    </section>
  </>;
}

function UnitPhoto({ scope, id, revision }: { scope: Workspace; id: string; revision: number }) {
  const result = useLoad(signal => list<{ jpeg: string }>(scope, `/units/${id}/photo`, signal), [scope.base, id, revision]);
  return <><ErrorNotice error={result.error} />
    {result.data && <img className="inventory-photo" src={'data:image/jpeg;base64,' + result.data.jpeg} alt="Фото материала" />}</>;
}

function MovementList({ rows, scope }: { rows: Events[]; scope: Workspace }) {
  return rows.length ? <ul className="platform-list">{rows.map(move => <li key={move.id}>
    <strong>{movementNames[move.kind] ?? move.kind}</strong>
    {' · '}{dateTime(move.created_at)}{Number(move.quantity) !== 0 && ` · ${measure(move.quantity)}`}
    {move.unit_id && <> · <a href={base(scope) + '/' + move.unit_id}>{short(move.unit_id)}</a></>}
    {move.detail.reason && <p>{move.detail.reason}</p>}
    {move.detail.gross_g != null && <p>Брутто {measure(move.detail.gross_g)} г · Тара {measure(move.detail.tare_g ?? 0)} г</p>}
    {move.detail.slot && <p>Слот {move.detail.slot}</p>}
  </li>)}</ul> : <Empty>Движений пока нет.</Empty>;
}

function MovementPage({ scope }: { scope: Workspace }) {
  const [offset, setOffset] = useState(0);
  const result = useLoad(signal => list<Events[]>(scope, `/movements?limit=26&offset=${offset}`, signal), [scope.base, offset]);
  return <section className="platform-card"><h2>Движения материалов</h2>
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && <MovementList rows={result.data.slice(0, 25)} scope={scope} />}
    <Pagination offset={offset} setOffset={setOffset} more={(result.data?.length ?? 0) > 25} />
  </section>;
}

function Intake({ scope, materials, distribution = false }: { scope: Workspace; materials: Balance[]; distribution?: boolean }) {
  const catalog = useLoad(signal => list<Catalog>(scope, '/catalog', signal), [scope.base]);
  const suppliers = useLoad(signal => list<Supplier[]>(scope, '/suppliers', signal), [scope.base]);
  const [changed, setChanged] = useState<Receipt[]>([]);
  const receipts = useLoad(signal => distribution ? Promise.resolve([]) : list<Receipt[]>(scope, '/receipts', signal), [scope.base, distribution]);
  async function refreshReceipts() {
    if (!distribution) setChanged(await list<Receipt[]>(scope, '/receipts'));
  }
  const [error, setError] = useState<unknown>();
  return <><ErrorNotice error={catalog.error ?? suppliers.error ?? receipts.error ?? error} />
    {catalog.data && suppliers.data && receipts.data ? <Receiving scope={scope} materials={materials}
      catalog={catalog.data} suppliers={suppliers.data} receipts={changed.length ? changed : receipts.data}
      distribution={distribution} reload={() => { void refreshReceipts().catch(setError); }} /> :
      (catalog.loading || suppliers.loading || receipts.loading) && <Loading />}
  </>;
}

function Templates({ scope, materials }: { scope: Workspace; materials: Balance[] }) {
  const result = useLoad(signal => list<Catalog>(scope, '/catalog', signal), [scope.base]);
  return <section className="platform-card"><h2>Бренды и шаблоны паспортов</h2>
    <ErrorNotice error={result.error} />
    {result.data && <>
      <p>{result.data.brands.join(' · ')}</p>
      <ul className="platform-list">{result.data.templates.map(item => <li key={item.id}>{item.name}</li>)}</ul>
      {scope.finance && materials.some(item => item.unit !== 'pcs') && <CommandForm label="Сохранить шаблон" onSuccess={result.reload}
        execute={data => send(scope, '/catalog', { name: text(data, 'template'), line: {
          material_id: text(data, 'material'), category: materials.find(row => row.id === text(data, 'material'))?.unit === 'ml' ? 'resin_container' : 'spool',
          initial: text(data, 'amount'), passport: readPassport(data),
        } })}>
        <Input title="Название шаблона" name="template" maxLength={160} required />
        <Select title="Вид материала" name="material" options={materials.filter(row => row.unit !== 'pcs').map(row => [row.id, row.name])} />
        <Input title="Начальное количество, г или мл" name="amount" type="number" min=".001" step=".001" required />
        <PassportFields brands={result.data.brands} />
      </CommandForm>}
    </>}
  </section>;
}

function SupplierPage({ scope }: { scope: Workspace }) {
  const result = useLoad(signal => list<Supplier[]>(scope, '/suppliers', signal), [scope.base]);
  return <section className="platform-card"><h2>Поставщики</h2>
    <ErrorNotice error={result.error} />
    <CommandForm label="Добавить поставщика" onSuccess={result.reload}
      execute={data => send(scope, '/suppliers', { name: text(data, 'name'), contact: optional(data, 'contact'), notes: optional(data, 'notes') })}>
      <Input title="Поставщик" name="name" required maxLength={160} />
      <Input title="Контакт" name="contact" maxLength={250} />
      <Input title="Примечания" name="notes" maxLength={1000} />
    </CommandForm>
    <ul className="platform-list">{result.data?.map(item => <li key={item.id}>
      <strong>{item.name}</strong><p>{[item.contact, item.notes].filter(Boolean).join(' · ')}</p>
    </li>)}</ul>
  </section>;
}

function Purchases({ scope, materials, reload }: { scope: Workspace; materials: Balance[]; reload: () => void }) {
  const receipts = useLoad(signal => list<Receipt[]>(scope, '/receipts?limit=100', signal), [scope.base]);
  const [selected, setSelected] = useState('');
  const needed = materials.filter(row => Number(row.purchase_needed) > 0);
  const prices = receipts.data?.flatMap(receipt => receipt.lines.filter(line => line.material_id === selected && line.purchase_cents != null)
    .map(line => ({ date: receipt.purchased_on || dateTime(receipt.created_at), name: line.passport.name,
      price: Number(line.purchase_cents) / Number(line.initial), unit: unitLabel(line.category) }))) ?? [];
  return <>
    <section className="platform-card"><h2>К закупке</h2>
      {!needed.length && <Empty>Свободные остатки покрывают заданные минимумы.</Empty>}
      <ul className="platform-list">{needed.map(row => <li key={row.id}>
        <strong>{row.name}</strong> · {measure(row.purchase_needed)} {units[row.unit]}
      </li>)}</ul>
      <p>Прогноз расхода учитывает подтверждённые партии Smart Production.</p>
      <ul className="platform-list">{materials.filter(row => Number(row.production_demand) > 0).map(row =>
        <li key={row.id}>{row.name} · {measure(row.production_demand)} {units[row.unit]} по плану</li>)}</ul>
    </section>
    <section className="platform-card"><h2>Минимальный запас и цены</h2>
      <Select title="Материал для сравнения" value={selected} onChange={event => setSelected(event.target.value)} options={[
        ['', 'Выберите материал'], ...materials.map((row): [string, string] => [row.id, row.name]),
      ]} />
      {selected && <CommandForm key={selected} label="Сохранить минимум" onSuccess={reload}
        execute={data => send(scope, '/minimums/' + selected, { minimum: text(data, 'minimum') }, 'PUT')}>
        <Input title="Минимальный свободный остаток" name="minimum" type="number" min="0" step=".001" required
          defaultValue={materials.find(row => row.id === selected)?.minimum} />
      </CommandForm>}
      <ErrorNotice error={receipts.error} />
      {!!prices.length && <ul className="platform-list">{prices.map((row, i) => <li key={i}>
        {row.date} · {row.name} · {rub(row.price)} за {row.unit}
      </li>)}</ul>}
      {selected && receipts.data && !prices.length && <p>По материалу пока нет закупочных цен.</p>}
    </section>
  </>;
}
