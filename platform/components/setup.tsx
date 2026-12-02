'use client';

import { useEffect, useState } from 'react';
import { cents, read, write, type Contract } from '../lib/api';
import type { Profile } from '../lib/engineering';
import { technologyLabels, type Workspace } from '../lib/workspace';
import { CommandForm, optional, text } from './forms';
import { MaterialForm, PrinterForm, StorefrontForm, TariffForm, type Template } from './settings';
import { ActionLink, ErrorNotice, Heading, Input, Loading, Select, useLoad } from './ui';

const steps = ['Студия', 'Принтеры', 'Материалы', 'Стоимость', 'Готовность', 'Витрина'];
const emptyProgress = { step: 0, visited: [] as number[] };

export function Setup({ scope }: { scope: Workspace }) {
  const { base, user, slug } = scope;
  const slot = 'enot-setup:' + user.uid + ':' + slug;
  const [progress, setProgress] = useState(emptyProgress);
  const [saved, setSaved] = useState(false);
  const [material, setMaterial] = useState<string>();
  const step = progress.step;

  const storefront = useLoad(signal => read<Contract['StorefrontView']>(base + '/storefront', user, signal), [base, user.uid]);
  const equipment = useLoad(signal => step === 1 ? Promise.all([
    read<Contract['PrinterView'][]>(base + '/printers?limit=100', user, signal),
    read<Record<string, Template>>(base + '/engineering/templates', user, signal),
    read<Profile<Contract['PrinterProfile']>[]>(base + '/engineering/profiles/printer', user, signal),
  ]) : Promise.resolve(undefined), [base, user.uid, step]);
  const supply = useLoad(signal => step === 2 ? Promise.all([
    read<Contract['MaterialView'][]>(base + '/materials?limit=100', user, signal),
    read<Profile<Contract['MaterialProfile']>[]>(base + '/engineering/profiles/material', user, signal),
  ]) : Promise.resolve(undefined), [base, user.uid, step]);
  const tariff = useLoad(signal => step === 3 ? read<Profile<Contract['Tariff']>[]>(base + '/engineering/profiles/tariff', user, signal) :
    Promise.resolve(undefined), [base, user.uid, step]);
  const readiness = useLoad(signal => step === 4 ? read<{ tariff: boolean; eligible_printers: string[] }>(base + '/engineering/readiness', user, signal) :
    Promise.resolve(undefined), [base, user.uid, step]);

  useEffect(() => {
    try {
      const last = JSON.parse(localStorage.getItem(slot) ?? 'null');
      if (last && Number.isInteger(last.step) && last.step >= 0 && last.step < steps.length && Array.isArray(last.visited)) setProgress(last);
    } catch { /* The wizard can be resumed from its first step. */ }
  }, [slot]);

  function go(next: number, done = false) {
    const visited = done ? Array.from(new Set([...progress.visited, step])) : progress.visited;
    const updated = { step: next, visited };
    setProgress(updated);
    setSaved(false);
    try { localStorage.setItem(slot, JSON.stringify(updated)); } catch { /* Server-saved settings remain available. */ }
  }

  function result<T>(load: ReturnType<typeof useLoad<T>>, content: (value: T) => React.ReactNode) {
    if (load.loading) return <Loading />;
    if (load.error != null) return <><ErrorNotice error={load.error} /><button type="button" className="button" onClick={load.reload}>Повторить загрузку</button></>;
    return load.data && content(load.data);
  }

  return <>
    <Heading title="Настройка студии">Шаг {step + 1} из {steps.length}</Heading>
    <ol className="order-steps setup-steps" aria-label="Шаги настройки">{steps.map((title, index) =>
      <li key={title} aria-current={index === step ? 'step' : undefined}>
        <button type="button" className="button text-button" onClick={() => go(index)}>{title}{progress.visited.includes(index) ? ' ✓' : ''}</button>
      </li>)}
    </ol>
    <section className="card fields">
      <h2>{steps[step]}</h2>
      {step === 0 && result(storefront, row => <StorefrontForm key={row.revision} scope={scope} row={row} identityOnly reload={() => { storefront.reload(); setSaved(true); }} />)}
      {step === 1 && result(equipment, value => {
        if (!value) return null;
        const [printers, templates, profiles] = value;
        return <>
          {printers.length > 0 && <ul className="platform-list">{printers.map(printer => <li key={printer.id}>{printer.name} · {printer.technology.toUpperCase()}</li>)}</ul>}
          <details className="platform-details" open={!printers.length}><summary>Добавить принтер</summary>
            <CommandForm label="Добавить принтер" draftKey={slot + ':printer'} onSuccess={() => { equipment.reload(); setSaved(true); }}
              execute={data => write(base + '/printers', user, { name: text(data, 'name'), technology: text(data, 'tech') })}>
              <Input title="Название принтера" name="name" required maxLength={160} />
              <Select title="Технология" name="tech" options={technologyLabels} />
            </CommandForm>
          </details>
          {profiles.map(profile => <details className="platform-details" key={profile.id}><summary>{profile.code} · {profile.data.calibrated ? 'Калибровка подтверждена' : 'Требуется калибровка'}</summary>
            <PrinterForm scope={scope} row={profile} printers={printers} templates={templates} reload={() => { equipment.reload(); setSaved(true); }} />
          </details>)}
          {!!printers.length && <details className="platform-details" open={!profiles.length}><summary>Выбрать шаблон или создать профиль</summary>
            <PrinterForm scope={scope} printers={printers} templates={templates} reload={() => { equipment.reload(); setSaved(true); }} />
          </details>}
        </>;
      })}
      {step === 2 && result(supply, value => {
        if (!value) return null;
        const [inventory, profiles] = value;
        return <>
          {inventory.length > 0 && <ul className="platform-list">{inventory.map(item =>
            <li key={item.id}>{item.name} · {item.on_hand} {item.unit}</li>)}</ul>}
          <details className="platform-details" open={!inventory.length}><summary>Добавить материал и начальный остаток</summary>
            <CommandForm label="Сохранить материал" draftKey={slot + ':material'} onSuccess={() => { supply.reload(); setSaved(true); }}
              execute={async data => {
                const created = await write<Contract['MaterialView']>(base + '/materials/with-stock', user, {
                  name: text(data, 'name'), unit: text(data, 'unit'), unit_cost_cents: cents(data.get('cost')),
                  initial_stock: optional(data, 'stock'),
                });
                setMaterial(created.id);
              }}>
              <Input title="Название материала" name="name" required maxLength={160} />
              <Select title="Единица остатка" name="unit" options={ [['g', 'Граммы (FDM)'], ['ml', 'Миллилитры (SLA)']] } />
              <Input title="Закупочная стоимость за грамм или мл, ₽" name="cost" type="number" step=".01" min="0" required />
              <Input title="Начальный остаток" name="stock" type="number" min=".001" step=".001" />
            </CommandForm>
          </details>
          {profiles.map(profile => <details className="platform-details" key={profile.id}><summary>{profile.code} · {profile.data.color}</summary>
            <MaterialForm scope={scope} row={profile} inventory={inventory} reload={() => { supply.reload(); setSaved(true); }} />
          </details>)}
          {!!inventory.length && <details className="platform-details" open={!profiles.length || !!material}><summary>Настроить профиль и цвет материала</summary>
            <MaterialForm scope={scope} inventory={inventory} initialMaterial={material} reload={() => { setMaterial(undefined); supply.reload(); setSaved(true); }} />
          </details>}
        </>;
      })}
      {step === 3 && result(tariff, profiles => <TariffForm scope={scope} row={profiles?.[0]} key={profiles?.[0]?.id ?? 'new'}
        reload={() => { tariff.reload(); setSaved(true); }} />)}
      {step === 4 && result(readiness, value => value && <>
        <p>{value.tariff ? 'Тариф расчёта активен.' : 'Настройте и включите тариф расчёта.'}</p>
        <p>{value.eligible_printers.length ? `Подходящие настройки FDM: ${value.eligible_printers.join(', ')}.` :
          'Нужно связать откалиброванный профиль доступного FDM-принтера с совместимым материалом в наличии.'}</p>
        <p>Проверьте автоматический расчёт на тестовой STL-модели. Цена появится после успешного слайсинга. Для остальных моделей доступно ручное согласование.</p>
        <div className="actions"><button type="button" className="button" onClick={readiness.reload}>Проверить настройки снова</button></div>
      </>)}
      {step === 5 && result(storefront, row => <>
        <StorefrontForm key={row.revision} scope={scope} row={row} reload={() => { storefront.reload(); setSaved(true); }} />
        {row.public && <div><ActionLink href={`/order/${slug}`}>Открыть витрину</ActionLink></div>}
      </>)}
      {saved && <p className="notice" role="status">Изменения сохранены.</p>}
      <div className="actions">
        {step > 0 && <button className="button" type="button" onClick={() => go(step - 1)}>Назад</button>}
        {step < steps.length - 1 ? <>
          <button className="button primary" type="button" onClick={() => go(step + 1, saved || step === 4)}>Далее</button>
          <button className="button text-button" type="button" onClick={() => go(step + 1)}>Пропустить</button>
        </> : <ActionLink href={`/space/${slug}`} primary>Перейти в кабинет</ActionLink>}
      </div>
    </section>
  </>;
}
