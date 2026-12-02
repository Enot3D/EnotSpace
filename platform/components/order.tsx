'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type CSSProperties } from 'react';
import type { User } from '@firebase/auth';
import { ApiError, dateTime, hours, read, route, rub, short, upload, write, type Contract, type Unit } from '../lib/api';
import { authError, customerSession, useSession } from '../lib/auth';
import { modelFile, modelFormats, units, working, type EngineeringJob } from '../lib/engineering';
import { Account } from './account';
import { Pager, pageSize } from './resources';
import { ActionLink, Empty, ErrorNotice, Field, Heading, Icon, Input, Loading, Select, Shell, State, Submit, useLoad } from './ui';

const Viewer = dynamic(() => import('./viewer'), { ssr: false, loading: () => <Loading>Открываем 3D-просмотр…</Loading> });
const priorityLabels = { strength: 'Прочность', appearance: 'Внешний вид' } as const;

export function OrderApp({ slug, view, id }: { slug: string; view: string; id?: string }) {
  const storefront = useLoad(signal => read<Contract['StorefrontPublic']>(route('public', slug, '/storefront'), null, signal), [slug]);
  const base = `/order/${slug}`;
  return <Shell product="order" slug={slug}><div className="order-page">
    {view === 'track' || view === 'status' ? <Tracking slug={slug} id={id} order={view === 'status'} /> :
      storefront.loading ? <Loading /> : storefront.error ? <ErrorNotice error={storefront.error} /> : storefront.data && (
        view === 'catalog' ? <Catalog slug={slug} /> :
        view === 'new' ? <NewRequest slug={slug} /> :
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
    {catalog.loading ? <Loading /> : products && (products.length === 0 ? <Empty>По этому запросу изделий нет.</Empty> :
      <div className="platform-card-list platform-form">{products.map(item => <article className="card" key={item.id}>
        <span className="icon-tile"><Icon name="cube" /></span><h2>{item.name}</h2>
        {item.description && <p>{item.description}</p>}
        <p>{item.price_cents == null ? 'Цена по согласованию' : rub(item.price_cents)}</p>
        <ActionLink href={`/order/${slug}/new?product=${item.id}`} primary>Заказать</ActionLink>
      </article>)}</div>)}
    {products && <Pager page={page} count={products.length} change={setPage} />}
  </>;
}

function NewRequest({ slug }: { slug: string }) {
  const router = useRouter();
  const productId = useSearchParams().get('product');
  const colors = useLoad(signal => read<string[]>(route('public', slug, '/engineering/colors'), null, signal), [slug]);
  const catalog = useLoad(signal => productId ?
    read<Contract['CatalogView']>(route('public', slug, '/catalog/' + encodeURIComponent(productId)), null, signal) : Promise.resolve(null), [slug, productId]);
  const product = catalog.data;
  const [source, setSource] = useState<'model' | 'reference' | 'brief'>('model');
  const [stage, setStage] = useState<1 | 2>(productId ? 2 : 1);
  const step = useRef<HTMLHeadingElement>(null);
  const [file, setFile] = useState<File>();
  const [attachments, setAttachments] = useState<File[]>([]);
  const [priority, setPriority] = useState<Contract['RequestInput']['priority']>('strength');
  const [unit, setUnit] = useState<Unit>('auto');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<unknown>();
  const savedUploads = useRef(new Map<File, Contract['FileInfo']>());
  const locked = useRef(false);

  function pick(candidate?: File) {
    if (busy) return;
    setError(undefined);
    if (candidate && candidate.size > 50 * 1024 * 1024) {
      setError(new ApiError(413, 'file_too_large'));
      return;
    }
    if (candidate && !modelFormats.includes(candidate.name.split('.').at(-1)?.toLowerCase() ?? '')) {
      setError(new Error('Выберите файл STL, OBJ или 3MF.'));
      return;
    }
    setFile(candidate);
    setUnit('auto');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || stage !== 2) return;
    const values = new FormData(event.currentTarget);
    const comment = String(values.get('comment') ?? '').trim();
    const responsible = values.has('responsible');
    const kind = product ? 'catalog' : source === 'reference' && !attachments.length ? 'brief' : source;
    const files = kind === 'reference' ? attachments : kind === 'model' && file ? [file] : [];
    setError(undefined);
    if (kind === 'model' && !files.length) return setError(new Error('Выберите модель или продолжите по описанию.'));
    if (kind === 'brief' && !comment) return setError(new Error('Опишите изделие и укажите размеры.'));
    if (files.length > 10) return setError(new Error('Можно прикрепить до десяти файлов.'));
    locked.current = true;
    setBusy('Открываем сеанс…');
    try {
      const user = await customerSession().catch(error => { throw new Error(authError(error)); });
      const assetIds: string[] = [];
      for (const [index, attachment] of files.entries()) {
        setBusy(`Загружаем файл ${index + 1} из ${files.length}…`);
        const asset = savedUploads.current.get(attachment) ?? await upload('public', slug, user, attachment);
        savedUploads.current.set(attachment, asset);
        assetIds.push(asset.id);
      }
      const body: Contract['RequestInput'] = {
        kind, priority, load: 2, detail: 2, quantity: Number(values.get('quantity')),
        color: String(values.get('color') ?? '').trim() || null, comment,
        responsible_part: responsible, catalog_id: product?.id, asset_ids: assetIds,
        customer: { name: String(values.get('name')).trim(), contact: String(values.get('contact')).trim() },
      };
      setBusy('Сохраняем черновик…');
      const result = await write<Contract['RequestView']>(route('public', slug, '/requests?draft=true'), user, body);
      router.replace(`/order/${slug}/track/${result.id}` +
        (kind === 'model' && !responsible ? `?estimate=1&unit=${unit}` : ''));
    } catch (failure) {
      setError(failure);
      setBusy('');
      locked.current = false;
    }
  }

  if (productId && catalog.loading) return <Loading />;
  if (productId && !product) return <><Heading title="Изделие недоступно" /><ErrorNotice error={catalog.error} /><ActionLink href={`/order/${slug}/catalog`}>Вернуться в каталог</ActionLink></>;

  function changeStage(next: 1 | 2) {
    if (next === 2 && source === 'model' && !file) {
      setError(new Error('Загрузите модель или выберите другой способ.'));
      return;
    }
    setError(undefined);
    setStage(next);
    requestAnimationFrame(() => step.current?.focus());
  }

  return <form onSubmit={submit} className="fields request-form">
    <Heading title={product?.name ?? 'Новая заявка'}>{product?.description}</Heading>
    <ol className="order-steps" aria-label="Этапы заявки">
      <li aria-current={stage === 1 ? 'step' : undefined}>Исходные материалы</li>
      <li aria-current={stage === 2 ? 'step' : undefined}>Пожелания и контакты</li>
      <li>Расчёт и отправка</li>
    </ol>
    {stage === 1 && <div className="order-hero request-source">
      <section className="card fields">
        <h2 tabIndex={-1} ref={step}>Что у вас есть?</h2>
        <div className="actions" aria-label="Исходные материалы">
          {([['model', '3D-модель', 'cube'], ['reference', 'Фото или эскиз', 'photo'], ['brief', 'Только идея', 'edit']] as const).map(([value, name, icon]) =>
            <button type="button" className="button source-choice" aria-pressed={source === value} key={value} onClick={() => { setSource(value); setError(undefined); }}>
              <Icon name={icon} />{name}
            </button>)}
        </div>
        {source === 'model' && <>
          <label className="dropzone" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); pick(event.dataTransfer.files[0]); }}>
            <Icon name="upload" size={32} /><strong>Загрузите 3D-модель</strong><small>STL, OBJ, 3MF</small>
            <input aria-label="3D-модель" type="file" accept=".stl,.obj,.3mf" onChange={event => { pick(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} />
          </label>
          {file && <div className="file-row"><span className="icon-tile"><Icon name="cube" /></span><div className="platform-long">{file.name}</div>
            <button className="icon-button" type="button" aria-label="Убрать модель" onClick={() => pick()}><Icon name="close" /></button>
          </div>}
          {file && !file.name.toLowerCase().endsWith('.3mf') && <details className="platform-details">
            <summary>Уточнить размер модели</summary>
            <Select title="Единицы модели" options={units} value={unit} onChange={event => setUnit(event.target.value as Unit)} />
          </details>}
        </>}
        {source === 'reference' && <>
          <Field title="Фотографии и чертежи"><input type="file" multiple accept=".png,.jpg,.jpeg,.pdf" onChange={event => setAttachments(Array.from(event.target.files ?? []))} /></Field>
          {!!attachments.length && <ul className="platform-list">{attachments.map((attachment, index) => <li key={index}>{attachment.name}</li>)}</ul>}
        </>}
        {source === 'brief' && <p>На следующем шаге опишите изделие и укажите примерные размеры.</p>}
      </section>
      {source === 'model' && file ? <Viewer file={file} unit={unit} /> :
        source === 'reference' && attachments.some(file => /\.(png|jpe?g)$/i.test(file.name)) ? <ReferencePreview files={attachments} /> :
          <div className="model-stage"><img className="model-image" src="/enot/illustrations/bracket.webp" alt="Пример напечатанного изделия" /></div>}
      <div className="actions"><button type="button" className="button primary" onClick={() => changeStage(2)}>Продолжить</button></div>
    </div>}
    <fieldset hidden={stage !== 2} disabled={stage !== 2 || !!busy} className="order-options request-options">
      <section className="card fields">
        <h2 tabIndex={-1} ref={stage === 2 ? step : undefined}>Что для вас важнее?</h2>
        <div className="mode-grid">{(['strength', 'appearance'] as const).map(value =>
          <button className="mode" type="button" key={value} aria-pressed={priority === value} onClick={() => setPriority(value)}>
            <span className="icon-tile"><Icon name={value === 'strength' ? 'strength' : 'detail'} /></span>
            <strong>{priorityLabels[value]}</strong><small>{value === 'strength' ? 'Крепления, корпуса и рабочие детали' : 'Фигурки, декор и макеты'}</small>
          </button>
        )}</div>
        <Field title={source === 'model' || product ? 'Комментарии и требования' : 'Опишите изделие и его размеры'}>
          <textarea name="comment" maxLength={4000} required={!product && (source === 'brief' || (source === 'reference' && !attachments.length))} />
        </Field>
        {!product && source === 'model' && <label className="check"><input type="checkbox" name="responsible" />Деталь будет испытывать значительную нагрузку</label>}
      </section>
      <section className="card fields">
        <h2>Параметры заказа</h2>
        <Input title="Цвет изделия" name="color" maxLength={48} list="studio-colors" placeholder="Например, белый" />
        <datalist id="studio-colors">{colors.data?.map(color => <option key={color} value={color} />)}</datalist>
        <Input title="Количество" name="quantity" type="number" min="1" max="100000" defaultValue="1" required />
        <Input title="Как к вам обращаться" name="name" required maxLength={160} autoComplete="name" />
        <Input title="Телефон или почта" name="contact" required maxLength={254} />
        <p>{source !== 'model' || product ? 'Окончательные цену и срок подтвердит студия.' : 'Сначала покажем предварительный расчёт. Затем вы сможете отправить заявку в студию.'}</p>
        <div className="actions">
          {!product && <button className="button" type="button" onClick={() => changeStage(1)}>Назад</button>}
          <Submit busy={!!busy}>Продолжить к оформлению</Submit>
        </div>
      </section>
    </fieldset>
    {busy && <Loading>{busy}</Loading>}
    <ErrorNotice error={error} />
  </form>;
}

function ReferencePreview({ files }: { files: File[] }) {
  const image = files.find(file => /\.(png|jpe?g)$/i.test(file.name));
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!image) return;
    const objectUrl = URL.createObjectURL(image);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [image]);
  return url && <div className="reference-preview"><img src={url} alt="Ваше фото изделия" /></div>;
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
    {list.loading ? <Loading /> : list.data && <>
      {!list.data[0].length && !list.data[1].length && <Empty>У вас пока нет заявок.</Empty>}
      {list.data[0].map(row => <Link className="card section-head" key={row.id} href={`/order/${slug}/track/${row.id}`}>
        <strong>Заявка № {short(row.id)}</strong><State value={row.status} />
      </Link>)}
      {list.data[1].map(row => <Link className="card section-head" key={row.id} href={`/order/${slug}/status/${row.id}`}>
        <strong>Заказ № {short(row.id)}</strong><State value={row.status} />
      </Link>)}
    </>}
  </>;
}

function CustomerOrder({ slug, user, id }: { slug: string; user: User; id: string }) {
  const order = useLoad(signal => read<Contract['OrderView']>(route('public', slug, `/orders/${id}`), user, signal), [slug, user.uid, id]);
  return <><Heading title={`Заказ № ${short(id)}`} /><ErrorNotice error={order.error} />
    {order.loading ? <Loading /> : order.data && <article className="card">
      <div className="section-head"><h2>{order.data.title}</h2><State value={order.data.status} /></div>
      <p>{rub(order.data.total_cents)} · {dateTime(order.data.due_at)}</p>
      {order.data.items?.map(item => <p key={item.id}>{item.name} · {item.quantity} шт.</p>)}
    </article>}
    <div><ActionLink href={`/order/${slug}/track`}>Все заявки</ActionLink></div></>;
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

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const [row, assets, quotes, jobs] = await Promise.all([
          read<Contract['RequestView']>(path, user, controller.signal),
          read<Contract['FileInfo'][]>(path + '/files', user, controller.signal),
          read<Contract['QuoteView'][]>(path + '/quotes?limit=100', user, controller.signal),
          read<EngineeringJob[]>(path + '/engineering/jobs?limit=20', user, controller.signal),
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
    if ((query.get('estimate') !== '1' && data?.row.status !== 'draft') || started.current || !eligibleAsset || !data || data.jobs.length || !data.row.auto_slicing_allowed || !['draft', 'received'].includes(data.row.status)) return;
    started.current = true;
    start(unit);
    // The estimate is requested once after the validated asset becomes available.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, eligibleAsset, query, unit]);

  const canCalculate = eligibleAsset && data && data.row.auto_slicing_allowed && !['accepted', 'rejected'].includes(data.row.status);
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
        {data.row.comment && <p className="platform-long">{data.row.comment}</p>}
        {data.assets.map(asset => <div key={asset.id} className="platform-row"><span>{asset.filename}</span><State value={asset.state} /></div>)}
        {data.assets.some(asset => asset.state === 'rejected') && !['accepted', 'rejected'].includes(data.row.status) && <form className="fields platform-form" onSubmit={event => {
          event.preventDefault();
          if (replacement) void act(async () => {
            const saved = await upload('public', slug, user, replacement);
            await write(path + '/files/attach', user, { asset_ids: [saved.id], revision: data.row.revision });
            setReplacement(undefined);
          });
        }}>
          <Input title="Заменить отклонённый файл" type="file" accept={data.row.kind === 'model' ? '.stl,.obj,.3mf' : '.png,.jpg,.jpeg,.pdf'} required onChange={event => setReplacement(event.target.files?.[0])} />
          <Submit busy={busy} disabled={!replacement}>Прикрепить файл</Submit>
        </form>}
        {data.row.status === 'accepted' && <button className="button primary" type="button" disabled={busy} onClick={() => void act(followOrder)}>Открыть заказ</button>}
      </section>
      {data.row.kind === 'model' && <section className="card">
        <h2>Предварительная цена</h2>
        {pending ? <Loading>Проверяем файл…</Loading> : active ? <><Loading>Анализируем модель и рассчитываем изготовление…</Loading><p>Сведения сохранены. Вы можете вернуться к расчёту из списка «Мои заявки».</p></> : estimate ?
          <><strong className="number">{rub(estimate.total_cents)}</strong><p>Ориентировочный срок изготовления {hours(estimate.lead_seconds)}. Итоговые условия подтвердит студия.</p></> :
          <p>{geometry?.unit_confirmation_required ? 'Укажите единицы измерения, в которых создана модель.' : 'При необходимости студия рассчитает стоимость вручную после отправки заявки.'}</p>}
        {geometry?.size_mm && <p>Размеры {geometry.size_mm.map(value => value.toLocaleString('ru-RU', { maximumFractionDigits: 2 })).join(' × ')} мм</p>}
        {canCalculate && !active && !estimate && <div className="fields platform-form">
          <Select title="Единицы модели" options={units} value={unit} onChange={event => setUnit(event.target.value as Unit)} />
          <button type="button" className="button" disabled={busy || (geometry?.unit_confirmation_required && unit === 'auto')} onClick={() => start(unit)}>
            {geometry?.unit_confirmation_required ? 'Подтвердить размер и рассчитать' : 'Рассчитать стоимость'}
          </button>
        </div>}
      </section>}
      {data.row.status === 'draft' ? <section className="card">
        <h2>Отправка заявки</h2>
        {data.row.kind === 'catalog' && data.row.estimate_cents != null && <p>Ориентировочная цена {rub(data.row.estimate_cents)}</p>}
        <p>Студия получит заявку после подтверждения.</p>
        <button type="button" className="button primary" disabled={busy} onClick={() => void act(async () => {
          const row = await write<Contract['RequestView']>(path + '/submit', user, { revision: data.row.revision, defer_estimate: data.row.kind === 'model' && !estimate } satisfies Contract['DraftSubmit']);
          setData(previous => previous ? { ...previous, row } : previous);
        })}>{(pending || active) && !estimate ? 'Отправить без ожидания расчёта' : 'Отправить заявку в студию'}</button>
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
