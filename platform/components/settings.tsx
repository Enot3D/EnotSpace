'use client';

import { useState, type ReactNode } from 'react';
import { cents, read, write, type Contract } from '../lib/api';
import type { Profile } from '../lib/engineering';
import type { Workspace } from '../lib/workspace';
import { CommandForm, checked, number, optional, text } from './forms';
import { ActionLink, Empty, ErrorNotice, Field, Heading, Input, Loading, Select, State, useLoad } from './ui';

const families: [string, string][] = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'resin'].map(value => [value, value === 'resin' ? 'Фотополимер' : value]);
const conditions: [string, string][] = [['outdoors', 'Улица'], ['heat', 'Повышенная температура'], ['impact', 'Ударная нагрузка'], ['flexible', 'Гибкость'], ['chemical', 'Химическая стойкость'], ['food_contact', 'Контакт с пищей']];
const codePattern = /[a-z0-9][a-z0-9_\-]{0,47}/.source;

export function Settings({ scope }: { scope: Workspace }) {
  const storefront = useLoad(signal => read<Contract['StorefrontView']>(scope.base + '/storefront', scope.user, signal), [scope.base, scope.user.uid]);
  const [copyState, setCopyState] = useState('');
  return <>
    <Heading title="Настройки" />
    {scope.finance && <div><ActionLink href={`/space/${scope.slug}/setup`} icon="settings">Мастер настройки студии</ActionLink></div>}
    <div className="cards two">
      <section className="card">
        <h2>Клиентская витрина</h2>
        {storefront.data?.public && <div className="actions">
          <ActionLink href={`/order/${scope.slug}`}>Открыть витрину</ActionLink>
          <button type="button" className="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(new URL(`/order/${scope.slug}`, window.location.origin).href);
              setCopyState('Ссылка скопирована.');
            } catch {
              setCopyState('Скопируйте адрес после открытия витрины.');
            }
          }}>Скопировать ссылку</button>
        </div>}
        {copyState && <p role="status">{copyState}</p>}
        <ErrorNotice error={storefront.error} />
        {storefront.loading ? <Loading /> : storefront.data && (scope.finance ?
          <StorefrontForm scope={scope} row={storefront.data} reload={storefront.reload} key={storefront.data.revision} /> :
          <p>{storefront.data.name} · {storefront.data.public ? 'Опубликована' : 'Закрыта'}</p>)}
      </section>
      <section className="card"><h2>Мой аккаунт</h2><ActionLink href="/cloud?mode=profile" icon="user">Открыть профиль</ActionLink></section>
    </div>
    {scope.finance && <><Subscription scope={scope} /><Profiles scope={scope} /></>}
  </>;
}

export function StorefrontForm({ scope, row, reload, identityOnly = false }: { scope: Workspace; row: Contract['StorefrontView']; reload: () => void; identityOnly?: boolean }) {
  return <CommandForm label={identityOnly ? "Сохранить студию" : "Сохранить витрину"} draftKey={scope.base + ":" + scope.user.uid + ":" + row.revision + (identityOnly ? ":identity" : ":storefront")} onSuccess={reload} execute={data =>
    write(scope.base + '/storefront', scope.user, {
      revision: row.revision, name: text(data, 'name'), logo_url: optional(data, 'logo'),
      description: identityOnly ? row.description : text(data, 'description'),
      contact: identityOnly ? row.contact : optional(data, 'contact'),
      accent: identityOnly ? row.accent : optional(data, 'accent'),
      public: identityOnly ? row.public : checked(data, 'published'),
    } satisfies Contract['StorefrontEdit'], 'PUT')}>
    <Input title={identityOnly ? 'Название студии' : 'Название витрины'} name="name" defaultValue={row.name} maxLength={100} required />
    <Input title="HTTPS-ссылка на логотип" name="logo" type="url" defaultValue={row.logo_url ?? ''} maxLength={500} />
    {!identityOnly && <>
      <Field title="Описание студии"><textarea name="description" defaultValue={row.description} maxLength={2000} /></Field>
      <Input title="Контакты на витрине" name="contact" defaultValue={row.contact ?? ''} maxLength={254} />
      <Input title="Цвет акцента" name="accent" defaultValue={row.accent ?? ''} pattern="#[0-9a-fA-F]{6}" placeholder="#3657db" />
      <label className="check"><input type="checkbox" name="published" defaultChecked={row.public} />Опубликовать витрину</label>
    </>}
  </CommandForm>;
}

function Subscription({ scope }: { scope: Workspace }) {
  const info = useLoad(signal => read<Contract['SubscriptionView']>(scope.base + '/subscription', scope.user, signal), [scope.base, scope.user.uid]);
  return <section className="card"><div className="section-head"><h2>Тариф студии</h2></div>
    <ErrorNotice error={info.error} />
    {info.loading ? <Loading /> : info.data && <>
      <p>{info.data.plan_code} · <State value={info.data.status} /></p>
      <p>Файлы {Math.round(info.data.used_bytes / 2 ** 20)} из {Math.round(info.data.storage_bytes / 2 ** 20)} МиБ</p>
    </>}
  </section>;
}

type Printer = Contract['PrinterProfile'];
type Material = Contract['MaterialProfile'];
type Tariff = Contract['Tariff'];
export type Template = Partial<Printer>;

function Profiles({ scope }: { scope: Workspace }) {
  const result = useLoad(signal => Promise.all([
    read<Contract['PrinterView'][]>(scope.base + '/printers?limit=100', scope.user, signal),
    read<Contract['MaterialView'][]>(scope.base + '/materials?limit=100', scope.user, signal),
    read<Record<string, Template>>(scope.base + '/engineering/templates', scope.user, signal),
    read<Profile<Printer>[]>(scope.base + '/engineering/profiles/printer', scope.user, signal),
    read<Profile<Material>[]>(scope.base + '/engineering/profiles/material', scope.user, signal),
    read<Profile<Tariff>[]>(scope.base + '/engineering/profiles/tariff', scope.user, signal),
  ]), [scope.base, scope.user.uid]);
  return <section id="profiles" className="fields">
    <Heading title="Профили и себестоимость" />
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && <div className="cards two">
      <ProfileList title="Профили принтеров" list={result.data[3]} form={row => <PrinterForm scope={scope} printers={result.data![0]} templates={result.data![2]} row={row} reload={result.reload} />} />
      <ProfileList title="Профили материалов и цветов" list={result.data[4]} form={row => <MaterialForm scope={scope} inventory={result.data![1]} row={row} reload={result.reload} />} />
      <section className="card"><h2>Тариф расчёта</h2><TariffForm scope={scope} row={result.data[5][0]} reload={result.reload} key={result.data[5][0]?.version ?? 0} /></section>
    </div>}
  </section>;
}

function ProfileList<T>({ title, list, form }: { title: string; list: Profile<T>[]; form: (row?: Profile<T>) => ReactNode }) {
  return <section className="card"><h2>{title}</h2>
    {list.map(row => <details key={row.id} className="platform-details"><summary>{row.code} · v{row.version} · {row.active ? 'Активен' : 'Отключён'}</summary>{form(row)}</details>)}
    {!list.length && <p>Профили ещё не добавлены.</p>}
    <details className="platform-details"><summary>Новый профиль</summary>{form()}</details>
  </section>;
}

function decimalRate(data: FormData, name: string) {
  return (number(data, name) * 100).toFixed(4).replace(/\.?0+$/, '') || '0';
}

function rateInput(title: string, name: string, value: string | number | undefined) {
  return <Input key={name} title={title} name={name} type="number" step=".000001" min="0" max="1000000" defaultValue={value == null ? undefined : Number(value) / 100} required />;
}

function codeInput(value?: string) {
  return <Input title="Код профиля" name="code" maxLength={48} pattern={codePattern} defaultValue={value} readOnly={!!value} required />;
}

function activeInput(active = true) {
  return <label className="check"><input type="checkbox" name="active" defaultChecked={active} />Профиль активен</label>;
}

function geometryInput(data: FormData, name: string) {
  const value = optional(data, name);
  if (!value) return undefined;
  try { return JSON.parse(value); }
  catch { throw new Error('Введите координаты платформы в виде массива пар [X, Y].'); }
}

export function PrinterForm({ scope, printers, templates, row, reload }: { scope: Workspace; printers: Contract['PrinterView'][]; templates: Record<string, Template>; row?: Profile<Printer>; reload: () => void }) {
  const [template, setTemplate] = useState('');
  const [printerId, setPrinterId] = useState(row?.data.printer_id ?? '');
  const selected = printers.find(printer => printer.id === printerId);
  const profile = row?.data ?? templates[template] ?? {};
  const sla = selected?.technology === 'sla';
  const oldSource = row?.data.source;
  const labels = { 'bambu-a1-mini': 'Bambu Lab A1 mini', 'elegoo-saturn-4-ultra-12k': 'Elegoo Saturn 4 Ultra 12K', 'generic-fdm': 'Произвольный FDM', 'generic-sla': 'Произвольный SLA' } as Record<string, string>;
  if (!printers.some(printer => printer.technology !== 'other')) return <Empty><ActionLink href={`/space/${scope.slug}/printers`}>Добавьте принтер</ActionLink></Empty>;
  return <CommandForm label="Сохранить профиль принтера" disabled={!selected} onSuccess={reload} execute={data => {
    if (!selected || selected.technology === 'other') throw new Error('Выберите принтер FDM или SLA.');
    const body: Contract['PrinterWrite'] = {
      active: checked(data, 'active'), expected_version: row?.version ?? 0,
      profile: {
        printer_id: selected.id, technology: selected.technology as Printer['technology'],
        bed_mm: ['bedX', 'bedY', 'bedZ'].map(name => number(data, name)) as Printer['bed_mm'],
        bed_shape: text(data, 'shape') as Printer['bed_shape'],
        bed_outline_mm: text(data, 'shape') === 'polygon' ? geometryInput(data, 'contour') : undefined,
        excluded_zones_mm: geometryInput(data, 'excluded'),
        edge_mm: number(data, 'edge'), spacing_mm: number(data, 'spacing'),
        support_clearance_mm: number(data, 'support'), min_layer_mm: number(data, 'minLayer'), max_layer_mm: number(data, 'maxLayer'),
        materials: sla ? ['resin'] : data.getAll('family') as NonNullable<Printer['materials']>,
        nozzle_mm: sla ? 0.4 : number(data, 'nozzle'),
        max_nozzle_c: sla ? 0 : number(data, 'maxNozzle'), max_bed_c: sla ? 0 : number(data, 'maxBed'),
        print_speed_mm_s: number(data, 'speed'), travel_speed_mm_s: number(data, 'travel'),
        acceleration_mm_s2: number(data, 'acceleration'), max_copies_per_plate: number(data, 'maxCopies'),
        enclosure: checked(data, 'enclosure'), average_power_kw: text(data, 'power'),
        depreciation_hour_cents: decimalRate(data, 'wear'), maintenance_hour_cents: decimalRate(data, 'maintenance'),
        source: text(data, 'source'), calibrated: checked(data, 'calibrated'),
      },
    };
    return write(scope.base + '/engineering/profiles/printer/' + text(data, 'code'), scope.user, body, 'PUT');
  }}>
    {codeInput(row?.code)}
    <Select title="Принтер для профиля" value={printerId} onChange={event => { setPrinterId(event.target.value); setTemplate(''); }} required
      options={[[ '', 'Выберите принтер' ], ...printers.filter(printer => printer.technology !== 'other').map((printer): [string, string] => [printer.id, printer.name])]} />
    {!row && <Select title="Шаблон оборудования" value={template} onChange={event => setTemplate(event.target.value)}
      options={[[ '', 'Ручное заполнение' ], ...Object.entries(templates).filter(([, value]) => value.technology === selected?.technology).map(([code]): [string, string] => [code, labels[code] ?? code])]} />}
    <div className="fields" key={printerId + ':' + template}>
      <div className="cards three">{(['X', 'Y', 'Z'] as const).map((axis, index) => <Input key={axis} title={`${axis}, мм`} name={'bed' + axis}
        type="number" min=".01" max="2000" step=".01" defaultValue={profile.bed_mm?.[index]} required />)}</div>
      <Select title="Форма платформы" name="shape" defaultValue={profile.bed_shape ?? 'rectangle'} options={[[ 'rectangle', 'Прямоугольник' ], [ 'ellipse', 'Эллипс' ], [ 'polygon', 'Свой контур' ]]} />
      <details className="platform-details"><summary>Контур и закрытые зоны</summary>
        <Field title="Контур платформы, пары X и Y"><textarea name="contour" defaultValue={profile.bed_outline_mm ? JSON.stringify(profile.bed_outline_mm) : ''} placeholder="[[0,0],[120,0],[120,100],[0,100]]" /></Field>
        <Field title="Закрытые зоны, список контуров"><textarea name="excluded" defaultValue={profile.excluded_zones_mm?.length ? JSON.stringify(profile.excluded_zones_mm) : ''} placeholder="[[[0,0],[10,0],[10,10],[0,10]]]" /></Field>
      </details>
      <Input title="Отступ от края, мм" name="edge" type="number" min="1" max="50" step=".1" defaultValue={profile.edge_mm ?? 5} required />
      <Input title="Отступ между изделиями, мм" name="spacing" type="number" min="4" max="100" step=".1" defaultValue={profile.spacing_mm ?? 8} required />
      <Input title="Запас для поддержек, мм" name="support" type="number" min="1" max="30" step=".1" defaultValue={profile.support_clearance_mm ?? 8} required />
      <Input title="Мощность, кВт" name="power" type="number" min="0" max="10" step=".0001" defaultValue={profile.average_power_kw ?? ''} required />
      {template && <p>Шаблон заполняет характеристики оборудования. Для автоматического расчёта проверьте параметры и подтвердите калибровку.</p>}
      {rateInput('Амортизация, ₽/ч', 'wear', profile.depreciation_hour_cents)}
      {rateInput('Обслуживание, ₽/ч', 'maintenance', profile.maintenance_hour_cents)}
      <details className="platform-details"><summary>Параметры печати</summary>
        <div className="fields">
          {!sla && <>
            <fieldset><legend>Совместимые материалы</legend>
              {families.filter(([value]) => value !== 'resin').map(([value, title]) =>
                <label className="check" key={value}><input type="checkbox" name="family" value={value} defaultChecked={profile.materials?.includes(value as Printer['materials'][number]) ?? value === 'PLA'} />{title}</label>)}
            </fieldset>
            <Input title="Сопло, мм" name="nozzle" type="number" step=".01" min=".15" max="1.2" defaultValue={profile.nozzle_mm ?? .4} required />
            <Input title="Максимум сопла, °C" name="maxNozzle" type="number" min="0" max="350" defaultValue={profile.max_nozzle_c ?? 250} required />
            <Input title="Максимум стола, °C" name="maxBed" type="number" min="0" max="140" defaultValue={profile.max_bed_c ?? 80} required />
            <label className="check"><input type="checkbox" name="enclosure" defaultChecked={profile.enclosure} />Закрытая камера</label>
          </>}
          <Input title="Минимальный слой, мм" name="minLayer" type="number" step=".01" min=".01" max="1" defaultValue={profile.min_layer_mm ?? (sla ? .01 : .12)} required />
          <Input title="Максимальный слой, мм" name="maxLayer" type="number" step=".01" min=".01" max="1" defaultValue={profile.max_layer_mm ?? (sla ? .2 : .28)} required />
          <Input title="Скорость печати, мм/с" name="speed" type="number" min="5" max="300" defaultValue={profile.print_speed_mm_s ?? 45} required />
          <Input title="Скорость перемещения, мм/с" name="travel" type="number" min="20" max="600" defaultValue={profile.travel_speed_mm_s ?? 120} required />
          <Input title="Ускорение, мм/с²" name="acceleration" type="number" min="100" max="20000" defaultValue={profile.acceleration_mm_s2 ?? 1000} required />
          <Input title="Максимум изделий на платформе" name="maxCopies" type="number" min="1" max="100" defaultValue={profile.max_copies_per_plate ?? 24} required />
        </div>
      </details>
      <Input title="Источник настроек" name="source" minLength={8} maxLength={500} defaultValue={oldSource ?? profile.source} required />
      <label className="check"><input type="checkbox" name="calibrated" />Подтверждаю калибровку этого варианта профиля на оборудовании</label>
      {row?.data.calibrated && <small>Предыдущая версия откалибрована. Подтвердите новые настройки отдельно.</small>}
      {activeInput(row?.active)}
    </div>
  </CommandForm>;
}

export function MaterialForm({ scope, inventory, row, reload, initialMaterial }: { scope: Workspace; inventory: Contract['MaterialView'][]; initialMaterial?: string; row?: Profile<Material>; reload: () => void }) {
  const [materialId, setMaterialId] = useState(row?.data.material_id ?? initialMaterial ?? '');
  const selected = inventory.find(material => material.id === materialId);
  const resin = selected?.unit === 'ml';
  const profile = row?.data;
  if (!inventory.some(material => material.unit !== 'pcs')) return <Empty><ActionLink href={`/space/${scope.slug}/warehouse`}>Добавьте материал на склад</ActionLink></Empty>;
  return <CommandForm label="Сохранить профиль материала" disabled={!selected} onSuccess={reload} execute={data => {
    const body: Contract['MaterialWrite'] = {
      expected_version: row?.version ?? 0, active: checked(data, 'active'), profile: {
        material_id: materialId, family: resin ? 'resin' : text(data, 'family') as Material['family'], color: text(data, 'color'),
        density_g_cm3: number(data, 'density'), source: text(data, 'source'),
        ...(!resin && {
          diameter_mm: number(data, 'diameter'), nozzle_c: number(data, 'nozzle'), bed_c: number(data, 'bed'),
          max_flow_mm3_s: number(data, 'flow'), fan_percent: number(data, 'fan'),
        }),
        rated_service_c: optional(data, 'rated') ? number(data, 'rated') : null,
        verified_conditions: data.getAll('condition') as NonNullable<Material['verified_conditions']>,
      },
    };
    return write(scope.base + '/engineering/profiles/material/' + text(data, 'code'), scope.user, body, 'PUT');
  }}>
    {codeInput(row?.code)}
    <Select title="Материал со склада" value={materialId} required onChange={event => setMaterialId(event.target.value)} options={[
      ['', 'Выберите материал'], ...inventory.filter(item => item.unit !== 'pcs').map((item): [string, string] => [item.id, item.name]),
    ]} />
    {!resin && <Select title="Семейство" name="family" options={families.slice(0, -1)} defaultValue={profile?.family ?? 'PLA'} />}
    <Input title="Цвет для витрины" name="color" maxLength={48} defaultValue={profile?.color} required />
    <Input title="Плотность, г/см³" name="density" type="number" min=".001" max="10" step=".001" defaultValue={profile?.density_g_cm3} required />
    {!resin && <details className="platform-details" open={!row}><summary>Настройки материала</summary><div className="fields">
      <Input title="Диаметр нити, мм" name="diameter" type="number" min=".01" max="3.2" step=".01" defaultValue={profile?.diameter_mm} required />
      <Input title="Сопло, °C" name="nozzle" type="number" min="0" max="350" defaultValue={profile?.nozzle_c} required />
      <Input title="Стол, °C" name="bed" type="number" min="0" max="140" defaultValue={profile?.bed_c} required />
      <Input title="Поток, мм³/с" name="flow" type="number" min="1" max="60" step=".1" defaultValue={profile?.max_flow_mm3_s} required />
      <Input title="Обдув, %" name="fan" type="number" min="0" max="100" defaultValue={profile?.fan_percent} required />
    </div></details>}
    <Input title="Рабочая температура, °C" name="rated" type="number" min="0" max="250" defaultValue={profile?.rated_service_c ?? ''} />
    <details className="platform-details"><summary>Проверенные условия эксплуатации</summary>
      {conditions.map(([value, title]) => <label className="check" key={value}><input type="checkbox" name="condition" value={value}
        defaultChecked={profile?.verified_conditions?.includes(value as NonNullable<Material['verified_conditions']>[number])} />{title}</label>)}
    </details>
    <Input title="Источник настроек" name="source" minLength={8} maxLength={500} defaultValue={profile?.source} required />
    {activeInput(row?.active)}
  </CommandForm>;
}

const costInputs = [
  ['packaging_cents', 'Упаковка заказа, ₽'], ['packaging_piece_cents', 'Упаковка изделия, ₽'], ['other_order_cents', 'Прочие расходы заказа, ₽'],
  ['sla_wash_cents_per_plate', 'Мойка платформы, ₽'], ['sla_cure_cents_per_plate', 'Засветка платформы, ₽'], ['sla_film_cents_per_plate', 'Износ плёнки, ₽'],
  ['minimum_cents', 'Минимальная стоимость заказа, ₽'], ['rounding_cents', 'Шаг округления, ₽'],
] as const;
const numberInputs = [
  ['model_preparation_minutes', 'Подготовка модели, мин', 10000], ['setup_minutes_per_plate', 'Подготовка платформы, мин', 600],
  ['postprocess_minutes_per_piece', 'Постобработка изделия, мин', 600], ['sla_postprocess_minutes_per_plate', 'Постобработка SLA-платформы, мин', 600],
  ['lead_hours', 'Базовый срок, ч', 8760],
] as const;

export function TariffForm({ scope, row, reload }: { scope: Workspace; row?: Profile<Tariff>; reload: () => void }) {
  const profile = row?.data;
  const [discountRows, setDiscountRows] = useState(() => profile?.discount_tiers?.map((discount, id) => ({ discount, id })) ?? []);
  const [serviceRows, setServiceRows] = useState(() => Object.entries(profile?.services ?? {}).map(([code, service], id) => ({ code, service, id })));
  const [nextId, setNextId] = useState(20);

  return <CommandForm label="Сохранить тариф расчёта" onSuccess={reload} execute={data => {
    const services = serviceRows.map(({ id }) => [text(data, `service-code-${id}`), {
      name: text(data, `service-name-${id}`), cost_cents: cents(data.get(`service-cost-${id}`)),
      sale_cents: cents(data.get(`service-sale-${id}`)), labor_minutes: number(data, `service-labor-${id}`), per_piece: checked(data, `service-piece-${id}`),
    }] as const);
    if (new Set(services.map(([code]) => code)).size !== services.length) throw new Error('Коды дополнительных услуг должны быть уникальными.');
    const profile: Tariff = {
      electricity_kwh_cents: decimalRate(data, 'electricity'), labor_hour_cents: decimalRate(data, 'labor'),
      ...Object.fromEntries(costInputs.map(([key]) => [key, cents(data.get(key))])),
      ...Object.fromEntries(numberInputs.map(([key]) => [key, number(data, key)])),
      price_policy: text(data, 'policy') as Tariff['price_policy'], price_percent: text(data, 'percent'),
      defective_percent: text(data, 'defective'), fdm_waste_g_per_plate: text(data, 'waste'), sla_resin_loss_ml_per_plate: text(data, 'loss'),
      rush_percent: text(data, 'rush'), rush_lead_hours: optional(data, 'rushLead') ? number(data, 'rushLead') : null,
      discount_tiers: discountRows.map(({ id }) => ({ from_quantity: number(data, `discount-count-${id}`), percent: text(data, `discount-percent-${id}`) })),
      services: Object.fromEntries(services),
    };
    return write(scope.base + '/engineering/profiles/tariff/default', scope.user, {
      expected_version: row?.version ?? 0, active: checked(data, 'active'), profile,
    } satisfies Contract['TariffWrite'], 'PUT');
  }}>
    {rateInput('Электричество, ₽/кВт·ч', 'electricity', profile?.electricity_kwh_cents)}
    {rateInput('Рабочее время, ₽/ч', 'labor', profile?.labor_hour_cents)}
    <Select title="Метод расчёта цены" name="policy" defaultValue={profile?.price_policy ?? 'markup'} options={[[ 'markup', 'Наценка' ], [ 'margin', 'Маржа' ]]} />
    <Input title="Процент" name="percent" type="number" min="0" max="500" step=".01" defaultValue={profile?.price_percent} required />
    <Input title="Вероятность брака, %" name="defective" type="number" min="0" max="80" step=".01" defaultValue={profile?.defective_percent ?? 0} required />
    {costInputs.slice(-2).map(([key, title]) => <Input key={key} title={title} name={key} type="number" min={key === 'rounding_cents' ? '.01' : '0'} step=".01" defaultValue={Number(profile?.[key] ?? (key === 'rounding_cents' ? 1 : 0)) / 100} required />)}
    <details className="platform-details"><summary>Расходы и сроки</summary><div className="fields">
      {costInputs.slice(0, -2).map(([key, title]) => <Input key={key} title={title} name={key} type="number" min="0" step=".01" defaultValue={Number(profile?.[key] ?? 0) / 100} required />)}
      {numberInputs.map(([key, title, max]) => <Input key={key} title={title} name={key} type="number" min="0" max={max} defaultValue={profile?.[key] ?? (key === 'lead_hours' ? 24 : 0)} required />)}
      <Input title="Потери пластика на платформу, г" name="waste" type="number" min="0" step=".001" defaultValue={profile?.fdm_waste_g_per_plate ?? 0} required />
      <Input title="Потери смолы на платформу, мл" name="loss" type="number" min="0" step=".001" defaultValue={profile?.sla_resin_loss_ml_per_plate ?? 0} required />
      <Input title="Доплата за срочность, %" name="rush" type="number" min="0" max="500" step=".01" defaultValue={profile?.rush_percent ?? 0} required />
      <Input title="Срок срочного заказа, ч" name="rushLead" type="number" min="0" max="8760" defaultValue={profile?.rush_lead_hours ?? ''} />
    </div></details>
    <details className="platform-details"><summary>Скидки от количества</summary>
      {discountRows.map(({ discount, id }) => <fieldset key={id} className="fields">
        <Input title="Количество от" name={`discount-count-${id}`} type="number" min="2" max="100000" defaultValue={discount?.from_quantity} required />
        <Input title="Скидка, %" name={`discount-percent-${id}`} type="number" min="0" max="99.99" step=".01" defaultValue={discount?.percent} required />
        <button type="button" className="button" onClick={() => setDiscountRows(rows => rows.filter(item => item.id !== id))}>Убрать скидку</button>
      </fieldset>)}
      <button type="button" className="button" disabled={discountRows.length >= 20} onClick={() => { setDiscountRows(rows => [...rows, { discount: { from_quantity: 2, percent: '0' }, id: nextId }]); setNextId(id => id + 1); }}>Добавить скидку</button>
    </details>
    <details className="platform-details"><summary>Дополнительные услуги</summary>
      {serviceRows.map(({ code, service, id }) => <fieldset key={id} className="fields">
        <Input title="Код услуги" name={`service-code-${id}`} pattern={codePattern} defaultValue={code} required />
        <Input title="Название услуги" name={`service-name-${id}`} maxLength={160} defaultValue={service.name} required />
        <Input title="Себестоимость, ₽" name={`service-cost-${id}`} type="number" min="0" step=".01" defaultValue={service.cost_cents / 100} required />
        <Input title="Цена, ₽" name={`service-sale-${id}`} type="number" min="0" step=".01" defaultValue={service.sale_cents / 100} required />
        <Input title="Рабочее время, мин" name={`service-labor-${id}`} type="number" min="0" max="10000" defaultValue={service.labor_minutes ?? 0} required />
        <label className="check"><input type="checkbox" name={`service-piece-${id}`} defaultChecked={service.per_piece} />На каждое изделие</label>
        <button type="button" className="button" onClick={() => setServiceRows(rows => rows.filter(item => item.id !== id))}>Убрать услугу</button>
      </fieldset>)}
      <button type="button" className="button" disabled={serviceRows.length >= 20} onClick={() => { setServiceRows(rows => [...rows, { code: '', service: { name: '', cost_cents: 0, sale_cents: 0 }, id: nextId }]); setNextId(id => id + 1); }}>Добавить услугу</button>
    </details>
    {activeInput(row?.active)}
  </CommandForm>;
}
