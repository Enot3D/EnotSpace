'use client';

import { useState } from 'react';
import { read, short } from '../lib/api';
import type { UnitPage } from '../lib/inventory';
import type { Workspace } from '../lib/workspace';
import { text } from './forms';
import { ErrorNotice, Input, Select, useLoad } from './ui';

type Allocation = { unit_id: string; quantity: string | number; name?: string };

export function selectedUnits(data: FormData) {
  if (!data.has('physical-units')) return undefined;
  return data.getAll('unit-id').map((id, index) => ({
    unit_id: String(id),
    quantity: String(data.getAll('unit-quantity')[index]),
  })).filter(item => item.unit_id && Number(item.quantity) > 0);
}

export function InventoryAllocation({ scope, material, unit, required = false, planned = [] }: {
  scope: Workspace; material: string; unit: string; required?: boolean; planned?: Allocation[];
}) {
  const [enabled, setEnabled] = useState(required || planned.length > 1);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(() => planned.length ? planned : [{ unit_id: '', quantity: '' }]);
  const query = '?' + new URLSearchParams({ material_id: material, limit: '100', q });
  const result = useLoad(signal => enabled ?
    read<UnitPage>(scope.base + '/inventory/units' + query, scope.user, signal) : Promise.resolve(undefined),
  [scope.base, query, enabled]);

  function update(index: number, patch: Partial<Allocation>) {
    setRows(current => current.map((row, i) => i === index ? { ...row, ...patch } : row));
  }

  return <>
    {!required && <label className="check"><input type="checkbox" name="physical-units" checked={enabled}
      onChange={event => setEnabled(event.target.checked)} />Указать расход по паспортам</label>}
    {enabled && <fieldset className="fields platform-form">
      <legend>{required ? 'Подтверждённая замена материала' : 'Фактические единицы материала'}</legend>
      {required && <input type="hidden" name="physical-units" value="true" />}
      <Input title="Поиск по названию или идентификатору" value={q} maxLength={160} onChange={event => setQ(event.target.value)} />
      <ErrorNotice error={result.error} />
      {rows.map((entry, index) => {
        const choices = result.data?.items.filter(row => Number(row.on_hand) > 0) ?? [];
        return <div key={index} className="inventory-inline">
          <Select title={`Материал ${index + 1}`} name="unit-id" required value={entry.unit_id} onChange={event => {
            const id = event.target.value;
            update(index, { unit_id: id, name: choices.find(row => row.id === id)?.name });
          }} options={[
            ['', 'Выберите паспорт'],
            ...(entry.unit_id && !choices.some(row => row.id === entry.unit_id) ?
              [[entry.unit_id, entry.name || short(entry.unit_id)] as [string, string]] : []),
            ...choices.map((row): [string, string] => [row.id, `${row.name} · ${short(row.id)} · свободно ${Math.round((Number(row.on_hand) - Number(row.reserved)) * 1000) / 1000} ${unit}`]),
          ]} />
          <Input title={`Количество ${index + 1}, ${unit}`} name="unit-quantity" type="number" step=".001"
            min={required ? '.001' : '0'} value={entry.quantity} required
            onChange={event => update(index, { quantity: event.target.value })} />
          {rows.length > 1 && <button className="button" type="button" onClick={() =>
            setRows(current => current.filter((_, n) => n !== index))}>Убрать</button>}
        </div>;
      })}
      <button className="button" type="button" disabled={rows.length >= 100} onClick={() =>
        setRows(current => [...current, { unit_id: '', quantity: '' }])}>Добавить единицу материала</button>
      {!required && <p>Разница с общим фактическим расходом будет списана из свободного остатка без паспорта.</p>}
    </fieldset>}
  </>;
}
