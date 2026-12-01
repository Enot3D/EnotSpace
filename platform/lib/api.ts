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
  model_not_ready: 'Модель ещё проверяется.',
  quote_expired: 'Срок предложения истёк. Запросите новую смету.',
  slug_taken: 'Этот адрес студии уже занят.',
  engineering_queue_full: 'Очередь расчёта заполнена. Повторите чуть позже.',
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
    if (options.user) headers.set('Authorization', `Bearer ${await options.user.getIdToken(refresh)}`);
    const timeout = AbortSignal.timeout(payload instanceof File ? 45_000 : 20_000);
    return fetch(url, {
      method: options.method ?? 'GET',
      body: payload === undefined || payload instanceof File ? payload : JSON.stringify(payload),
      headers,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  };
  let response: Response;
  try {
    response = await send();
    if (response.status === 401 && options.user) response = await send(true);
  } catch (error) {
    if (options.signal?.aborted) throw error;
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

async function digest(value: BufferSource) {
  const hash = await crypto.subtle.digest('SHA-256', value);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function write<T>(path: string, user: User, body: object | File, method: 'POST' | 'PUT' = 'POST'): Promise<T> {
  if (body instanceof File && body.size > 50 * 1024 * 1024) throw new ApiError(413, 'file_too_large');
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

export async function upload(scope: Scope, slug: string, user: User, file: File) {
  return write<Contract['FileInfo']>(route(scope, slug, '/files?' + new URLSearchParams({ filename: file.name })), user, file);
}

export async function download(scope: Scope, slug: string, user: User, file: Contract['FileInfo']) {
  const link = await write<Contract['DownloadLink']>(route(scope, slug, `/files/${file.id}/download-link`), user, {});
  const response = await request(link.url, { user });
  const blob = URL.createObjectURL(await response.blob());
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
