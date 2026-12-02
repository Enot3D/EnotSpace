'use client';

import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, downloadFile, read, route, rub, upload, write, type Contract, type Unit } from '../lib/api';
import { authError, customerSession } from '../lib/auth';
import { clearCart, emptyCart, line, loadCart, saveCart, type Cart, type CartLine, type Position } from '../lib/cart';
import { units } from '../lib/engineering';
import { ActionLink, ErrorNotice, Field, Heading, Icon, Input, Loading, Select, Submit, useLoad } from './ui';

const Viewer = dynamic(() => import('./viewer'), { ssr: false, loading: () => <Loading>Открываем 3D-просмотр…</Loading> });
const sources: [CartLine['kind'], string, string][] = [
  ['model', '3D-модель', 'cube'], ['reference', 'Фото или эскиз', 'photo'], ['brief', 'Только идея', 'edit'],
];
const positionsLimit = 30;

export function RequestCart({ slug }: { slug: string }) {
  const router = useRouter();
  const search = useSearchParams();
  const productId = search.get('product');
  const repeatId = search.get('repeat');
  const path = route('public', slug);
  const base = `/order/${slug}`;
  const options = useLoad(signal => read<{ colors: string[]; max_upload_bytes: number }>(path + '/request-options', null, signal), [path]);
  const [cart, setCart] = useState<Cart>();
  const current = useRef<Cart | undefined>(undefined);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const [saveError, setSaveError] = useState(false);
  const [savedLocally, setSavedLocally] = useState(false);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState('');
  const [online, setOnline] = useState(true);
  const [expanded, setExpanded] = useState<string>();
  const [importRetry, setImportRetry] = useState(0);
  const locked = useRef(false);

  function store(next: Cart) {
    current.current = next;
    setCart(next);
    const saved = saves.current.catch(() => undefined).then(() => saveCart(slug, next));
    saves.current = saved;
    void saved.then(() => { setSaveError(false); setSavedLocally(true); }, () => setSaveError(true));
    return saved;
  }

  useEffect(() => {
    const sync = () => setOnline(navigator.onLine);
    sync();
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => { window.removeEventListener('online', sync); window.removeEventListener('offline', sync); };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    async function restore() {
      const previous = current.current ?? await loadCart(slug).catch(() => { setSaveError(true); return undefined; });
      if (abort.signal.aborted) return;
      if (previous?.requestId) {
        router.replace(base + '/track/' + previous.requestId);
        return;
      }
      const next = previous ?? emptyCart();
      setSavedLocally(!!previous);
      current.current = next;
      setCart(next);
      setExpanded(next.lines[0]?.id);
      if ((!productId && !repeatId) || next.editing) return;
      setBusy('Добавляем позиции…');
      try {
        let added: CartLine[];
        if (productId) {
          const product = await read<Contract['CatalogView']>(path + '/catalog/' + encodeURIComponent(productId), null, abort.signal);
          added = [{ ...line('catalog'), catalog_id: product.id, product }];
        } else {
          const user = await customerSession();
          const sourcePath = path + '/requests/' + encodeURIComponent(repeatId!);
          const [request, files] = await Promise.all([
            read<Contract['RequestView']>(sourcePath, user, abort.signal),
            read<Contract['FileInfo'][]>(sourcePath + '/files', user, abort.signal),
          ]);
          const positions = request.positions?.length ? request.positions : [{
            kind: request.kind, priority: request.priority, catalog_id: request.catalog_id,
            asset_ids: files.map(file => file.id), color: request.color, quantity: request.quantity,
            load: request.load, detail: request.detail, comment: request.comment,
          }] as Position[];
          added = await Promise.all(positions.map(async position => {
            const catalogId = position.catalog_id;
            const product = catalogId ? await read<Contract['CatalogView']>(path + '/catalog/' + catalogId, null, abort.signal).catch(() => undefined) : undefined;
            const matching = files.filter(file => position.asset_ids?.includes(file.id) && file.state === 'ready');
            const copies = await Promise.all(matching.map(async file => ({
              id: crypto.randomUUID(), file: await downloadFile('public', slug, user, file),
            })));
            const kind = position.kind === 'catalog' && !product ? 'brief' : position.kind;
            return {
              ...line(kind), ...position, kind, product, catalog_id: product?.id,
              quantity: String(position.quantity), files: copies,
            };
          }));
        }
        if (abort.signal.aborted) return;
        const existing = previous?.lines.filter(item => item.files.length || item.catalog_id || item.comment?.trim() || item.color?.trim() || item.quantity !== '1' || item.kind !== 'model') ?? [];
        if (existing.length + added.length > positionsLimit) throw new Error('В заявке может быть до 30 позиций.');
        void store({ ...next, lines: [...existing, ...added] });
        setExpanded(added[0]?.id);
        router.replace(base + '/new', { scroll: false });
      } catch (failure) {
        if (!abort.signal.aborted) setError(failure);
      } finally {
        if (!abort.signal.aborted) setBusy('');
      }
    }
    void restore();
    return () => abort.abort();
    // The URL parameters are consumed once after importing positions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, productId, repeatId, router, importRetry]);

  function updateLine(id: string, values: Partial<CartLine>) {
    const last = current.current;
    if (!last || locked.current || last.editing) return;
    void store({ ...last, lines: last.lines.map(item => item.id === id ? { ...item, ...values } : item) });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let snapshot = current.current;
    if (!snapshot || locked.current) return;
    setError(undefined);
    if (!navigator.onLine) { setError(new Error('Нет интернета. Корзина сохранена на этом устройстве.')); return; }
    const invalid = snapshot.lines.find(item =>
      (item.kind === 'model' && item.files.length !== 1) ||
      (item.kind === 'reference' && !item.files.length) ||
      (item.kind === 'brief' && !item.comment?.trim()) ||
      !Number.isInteger(Number(item.quantity)) || Number(item.quantity) < 1 || Number(item.quantity) > 100000);
    if (invalid) {
      setExpanded(invalid.id);
      setError(new Error('Заполните данные позиции. Для модели или фото нужен файл, для идеи — описание. Количество от 1 до 100 000.'));
      return;
    }
    if (!snapshot.lines.length || snapshot.lines.flatMap(item => item.files).length > 30) {
      setError(new Error('Добавьте хотя бы одну позицию. В заявке может быть до 30 файлов.'));
      return;
    }
    if (!snapshot.name.trim() || !snapshot.contact.trim()) {
      setError(new Error('Укажите имя и телефон или почту.'));
      return;
    }
    locked.current = true;
    setBusy('Открываем сеанс…');
    try {
      const user = await customerSession().catch(failure => { throw new Error(authError(failure)); });
      if (snapshot.uid && snapshot.uid !== user.uid) throw new Error('Черновик принадлежит другому сеансу. Войдите в прежний аккаунт.');
      if (!snapshot.uid) {
        snapshot = { ...snapshot, uid: user.uid };
        await store(snapshot);
      }
      const positions: Position[] = [];
      for (const [index, item] of snapshot.lines.entries()) {
        const ids: string[] = [];
        for (const attachment of item.files) {
          setBusy(`Загружаем файлы позиции ${index + 1} из ${snapshot.lines.length}…`);
          if (attachment.assetId) { ids.push(attachment.assetId); continue; }
          const uploaded = await upload('public', slug, user, attachment.file, attachment.id);
          if (uploaded.state === 'rejected') throw new Error(`Файл «${attachment.file.name}» не прошёл проверку. Замените его в корзине.`);
          ids.push(uploaded.id);
          snapshot = {
            ...snapshot, lines: snapshot.lines.map(other => other.id === item.id ? {
              ...other, files: other.files.map(file => file.id === attachment.id ? { ...file, assetId: uploaded.id } : file),
            } : other),
          };
          await store(snapshot);
        }
        positions.push({
          kind: item.kind, priority: item.priority, quantity: Number(item.quantity),
          catalog_id: item.catalog_id, color: item.color?.trim() || null, comment: item.comment?.trim(),
          responsible_part: item.responsible_part, load: item.load, detail: item.detail, asset_ids: ids, unit: item.unit,
        });
      }
      setBusy('Сохраняем заявку…');
      // Keep the submitted snapshot and its key fixed until the server confirms the result.
      await store({ ...snapshot, uid: user.uid, editing: true });
      const result = await write<Contract['RequestView']>(path + '/requests?draft=true', user, {
        kind: 'brief', priority: 'strength', quantity: 1, positions,
        customer: { name: snapshot.name.trim(), contact: snapshot.contact.trim() },
      } satisfies Contract['RequestInput'], 'POST', snapshot.id);
      await store({ ...snapshot, uid: user.uid, requestId: result.id, lines: [] });
      const first = snapshot.lines[0];
      router.replace(base + '/track/' + result.id + (result.auto_slicing_allowed ? `?unit=${first.unit}` : ''));
    } catch (failure) {
      if (current.current?.editing && failure instanceof ApiError && ([400, 403, 404, 422].includes(failure.status) || ['attachment_unavailable', 'catalog_item_unavailable'].includes(failure.code))) {
        const last = current.current;
        await store({ ...last, editing: false, id: crypto.randomUUID() }).catch(() => undefined);
      }
      setError(!navigator.onLine ? new Error('Связь прервалась. После её восстановления повторите оформление.') : failure);
      setBusy('');
      locked.current = false;
    }
  }

  if (!cart || cart.requestId) return <Loading>Восстанавливаем заявку…</Loading>;
  const known = cart.lines.filter(item => item.product?.price_cents != null);
  const knownTotal = known.reduce((sum, item) => sum + (item.product?.price_cents ?? 0) * (Number(item.quantity) || 0), 0);
  const disabled = !!busy || !!cart.editing;
  const maxBytes = options.data?.max_upload_bytes ?? 25 * 1024 * 1024;
  return <form className="fields request-form" onSubmit={submit}>
    <Heading title="Новая заявка">Добавьте изделия, укажите пожелания и проверьте заявку перед отправкой.</Heading>
    {!online && <p className="notice" role="status">Нет интернета. Корзина доступна на этом устройстве.</p>}
    {saveError && <p className="notice error" role="alert">Браузер не смог сохранить черновик. Оставьте страницу открытой и освободите место в браузере.</p>}
    <fieldset className="cart-fields fields" disabled={disabled}>
      <datalist id="studio-colors">{options.data?.colors.map(color => <option key={color} value={color} />)}</datalist>
      {cart.lines.map((item, index) => <section key={item.id} className="card fields cart-position">
        <div className="section-head">
          <h2>{item.product?.name ?? item.files[0]?.file.name ?? `Изделие ${index + 1}`}</h2>
          <button type="button" className="button" aria-expanded={expanded === item.id} onClick={() => setExpanded(expanded === item.id ? undefined : item.id)}>
            {expanded === item.id ? 'Свернуть' : 'Редактировать'}
          </button>
        </div>
        {expanded === item.id && <LineEditor item={item} maxBytes={maxBytes} change={values => updateLine(item.id, values)} />}
        <p>{item.quantity} шт. · {item.product?.price_cents != null ?
          rub(item.product.price_cents * Number(item.quantity)) : item.kind === 'model' && cart.lines.length === 1 && !item.responsible_part && !item.previewInvalid ?
          'Расчёт после проверки модели' : 'Цена по согласованию'}</p>
        <div className="actions">
          <button type="button" className="button" disabled={cart.lines.length >= positionsLimit} onClick={() => {
            const copy = { ...item, id: crypto.randomUUID(), files: item.files.map(file => ({ id: crypto.randomUUID(), file: file.file })) };
            void store({ ...cart, lines: [...cart.lines, copy] });
            setExpanded(copy.id);
          }}>Дублировать</button>
          <button type="button" className="button text-button" onClick={() => void store({ ...cart, lines: cart.lines.filter(other => other.id !== item.id) })}>Удалить</button>
        </div>
      </section>)}
      <div className="actions">
        <button type="button" className="button" disabled={cart.lines.length >= positionsLimit} onClick={() => {
          const next = line();
          void store({ ...cart, lines: [...cart.lines, next] });
          setExpanded(next.id);
        }}><Icon name="plus" />Добавить изделие</button>
        <ActionLink href={base + '/catalog'} icon="catalog">Выбрать из каталога</ActionLink>
      </div>
      <section className="card fields">
        <h2>Контакты и стоимость</h2>
        <Input title="Как к вам обращаться" maxLength={160} required autoComplete="name" value={cart.name} onChange={event => void store({ ...current.current!, name: event.target.value })} />
        <Input title="Телефон или почта" maxLength={254} required value={cart.contact} onChange={event => void store({ ...current.current!, contact: event.target.value })} />
        <p>{known.length ? `${known.length === cart.lines.length ? 'Предварительная сумма' : 'Сумма позиций с известной ценой'} · ${rub(knownTotal)}` : 'Предварительная сумма появится после расчёта или согласования.'}</p>
        <p>Окончательные стоимость, срок и наличие выбранного цвета подтвердит студия.</p>
      </section>
    </fieldset>
    {busy && <Loading>{busy}</Loading>}
    {cart.editing && !busy && <p className="notice">Повторите оформление. Мы проверим, сохранилась ли заявка при последней попытке.</p>}
    <ErrorNotice error={error} />
    {error != null && (productId || repeatId) && <button className="button" type="button" onClick={() => setImportRetry(value => value + 1)}>Повторить загрузку позиции</button>}
    <div className="cart-checkout fields">
      {savedLocally && !saveError && online && !busy && <small role="status">Черновик сохранён на этом устройстве.</small>}
      <div className="actions"><Submit busy={!!busy} disabled={!online || !cart.lines.length}>Продолжить к оформлению</Submit>
      {!cart.editing && <button type="button" className="button" disabled={!!busy} onClick={async () => {
        await saves.current.catch(() => undefined);
        await clearCart(slug).catch(() => setSaveError(true));
        const fresh = emptyCart();
        void store(fresh);
        setExpanded(fresh.lines[0].id);
      }}>Очистить черновик</button>}
      </div>
    </div>
  </form>;
}

function LineEditor({ item, maxBytes, change }: { item: CartLine; maxBytes: number; change: (data: Partial<CartLine>) => void }) {
  const [error, setError] = useState<unknown>();
  const maxMb = Math.floor(maxBytes / (1024 * 1024));
  const file = item.files[0]?.file;
  const reference = item.kind === 'reference' && item.files.find(attachment => /\.(png|jpe?g)$/i.test(attachment.file.name))?.file;

  function pick(files: File[]) {
    setError(undefined);
    const valid = item.kind === 'model' ? /\.(stl|obj|3mf)$/i : /\.(png|jpe?g|pdf)$/i;
    if (files.some(file => !valid.test(file.name) || !file.size || file.size > maxBytes) || files.length > 10) {
      setError(new Error(`Выберите файлы указанного формата размером до ${maxMb} МБ. Для эскизов можно прикрепить до 10 файлов.`));
      return;
    }
    change({ files: files.map(file => ({ id: crypto.randomUUID(), file })), previewInvalid: false });
  }

  return <div className="fields">
    {item.kind !== 'catalog' && <div className="actions" aria-label="Исходные материалы">
      {sources.map(([kind, title, icon]) => <button key={kind} type="button" className="button source-choice" aria-pressed={kind === item.kind} onClick={() => {
        if (kind !== item.kind) { setError(undefined); change({ kind, files: [], unit: 'auto', responsible_part: false, previewInvalid: false }); }
      }}><Icon name={icon} />{title}</button>)}
    </div>}
    {(item.kind === 'model' || item.kind === 'reference') && <>
      <label className="dropzone" onDragOver={event => event.preventDefault()} onDrop={event => {
        event.preventDefault();
        pick(Array.from(event.dataTransfer.files).slice(0, item.kind === 'model' ? 1 : 10));
      }}>
        <Icon name="upload" size={32} />
        <strong>{item.kind === 'model' ? 'Загрузите 3D-модель' : 'Прикрепите фото или эскиз'}</strong>
        <small>{item.kind === 'model' ? 'STL, OBJ, 3MF' : 'PNG, JPG, PDF'} · до {maxMb} МБ на файл</small>
        <input aria-label={item.kind === 'model' ? '3D-модель' : 'Фотографии и чертежи'} type="file" multiple={item.kind === 'reference'}
          accept={item.kind === 'model' ? '.stl,.obj,.3mf' : '.png,.jpg,.jpeg,.pdf'}
          onChange={event => { pick(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      </label>
      {item.files.map(attachment => <div key={attachment.id} className="platform-row">
        <span className="platform-long">{attachment.file.name}</span>
        <button className="button text-button" type="button" onClick={() => change({ files: item.files.filter(other => other.id !== attachment.id), previewInvalid: false })}>Убрать файл</button>
      </div>)}
      {item.kind === 'model' && file && <>
        <Viewer file={file} unit={item.unit} onInvalid={() => change({ previewInvalid: true })} />
        <Select title="Единицы модели" options={units} value={item.unit} onChange={event => change({ unit: event.target.value as Unit })} />
        <label className="check"><input type="checkbox" checked={!!item.responsible_part} onChange={event => change({ responsible_part: event.target.checked })} />Деталь будет испытывать значительную нагрузку</label>
      </>}
      {reference && <Photo file={reference} />}
      {item.kind === 'reference' && !file && <p>Если изображения нет, выберите «Только идея».</p>}
    </>}
    {item.previewInvalid && <p className="notice">Предпросмотр модели не открылся. Замените файл или передайте его студии на проверку.</p>}
    <ErrorNotice error={error} />
    <div className="cards two">
      <Select title="Что важнее" options={ [['strength', 'Прочность'], ['appearance', 'Внешний вид']] } value={item.priority} onChange={event => change({ priority: event.target.value as Position['priority'] })} />
      <Input title="Количество" type="number" min="1" max="100000" required value={item.quantity} onChange={event => change({ quantity: event.target.value })} />
      <Input title="Пожелание по цвету" list="studio-colors" maxLength={48} value={item.color ?? ''} onChange={event => change({ color: event.target.value })} />
      <Select title="Нагрузка" options={[['1', 'Небольшая'], ['2', 'Обычная'], ['4', 'Высокая']]} value={item.load ?? 2} onChange={event => change({ load: Number(event.target.value) })} />
      <Select title="Детализация поверхности" options={[['1', 'Невысокая'], ['2', 'Обычная'], ['4', 'Высокая']]} value={item.detail ?? 2} onChange={event => change({ detail: Number(event.target.value) })} />
    </div>
    <Field title={item.kind === 'brief' ? 'Опишите изделие и укажите размеры' : 'Комментарии и требования'}>
      <textarea maxLength={4000} value={item.comment ?? ''} onChange={event => change({ comment: event.target.value })} />
    </Field>
  </div>;
}

export function Photo({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const source = URL.createObjectURL(file);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [file]);
  return url && <div className="reference-preview"><img src={url} alt="Фото изделия" /></div>;
}
