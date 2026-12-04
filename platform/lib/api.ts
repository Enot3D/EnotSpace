import type { User } from '@firebase/auth';
import type { components } from './schema';

export type Contract = components['schemas'];
export type Scope = 'public' | 'studios';
export type Unit = NonNullable<Contract["Calculation"]["unit"]>;

const configured = process.env.NEXT_PUBLIC_ENOT_API_URL;
export const apiBase = configured?.replace(/\/$/, '') ?? '';

const errors: Record<string, string> = {
  invalid_token: 'Сеанс истёк. Войдите снова.',
  access_denied: 'Доступ ограничен вашей ролью или учётной записью.',
  studio_not_found: 'Студия недоступна. Проверьте адрес и доступ.',
  resource_not_found: 'Запись недоступна в этой учётной записи.',
  verified_account_required: 'Подтвердите почту и обновите сеанс.',
  revision_conflict: 'Запись уже изменилась. Обновите страницу и повторите действие.',
  engineering_profile_version_conflict: 'Профиль изменился. Обновите страницу.',
  file_too_large: 'Файл превышает допустимый размер.',
  unsupported_format: 'Формат файла не поддерживается.',
  invalid_filename: 'Имя файла не поддерживается. Переименуйте файл и повторите загрузку.',
  attachment_unavailable: 'Один из файлов не прошёл проверку или стал недоступен. Замените файл и повторите.',
  catalog_item_unavailable: 'Изделие сняли с витрины. Выберите другое.',
  production_incomplete: 'Завершите все задания и обработайте брак перед передачей заказа.',
  production_unavailable: 'Проверьте, что заказ переведён в производство и принтер доступен.',
  production_enable_first: 'Включите Smart Production в настройках производства.',
  production_proposal_expired: 'Срок рекомендации истёк. Рассчитайте расписание заново.',
  production_proposal_changed: 'Сроки, склад или доступность изменились. Рассчитайте расписание заново.',
  production_move_unavailable: 'Можно перенести только ожидающую партию на будущее время.',
  production_calendar_conflict: 'Это время занято или выходит за пределы смены и горизонта.',
  production_plate_already_started: 'Партия уже начата или отменена.',
  production_order_has_smart_plates: 'По заказу есть партии Smart Production.',
  production_printer_has_smart_plates: 'У принтера есть подтверждённые партии Smart Production.',
  printer_busy: 'На этом принтере уже выполняется задание.',
  insufficient_stock: 'Материала на свободном остатке недостаточно.',
  inventory_undistributed_stock: 'Свободного остатка без паспорта недостаточно.',
  inventory_unit_mismatch: 'Выберите материал с подходящей единицей измерения.',
  inventory_printer_mismatch: 'Технология принтера должна совпадать с типом материала.',
  inventory_gross_below_tare: 'Брутто меньше веса пустой тары.',
  inventory_tare_required: 'Укажите вес тары в паспорте.',
  inventory_density_required: 'Укажите плотность смолы в паспорте.',
  inventory_actual_mismatch: 'Сверьте количества по паспортам с общим расходом или резервом.',
  inventory_duplicate_unit: 'Укажите каждый паспорт один раз.',
  inventory_actual_units_required: 'Укажите фактические количества по каждому использованному паспорту.',
  inventory_adjust_unit_required: 'Для изменения учтённого остатка откройте паспорт материала.',
  inventory_unit_expired: 'Срок годности истёк. Подтвердите замену материала перед стартом.',
  model_not_ready: 'Модель ещё проверяется.',
  quote_expired: 'Срок предложения истёк. Запросите новую смету.',
  slug_taken: 'Этот адрес студии уже занят.',
  engineering_queue_full: 'Очередь расчёта заполнена. Повторите чуть позже.',
  invitation_unavailable: 'Приглашение недоступно. Запросите новую ссылку у владельца.',
  invitation_email_mismatch: 'Войдите с почтой, на которую выписано приглашение.',
  membership_exists: 'У этого аккаунта уже есть доступ к студии.',
  request_closed: 'Заявка уже закрыта.',
};

export class ApiError extends Error {
  constructor(public status: number, public code: string, public fields: string[] = []) {
    super(errors[code] ?? ({
      401: 'Сеанс истёк. Войдите снова.',
      403: 'Недостаточно прав для операции.',
      404: 'Запись недоступна.',
      409: 'Текущее состояние записи не позволяет выполнить действие.',
      422: 'Проверьте заполненные поля.',
      429: 'Слишком много запросов. Повторите чуть позже.',
    }[status] ?? (status >= 500 ? 'Сервис временно недоступен.' : 'Действие не выполнено.')));
  }
}

export function explain(error: unknown) {
  if (error instanceof ApiError) return error.fields.length ? `${error.message} (${error.fields.join(', ')})` : error.message;
  return error instanceof Error ? error.message : 'Действие не выполнено.';
}

export const route = (scope: Scope, slug: string, path = '') =>
  `/v1/${scope}/${encodeURIComponent(slug)}${path}`;

interface Options {
  user?: User | null;
  method?: 'GET' | 'POST' | 'PUT';
  body?: object | File;
  key?: string;
  signal?: AbortSignal;
}

async function request(path: string, options: Options) {
  if (!apiBase) throw new Error('Адрес API для этого окружения не настроен.');
  const origin = new URL(apiBase);
  if (origin.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(origin.hostname)) {
    throw new Error('API должно использовать HTTPS.');
  }
  const url = new URL(path, origin);
  if (url.origin !== origin.origin || !url.pathname.startsWith('/v1/')) throw new Error('Недопустимый адрес API.');

  const payload = options.body;
  const headers = new Headers();
  if (payload !== undefined) headers.set('Content-Type', payload instanceof File ? 'application/octet-stream' : 'application/json');
  if (options.key) headers.set('Idempotency-Key', options.key);
  const send = async (refresh = false) => {
    const timeout = AbortSignal.timeout(payload instanceof File ? 45_000 : 20_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    if (options.user) {
      // Firebase can be waiting on its own network request. Keep the route deadline bounded too.
      const token = await new Promise<string>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        void options.user!.getIdToken(refresh).then(resolve, reject).finally(() =>
          signal.removeEventListener('abort', cancel));
      });
      signal.throwIfAborted();
      headers.set('Authorization', `Bearer ${token}`);
    }
    return fetch(url, {
      method: options.method ?? 'GET',
      body: payload === undefined || payload instanceof File ? payload : JSON.stringify(payload),
      headers,
      signal,
      credentials: 'omit',
      redirect: 'error',
      cache: path.startsWith('/v1/public/storefronts?') && !options.user ? 'default' : 'no-store',
    });
  };
  let response: Response;
  try {
    response = await send();
    if (response.status === 401 && options.user) response = await send(true);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (typeof navigator !== 'undefined' && !navigator.onLine) throw new Error('Нет интернета. Проверьте подключение и повторите действие.');
    if (error instanceof Error && error.name === 'FirebaseError') throw new ApiError(401, 'invalid_token');
    throw new Error('Не удалось связаться с сервисом. Повторите действие.');
  }
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    const fields = (detail?.fields ?? []).map((field: { path?: string; field?: string; loc?: string[]; location?: string[] }) =>
      field.field ?? field.path ?? (field.loc ?? field.location)?.join('.')).filter(Boolean);
    throw new ApiError(response.status, detail?.code ?? 'request_failed', fields);
  }
  return response;
}

export async function read<T>(path: string, user?: User | null, signal?: AbortSignal): Promise<T> {
  return (await request(path, { user, signal })).json();
}

const studioRequests = new Map<string, { expires: number; result: Promise<Contract['StudioView'][]> }>();
const createdStudios = new Map<string, Contract['StudioView']>();

export function rememberStudio(user: User, studio: Contract['StudioView']) {
  createdStudios.set(user.uid + ':' + studio.slug, studio);
  studioRequests.delete(user.uid);
}

export function recentStudio(user: User, slug: string) {
  return createdStudios.get(user.uid + ':' + slug);
}

export function memberStudios(user: User) {
  const cached = studioRequests.get(user.uid);
  if (cached && cached.expires > Date.now()) return cached.result;
  const entry = {
    expires: Number.POSITIVE_INFINITY,
    result: read<Contract['StudioView'][]>('/v1/studios', user),
  };
  studioRequests.set(user.uid, entry);
  void entry.result.then(() => { entry.expires = Date.now() + 10_000; }, () => {
    if (studioRequests.get(user.uid) === entry) studioRequests.delete(user.uid);
  });
  return entry.result;
}

export async function readMembership(slug: string, user: User, signal: AbortSignal) {
  const path = route('studios', slug, '/me');
  try {
    return await read<Contract['StudioView']>(path, user, signal);
  } catch (error) {
    if (signal.aborted || error instanceof ApiError && error.status < 500) throw error;
    return read<Contract['StudioView']>(path, user, signal);
  }
}

async function digest(value: BufferSource) {
  const hash = await crypto.subtle.digest('SHA-256', value);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function write<T>(path: string, user: User, body: object | File, method: 'POST' | 'PUT' = 'POST', stableKey?: string): Promise<T> {
  if (body instanceof File && body.size > 50 * 1024 * 1024) throw new ApiError(413, 'file_too_large');
  if (stableKey) return (await request(path, { user, method, body, key: stableKey })).json();
  const input = body instanceof File ? await digest(await body.arrayBuffer()) : JSON.stringify(body);
  const slot = 'enot-action-' + await digest(new TextEncoder().encode(JSON.stringify([user.uid, method, path, input])));
  const key = sessionStorage.getItem(slot) ?? crypto.randomUUID();
  sessionStorage.setItem(slot, key);
  try {
    const response = await request(path, { user, method, body, key });
    const result: T = await response.json();
    sessionStorage.removeItem(slot);
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
      sessionStorage.removeItem(slot);
    }
    throw error;
  }
}

export async function upload(scope: Scope, slug: string, user: User, file: File, key?: string) {
  return write<Contract['FileInfo']>(route(scope, slug, '/files?' + new URLSearchParams({ filename: file.name })), user, file, 'POST', key);
}

export async function downloadFile(scope: Scope, slug: string, user: User, file: Contract['FileInfo'], signal?: AbortSignal) {
  const path = route(scope, slug, `/files/${file.id}/download-link`);
  const link: Contract['DownloadLink'] = await (await request(path, { user, method: 'POST', signal })).json();
  const response = await request(link.url, { user, signal });
  return new File([await response.blob()], file.filename);
}

export async function download(scope: Scope, slug: string, user: User, file: Contract['FileInfo']) {
  const blob = URL.createObjectURL(await downloadFile(scope, slug, user, file));
  const anchor = document.createElement('a');
  anchor.href = blob;
  anchor.download = file.filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(blob), 1000);
}

export const rub = (cents: number | null | undefined) =>
  cents == null ? '—' : new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' }).format(cents / 100);

export const dateTime = (value: string | null | undefined) =>
  value ? new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';

export const hours = (seconds: number) => `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(seconds / 3600)} ч`;
export const short = (id: string) => id.slice(0, 8).toUpperCase();
export const cents = (rubles: FormDataEntryValue | null) => Math.round(Number(rubles) * 100);

export const status: Record<string, string> = {
  draft: 'Черновик', received: 'Получена', review: 'На проверке', offered: 'Предложение отправлено', rejected: 'Отклонена',
  accepted: 'Согласовано', expired: 'Срок истёк', superseded: 'Заменено',
  confirmed: 'Подтверждён', planned: 'Запланирован', production: 'В производстве', quality: 'Контроль качества',
  ready: 'Готово', completed: 'Выдан', cancelled: 'Отменено', queued: 'В очереди',
  running: 'В работе', done: 'Завершено', failed: 'Ошибка', pending: 'На проверке', uploading: 'Загружается',
  available: 'Доступен', retired: 'Выведен из эксплуатации', maintenance: 'На обслуживании',
  owner: 'Владелец', admin: 'Администратор', manager: 'Менеджер', operator: 'Оператор', customer: 'Заказчик',
  trial: 'Пилот', active: 'Активный', paused: 'Приостановлен',
};
export const label = (value: string) => status[value] ?? value;
