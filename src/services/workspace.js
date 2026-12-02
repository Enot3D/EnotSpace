import { auth } from '../firebase/config';

export async function workspaceRequest(path, options = {}) {
  const base = process.env.REACT_APP_WORKSPACE_API_URL?.replace(/\/$/, '');
  const user = auth.currentUser;
  if (!base || !user || (options.uid && options.uid !== user.uid)) throw new Error('Сервис рабочего пространства недоступен.');
  const token = await user.getIdToken();
  if (user !== auth.currentUser) throw new Error('Сессия изменилась.');
  let response;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, 15000);
  let payload;
  try {
    response = await fetch(base + path, {
      method: options.body ? 'POST' : 'GET',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    payload = await response.json();
  } catch {
    throw new Error('Нет связи с сервером. Проверьте подключение и повторите.');
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
  }
  if (!response.ok) {
    const error = new Error(payload.error || 'Сервер не подтвердил операцию.');
    error.status = response.status;
    throw error;
  }
  return payload;
}
