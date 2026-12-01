'use client';

import { useState } from 'react';
import { cents, dateTime, label, read, rub, short, write, type Contract } from '../lib/api';
import { orderSteps, jobSteps, type Workspace } from '../lib/workspace';
import { CommandForm, iso, localDateTime, optional, text } from './forms';
import { Pager, pageSize } from './resources';
import { ActionLink, Empty, ErrorNotice, Facts, Field, Heading, Icon, Input, Loading, Select, State, useLoad } from './ui';

const openOrders = ['confirmed', 'planned', 'production', 'quality'];
const orderStatuses = [...openOrders, 'ready', 'completed', 'cancelled'];
const jobsStatuses = ['queued', 'running', 'quality', 'done', 'failed', 'cancelled'];

export function Dashboard({ scope }: { scope: Workspace }) {
  const data = useLoad(signal => read<Contract['DashboardView']>(scope.base + '/dashboard', scope.user, signal), [scope.base, scope.user.uid]);
  const sum = (values: Record<string, number>) => Object.values(values).reduce((total, value) => total + value, 0);
  return <>
    <Heading title="Дашборд">Заявки, загрузка производства и показатели студии.</Heading>
    <div className="actions"><ActionLink href={`/order/${scope.slug}`} icon="store">Витрина студии</ActionLink><button className="button" type="button" onClick={data.reload}>Обновить</button></div>
    <ErrorNotice error={data.error} />
    {data.loading ? <Loading /> : data.data && <>
      <div className="cards three">
        {scope.manage && <Metric icon="inbox" title="Новые заявки" value={data.data.requests.received ?? 0} />}
        <Metric icon="orders" title="Всего заказов" value={sum(data.data.orders)} />
        <Metric icon="printer" title="Задания в работе" value={data.data.jobs.running ?? 0} />
        {scope.finance && <>
          <Metric icon="finance" title="Оплачено за вычетом возвратов" value={rub(data.data.payments_net_cents)} />
          <Metric icon="analytics" title="Фактическая прибыль по заказам" value={rub(data.data.actual_order_profit_cents)} />
          <Metric icon="receipt" title="Общие расходы студии" value={rub(data.data.studio_expenses_cents)} />
        </>}
      </div>
      <div className="cards two">
        <section className="card"><h2>Состояние заказов</h2><Facts values={orderStatuses.map(value => [label(value), data.data!.orders[value] ?? 0])} /></section>
        <section className="card"><h2>Принтеры</h2><Facts values={['available', 'maintenance', 'retired'].map(value => [label(value), data.data!.equipment[value] ?? 0])} /></section>
      </div>
    </>}
  </>;
}

function Metric({ icon, title, value }: { icon: string; title: string; value: number | string }) {
  return <article className="card"><span className="icon-tile"><Icon name={icon} /></span><h2>{title}</h2><strong className="number">{value}</strong></article>;
}

export function Orders({ scope }: { scope: Workspace }) {
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const result = useLoad(signal => read<Contract['OrderView'][]>(
    scope.base + '/orders?' + new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize), q: query, ...(filter && { status: filter }) }), scope.user, signal),
    [scope.base, scope.user.uid, filter, page, query]);
  const orders = result.data;
  return <>
    <Heading title="Заказы" />
    <div className="platform-toolbar"><Input title="Поиск по названию или номеру" type="search" value={query} maxLength={160} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      <Select title="Статус заказа" options={[[ '', 'Все статусы' ], ...orderStatuses.map((status): [string, string] => [status, label(status)])]} value={filter}
        onChange={event => { setFilter(event.target.value); setPage(0); }} /></div>
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : orders && <>
      {!orders.length && <Empty>Заказов по выбранным условиям пока нет.</Empty>}
      <div className="platform-card-list">{orders.map(row => <article className="card" key={row.id}>
        <div className="section-head"><h2>{row.title}</h2><State value={row.status} /></div>
        <p>№ {short(row.id)} · До {dateTime(row.due_at)}</p>{row.total_cents != null && <p>{rub(row.total_cents)}</p>}
        <ActionLink href={`/space/${scope.slug}/orders/${row.id}`}>Открыть заказ</ActionLink>
      </article>)}</div>
      <Pager page={page} count={result.data!.length} change={setPage} />
    </>}
  </>;
}

export function OrderDetail({ scope, id }: { scope: Workspace; id: string }) {
  const path = scope.base + `/orders/${id}`;
  const result = useLoad(signal => Promise.all([
    read<Contract['OrderView']>(path, scope.user, signal),
    scope.finance ? read<Contract['PaymentView'][]>(path + '/payments?limit=100', scope.user, signal) : Promise.resolve([]),
  ]), [path, scope.user.uid, scope.finance]);

  return <>
    <Heading title={result.data?.[0].title ?? `Заказ № ${short(id)}`} />
    <div className="actions"><ActionLink href={`/space/${scope.slug}/orders`} icon="back">К заказам</ActionLink>
      {result.data?.[0].request_id && scope.manage && <ActionLink href={`/space/${scope.slug}/inbox/${result.data[0].request_id}`}>Исходная заявка</ActionLink>}
      <button className="button" type="button" onClick={result.reload}>Обновить</button></div>
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && (() => {
      const [row, payments] = result.data;
      const steps: [string, string][] = [...(orderSteps[row.status] ?? []), ...(orderSteps[row.status] && scope.finance ? [['cancelled', 'Отменить'] as [string, string]] : [])];
      return <>
        <div className="cards two">
          <article className="card">
            <div className="section-head"><h2>Заказ № {short(id)}</h2><State value={row.status} /></div>
            <Facts values={[
              ['Создан', dateTime(row.created_at)], ['Готовность до', dateTime(row.due_at)],
              ...(row.total_cents != null ? [['Цена', rub(row.total_cents)] as [string, string]] : []),
            ]} />
            {row.notes && <p>{row.notes}</p>}
            {row.items?.map(item => <div className="platform-row" key={item.id}><span>{item.name}</span><strong>{item.quantity} шт.</strong></div>)}
            {scope.manage && steps.length > 0 && <CommandForm label="Изменить статус заказа" onSuccess={result.reload} execute={data =>
              write(path + '/transitions', scope.user, { status: text(data, 'status'), reason: text(data, 'reason'), revision: row.revision })}>
              <Select title="Следующее действие" name="status" options={steps} />
              <Input title="Причина отмены или комментарий" name="reason" maxLength={250} />
            </CommandForm>}
            {scope.manage && !['completed', 'cancelled'].includes(row.status) && <details className="platform-details"><summary>Редактировать заказ</summary>
              <CommandForm label="Сохранить заказ" onSuccess={result.reload} execute={data => write(path, scope.user, {
                title: text(data, 'title'), notes: text(data, 'notes'), due_at: iso(data, 'due'), revision: row.revision,
              } satisfies Contract['OrderEdit'], 'PUT')}>
                <Input title="Название заказа" name="title" defaultValue={row.title} maxLength={160} required />
                <Input title="Готовность до" name="due" type="datetime-local" defaultValue={row.due_at ? localDateTime(row.due_at) : ''} />
                <Field title="Заметки"><textarea name="notes" defaultValue={row.notes ?? ''} maxLength={4000} /></Field>
              </CommandForm>
            </details>}
          </article>
          {scope.finance && <article className="card">
            <h2>План и факт</h2><Facts values={[
              ['Оплачено', rub(row.paid_cents)], ['Плановая себестоимость', rub(row.planned_cost_cents)],
              ['Фактическая себестоимость', rub(row.actual_cost_cents)], ['Плановая прибыль', rub(row.planned_profit_cents)],
              ['Фактическая прибыль', rub(row.actual_profit_cents)],
            ]} />
            <h2>Оплаты и возвраты</h2>
            {payments.map(item => <div key={item.id} className="platform-row"><span>{item.reference}</span><span>{item.kind === 'refund' ? 'Возврат' : 'Оплата'} · {rub(item.amount_cents)}</span></div>)}
            <CommandForm label="Сохранить платёж" onSuccess={result.reload} execute={data =>
              write(path + '/payments', scope.user, {
                amount_cents: cents(data.get('amount')), kind: text(data, 'kind') as Contract['PaymentInput']['kind'], reference: text(data, 'reference'),
              } satisfies Contract['PaymentInput'])}>
              <Select title="Тип платежа" name="kind" options={[[ 'payment', 'Оплата' ], [ 'refund', 'Возврат' ]]} />
              <Input title="Сумма, ₽" name="amount" type="number" min=".01" step=".01" required />
              <Input title="Номер операции или способ оплаты" name="reference" maxLength={120} required />
            </CommandForm>
          </article>}
        </div>
        <Production scope={scope} order={row} onChange={result.reload} />
      </>;
    })()}
  </>;
}

function dateRange(day: string, length: number) {
  const start = new Date(day + 'T00:00:00Z');
  const end = new Date(start.getTime() + length * 86400_000);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function Production({ scope, view = 'production', order, onChange }: { scope: Workspace; view?: string; order?: Contract['OrderView']; onChange?: () => void }) {
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState(view === 'queue' ? 'queued' : '');
  const [query, setQuery] = useState('');
  const [day, setDay] = useState(new Date().toISOString().slice(0, 10));
  const calendar = view === 'calendar';
  const result = useLoad(signal => {
    const params = new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize),
      q: query, ...(filter && { status: filter }), ...(order && { order_id: order.id }), ...(calendar && dateRange(day, 14)) });
    return Promise.all([
      read<Contract['JobView'][]>(scope.base + '/jobs?' + params, scope.user, signal),
      read<Contract['PrinterView'][]>(scope.base + '/printers?limit=100', scope.user, signal),
      order ? Promise.resolve([order]) : read<Contract['OrderView'][]>(scope.base + '/orders?limit=100', scope.user, signal),
      read<Contract['MaterialView'][]>(scope.base + '/materials?limit=100', scope.user, signal),
    ]);
  }, [scope.base, scope.user.uid, order?.id, page, day, calendar, query, filter]);

  const fetchAgain = () => { result.reload(); onChange?.(); };
  const title = calendar ? 'Календарь' : view === 'queue' ? 'Очередь печати' : order ? 'Задания заказа' : 'Производство';
  return <>
    {order ? <h2>{title}</h2> : <Heading title={title} />}
    <div className="platform-toolbar">
      {calendar ? <Input title="Начало двухнедельного периода" type="date" value={day} onChange={event => { if (event.target.value) { setDay(event.target.value); setPage(0); } }} /> :
        <Input title="Поиск по заказу или принтеру" type="search" value={query} maxLength={160} onChange={event => { setQuery(event.target.value); setPage(0); }} />}
      <Select title="Статус задания" value={filter} onChange={event => { setFilter(event.target.value); setPage(0); }}
        options={[[ '', 'Все статусы' ], ...jobsStatuses.map((value): [string, string] => [value, label(value)])]} />
    </div>
    {view === 'production' && !order && scope.finance && <div><ActionLink href={`/space/${scope.slug}/nesting`} icon="layers">Совместная печать</ActionLink></div>}
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && (() => {
      const [jobs, printers, orders, inventory] = result.data;
      const availableOrders = orders.filter(item => openOrders.includes(item.status));
      const availablePrinters = printers.filter(item => item.state === 'available');
      const findPrinter = (job: Contract['JobView']) => printers.find(printer => printer.id === job.printer_id);
      const findOrder = (job: Contract['JobView']) => orders.find(item => item.id === job.order_id);
      const visible = [...jobs];
      if (calendar) visible.sort((left, right) => (left.scheduled_at ?? '').localeCompare(right.scheduled_at ?? ''));
      return <>
        {scope.manage && !calendar && !!availableOrders.length && !!availablePrinters.length && <details className="card platform-details"><summary>Добавить задание</summary>
          <CommandForm label="Поставить в очередь" onSuccess={fetchAgain} execute={data => write(scope.base + '/jobs', scope.user, {
            order_id: order?.id ?? text(data, 'order'), printer_id: text(data, 'printer'), scheduled_at: iso(data, 'scheduled'),
          } satisfies Contract['JobCreate'])}>
            {!order && <Select title="Заказ" name="order" options={availableOrders.map(item => [item.id, item.title])} />}
            <Select title="Принтер" name="printer" options={availablePrinters.map(item => [item.id, item.name])} />
            <Input title="Дата и время работы" name="scheduled" type="datetime-local" />
          </CommandForm>
        </details>}
        {!visible.length && <Empty>Нет заданий по выбранным условиям.</Empty>}
        <div className="platform-card-list">
          {visible.map(job => <article className="card" key={job.id}>
            <div className="section-head"><h2>{findPrinter(job)?.name ?? `Принтер № ${short(job.printer_id)}`}</h2><State value={job.status} /></div>
            <p>{findOrder(job)?.title ?? `Заказ № ${short(job.order_id)}`}</p>
            <p>Запланировано {dateTime(job.scheduled_at)}</p>
            {!order && <ActionLink href={`/space/${scope.slug}/orders/${job.order_id}`}>Открыть заказ</ActionLink>}
            {!calendar && jobSteps[job.status] && <JobActions key={job.revision} scope={scope} job={job} materials={inventory} reload={fetchAgain} />}
          </article>)}
        </div>
        <Pager page={page} count={jobs.length} change={setPage} />
      </>;
    })()}
  </>;
}

function JobActions({ scope, job, materials, reload }: { scope: Workspace; job: Contract['JobView']; materials: Contract['MaterialView'][]; reload: () => void }) {
  const path = scope.base + `/jobs/${job.id}`;
  const [open, setOpen] = useState(false);
  return <>
    <details className="platform-details"><summary>Действия с заданием</summary>
      <CommandForm label="Изменить статус задания" onSuccess={reload} execute={data =>
        write(path + '/transitions', scope.user, { status: text(data, 'status'), reason: text(data, 'reason'), revision: job.revision })}>
        <Select title="Действие с заданием" name="status" options={jobSteps[job.status]} />
        <Input title="Причина для сбоя или отмены" name="reason" maxLength={250} />
      </CommandForm>
    </details>
    {!!materials.length && <details className="platform-details" onToggle={event => setOpen(event.currentTarget.open)}><summary>Расход и резерв материала</summary>
      {open && <Reservations scope={scope} path={path} materials={materials} />}
      <CommandForm label="Учесть материал" onSuccess={reload} execute={data =>
        write(path + '/materials', scope.user, { material_id: text(data, 'material'), quantity: text(data, 'quantity'), kind: text(data, 'kind') })}>
        <Select title="Материал" name="material" options={materials.map(material => [material.id, `${material.name} (${material.unit})`])} />
        <Select title="Операция с материалом" name="kind" options={[[ 'reserve', 'Зарезервировать' ], [ 'consume', 'Списать расход' ], [ 'release', 'Освободить резерв' ]]} />
        <Input title="Количество материала" name="quantity" min=".001" step=".001" type="number" required />
      </CommandForm>
    </details>}
  </>;
}

function Reservations({ scope, path, materials }: { scope: Workspace; path: string; materials: Contract['MaterialView'][] }) {
  const rows = useLoad(signal => read<Contract['ReservationView'][]>(path + '/materials', scope.user, signal), [path, scope.user.uid]);
  return <><ErrorNotice error={rows.error} />{rows.loading ? <Loading /> : rows.data?.map(row =>
    <p key={row.id}>{materials.find(item => item.id === row.material_id)?.name ?? short(row.material_id)} · Осталось в резерве {row.remaining} · Использовано {row.consumed}</p>
  )}</>;
}

export function Finance({ scope, analytics }: { scope: Workspace; analytics: boolean }) {
  const [period, setPeriod] = useState('30');
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const day = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - (Number(period) - 1) * 86400_000).toISOString().slice(0, 10);
  const date = new URLSearchParams({ start: start + 'T00:00:00Z', end: dateRange(day, 1).end });
  const result = useLoad(signal => Promise.all([
    read<Contract['DashboardView']>(scope.base + '/dashboard?' + date, scope.user, signal),
    read<Contract['DailyFinance'][]>(scope.base + '/finance/timeline?' + date, scope.user, signal),
    analytics ? Promise.resolve([]) : read<Contract['ExpenseView'][]>(scope.base + '/expenses?' + new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize), q: query }), scope.user, signal),
    analytics ? Promise.resolve([]) : read<Contract['OrderView'][]>(scope.base + '/orders?limit=100', scope.user, signal),
  ]), [scope.base, scope.user.uid, period, analytics, page, query]);
  return <>
    <Heading title={analytics ? 'Аналитика' : 'Финансы'} />
    <Select title="Период" value={period} onChange={event => setPeriod(event.target.value)} options={[[ '7', 'Последние 7 дней' ], [ '30', 'Последние 30 дней' ], [ '90', 'Последние 90 дней' ]]} />
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && (() => {
      const [summary, days, expenses, orders] = result.data;
      return <>
        <div className="cards three">
          <Metric icon="finance" title="Поступления за вычетом возвратов" value={rub(summary.payments_net_cents)} />
          <Metric icon="receipt" title="Себестоимость заказов" value={rub(summary.order_costs_cents)} />
          <Metric icon="analytics" title="Фактическая прибыль заказов" value={rub(summary.actual_order_profit_cents)} />
        </div>
        <section className="card"><h2>Движение по дням, UTC</h2>
          {!days.length ? <Empty>За выбранный период движений нет.</Empty> : <div className="fields">{days.filter(row => row.payments_net_cents || row.order_costs_cents || row.studio_expenses_cents).map(row =>
            <div className="platform-row" key={row.day}><strong>{new Date(row.day + 'T00:00:00Z').toLocaleDateString('ru-RU', { timeZone: 'UTC' })}</strong>
              <span>Поступления {rub(row.payments_net_cents)} · Заказы {rub(row.order_costs_cents)} · Прочие расходы {rub(row.studio_expenses_cents)}</span></div>
          )}</div>}
        </section>
        {!analytics && <section className="card"><h2>Расходы</h2>
          <Input title="Поиск расходов" type="search" maxLength={160} value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
          <CommandForm label="Добавить расход" onSuccess={result.reload} execute={data =>
            write(scope.base + '/expenses', scope.user, {
              order_id: optional(data, 'order'), amount_cents: cents(data.get('amount')), kind: text(data, 'kind') as Contract['ExpenseInput']['kind'], description: text(data, 'description'),
            } satisfies Contract['ExpenseInput'])}>
            <Select title="Заказ для расхода" name="order" options={[[ '', 'Общий расход студии' ], ...orders.map((item): [string, string] => [item.id, item.title])]} />
            <Select title="Вид расхода" name="kind" options={[[ 'labor', 'Работа' ], [ 'machine', 'Эксплуатация' ], [ 'overhead', 'Накладные' ], [ 'other', 'Прочие' ]]} />
            <Input title="Сумма расхода, ₽" name="amount" type="number" min=".01" step=".01" required />
            <Input title="Описание расхода" name="description" maxLength={250} required />
          </CommandForm>
          {expenses.map(row => <div className="platform-row" key={row.id}><strong>{row.description}</strong><span>{dateTime(row.created_at)} · {rub(row.amount_cents)}</span></div>)}
          <Pager page={page} count={expenses.length} change={setPage} />
        </section>}
      </>;
    })()}
  </>;
}
