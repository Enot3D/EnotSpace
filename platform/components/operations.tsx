'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { download, cents, dateTime, label, read, rub, short, write, type Contract } from '../lib/api';
import { orderSteps, jobSteps, type Workspace } from '../lib/workspace';
import { CommandForm, iso, localDateTime, optional, text } from './forms';
import { Pager, pageSize } from './resources';
import { ActionLink, Empty, ErrorNotice, Facts, Field, Heading, Icon, Input, Loading, Select, State, useLoad } from './ui';

const openOrders = ['confirmed', 'planned', 'production', 'quality'];
const orderStatuses = [...openOrders, 'ready', 'completed', 'cancelled'];
const jobsStatuses = ['queued', 'running', 'quality', 'done', 'failed', 'cancelled'];
const inventoryUnits: Record<string, string> = { g: 'г', ml: 'мл', pcs: 'шт.' };

export function Dashboard({ scope }: { scope: Workspace }) {
  const data = useLoad(signal => read<Contract['DashboardView']>(scope.base + '/dashboard', scope.user, signal), [scope.base, scope.user.uid]);
  const base = `/space/${scope.slug}`;
  const dashboard = data.data;
  const active = dashboard ? [...openOrders, 'ready'].reduce((total, status) => total + (dashboard.orders[status] ?? 0), 0) : 0;
  const availablePrinters = dashboard?.equipment.available ?? 0;
  return <>
    <Heading title="Главная" />
    {scope.finance && <section className="card studio-shortcuts">
      <h2>Быстрые действия</h2>
      <div className="actions">
        <ActionLink href={base + '/orders/new'} icon="plus" primary>Создать заказ</ActionLink>
        <ActionLink href={base + '/calculator'} icon="calculator">Рассчитать стоимость</ActionLink>
        <ActionLink href={base + '/warehouse/new'} icon="warehouse">Добавить материал</ActionLink>
        <ActionLink href={base + '/nesting'} icon="layers">Сформировать партию</ActionLink>
      </div>
    </section>}
    <ErrorNotice error={data.error} />
    {data.loading ? <Loading /> : dashboard && <>
      <div className="dashboard-metrics">
        {scope.finance && <>
          <Metric icon="finance" title="Выручка за вычетом возвратов" value={rub(dashboard.payments_net_cents)} />
          <Metric icon="analytics" title="Фактическая прибыль студии" value={rub((dashboard.actual_order_profit_cents ?? 0) - (dashboard.studio_expenses_cents ?? 0))} />
        </>}
        <Metric icon="orders" title="Активные заказы" value={active} />
        <article className="card">
          <span className="icon-tile"><Icon name="printer" /></span>
          <h2>Загрузка принтеров</h2>
          <strong className="number">{dashboard.busy_printers} / {availablePrinters}</strong>
          {availablePrinters > 0 && <meter aria-label="Доступные принтеры в работе" min={0} max={availablePrinters} value={dashboard.busy_printers} />}
        </article>
      </div>
      <div className="cards two">
        <section className="card">
          <div className="section-head"><h2>Ближайшие сроки</h2><ActionLink href={base + '/orders'}>Все заказы</ActionLink></div>
          {dashboard.deadlines.length ? dashboard.deadlines.map(row => <div className="dashboard-row" key={row.id}>
            <div><strong>{row.title}</strong><p>{dateTime(row.due_at)}</p></div>
            <ActionLink href={base + '/orders/' + row.id}>Открыть</ActionLink>
          </div>) : <Empty>Нет активных заказов со сроком.</Empty>}
        </section>
        <section className="card">
          <div className="section-head"><h2>Остатки материалов</h2><ActionLink href={base + '/warehouse'}>На склад</ActionLink></div>
          {dashboard.stock.length ? <dl className="facts">{dashboard.stock.map(row => <div className="platform-row" key={row.id}>
            <dt>{row.name}</dt><dd>{Number(row.available).toLocaleString('ru-RU')} {inventoryUnits[row.unit] ?? row.unit}</dd>
          </div>)}</dl> : <Empty>Материалы ещё не добавлены.</Empty>}
        </section>
      </div>
    </>}
  </>;
}

function Metric({ icon, title, value }: { icon: string; title: string; value: number | string }) {
  return <article className="card"><span className="icon-tile"><Icon name={icon} /></span><h2>{title}</h2><strong className="number">{value}</strong></article>;
}

export function Orders({ scope, creating }: { scope: Workspace; creating?: boolean }) {
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const result = useLoad(signal => read<Contract['OrderView'][]>(
    scope.base + '/orders?' + new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize), q: query, ...(filter && { status: filter }) }), scope.user, signal),
    [scope.base, scope.user.uid, filter, page, query]);
  const orders = result.data;
  return <>
    <div className="section-head"><Heading title="Заказы" />
      {scope.finance && <ActionLink href={`/space/${scope.slug}/orders${creating ? '' : '/new'}`} primary={!creating} icon={creating ? 'back' : 'plus'}>{creating ? 'Закрыть форму' : 'Создать заказ'}</ActionLink>}
    </div>
    {creating && scope.finance && <NewOrder scope={scope} />}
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

function NewOrder({ scope }: { scope: Workspace }) {
  const router = useRouter();
  const clients = useLoad(signal => read<Contract['ClientView'][]>(scope.base + '/clients?limit=100', scope.user, signal), [scope.base, scope.user.uid]);
  return <section className="card">
    <h2>Новый заказ</h2>
    <ErrorNotice error={clients.error} />
    <CommandForm label="Сохранить новый заказ" execute={async data => {
      const row = await write<Contract['OrderView']>(scope.base + '/orders', scope.user, {
        title: text(data, 'title'), client_id: optional(data, 'client'),
        quantity: Number(data.get('quantity')), unit_price_cents: cents(data.get('price')),
        planned_cost_cents: cents(data.get('cost')), due_at: iso(data, 'due'), notes: text(data, 'notes'),
      } satisfies Contract['StaffOrderInput']);
      router.push(`/space/${scope.slug}/orders/${row.id}`);
    }}>
      <Input title="Название заказа" name="title" maxLength={160} required />
      <Select title="Клиент" name="client" options={[[ '', 'Без привязки' ], ...(clients.data ?? []).map((client): [string, string] => [client.id, client.name])]} />
      <Input title="Количество" name="quantity" type="number" min="1" max="100000" defaultValue="1" required />
      <Input title="Цена за штуку, ₽" name="price" type="number" min="0" max="10000000000" step=".01" required />
      <Input title="Плановая себестоимость всего заказа, ₽" name="cost" type="number" min="0" max="10000000000" step=".01" />
      <Input title="Готовность до" name="due" type="datetime-local" />
      <Field title="Заметки"><textarea name="notes" maxLength={4000} /></Field>
    </CommandForm>
  </section>;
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
      const steps: [string, string][] = [...(orderSteps[row.status] ?? []).filter(([status]) => scope.manage || ['quality', 'ready', 'completed'].includes(status)), ...(orderSteps[row.status] && scope.finance ? [['cancelled', 'Отменить'] as [string, string]] : [])];
      return <>
        <div className="cards two">
          <article className="card">
            <div className="section-head"><h2>Заказ № {short(id)}</h2><State value={row.status} /></div>
            <Facts values={[
              ['Создан', dateTime(row.created_at)], ['Готовность до', dateTime(row.due_at)],
              ...(row.total_cents != null ? [['Цена', rub(row.total_cents)] as [string, string]] : []),
            ]} />
            {row.notes && <p>{row.notes}</p>}
            {row.items?.map(item => <div className="platform-row" key={item.id}>
              <div><span>{item.name}</span>
                {typeof item.technical?.notes === 'string' && item.technical.notes.trim() && <p className="platform-long">{item.technical.notes}</p>}
              </div>
              <strong>{item.quantity} шт.</strong>
            </div>)}
            {scope.manage && steps.length > 0 && <CommandForm label="Изменить статус заказа" onSuccess={result.reload} execute={data =>
              write(path + '/transitions', scope.user, { status: text(data, 'status'), reason: text(data, 'reason'), revision: row.revision })}>
              <Select title="Следующее действие" name="status" options={steps} />
              <Input title="Причина отмены или комментарий" name="reason" maxLength={250} />
            </CommandForm>}
            {!scope.manage && steps.map(([status, title]) => <CommandForm key={status} label={title} onSuccess={result.reload}
              execute={() => write(path + '/transitions', scope.user, { status, revision: row.revision })}>{null}</CommandForm>)}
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
        {!scope.manage && row.request_id && <OrderFiles scope={scope} requestId={row.request_id} />}
        <Production scope={scope} order={row} onChange={result.reload} />
      </>;
    })()}
  </>;
}

function OrderFiles({ scope, requestId }: { scope: Workspace; requestId: string }) {
  const files = useLoad(signal => read<Contract['FileInfo'][]>(scope.base + '/requests/' + requestId + '/files', scope.user, signal),
    [scope.base, scope.user.uid, requestId]);
  return <section className="card fields"><h2>Файлы для изготовления</h2>
    <ErrorNotice error={files.error} />
    {files.loading ? <Loading /> : !files.data?.length ? <Empty>Файлов нет.</Empty> : files.data.map(file => <div key={file.id} className="platform-row">
      <span className="platform-long">{file.filename}</span>
      {file.state === 'ready' ? <CommandForm label="Скачать" execute={() => download('studios', scope.slug, scope.user, file)}>{null}</CommandForm> : <State value={file.state} />}
    </div>)}
  </section>;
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
  const title = calendar ? 'Календарь производства' : view === 'queue' ? 'Очередь печати' : order ? 'Задания заказа' : 'Производство';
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
            {job.actual_seconds != null && <p>Печать: {Math.floor(job.actual_seconds / 60)} мин {job.actual_seconds % 60} сек</p>}
            {job.actual_labor_minutes != null && <p>Работа оператора: {job.actual_labor_minutes} мин</p>}
            {!calendar && (jobSteps[job.status] || job.status === 'failed' && !job.retried) && <JobActions key={job.revision} scope={scope} job={job} materials={inventory} reload={fetchAgain} />}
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
  const [outcome, setOutcome] = useState<'quality' | 'done' | 'failed' | 'cancelled'>();
  const duration = job.actual_seconds == null ? undefined : Math.round(job.actual_seconds / 60);
  const outcomeLabels = { quality: 'Передать на контроль', done: 'Завершить задание', failed: 'Зафиксировать брак', cancelled: 'Отменить задание' };
  const draftKey = `${scope.user.uid}:${path}:${job.revision}:${outcome}`;

  return <>
    <div className="actions">
      {job.status === 'queued' && <CommandForm label="Начать выполнение" onSuccess={reload}
        execute={() => write(path + '/transitions', scope.user, { status: 'running', revision: job.revision })}>{null}</CommandForm>}
      {job.status === 'failed' && <CommandForm label="Повторить печать" onSuccess={reload}
        execute={() => write(path + '/retry', scope.user, { revision: job.revision })}>{null}</CommandForm>}
      {jobSteps[job.status]?.filter(([status]) => status !== 'running').map(([status]) => {
        const action = status as keyof typeof outcomeLabels;
        return <button className="button" type="button" key={status} aria-expanded={outcome === action}
          onClick={() => setOutcome(outcome === action ? undefined : action)}>{outcomeLabels[action]}</button>;
      })}
    </div>
    {outcome && <CommandForm key={outcome} label={outcomeLabels[outcome]} draftKey={draftKey} onSuccess={reload} execute={data => {
      const minutes = optional(data, 'minutes');
      const labor = optional(data, 'labor');
      const amount = optional(data, 'quantity');
      const material = optional(data, 'material');
      if (amount && !material) throw new Error('Выберите материал, который израсходовали.');
      return write(path + '/transitions', scope.user, {
        revision: job.revision, status: outcome, reason: text(data, 'reason'),
        actual_seconds: minutes == null ? undefined : Math.round(Number(minutes) * 60),
        actual_labor_minutes: labor == null ? undefined : Number(labor),
        consumption: amount && material ? [{ material_id: material, quantity: amount }] : [],
      });
    }}>
      {job.status !== 'queued' && <>
        <Input title="Время печати, мин" name="minutes" type="number" min="0" max="525600" step=".1" defaultValue={duration} />
        <Input title="Работа оператора, мин" name="labor" type="number" min="0" max="525600" defaultValue={job.actual_labor_minutes ?? undefined} />
        {!!materials.length && <>
          <Select title="Израсходованный материал" name="material" options={[[ '', 'Без дополнительного расхода' ],
            ...materials.map((material): [string, string] => [material.id, `${material.name} (${material.unit})`])]} />
          <Input title="Дополнительный расход" name="quantity" type="number" min=".001" step=".001" />
        </>}
      </>}
      {(outcome === 'failed' || outcome === 'cancelled') && <Input title="Причина" name="reason" maxLength={250} required />}
    </CommandForm>}
    {!!materials.length && job.status !== 'failed' && <details className="platform-details" onToggle={event => setOpen(event.currentTarget.open)}><summary>Расход и резерв материала</summary>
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
