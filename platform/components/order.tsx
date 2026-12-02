'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { User } from '@firebase/auth';
import { ApiError, downloadFile, dateTime, hours, read, route, rub, short, upload, write, type Contract, type Unit } from '../lib/api';
import { useSession } from '../lib/auth';
import { modelFile, units, working, type EngineeringJob } from '../lib/engineering';
import { Account } from './account';
import { Pager, pageSize } from './resources';
import { ActionLink, Empty, ErrorNotice, Heading, Icon, Input, Loading, Select, Shell, State, Submit, useLoad } from './ui';

import { Photo, RequestCart } from './cart';
import { HistoryFacts, RequestPositions } from './request-summary';
import { clearCart } from '../lib/cart';

export function OrderApp({ slug, view, id }: { slug: string; view: string; id?: string }) {
  const storefront = useLoad(signal => read<Contract['StorefrontPublic']>(route('public', slug, '/storefront'), null, signal), [slug]);
  const base = `/order/${slug}`;
  return <Shell product="order" slug={slug}><div className="order-page">
    {view === 'track' || view === 'status' ? <Tracking slug={slug} id={id} order={view === 'status'} /> :
      storefront.loading ? <Loading /> : storefront.error ? <><ErrorNotice error={storefront.error} /><button className="button" type="button" onClick={storefront.reload}>Повторить загрузку</button></> : storefront.data && (
        view === 'catalog' ? <Catalog slug={slug} /> :
        view === 'new' ? <RequestCart key={slug} slug={slug} /> :
        <div className="order-hero platform-hero" style={storefront.data.accent && /^#[0-9a-f]{6}$/i.test(storefront.data.accent) ? { "--accent": storefront.data.accent } as CSSProperties : undefined}>
          <section className="order-start">
            {storefront.data.logo_url && <img className="studio-logo" src={storefront.data.logo_url} referrerPolicy="no-referrer" alt="" />}
            <h1>{storefront.data.name}</h1>
            <p className="lead">{storefront.data.description || 'Напечатайте свою идею. Отправьте модель или расскажите, какое изделие вам нужно.'}</p>
            <div className="actions">
              <ActionLink href={base + '/new'} icon="upload" primary>Оформить заявку</ActionLink>
              <ActionLink href={base + '/catalog'} icon="catalog">Открыть каталог</ActionLink>
            </div>
            {storefront.data.contact && <p className="lead platform-long">{storefront.data.contact}</p>}
          </section>
          <div className="model-stage"><img className="model-image" src="/enot/illustrations/bracket.webp" alt="Напечатанный кронштейн" /></div>
        </div>
      )}
  </div></Shell>;
}

function Catalog({ slug }: { slug: string }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const catalog = useLoad(signal => read<Contract['CatalogView'][]>(
    route('public', slug, '/catalog?' + new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize), q: query })),
    null, signal), [slug, page, query]);
  const products = catalog.data;
  return <>
    <Heading title="Каталог">Готовые изделия студии</Heading>
    <Input title="Поиск по каталогу" type="search" value={query} maxLength={160} onChange={event => { setQuery(event.target.value); setPage(0); }} />
    <ErrorNotice error={catalog.error} />
    {catalog.error != null && <button className="button" type="button" onClick={catalog.reload}>Повторить загрузку</button>}
    {catalog.loading ? <Loading /> : products && (products.length === 0 ? <Empty>{query.trim() ? 'По этому запросу изделий нет.' : 'Студия ещё не опубликовала каталог. Вы можете заказать своё изделие.'}{!query.trim() && <><br /><Link href={`/order/${slug}/new`}>Оформить заявку</Link></>}</Empty> :
      <div className="platform-card-list platform-form">{products.map(item => <article className="card" key={item.id}>
        <span className="icon-tile"><Icon name="cube" /></span><h2>{item.name}</h2>
        {item.description && <p>{item.description}</p>}
        <p>{item.price_cents == null ? 'Цена по согласованию' : rub(item.price_cents)}</p>
        <ActionLink href={`/order/${slug}/new?product=${item.id}`} primary>Добавить в заявку</ActionLink>
      </article>)}</div>)}
    {products && <Pager page={page} count={products.length} change={setPage} />}
  </>;
}

function Tracking({ slug, id, order }: { slug: string; id?: string; order: boolean }) {
  const session = useSession('customer');
  const [, rerender] = useState(0);
  if (session.loading) return <Loading />;
  if (session.error) return <ErrorNotice error={new Error(session.error)} />;
  const user = session.user;
  return <div className="fields">
    {!user ? <><Heading title="Мои заявки">Откройте заявку в том же браузере или войдите с привязанной почтой.</Heading><Account audience="customer" user={null} /></> :
      id && order ? <CustomerOrder slug={slug} user={user} id={id} /> :
      id ? <CustomerRequest key={id} slug={slug} user={user} id={id} /> : <MyRequests slug={slug} user={user} />}
    {user && <details className="platform-details"><summary>{user.isAnonymous ? 'Сохранить доступ с другого устройства' : 'Мой аккаунт'}</summary>
      <Account audience="customer" user={user} onVerified={() => rerender(value => value + 1)} />
    </details>}
  </div>;
}

function MyRequests({ slug, user }: { slug: string; user: User }) {
  const list = useLoad(signal => Promise.all([
    read<Contract['RequestView'][]>(route('public', slug, '/requests?limit=100'), user, signal),
    read<Contract['OrderView'][]>(route('public', slug, '/orders?limit=100'), user, signal),
  ]), [slug, user.uid]);

  return <>
    <Heading title="Мои заявки" /><ErrorNotice error={list.error} />
    {list.error != null && <button className="button" type="button" onClick={list.reload}>Повторить загрузку</button>}
    {list.loading ? <Loading /> : list.data && <>
      {!list.data[0].length && !list.data[1].length && <Empty>У вас пока нет заявок.</Empty>}
      {list.data[0].map(row => <Link className="card section-head" key={row.id} href={`/order/${slug}/track/${row.id}`}>
        <HistoryPreview slug={slug} user={user} file={row.preview} icon={row.kind === 'model' ? 'cube' : 'orders'} /><div className="history-copy"><strong>{row.name ?? `Заявка № ${short(row.id)}`}</strong><HistoryFacts date={row.created_at} due={row.due_at} value={row.confirmed_cents ?? row.estimate_cents} /></div><State value={row.status} />
      </Link>)}
      {list.data[1].map(row => <Link className="card section-head" key={row.id} href={`/order/${slug}/status/${row.id}`}>
        <HistoryPreview slug={slug} user={user} file={row.preview} /><div className="history-copy"><strong>{row.title}</strong><HistoryFacts date={row.created_at} due={row.due_at} value={row.total_cents} /></div><State value={row.status} />
      </Link>)}
    </>}
  </>;
}

function CustomerOrder({ slug, user, id }: { slug: string; user: User; id: string }) {
  const order = useLoad(signal => read<Contract['OrderView']>(route('public', slug, `/orders/${id}`), user, signal), [slug, user.uid, id]);
  return <><Heading title={`Заказ № ${short(id)}`} /><ErrorNotice error={order.error} />
    {order.error != null && <button className="button" type="button" onClick={order.reload}>Повторить загрузку</button>}
    {order.loading ? <Loading /> : order.data && <article className="card">
      <div className="section-head"><h2>{order.data.title}</h2><State value={order.data.status} /></div>
      <PrivatePhoto slug={slug} user={user} file={order.data.preview ?? undefined} />
      <HistoryFacts date={order.data.created_at} due={order.data.due_at} value={order.data.total_cents} />
      <OrderProgress value={order.data.status} />
      {order.data.request_id && <div className="actions">
        <ActionLink href={`/order/${slug}/track/${order.data.request_id}`}>Исходная заявка</ActionLink>
        <ActionLink href={`/order/${slug}/new?repeat=${order.data.request_id}`}>Повторить заказ</ActionLink>
      </div>}
      {order.data.items?.map(item => <p key={item.id}>{item.name} · {item.quantity} шт.</p>)}
    </article>}
    <div><ActionLink href={`/order/${slug}/track`}>Все заявки</ActionLink></div></>;
}

function OrderProgress({ value }: { value: string }) {
  const steps = [['confirmed', 'Согласован'], ['production', 'Изготовление'], ['ready', 'Готов к выдаче'], ['completed', 'Выдан']];
  if (value === 'cancelled') return null;
  const active = ['planned', 'quality'].includes(value) ? value === 'planned' ? 'confirmed' : 'production' : value;
  return <ol className="order-steps" aria-label="Готовность заказа">{steps.map(([state, title]) =>
    <li key={state} aria-current={active === state ? 'step' : undefined}>{title}</li>)}</ol>;
}

function PrivatePhoto({ slug, user, file }: { slug: string; user: User; file?: Contract['FileInfo'] }) {
  const photo = useLoad(signal => file ? downloadFile('public', slug, user, file, signal) : Promise.resolve(undefined), [slug, user.uid, file?.id]);
  return photo.data && <Photo file={photo.data} />;
}

function HistoryPreview({ slug, user, file, icon = 'orders' }: { slug: string; user: User; file?: Contract['FileInfo'] | null; icon?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!file || !box.current) return;
    const element = box.current;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { setVisible(true); observer.disconnect(); }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [file?.id]);
  return <div className="history-preview" ref={box}>
    {visible && file ? <PrivatePhoto slug={slug} user={user} file={file} /> : <span className="icon-tile"><Icon name={icon} /></span>}
  </div>;
}

type TrackingData = { row: Contract['RequestView']; assets: Contract['FileInfo'][]; quotes: Contract['QuoteView'][]; jobs: EngineeringJob[] };

function CustomerRequest({ slug, user, id }: { slug: string; user: User; id: string }) {
  const router = useRouter();
  const query = useSearchParams();
  const requestedUnit = query.get('unit');
  const [unit, setUnit] = useState<Unit>(units.find(([value]) => value === requestedUnit)?.[0] ?? 'auto');
  const [data, setData] = useState<TrackingData>();
  const [error, setError] = useState<unknown>();
  const [actionError, setActionError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [replacement, setReplacement] = useState<File>();
  const [replaceId, setReplaceId] = useState('');
  const started = useRef(false);
  const actionLock = useRef(false);
  const path = route('public', slug, `/requests/${id}`);
  const latestAnalyze = data?.jobs.find(job => job.kind === 'analyze');
  const latestCalculate = data?.jobs.find(job => job.kind === 'calculate');
  const geometry = latestAnalyze?.model ?? latestCalculate?.model;
  const estimate = latestCalculate && (!latestAnalyze || latestAnalyze.created_at <= latestCalculate.created_at) ? latestCalculate.preliminary : undefined;
  const active = data?.jobs.some(job => working(job.state));
  const eligibleAsset = data ? modelFile(data.assets) : undefined;
  const pending = data?.assets.some(file => file.state === 'pending' || file.state === 'uploading');
  const photo = data?.assets.find(file => ['jpg', 'png'].includes(file.format) && file.state === 'ready');

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const [row, assets, quotes, jobs] = await Promise.all([
          read<Contract['RequestView']>(path, user, controller.signal),
          read<Contract['FileInfo'][]>(path + '/files', user, controller.signal),
          read<Contract['QuoteView'][]>(path + '/quotes?limit=100', user, controller.signal),
          read<EngineeringJob[]>(path + '/engineering/jobs?limit=100', user, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setData({ row, assets, quotes, jobs });
        setError(undefined);
        const evolving = assets.some(asset => asset.state === 'pending') || jobs.some(job => working(job.state));
        timer = setTimeout(poll, evolving && !document.hidden ? 2200 : 15_000);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(failure);
        if (!(failure instanceof ApiError) || failure.status >= 500 || failure.status === 429) timer = setTimeout(poll, 10000);
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, user, refresh]);

  async function act(action: () => Promise<void>) {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setActionError(undefined);
    try { await action(); setRefresh(value => value + 1); }
    catch (failure) { setActionError(failure); }
    finally { setBusy(false); actionLock.current = false; }
  }

  function start(selected: Unit) {
    if (!eligibleAsset) return;
    void act(async () => {
      const body: Contract['Calculation'] = { asset_id: eligibleAsset.id, unit: selected };
      await write<EngineeringJob>(path + '/engineering/analyze', user, body);
    });
  }

  useEffect(() => {
    if ((data?.row.positions?.length ?? 0) > 1 || (query.get('estimate') !== '1' && data?.row.status !== 'draft') || started.current || !eligibleAsset || !data || data.jobs.length || !data.row.auto_slicing_allowed || !['draft', 'received'].includes(data.row.status)) return;
    started.current = true;
    start(unit);
    // The estimate is requested once after the validated asset becomes available.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, eligibleAsset, query, unit]);

  const canCalculate = eligibleAsset && data && (data.row.positions?.length ?? 0) < 2 && data.row.auto_slicing_allowed && !['accepted', 'rejected'].includes(data.row.status);
  const autoCalculation = useRef(new Set<string>());
  useEffect(() => {
    if (!canCalculate || !latestAnalyze || latestAnalyze.state !== 'done' || latestAnalyze.model?.unit_confirmation_required ||
      (latestCalculate && latestCalculate.created_at >= latestAnalyze.created_at) || autoCalculation.current.has(latestAnalyze.id)) return;
    autoCalculation.current.add(latestAnalyze.id);
    void act(async () => {
      await write<EngineeringJob>(path + '/engineering/calculate', user, { asset_id: eligibleAsset.id, unit: latestAnalyze.unit ?? unit });
    });
    // The calculation follows each successful analysis once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canCalculate, latestAnalyze, latestCalculate, path, unit, user, eligibleAsset]);

  const multiple = (data?.row.positions?.length ?? 0) > 1;
  const [assetUnits, setAssetUnits] = useState<Record<string, Unit>>({});
  const latestQuotes = new Map<string, number>();
  let catalogTotal = 0;
  let amountKnown = 0;
  for (const position of data?.row.positions ?? []) {
    const assetId = position.asset_ids?.[0];
    const value = position.estimate_cents ?? (assetId ? data?.jobs.find(job =>
      job.asset_id === assetId && job.kind === 'calculate')?.preliminary?.total_cents : undefined);
    if (value == null) continue;
    if (assetId) latestQuotes.set(assetId, value);
    catalogTotal += value;
    amountKnown += 1;
  }

  useEffect(() => {
    if (!multiple || !data || data.row.status !== 'draft' || actionLock.current) return;
    const pending = data.jobs.filter(job => working(job.state)).length;
    if (pending >= 2) return;
    for (const position of data.row.positions ?? []) {
      if (position.kind !== 'model' || position.responsible_part || (position.load ?? 0) >= 4) continue;
      const assetId = position.asset_ids?.[0];
      if (!assetId || !data.assets.some(asset => asset.id === assetId && asset.state === 'ready')) continue;
      const analysis = data.jobs.find(job => job.kind === 'analyze' && job.asset_id === assetId);
      const calculation = data.jobs.find(job => job.kind === 'calculate' && job.asset_id === assetId);
      const chosenUnit = position.unit ?? 'auto';
      if (!analysis) {
        void act(() => write(path + '/engineering/analyze', user, { asset_id: assetId, unit: chosenUnit }, 'POST', 'analyze-' + assetId));
        return;
      }
      if (!calculation && analysis.state === 'done' && analysis.model && !analysis.model.unit_confirmation_required) {
        void act(() => write(path + '/engineering/calculate', user, { asset_id: assetId, unit: analysis.unit ?? chosenUnit }, 'POST', 'calculate-' + analysis.id));
        return;
      }
    }
    // A refreshed set of jobs schedules the next eligible line in this request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, multiple, path, user]);

  useEffect(() => {
    if (data?.row.status && data.row.status !== 'draft') void clearCart(slug, id).catch(() => undefined);
  }, [slug, id, data?.row.status]);

  async function followOrder() {
    const orders = await read<Contract['OrderView'][]>(route('public', slug, '/orders?limit=100'), user);
    const placed = orders.find(item => item.request_id === id);
    if (placed) router.push(`/order/${slug}/status/${placed.id}`);
    else throw new Error('Откройте заказ в списке «Мои заявки».');
  }

  return <>
    <Heading title={`${data?.row.status === 'draft' ? 'Черновик' : 'Заявка'} № ${short(id)}`} />
    <ErrorNotice error={error} /><ErrorNotice error={actionError} />
    {!data && !error && <Loading />}
    {data && <>
      <section className="card">
        <div className="section-head"><h2>Статус заявки</h2><State value={data.row.status} /></div>
        <HistoryFacts date={data.row.created_at} due={data.row.due_at} value={data.row.confirmed_cents ?? data.row.estimate_cents} />
        <RequestPositions row={data.row} calculated={latestQuotes} />
        <PrivatePhoto slug={slug} user={user} file={photo} />
        {data.assets.map(asset => <div key={asset.id} className="platform-row"><span>{asset.filename}</span><State value={asset.state} /></div>)}
        {data.assets.some(asset => asset.state === 'rejected') && !['accepted', 'rejected'].includes(data.row.status) && <form className="fields platform-form" onSubmit={event => {
          event.preventDefault();
          if (replacement) void act(async () => {
            const saved = await upload('public', slug, user, replacement);
            await write(path + '/files/attach', user, { asset_ids: [saved.id], replace_id: replaceId || data.assets.find(asset => asset.state === 'rejected')?.id, revision: data.row.revision });
            setReplacement(undefined);
          });
        }}>
          {multiple && <Select title="Отклонённый файл" value={replaceId || data.assets.find(asset => asset.state === 'rejected')?.id}
            options={data.assets.filter(asset => asset.state === 'rejected').map(asset => [asset.id, asset.filename])}
            onChange={event => setReplaceId(event.target.value)} />}
          <Input title="Заменить отклонённый файл"  type="file" accept={multiple ? '.stl,.obj,.3mf,.png,.jpg,.jpeg,.pdf' : data.row.kind === 'model' ? '.stl,.obj,.3mf' : '.png,.jpg,.jpeg,.pdf'} required onChange={event => setReplacement(event.target.files?.[0])} />
          <Submit busy={busy} disabled={!replacement}>Прикрепить файл</Submit>
        </form>}
        {data.row.status === 'accepted' && <button className="button primary" type="button" disabled={busy} onClick={() => void act(followOrder)}>Открыть заказ</button>}
      </section>
      {data.row.kind === 'model' && <section className="card">
        <h2>Предварительная цена</h2>
        {pending ? <Loading>Проверяем файл…</Loading> : active ? <><Loading>Анализируем модель и рассчитываем изготовление…</Loading><p>Сведения сохранены. Вы можете вернуться к расчёту из списка «Мои заявки».</p></> : estimate ?
          <><strong className="number">{rub(estimate.total_cents)}</strong><p>Ориентировочный срок изготовления {hours(estimate.lead_seconds)}. Итоговые условия подтвердит студия.</p></> :
          <p>{geometry?.unit_confirmation_required ? 'Укажите единицы измерения, в которых создана модель.' : latestAnalyze?.message ?? latestCalculate?.message ?? (data.assets.some(asset => asset.state === 'rejected') ? 'Модель не прошла проверку. Замените файл.' : 'Студия рассчитает стоимость вручную после отправки заявки.')}</p>}
        {geometry?.size_mm && <p>Размеры {geometry.size_mm.map(value => value.toLocaleString('ru-RU', { maximumFractionDigits: 2 })).join(' × ')} мм</p>}
        {canCalculate && !active && !estimate && <div className="fields platform-form">
          <Select title="Единицы модели" options={units} value={unit} onChange={event => setUnit(event.target.value as Unit)} />
          <button type="button" className="button" disabled={busy || (geometry?.unit_confirmation_required && unit === 'auto')} onClick={() => start(unit)}>
            {geometry?.unit_confirmation_required ? 'Подтвердить размер и рассчитать' : 'Рассчитать стоимость'}
          </button>
        </div>}
      </section>}
      {multiple && <section className="card fields">
        <h2>Предварительный расчёт</h2>
        {amountKnown > 0 && <p>{amountKnown === data.row.positions?.length ? 'Предварительная сумма' : 'Сумма рассчитанных позиций'} · {rub(catalogTotal)}</p>}
        {data.row.positions?.filter(position => position.kind === 'model').map(position => {
          const assetId = position.asset_ids?.[0];
          if (!assetId) return null;
          const analysis = data.jobs.find(job => job.kind === 'analyze' && job.asset_id === assetId);
          const calculation = data.jobs.find(job => job.kind === 'calculate' && job.asset_id === assetId);
          const selectedUnit = assetUnits[assetId] ?? 'auto';
          return <div key={assetId} className="fields position-detail">
            <strong>{position.name}</strong>
            <p>{calculation?.preliminary ? rub(calculation.preliminary.total_cents) :
              !position.responsible_part && (position.load ?? 0) < 4 && (pending || working(analysis?.state) || working(calculation?.state)) ? 'Проверяем модель…' :
                analysis?.message ?? calculation?.message ?? 'Цена по согласованию'}</p>
            {analysis?.model?.size_mm && <p>Размеры: {analysis.model.size_mm.map(value => Math.round(value * 100) / 100).join(' × ')} мм</p>}
            {analysis?.model?.unit_confirmation_required && data.row.status === 'draft' && <>
              <Select title={`Единицы модели ${position.name}`} options={units} value={selectedUnit} onChange={event =>
                setAssetUnits(previous => ({ ...previous, [assetId]: event.target.value as Unit }))} />
              <button type="button" className="button" disabled={busy || selectedUnit === 'auto'} onClick={() => void act(() =>
                write(path + '/engineering/analyze', user, { asset_id: assetId, unit: selectedUnit }, 'POST', `analyze-${assetId}-${selectedUnit}`))}>Проверить размер</button>
            </>}
          </div>;
        })}
      </section>}
      {data.row.status === 'draft' ? <section className="card">
        <h2>Отправка заявки</h2>
        {data.row.kind === 'catalog' && data.row.estimate_cents != null && <p>Ориентировочная цена {rub(data.row.estimate_cents)}</p>}
        <p>{data.row.manual_review ? 'Стоимость и срок проверит студия после отправки.' : 'Студия получит заявку после подтверждения.'}</p>
        <button type="button" className="button primary" disabled={busy} onClick={() => void act(async () => {
          const row = await write<Contract['RequestView']>(path + '/submit', user, { revision: data.row.revision, defer_estimate: data.row.kind === 'model' && data.row.auto_slicing_allowed && !estimate } satisfies Contract['DraftSubmit']);
          setData(previous => previous ? { ...previous, row } : previous);
          await clearCart(slug, id).catch(() => undefined);
        })}>{data.row.auto_slicing_allowed && (pending || active) && !estimate ? 'Отправить без ожидания расчёта' : 'Отправить заявку в студию'}</button>
      </section> : <section className="card">
        <h2>Коммерческие предложения</h2>
        {!data.quotes.length && <p>Предложение появится после проверки заявки студией.</p>}
        {data.quotes.map(quote => <article className="platform-form" key={quote.id}>
          <div className="section-head"><strong>Версия {quote.version} · {rub(quote.total_cents)}</strong><State value={quote.status} /></div>
          <p>Действует до {dateTime(quote.expires_at)} · Готовность до {dateTime(quote.due_at)}</p>
          <ul className="platform-list">{quote.lines.map((line, index) => <li key={index}>{line.name} · {line.quantity} шт. · {rub(line.unit_price_cents)} за шт.</li>)}</ul>
          {quote.status === 'offered' && data.row.status === 'offered' && new Date(quote.expires_at).getTime() > Date.now() &&
            <button type="button" className="button primary" disabled={busy} onClick={() => void act(async () => {
              const order = await write<Contract['OrderView']>(route('public', slug, `/quotes/${quote.id}/accept`), user, { request_revision: data.row.revision });
              router.push(`/order/${slug}/status/${order.id}`);
            })}>Согласовать предложение</button>}
        </article>)}
      </section>}
    </>}
    <div className="actions"><ActionLink href={`/order/${slug}/track`}>Все заявки</ActionLink><button className="button" type="button" onClick={() => setRefresh(value => value + 1)}>Обновить</button></div>
  </>;
}
