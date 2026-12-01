const { randomBytes, randomUUID } = require('node:crypto');
const { RequestError, membership, financeRoles, digest } = require('./workspace');

const minute = 60000;
const offsets = { '1h': 60, '3h': 180, '1d': 1440, '3d': 4320, '1w': 10080 };

async function createLink(db, uid) {
  const code = randomBytes(18).toString('base64url');
  await db.runTransaction(async tx => {
    const profile = await membership(db, tx, uid);
    if (!financeRoles.has(profile.role)) throw new RequestError(403, 'Привязка недоступна.');
    tx.set(db.collection('telegramLinks').doc(uid), {
      codeHash: digest(code), orgId: profile.orgId, expiresAt: Date.now() + 10 * minute,
    });
  });
  return { code };
}

async function bindChat(db, message) {
  const [, code] = /^\/link ([A-Za-z0-9_-]{24})$/.exec(message.text || '') || [];
  const chatId = message.chat?.id;
  if (!code || message.chat?.type !== 'private' || !Number.isSafeInteger(chatId) ||
      chatId <= 0 || chatId !== message.from?.id) return false;
  const candidates = await db.collection('telegramLinks').where('codeHash', '==', digest(code)).limit(1).get();
  if (candidates.empty) return false;
  const candidate = candidates.docs[0];
  try {
    return await db.runTransaction(async tx => {
      const profile = await membership(db, tx, candidate.id);
      const link = (await tx.get(candidate.ref)).data();
      if (!link || link.codeHash !== digest(code) || link.expiresAt <= Date.now() ||
          profile.orgId !== link.orgId || !financeRoles.has(profile.role)) return false;
      tx.set(db.collection('telegramBindings').doc(candidate.id), { chatId, orgId: profile.orgId });
      tx.delete(candidate.ref);
      return true;
    });
  } catch (error) {
    if (error instanceof RequestError) return false;
    throw error;
  }
}

async function unlink(db, uid) {
  await db.runTransaction(async tx => {
    await membership(db, tx, uid);
    tx.delete(db.collection('telegramBindings').doc(uid));
    tx.delete(db.collection('telegramLinks').doc(uid));
  });
  return { success: true };
}

function occurrence(reminder, now) {
  if (typeof reminder?.id !== 'string' || reminder.done || reminder.telegramNotify !== true) return null;
  const due = Date.parse(reminder.dueDate);
  const offset = (Object.hasOwn(offsets, reminder.notifyBefore) ? offsets[reminder.notifyBefore] : 0) * minute;
  const latest = now + offset;
  if (!Number.isFinite(due) || latest < due) return null;
  let scheduled = due;
  if (reminder.repeatInterval === 'daily' || reminder.repeatInterval === 'weekly') {
    const period = (reminder.repeatInterval === 'daily' ? 1 : 7) * 24 * 60 * minute;
    scheduled += Math.floor((latest - due) / period) * period;
  }
  if (reminder.repeatInterval === 'monthly') {
    const first = new Date(due);
    const current = new Date(latest);
    const inMonth = (monthDelta) => {
      const month = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + monthDelta, 1));
      const last = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate();
      month.setUTCDate(Math.min(first.getUTCDate(), last));
      month.setUTCHours(first.getUTCHours(), first.getUTCMinutes(), first.getUTCSeconds(), first.getUTCMilliseconds());
      return month.getTime();
    };
    scheduled = inMonth(0);
    if (scheduled > latest) scheduled = inMonth(-1);
  }
  return now < scheduled - offset + 60 * minute ? scheduled : null;
}

async function deliver(db, send, binding, reminder, scheduled, now) {
  const id = digest(JSON.stringify([binding.id, binding.data().orgId, reminder.id, scheduled]));
  const ref = db.collection('telegramDeliveries').doc(id);
  const lease = randomUUID();
  let chatId;
  try {
    chatId = await db.runTransaction(async tx => {
      const { orgId, role } = await membership(db, tx, binding.id);
      const current = (await tx.get(binding.ref)).data();
      if (!financeRoles.has(role) || !current || current.orgId !== orgId || binding.data().orgId !== orgId) return null;
      const org = (await tx.get(db.collection('organizations').doc(orgId))).data();
      if (!(org?.reminders || []).some(item => item?.id === reminder.id &&
          occurrence(item, now) === scheduled)) return null;
      const event = (await tx.get(ref)).data();
      if (event?.sent || event?.retryAt > now || event?.attempts >= 5) return null;
      tx.set(ref, { lease, attempts: (event?.attempts || 0) + 1, retryAt: now + 5 * minute });
      return current.chatId;
    });
  } catch (error) {
    if (error instanceof RequestError) return;
    throw error;
  }
  if (!chatId) return;
  // No business data leaves the workspace. Telegram does not accept an
  // idempotency key, so an ambiguous timeout can lead to a duplicate.
  await send(chatId, 'ENOT Space: подошло время напоминания. Откройте приложение.');
  await db.runTransaction(async tx => {
    const event = (await tx.get(ref)).data();
    if (event?.lease === lease) tx.update(ref, { sent: true });
  });
}

async function deliverDue(db, send, now = Date.now()) {
  const bindings = await db.collection('telegramBindings').get();
  for (const binding of bindings.docs) {
    const { orgId } = binding.data();
    const org = (await db.collection('organizations').doc(orgId).get()).data();
    for (const reminder of org?.reminders || []) {
      const scheduled = occurrence(reminder, now);
      if (scheduled === null) continue;
      await deliver(db, send, binding, reminder, scheduled, now).catch(() =>
        console.error('Telegram reminder delivery deferred'));
    }
  }
}

function startTelegram(db, token) {
  let offset = 0;
  async function call(method, body, timeout = 12000) {
    const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error('Telegram request failed');
    return result.result;
  }
  const send = (chatId, text) => call('sendMessage', { chat_id: chatId, text });
  const poll = async () => {
    let delay = 1000;
    try {
      const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] }, 32000);
      for (const update of updates) {
        const message = update.message;
        if (message && await bindChat(db, message)) {
          await send(message.chat.id, 'Привязка ENOT Space выполнена.').catch(() => {});
        }
        offset = update.update_id + 1;
      }
    } catch {
      console.error('Telegram polling deferred');
      delay = 15000;
    }
    setTimeout(poll, delay);
  };
  const work = async () => {
    try {
      await deliverDue(db, send);
    } catch {
      console.error('Telegram reminder scan deferred');
    } finally {
      setTimeout(work, minute);
    }
  };
  void poll();
  void work();
}

module.exports = { createLink, unlink, bindChat, deliverDue, startTelegram };
