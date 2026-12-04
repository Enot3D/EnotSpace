'use client';

import { useEffect, useState, type DragEvent, type FormEvent } from 'react';
import { dateTime, hours, label, read, rub, short, write } from '../lib/api';
import type { Workspace } from '../lib/workspace';
import { Production } from './operations';
import { InventoryAllocation, selectedUnits } from './inventory-allocation';
import { ActionLink, Empty, ErrorNotice, Heading, Input, Loading, Select, State, Submit, useLoad } from './ui';

const strategies: [string, string][] = [
  ['balanced', 'Сбалансированный режим'], ['time', 'Минимальное время'],
  ['cost', 'Минимальная себестоимость'], ['utilization', 'Максимальная загрузка'],
  ['due', 'Минимум просроченных заказов'],
];
const zooms: [string, string][] = [['12', 'Часы'], ['168', 'Дни'], ['672', 'Недели']];
const issues: Record<string, string> = {
  production_input_limit: 'Часть заказов вне лимита текущего расчёта',
  production_requires_approved_model: 'Нужна согласованная модель и технология',
  production_invalid_model: 'Проверьте параметры согласованной модели',
  production_manual_jobs_exist: 'Для заказа уже есть ручные задания',
  production_awaits_slicing: 'Ожидает слайсинга',
  production_stock_or_calendar_conflict: 'Проверьте остаток, смены и свободные окна',
  sla_geometry_only: 'Геометрия проверена. Внесите измерения из SLA-слайсера.',
  nesting_model_not_ready: 'Файл ещё не готов',
  nesting_no_compatible_printer: 'Совместимый принтер недоступен',
  nesting_matching_material_profile_required: 'Нужен профиль материала',
  nesting_incompatible_material_color: 'Профиль материала не соответствует цвету',
  nesting_approved_process_required: 'В смете нужны параметры печати',
  nesting_budget_exhausted: 'Достигнут лимит расчёта размещения',
};
type Order = { title: string; due_at?: string; status?: string };
type WorkLine = { item_id: string; order_id: string; quantity: number };
type Window = { start: string; end: string };
type Shift = Window & { worker: string };
type Maintenance = Window & { printer: string; reason: string };
type Settings = {
  revision: number; enabled: boolean; mode: 'manual' | 'assisted'; strategy: string;
  horizon_days: number; shifts: Shift[]; maintenance: Maintenance[]; priorities: Record<string, number>;
};
type Printer = { id: string; name: string; technology: string; state: string };
type Slot = { start: number; end: number; print_start: number; print_end: number; post_start: number };
type StockAllocation = { unit_id: string; quantity: string; name?: string };
type Plate = {
  id: string; batch_id: string; printer_id: string; technology: string; start_at: string;
  material_id: string; inventory_units?: StockAllocation[]; inventory_undistributed?: string; inventory_shortage?: string;
  end_at: string; actual_start?: string; actual_end?: string; revision: number; status: string;
  lines: WorkLine[]; material_milli: number; used_percent: number; cost_cents?: number;
  actual?: { outcome: string; material: string; reason: string };
  slot: Slot;
};
type Metrics = {
  completed_orders: number; late_orders: number; makespan_seconds: number; utilization_percent: number;
  cost_cents: number; plate_count: number; delay_seconds: number; finish_by_order: Record<string, number>;
  shortage_milli: Record<string, number>;
};
type Proposal = {
  id: string; expires: number; plates: (Pick<Plate, 'batch_id' | 'lines' | 'slot' | 'cost_cents' | 'printer_id' | 'used_percent' | 'material_milli' | 'technology' | 'inventory_units' | 'inventory_undistributed' | 'inventory_shortage'>)[];
  orders: Record<string, Order>; items: Record<string, string>; issues: Record<string, string>;
  metrics: Metrics; baseline: Metrics; search: { runtime_ms: number; budget_exhausted: boolean };
  replaces: Pick<Plate, 'id' | 'start_at' | 'end_at' | 'printer_id'>[];
  changes?: { action: string; created_at: string }[];
};
type Review = { id: string; options: { id: string; plates: number; verified: boolean }[] };
type Calendar = {
  enabled: boolean; settings?: Settings; printers: Printer[]; orders: Record<string, Order>;
  maintenance: Maintenance[]; plates: Plate[]; truncated: boolean; proposal?: Proposal;
  workers?: { id: string; uid: string; role: string }[]; sla_reviews?: Review[];
  materials: Record<string, { name: string; unit: string }>;
  legacy: { id: string; order_id: string; printer_id: string; status: string; scheduled_at?: string; started_at?: string }[];
};
type Send = <T>(path: string, body: object, method?: 'POST' | 'PUT') => Promise<T>;

const ms = (stamp: string) => new Date(stamp).getTime();
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const local = (value: string) => {
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const titleOf = (lines: WorkLine[], orders: Record<string, Order>) =>
  [...new Set(lines.map(line => orders[line.order_id]?.title ?? short(line.order_id)))].join(' · ');
const dateForm = (form: FormData, key: string) => new Date(String(form.get(key))).toISOString();
const quantity = (milli: number, technology: string) => `${milli / 1000} ${technology === 'sla' ? 'мл' : 'г'}`;

export function SmartProduction({ scope, calendar = false }: { scope: Workspace; calendar?: boolean }) {
  const [zoom, setZoom] = useState('168');
  const [startHour, setStartHour] = useState('0');
  const [start, setStart] = useState(() => local(new Date().toISOString()).slice(0, 10));
  const [printer, setPrinter] = useState('');
  const [state, setState] = useState('');
  const [selected, setSelected] = useState('');
  const [choice, setChoice] = useState('');
  const [replace, setReplace] = useState(false);
  const [manual, setManual] = useState<Proposal>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState('');
  const [background, setBackground] = useState<Calendar>();
  const startMs = ms(`${start}T${zoom === '12' ? startHour.padStart(2, '0') : '00'}:00:00`);
  const endMs = startMs + Number(zoom) * 3600000;
  const tickCount = zoom === '12' ? 6 : zoom === '168' ? 7 : 4;
  const endpoint = scope.base + '/smart-production';
  const query = endpoint + '/calendar?' + new URLSearchParams({
    start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(),
  });
  const result = useLoad(signal => read<Calendar>(query, scope.user, signal), [query, scope.user.uid]);
  const data = background ?? result.data;
  useEffect(() => {
    setBackground(undefined);
    if (!result.data?.enabled || result.data.settings?.mode === 'manual') return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void read<Calendar>(query, scope.user, controller.signal).then(setBackground, () => undefined);
      }
    }, 30_000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [query, scope.user, result.data?.enabled, result.data?.settings?.mode]);
  const proposal = manual ?? data?.proposal;
  const chosen = data?.plates.find(plate => plate.id === selected);
  const today = new Date();
  const day = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const nextDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
  const refresh = () => { setBackground(undefined); result.reload(); };
  const send: Send = (path, body, method) => write(endpoint + path, scope.user, body, method);

  async function action(fn: () => Promise<unknown>, message: string, reload = true) {
    setBusy(true); setError(undefined); setNotice('');
    try {
      await fn();
      if (message) setNotice(message);
      if (reload) refresh();
    } catch (failure) { setError(failure); }
    finally { setBusy(false); }
  }

  function move(plate: Plate, at: string) {
    void action(() => send(`/plates/${plate.id}/schedule`, { revision: plate.revision, start: at }, 'PUT'),
      'Партия перенесена.');
  }

  function drop(event: DragEvent<HTMLDivElement>, printerId: string) {
    event.preventDefault();
    const plate = data?.plates.find(row => row.id === event.dataTransfer.getData('text/plain'));
    if (!plate || plate.printer_id !== printerId || busy) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    move(plate, new Date(Math.round((startMs + (endMs - startMs) * fraction) / 300_000) * 300_000).toISOString());
  }

  const filtered = data?.plates.filter(row => (!printer || row.printer_id === printer) &&
    (!state || row.status === state) && row.status !== 'cancelled') ?? [];
  const overdue = Object.entries(data?.orders ?? {}).filter(([, order]) => order.due_at && ms(order.due_at) < Date.now()
    && order.status !== 'quality');
  const queue = filtered.filter(plate => ['queued', 'running'].includes(plate.status));
  const todayPlates = queue.filter(plate => ms(plate.start_at) < nextDay && ms(plate.end_at) > day);
  const forecastDelayed = queue.some(plate => plate.status === 'running' && plate.slot.end * 1000 < Date.now());
  const finish = Math.max(0, ...queue.map(plate => plate.slot.end * 1000));
  if (data && !data.enabled) return <>
    <ErrorNotice error={error} />
    {data.settings && !calendar && <ProductionSettings key={data.settings.revision}
      data={data} busy={busy} save={settings => action(() => send('/settings', settings, 'PUT'), 'Настройки сохранены.')} />}
    <Production scope={scope} view={calendar ? 'calendar' : 'production'} />
  </>;
  return <>
    <Heading title={calendar ? 'Календарь производства' : 'Производство'} />
    <div className="actions">
      <ActionLink href={`/space/${scope.slug}/${calendar ? 'production' : 'calendar'}`}>{calendar ? 'Очередь производства' : 'Календарь'}</ActionLink>
      <ActionLink href={`/space/${scope.slug}/queue`}>Ручные задания</ActionLink>
      {scope.finance && <ActionLink href={`/space/${scope.slug}/nesting`}>Smart Nesting</ActionLink>}
    </div>
    <ErrorNotice error={error ?? result.error} />
    {notice && <p role="status" className="notice">{notice}</p>}
    {result.error && <button className="button" onClick={refresh}>Повторить загрузку</button>}
    {result.loading && !data && <Loading />}
    {data && <>
      {!calendar && data.settings && <ProductionSettings key={data.settings.revision}
        data={data} busy={busy} save={settings => action(() => send('/settings', settings, 'PUT'), 'Настройки сохранены.')} />}
      {data.enabled && <>
        {!calendar && <>
          <div className="smart-kpis">
            <div className="card"><span>Задания сегодня</span><strong>{todayPlates.length}</strong></div>
            <div className="card"><span>В очереди</span><strong>{queue.filter(row => row.status === 'queued').length}</strong></div>
            <div className="card"><span>Просрочено</span><strong>{overdue.length}</strong></div>
            <div className="card"><span>Завершение по расписанию</span><strong>{forecastDelayed ? 'Требуется уточнение' : finish ? dateTime(new Date(finish).toISOString()) : '—'}</strong></div>
          </div>
          {overdue.length > 0 && <details className="card platform-details"><summary>Просроченные заказы</summary>
            {overdue.map(([id, order]) => <p key={id}><ActionLink href={`/space/${scope.slug}/orders/${id}`}>{order.title}</ActionLink> {dateTime(order.due_at)}</p>)}
          </details>}
        </>}
        {calendar && <div className="platform-form platform-grid">
          <Input title="Начало периода" type="date" value={start} onChange={event => event.target.value && setStart(event.target.value)} />
          <Select title="Масштаб" options={zooms} value={zoom} onChange={event => setZoom(event.target.value)} />
          {zoom === '12' && <Select title="Час начала" options={Array.from({ length: 24 }, (_, hour) =>
            [String(hour), String(hour).padStart(2, '0') + ':00'])} value={startHour}
            onChange={event => setStartHour(event.target.value)} />}
          <Select title="Принтер" options={[[ '', 'Все принтеры' ], ...data.printers.map(row => [row.id, row.name] as [string, string])]} value={printer} onChange={event => setPrinter(event.target.value)} />
          <Select title="Статус" options={['', 'queued', 'running', 'done', 'failed'].map(value => [value, value ? label(value) : 'Все статусы'])} value={state} onChange={event => setState(event.target.value)} />
        </div>}
        {calendar && <div className="card smart-timeline" tabIndex={0} aria-label="Диаграмма Ганта">
          <div className="smart-time-grid">
            <div className="smart-lane smart-ruler"><span>Принтер</span><div className="smart-ticks" style={{ gridTemplateColumns: `repeat(${tickCount}, minmax(0, 1fr))` }}>
              {Array.from({ length: tickCount }, (_, index) => {
                const step = zoom === '12' ? 2 : zoom === '168' ? 24 : 168;
                const d = new Date(startMs + index * step * 3600000);
                return <span key={index}>{zoom === '12' ? d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }) :
                  d.toLocaleDateString('ru', { day: 'numeric', month: 'short' })}</span>;
              })}
            </div></div>
            {data.printers.filter(row => !printer || row.id === printer).map(row => {
              const inView = filtered.filter(plate => plate.printer_id === row.id);
              const legacy = data.legacy.filter(job => job.printer_id === row.id);
              const unavailable = row.state !== 'available' || legacy.length > 0;
              return <div className="smart-lane" key={row.id}><div>
                <strong>{row.name}</strong><small>{row.technology.toUpperCase()} · {label(row.state)}</small>
              </div><div className={`smart-track${unavailable ? ' unavailable' : ''}`}
                style={{ backgroundSize: `${100 / tickCount}% 100%` }}
                onDragOver={event => { if (scope.finance) event.preventDefault(); }}
                onDrop={event => drop(event, row.id)}>
                {unavailable && <span className="smart-unavailable">{legacy.length ? 'Занят ручными заданиями' : label(row.state)}</span>}
                {data.maintenance.filter(block => block.printer === row.id).map((block, index) =>
                  <TimeBar key={index} label={block.reason} from={ms(block.start)} to={ms(block.end)} start={startMs} end={endMs} kind="maintenance" />)}
                {inView.map(plate => {
                  const from = ms(plate.actual_start ?? plate.start_at);
                  const to = plate.actual_end ? ms(plate.actual_end) : Math.max(plate.slot.end * 1000, from + 1000);
                  const late = plate.lines.some(line => {
                    const due = data.orders[line.order_id]?.due_at;
                    return due && to > ms(due);
                  });
                  return <TimeBar key={plate.id} label={titleOf(plate.lines, data.orders)}
                    from={from} to={to} start={startMs} end={endMs}
                    kind={late ? 'late' : plate.status} select={() => setSelected(plate.id)}
                    drag={scope.finance && plate.status === 'queued' ? event => event.dataTransfer.setData('text/plain', plate.id) : undefined} />;
                })}
              </div></div>;
            })}
          </div>
          <p className="smart-legend">Пустой участок — свободное время. Штриховка — обслуживание или недоступность. Красный — задержка или брак.</p>
        </div>}
        {chosen && <PlateDetails key={chosen.id + ':' + chosen.revision} data={data} scope={scope} plate={chosen}
          busy={busy} close={() => setSelected('')} move={move} send={send} action={action} />}
        {!calendar && <section className="card">
          <h2>Очередь печати</h2>
          {queue.length === 0 && <Empty>Подтверждённых партий пока нет.</Empty>}
          {queue.sort((a, b) => a.start_at.localeCompare(b.start_at)).map(plate =>
            <div className="platform-row smart-queue" key={plate.id}>
              <button type="button" className="button" onClick={() => setSelected(plate.id)}>{titleOf(plate.lines, data.orders)}</button>
              <span>{data.printers.find(row => row.id === plate.printer_id)?.name} · {dateTime(plate.start_at)}</span>
              <State value={plate.status} />
            </div>)}
        </section>}
        {!calendar && scope.finance && <section className="card">
          <h2>Рекомендуемое расписание</h2>
          <div className="platform-form">
            <Select title="Стратегия" options={strategies} value={choice || data.settings?.strategy || 'balanced'} onChange={event => setChoice(event.target.value)} />
            <label><input type="checkbox" checked={replace} onChange={event => setReplace(event.target.checked)} /> Заменить партии в очереди</label>
            <div className="actions">
              <button type="button" className="button" disabled={busy} onClick={() => void action(
                async () => { const result = await send<{ queued: number; pending?: number }>('/prepare?retry=true', {});
                  setNotice(`В очередь слайсинга добавлено: ${result.queued}. Ожидают расчёта: ${result.pending ?? 0}.`); },
                '', false)}>Подготовить партии</button>
              <button type="button" className="button primary" disabled={busy} onClick={() => void action(async () => {
                setManual(await send<Proposal>('/proposals', { strategy: choice || data.settings?.strategy || 'balanced', replace_queued: replace }));
              }, 'Расписание рассчитано.', false)}>Рассчитать расписание</button>
              {manual && <button type="button" className="button" onClick={() => setManual(undefined)}>Автоматическая рекомендация</button>}
            </div>
          </div>
          {proposal && <Plan proposal={proposal} data={data} busy={busy} confirm={() => action(async () => {
            await send(`/proposals/${proposal.id}/confirm`, {}); setManual(undefined);
          }, 'План подтверждён. Материал зарезервирован.')} />}
        </section>}
        {!calendar && scope.finance && (data.sla_reviews ?? []).some(review => review.options.length > 0) && <section className="card">
          <h2>Подтверждение SLA-слайсинга</h2>
          {(data.sla_reviews ?? []).filter(review => review.options.length > 0).map(review =>
            <SlaReview key={review.id} review={review} slug={scope.slug} busy={busy} save={(body) =>
              action(() => send(`/sla/${review.id}/verification`, body), 'Данные внешнего слайсера сохранены.')} />)}
        </section>}
      </>}
      {data.truncated && <p className="notice">Достигнут лимит отображения партий за период.</p>}
    </>}
  </>;
}

function TimeBar({ label: text, from, to, start, end, kind, select, drag }: {
  label: string; from: number; to: number; start: number; end: number; kind: string;
  select?: () => void; drag?: (event: DragEvent<HTMLButtonElement>) => void;
}) {
  if (from >= end || to <= start) return null;
  const left = Math.max(0, (from - start) / (end - start) * 100);
  const width = Math.min(100 - left, (Math.min(to, end) - Math.max(from, start)) / (end - start) * 100);
  const style = { left: left + '%', width: width + '%' };
  const title = `${text} · ${dateTime(new Date(from).toISOString())} — ${dateTime(new Date(to).toISOString())}`;
  if (!select) return <span className={`smart-bar ${kind}`} title={title} style={style}>{text}</span>;
  return <button type="button" className={`smart-bar ${kind}`} title={title} aria-label={title} style={style}
    onClick={select} draggable={Boolean(drag)} onDragStart={drag}>{text}</button>;
}

function PlateDetails({ data, scope, plate, busy, close, move, send, action }: {
  data: Calendar; scope: Workspace; plate: Plate; busy: boolean; close: () => void;
  move: (plate: Plate, start: string) => void; send: Send;
  action: (fn: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const path = `/plates/${plate.id}`;
  const measure = plate.technology === 'sla' ? 'мл' : 'г';
  const manual = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    move(plate, dateForm(new FormData(event.currentTarget), 'start'));
  };
  return <section className="card platform-form">
    <div className="actions"><h2>{titleOf(plate.lines, data.orders)}</h2><button className="button" onClick={close}>Закрыть</button></div>
    <State value={plate.status} />
    <p>{dateTime(plate.start_at)} — {dateTime(plate.end_at)} · {quantity(plate.material_milli, plate.technology)}
      {plate.cost_cents !== undefined && ` · ${rub(plate.cost_cents)}`}</p>
    <p>Печать {dateTime(iso(plate.slot.print_start))} — {dateTime(iso(plate.slot.print_end))}{plate.slot.end > plate.slot.post_start && ` · Постобработка с ${dateTime(iso(plate.slot.post_start))}`}</p>
    {plate.lines.map(line => <div key={line.item_id}>
      <ActionLink href={`/space/${scope.slug}/orders/${line.order_id}`}>{data.orders[line.order_id]?.title ?? short(line.order_id)} · {line.quantity} шт.</ActionLink>
    </div>)}
    {plate.actual && <p>Фактический расход: {plate.actual.material} {plate.technology === 'sla' ? 'мл' : 'г'}{plate.actual.reason && ` · ${plate.actual.reason}`}</p>}
    {!!plate.inventory_units?.length && <ul className="platform-list">{plate.inventory_units.map(entry => <li key={entry.unit_id}>
      <a href={`/space/${scope.slug}/warehouse/${entry.unit_id}`}>{entry.name || short(entry.unit_id)}</a> · {entry.quantity} {measure} в резерве
    </li>)}</ul>}
    {plate.status === 'queued' && <div className="actions">
      <button className="button primary" disabled={busy} onClick={() => void action(() => send(path + '/start', { revision: plate.revision }), 'Партия запущена в учёт.')}
        type="button">Отметить начало</button>
    </div>}
    {plate.status === 'queued' && scope.finance && <>
      <details className="platform-details"><summary>Заменить зарезервированный материал</summary>
        <form className="platform-form" onSubmit={event => {
          event.preventDefault();
          const units = selectedUnits(new FormData(event.currentTarget));
          void action(() => send(path + '/inventory', { revision: plate.revision, units }, 'PUT'), 'Замена подтверждена.');
        }}>
          <InventoryAllocation key={plate.revision} scope={scope} material={plate.material_id}
            planned={plate.inventory_units} unit={measure} required />
          <div><Submit busy={busy}>Подтвердить замену</Submit></div>
        </form>
      </details>
      <form className="platform-form" onSubmit={manual}>
        <Input title="Перенести на" name="start" type="datetime-local" required defaultValue={local(plate.start_at)} />
        <div><Submit busy={busy}>Перенести</Submit></div>
      </form>
      <form className="platform-form" onSubmit={event => {
        event.preventDefault();
        const reason = new FormData(event.currentTarget).get('reason');
        void action(() => send(path + '/cancel', { revision: plate.revision, reason }), 'Партия отменена. Резерв освобождён.');
      }}>
        <Input title="Причина отмены" name="reason" maxLength={160} required />
        <div><Submit busy={busy}>Отменить партию</Submit></div>
      </form>
    </>}
    {plate.status === 'running' && <form className="platform-form" onSubmit={event => {
      event.preventDefault();
      const f = new FormData(event.currentTarget);
      void action(() => send(path + '/actual', {
        revision: plate.revision, outcome: f.get('outcome'), material: f.get('material'),
        print_seconds: Math.round(Number(f.get('minutes')) * 60), labor_minutes: Number(f.get('labor')),
        reason: f.get('reason'), units: selectedUnits(f),
      }), 'Фактический расход и затраты записаны.');
    }}>
      <Select title="Результат партии" name="outcome" options={[[ 'done', 'Готова' ], [ 'failed', 'Брак всей партии' ]]} />
      <Input title={`Фактический расход, ${plate.technology === 'sla' ? 'мл' : 'г'}`} name="material" type="number" step=".001" min="0" required />
      <InventoryAllocation key={plate.revision} scope={scope} material={plate.material_id}
        planned={plate.inventory_units} unit={measure} />
      <Input title="Машинное время, мин" name="minutes" type="number" step=".1" min="0" required />
      <Input title="Работа сотрудника, мин" name="labor" type="number" min="0" defaultValue="0" required />
      <Input title="Причина брака или комментарий" name="reason" maxLength={500} />
      <div><Submit busy={busy}>Записать результат</Submit></div>
    </form>}
  </section>;
}

function Plan({ proposal, data, busy, confirm }: {
  proposal: Proposal; data: Calendar; busy: boolean; confirm: () => void;
}) {
  const values: [string, (m: Metrics) => string | number][] = [
    ['Заказы с полным планом', m => m.completed_orders], ['Партии', m => m.plate_count],
    ['Срок выполнения', m => hours(m.makespan_seconds)], ['Загрузка', m => `${m.utilization_percent}%`],
    ['Плановая себестоимость', m => rub(m.cost_cents)], ['Просроченные заказы', m => m.late_orders],
    ['Сумма задержек', m => hours(m.delay_seconds)],
  ];
  const changes: Record<string, string> = {
    'quote.accept': 'Согласована смета', 'order.transition': 'Изменился статус заказа',
    'orders.update': 'Изменены данные или срок заказа', 'printers.update': 'Изменилось состояние принтера',
    'stock.correction': 'Скорректирован складской остаток', 'stock.receipt': 'Получен материал',
    'production.plate.failed': 'Зарегистрирован брак', 'production.plate.done': 'Партия завершена',
    'production.settings.updated': 'Изменились смены, обслуживание или приоритеты',
  };
  return <div className="platform-form">
    <div className="smart-table"><table>
      <thead><tr><th>Показатель</th><th>Последовательно</th><th>Рекомендация</th></tr></thead>
      <tbody>{values.map(([name, value]) => <tr key={name}><th scope="row">{name}</th>
        <td>{value(proposal.baseline)}</td><td>{value(proposal.metrics)}</td></tr>)}</tbody>
    </table></div>
    <p>Подбор расписания: {proposal.search.runtime_ms} мс{proposal.search.budget_exhausted && '. Достигнут лимит поиска.'}</p>
    {proposal.replaces.length > 0 && <p className="notice">После подтверждения будут заменены партии в очереди: {proposal.replaces.length}.</p>}
    {!!proposal.changes?.length && <details><summary>Изменения в производстве</summary>
      <ul>{proposal.changes.map((event, index) => <li key={index}>{changes[event.action] ?? event.action} · {dateTime(event.created_at)}</li>)}</ul>
    </details>}
    {Object.entries(proposal.metrics.shortage_milli).map(([id, milli]) =>
      <p className="notice" key={id}>К закупке: {data.materials[id]?.name ?? short(id)} · {milli / 1000} {data.materials[id]?.unit === 'ml' ? 'мл' : 'г'}</p>)}
    {Object.keys(proposal.issues).length > 0 && <details><summary>Позиции, требующие внимания</summary>
      <ul>{Object.entries(proposal.issues).map(([item, issue]) =>
        <li key={item}>{proposal.orders[proposal.items[item]]?.title ?? 'Производство'} · {issues[issue] ?? issue}</li>)}</ul>
    </details>}
    <ul className="smart-recommendations">
      {proposal.plates.map((plate, index) => <li key={index}>
        <strong>{titleOf(plate.lines, proposal.orders)}</strong>
        <span>{data.printers.find(row => row.id === plate.printer_id)?.name} · {dateTime(iso(plate.slot.start))} — {dateTime(iso(plate.slot.end))}</span>
        <span>{quantity(plate.material_milli, plate.technology)} · {rub(plate.cost_cents)} · Площадь {plate.used_percent}%</span>
        {plate.inventory_units?.map(row => <span key={row.unit_id}>{row.name || short(row.unit_id)} · {quantity(Number(row.quantity) * 1000, plate.technology)}</span>)}
        {Number(plate.inventory_undistributed) > 0 && <span>Без паспорта · {quantity(Number(plate.inventory_undistributed) * 1000, plate.technology)}</span>}
        {Number(plate.inventory_shortage) > 0 && <span role="alert">Не хватает {quantity(Number(plate.inventory_shortage) * 1000, plate.technology)} к сроку печати</span>}
      </li>)}
    </ul>
    <div className="actions"><button type="button" className="button primary"
      disabled={busy || !proposal.plates.length || proposal.plates.some(row => Number(row.inventory_shortage) > 0) || proposal.expires * 1000 < Date.now()} onClick={confirm}>Подтвердить расписание</button></div>
  </div>;
}

function ProductionSettings({ data, busy, save }: {
  data: Calendar; busy: boolean; save: (settings: Settings) => void;
}) {
  const [config, setConfig] = useState(data.settings!);
  const update = (patch: Partial<Settings>) => setConfig(current => ({ ...current, ...patch }));
  const [order, setOrder] = useState('');
  function shift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    update({ shifts: [...config.shifts, { worker: String(f.get('worker')), start: dateForm(f, 'start'), end: dateForm(f, 'end') }] });
    event.currentTarget.reset();
  }
  function maintenance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    update({ maintenance: [...config.maintenance, { printer: String(f.get('printer')), reason: String(f.get('reason')),
      start: dateForm(f, 'start'), end: dateForm(f, 'end') }] });
    event.currentTarget.reset();
  }

  return <details className="card platform-details">
    <summary>Настройки Smart Production</summary>
    <div className="platform-form">
      <label><input type="checkbox" checked={config.enabled} onChange={event => update({ enabled: event.target.checked })} /> Включить Smart Production</label>
      <Select title="Режим" options={[[ 'assisted', 'Полуавтоматический' ], [ 'manual', 'По запросу' ]]}
        value={config.mode} onChange={event => update({ mode: event.target.value as Settings['mode'] })} />
      <Select title="Стратегия по умолчанию" options={strategies} value={config.strategy} onChange={event => update({ strategy: event.target.value })} />
      <Input title="Горизонт, дней" type="number" min="1" max="28" value={config.horizon_days}
        onChange={event => update({ horizon_days: Number(event.target.value) })} />
      <h3>Смены сотрудников</h3>
      {config.shifts.map((row, index) => <div className="platform-row" key={index}>
        <span>{data.workers?.find(worker => worker.id === row.worker)?.uid ?? short(row.worker)} · {dateTime(row.start)} — {dateTime(row.end)}</span>
        <button type="button" className="button" onClick={() => update({ shifts: config.shifts.filter((_, n) => n !== index) })}>Удалить</button>
      </div>)}
      <form className="platform-form smart-settings-form" onSubmit={shift}>
        <Select title="Сотрудник" name="worker" required options={[[ '', 'Выберите сотрудника' ], ...(data.workers ?? []).map(row => [row.id, `${row.uid} · ${label(row.role)}`] as [string, string])]} />
        <Input title="Начало смены" name="start" type="datetime-local" required />
        <Input title="Конец смены" name="end" type="datetime-local" required />
        <div><button className="button" type="submit">Добавить смену</button></div>
      </form>
      <h3>Обслуживание</h3>
      {config.maintenance.map((row, index) => <div className="platform-row" key={index}>
        <span>{data.printers.find(printer => printer.id === row.printer)?.name} · {row.reason} · {dateTime(row.start)} — {dateTime(row.end)}</span>
        <button type="button" className="button" onClick={() => update({ maintenance: config.maintenance.filter((_, n) => n !== index) })}>Удалить</button>
      </div>)}
      <form className="platform-form smart-settings-form" onSubmit={maintenance}>
        <Select title="Принтер для обслуживания" name="printer" required options={[[ '', 'Выберите принтер' ], ...data.printers.map(row => [row.id, row.name] as [string, string])]} />
        <Input title="Причина обслуживания" name="reason" maxLength={160} required />
        <Input title="Начало обслуживания" name="start" type="datetime-local" required />
        <Input title="Конец обслуживания" name="end" type="datetime-local" required />
        <div><button className="button" type="submit">Добавить обслуживание</button></div>
      </form>
      <h3>Приоритет заказа</h3>
      <div className="smart-settings-form">
        <Select title="Заказ" options={[[ '', 'Выберите заказ' ], ...Object.entries(data.orders).map(([id, row]) => [id, row.title] as [string, string])]}
          value={order} onChange={event => setOrder(event.target.value)} />
        <Select title="Приоритет" options={[[ '0', 'Обычный' ], [ '1', 'Повышенный' ], [ '2', 'Высокий' ], [ '3', 'Срочный' ]]}
          disabled={!order} value={String(config.priorities[order] ?? 0)}
          onChange={event => update({ priorities: { ...config.priorities, [order]: Number(event.target.value) } })} />
      </div>
      <div><button className="button primary" disabled={busy || config.horizon_days < 1 || config.horizon_days > 28}
        type="button" onClick={() => save(config)}>Сохранить настройки</button></div>
    </div>
  </details>;
}

function SlaReview({ review, slug, busy, save }: {
  review: Review; slug: string; busy: boolean; save: (body: object) => void;
}) {
  const [optionId, choose] = useState(review.options[0]?.id ?? '');
  const option = review.options.find(option => option.id === optionId);
  if (!option) return null;
  return <details className="platform-details">
    <summary>Партия {short(review.id)}</summary>
    <form className="platform-form" onSubmit={event => {
      event.preventDefault();
      const f = new FormData(event.currentTarget);
      save({ option: optionId, reference: f.get('reference'), plates: Array.from({ length: option.plates }, (_, i) =>
        ({ print_seconds: Number(f.get(`time${i}`)), resin_ml: f.get(`resin${i}`) })) });
    }}>
      <ActionLink href={`/space/${slug}/nesting/${review.id}`}>Посмотреть размещение</ActionLink>
      <Select title="Вариант размещения" options={review.options.map(value => [value.id, value.id + (value.verified ? ' · подтверждено' : '')])}
        value={optionId} onChange={event => choose(event.target.value)} />
      <Input title="Слайсер, версия и ссылка или имя отчёта" name="reference" minLength={5} maxLength={500} required />
      <div key={optionId} className="platform-form">
        {Array.from({ length: option.plates }, (_, i) => <div className="smart-settings-form" key={i}>
          <Input title={`Платформа ${i + 1} · время, с`} name={`time${i}`} type="number" min="1" max="604800" required />
          <Input title={`Платформа ${i + 1} · смола, мл`} name={`resin${i}`} type="number" min=".001" step=".001" required />
        </div>)}
      </div>
      <div><Submit busy={busy}>Подтвердить расчёт</Submit></div>
    </form>
  </details>;
}
