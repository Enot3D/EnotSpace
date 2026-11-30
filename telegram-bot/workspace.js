const { createHash, randomUUID } = require('node:crypto');

const roles = new Set(['admin', 'owner_assistant', 'manager', 'operator']);
const financeRoles = new Set(['admin', 'owner_assistant']);
const workspaceFields = {
  settings: 'map', orders: 'array', clients: 'array', printers: 'array',
  materials: 'array', products: 'array', purchases: 'array', goals: 'array',
  notes: 'array', transactions: 'array', printSchedule: 'array', reminders: 'array',
  subtasks: 'map', projectNotes: 'map', dailyTasks: 'map', userCategories: 'map',
};
const orderFields = ['id', 'title', 'client', 'status', 'priority', 'deadline', 'createdAt',
  'printerId', 'materialId', 'materialGrams', 'printHours', 'quantity'];
const statuses = { new: 'in_progress', in_progress: 'done', done: 'issued' };
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const isMap = value => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
const digest = value => createHash('sha256').update(value).digest('hex');

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function forbid() {
  throw new RequestError(403, 'Недостаточно прав для этой операции.');
}

function invalid() {
  throw new RequestError(400, 'Проверьте поля операции.');
}

function conflict() {
  throw new RequestError(409, 'Данные уже изменились. Обновите форму и проверьте изменения.');
}

async function membership(db, tx, uid) {
  const profile = (await tx.get(db.collection('users').doc(uid))).data();
  if (!profile || profile.active !== true || !safeId(profile.orgId) || !roles.has(profile.role)) forbid();
  return profile;
}

function pick(value, fields) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(value || {}, key)).map(key => [key, value[key]]));
}

function projectRows(rows, fields) {
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row && typeof row.id === 'string').map(row =>
    Object.fromEntries(Object.entries(pick(row, fields)).filter(([, value]) =>
      ['string', 'number', 'boolean'].includes(typeof value))));
}

function ownPlanner(data, uid) {
  return {
    dailyTasks: Object.fromEntries(Object.entries(data.dailyTasks || {})
      .filter(([, users]) => users && Array.isArray(users[uid]))
      .map(([date, users]) => [date, { [uid]: users[uid] }])),
    userCategories: Array.isArray(data.userCategories?.[uid]) ? { [uid]: data.userCategories[uid] } : {},
  };
}

function viewData(data, uid, role) {
  if (financeRoles.has(role)) {
    const result = pick(data, Object.keys(workspaceFields));
    if (isMap(result.settings)) {
      const { telegramChatId, ...settings } = result.settings;
      result.settings = settings;
    }
    return role === 'admin' ? result : { ...result, ...ownPlanner(data, uid) };
  }
  const catalogs = role === 'manager' ? {
    materials: projectRows(data.materials, ['id', 'name', 'quantity', 'unit']),
    printers: projectRows(data.printers, ['id', 'name', 'powerW']),
    clients: projectRows(data.clients, ['id', 'name']),
  } : {};
  return {
    ...catalogs,
    orders: projectRows((data.orders || []).filter(row => !row?.archived), orderFields),
    ...ownPlanner(data, uid),
  };
}

function stockForOrder(data, previous, order, allowPartial = false) {
  if (order.status !== 'in_progress' || previous?.stockDeducted ||
      ['in_progress', 'done', 'issued'].includes(previous?.status)) return data.materials;
  if (!order.materialId || !order.materialGrams) return data.materials;
  const needed = Number(order.materialGrams) * Number(order.quantity || 1);
  const material = (data.materials || []).find(item => item?.id === order.materialId);
  if (!Number.isFinite(needed) || needed <= 0 || !material ||
      !Number.isFinite(material.quantity) || material.quantity < 0) invalid();
  if (material.quantity < needed && !allowPartial) {
    throw new RequestError(409, 'Недостаточно материала. Проверьте остаток на складе.');
  }
  order.stockDeducted = true;
  return data.materials.map(item => item?.id === material.id
    ? { ...item, quantity: Math.max(0, material.quantity - needed) }
    : item);
}

function editOrder(data, body, role) {
  const fullAccess = financeRoles.has(role);
  const { order: input, transition, allowPartial } = body;
  const id = transition || body.archive ? body.orderId : input?.id;
  if (!safeId(id)) invalid();
  const orders = data.orders || [];
  const previous = orders.find(row => row?.id === id);
  if (body.archive) {
    if (!fullAccess) forbid();
    if (!previous) conflict();
    return { orders: orders.map(row => row?.id === id ? { ...row, archived: true } : row) };
  }
  if (previous?.archived) conflict();
  if (transition) {
    if (!previous || !Object.hasOwn(statuses, previous.status) || statuses[previous.status] !== body.status) conflict();
  } else if (!fullAccess) {
    if (role !== 'manager' || !isMap(input) ||
        Object.keys(input).some(field => !orderFields.includes(field))) forbid();
    if (input.status !== (previous?.status || 'new')) conflict();
    if (Object.values(input).some(value => !['string', 'number'].includes(typeof value))) invalid();
  }
  const { stockDeducted, archived, ...editable } = input || {};
  const order = transition ? { ...previous, status: body.status } : {
    ...(previous || { price: 0, cost: 0, paid: false }), ...editable, id,
  };
  if (!['new', 'in_progress', 'done', 'issued'].includes(order.status) ||
      typeof order.title !== 'string' || !order.title.trim()) invalid();
  // Legacy orders already in production or completed may already have consumed stock.
  if (['in_progress', 'done', 'issued'].includes(previous?.status)) order.stockDeducted = true;
  const materials = stockForOrder(data, previous, order, fullAccess && allowPartial === true);
  const patch = { orders: previous ? orders.map(row => row?.id === id ? order : row) : [...orders, order] };
  if (materials !== data.materials) patch.materials = materials;
  if (!transition && order.paid && !previous?.paid && Number(order.price) > 0) {
    const transactions = data.transactions || [];
    if (!transactions.some(tx => tx?.orderId === id && tx.type === 'income' && tx.category === 'order')) {
      const date = new Date().toISOString();
      const payment = { id: 'payment_' + id, orderId: id, type: 'income', category: 'order',
        amount: Number(order.price), description: 'Заказ: ' + order.title, date };
      const reserve = Number(data.settings?.reservePercent || 0);
      patch.transactions = [...transactions, payment];
      if (reserve > 0) patch.transactions.push({ id: 'reserve_' + id, orderId: id,
        type: 'expense', category: 'reserve', amount: Math.round(payment.amount * reserve / 100),
        description: 'Резерв: ' + order.title, date });
    }
  }
  return patch;
}

function changeStock(data, body) {
  const { movementId, itemId, quantity } = body;
  if (!safeId(movementId) || !safeId(itemId) || !Number.isSafeInteger(quantity) || quantity <= 0) invalid();
  const transactions = data.transactions || [];
  const transactionId = 'stock_' + movementId;
  if (transactions.some(row => row?.id === transactionId)) return {};
  if (body.kind === 'sale') {
    const product = (data.products || []).find(row => row?.id === itemId);
    if (!product || !Number.isFinite(product.quantity) || product.quantity < quantity) conflict();
    if (!Number.isFinite(product.price) || product.price < 0 || !Number.isFinite(product.price * quantity)) invalid();
    const { client, notes } = body;
    if (typeof client !== 'string' || client.length > 250 ||
        typeof notes !== 'string' || notes.length > 2000) invalid();
    const date = new Date().toISOString();
    const entries = [{ id: transactionId, type: 'income', category: 'order',
      amount: product.price * quantity, description: `Продажа: ${product.name} (${quantity} шт)${client ? ' · ' + client : ''}`, notes,
      date, productId: itemId }];
    if (Number.isFinite(product.cost * quantity) && product.cost > 0) entries.push({
      id: 'stock_cost_' + movementId, type: 'expense', category: 'materials',
      amount: product.cost * quantity, description: `Себестоимость: ${product.name} (${quantity} шт)`,
      date, productId: itemId,
    });
    return { products: data.products.map(row => row?.id === itemId
      ? { ...row, quantity: row.quantity - quantity } : row), transactions: [...transactions, ...entries] };
  }
  if (body.kind !== 'purchase') invalid();
  const material = (data.materials || []).find(row => row?.id === itemId);
  const { spoolPrice, spoolWeightKg, supplier, notes } = body;
  const date = Date.parse(body.date);
  const grams = spoolWeightKg * 1000 * quantity;
  const amount = spoolPrice * quantity;
  if (!material || !Number.isFinite(material.quantity) || !Number.isFinite(spoolPrice) || spoolPrice <= 0 ||
      !Number.isFinite(spoolWeightKg) || spoolWeightKg <= 0 || !Number.isFinite(grams) ||
      !Number.isFinite(material.quantity + grams) || !Number.isFinite(amount) || !Number.isFinite(date) ||
      typeof supplier !== 'string' || supplier.length > 250 || typeof notes !== 'string' || notes.length > 2000) invalid();
  if ((data.purchases || []).some(row => row?.id === movementId)) return {};
  const purchase = { id: movementId, materialId: itemId, materialName: material.name || '',
    quantity: grams, unit: material.unit || 'г', totalCost: amount, supplier, notes,
    date: new Date(date).toISOString(), spoolCount: quantity, spoolWeightKg, spoolPrice };
  const updated = { ...material, quantity: material.quantity + grams, spoolWeightKg, spoolPrice,
    costPer100g: Math.round(spoolPrice / (spoolWeightKg * 1000) * 10000) / 100 };
  return { purchases: [...(data.purchases || []), purchase],
    materials: data.materials.map(row => row?.id === itemId ? updated : row),
    transactions: [...transactions, { id: transactionId, type: 'expense', category: 'materials',
      amount, date: purchase.date, purchaseId: movementId, description: `Закупка: ${material.name}` }] };
}

function plannerPatch(data, patch, uid) {
  const output = {};
  if (Object.hasOwn(patch, 'userCategories')) {
    if (!Object.keys(patch.userCategories).every(key => key === uid) ||
        !Array.isArray(patch.userCategories[uid])) invalid();
    output.userCategories = { ...data.userCategories, [uid]: patch.userCategories[uid] };
  }
  if (Object.hasOwn(patch, 'dailyTasks')) {
    const dates = { ...data.dailyTasks };
    for (const [date, users] of Object.entries(patch.dailyTasks)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isMap(users) ||
          !Object.keys(users).every(key => key === uid) || !Array.isArray(users[uid])) invalid();
      dates[date] = { ...dates[date], [uid]: users[uid] };
    }
    output.dailyTasks = dates;
  }
  return output;
}

function validatePatch(patch) {
  if (!isMap(patch) || Object.keys(patch).some(key => !Object.hasOwn(workspaceFields, key) ||
    !(workspaceFields[key] === 'array' ? Array.isArray(patch[key]) : isMap(patch[key])))) invalid();
}

async function getWorkspace(db, uid) {
  return db.runTransaction(async tx => {
    const profile = await membership(db, tx, uid);
    const data = (await tx.get(db.collection('organizations').doc(profile.orgId))).data();
    if (!data) throw new RequestError(404, 'Рабочее пространство не найдено.');
    return { orgId: profile.orgId, role: profile.role, revision: data.revision ?? 0,
      data: viewData(data, uid, profile.role) };
  }, { readOnly: true });
}

async function saveWorkspace(db, uid, body, command = 'patch') {
  if (!safeId(body.operationId) || !Number.isSafeInteger(body.revision) || body.revision < 0) invalid();
  const { revision: expectedRevision, ...operation } = body;
  const fingerprint = digest(JSON.stringify([command, operation]));
  return db.runTransaction(async tx => {
    const profile = await membership(db, tx, uid);
    if (profile.orgId !== body.orgId || profile.role !== body.role) forbid();
    const org = db.collection('organizations').doc(profile.orgId);
    const receipt = org.collection('operations').doc(digest(JSON.stringify([uid, body.operationId])));
    const oldReceipt = (await tx.get(receipt)).data();
    const data = (await tx.get(org)).data();
    if (!data) throw new RequestError(404, 'Рабочее пространство не найдено.');
    const result = () => ({ orgId: profile.orgId, role: profile.role, revision: data.revision ?? 0,
      data: viewData(data, uid, profile.role) });
    if (oldReceipt) {
      if (oldReceipt.fingerprint !== fingerprint) conflict();
      return result();
    }
    if ((data.revision ?? 0) !== expectedRevision) conflict();

    const fullAccess = financeRoles.has(profile.role);
    let patch;
    if (command === 'order') {
      patch = editOrder(data, body, profile.role);
    } else if (command === 'stock') {
      if (!fullAccess) forbid();
      patch = changeStock(data, body);
    } else {
      validatePatch(body.patch);
      patch = body.patch;
      if (!fullAccess && Object.keys(patch).some(key => !['dailyTasks', 'userCategories'].includes(key))) forbid();
      if (Object.hasOwn(patch, 'orders')) forbid();
      if (profile.role !== 'admin') patch = { ...patch, ...plannerPatch(data, patch, uid) };
      if (patch.settings) {
        const { telegramChatId, ...settings } = patch.settings;
        patch.settings = { ...data.settings, ...settings };
      }
    }
    const revision = expectedRevision + 1;
    if (!Object.keys(patch).length) return result();
    tx.update(org, { ...patch, revision });
    tx.create(receipt, { fingerprint, revision, createdAt: new Date() });
    return { ...result(), revision, data: viewData({ ...data, ...patch }, uid, profile.role) };
  });
}

async function listUsers(db, uid) {
  return db.runTransaction(async tx => {
    const actor = await membership(db, tx, uid);
    if (actor.role !== 'admin') forbid();
    const users = await tx.get(db.collection('users').where('orgId', '==', actor.orgId));
    return { success: true, users: users.docs.map(doc => ({ id: doc.id, ...doc.data() })) };
  }, { readOnly: true });
}

async function changeUser(db, uid, body) {
  if (!safeId(body.uid) || body.uid === uid) invalid();
  if (Object.hasOwn(body, 'role') && !roles.has(body.role)) invalid();
  if (Object.hasOwn(body, 'active') && typeof body.active !== 'boolean') invalid();
  if (Object.hasOwn(body, 'displayName') &&
      (typeof body.displayName !== 'string' || body.displayName.length > 120)) invalid();
  const audit = db.collection('accessAudit').doc(randomUUID());
  return db.runTransaction(async tx => {
    const actor = await membership(db, tx, uid);
    const target = db.collection('users').doc(body.uid);
    const profile = (await tx.get(target)).data();
    if (actor.role !== 'admin' || !profile || profile.orgId !== actor.orgId ||
        profile.role === 'admin' || body.role === 'admin') forbid();
    const change = pick(body, ['role', 'active', 'displayName']);
    tx.update(target, change);
    tx.create(audit, { actor: uid, target: body.uid, orgId: actor.orgId, action: 'update',
      ...pick(change, ['role', 'active']), createdAt: new Date() });
    return { success: true };
  });
}

async function inviteUser(db, auth, uid, body) {
  if (!roles.has(body.role) || body.role === 'admin' || typeof body.email !== 'string' ||
      body.email.length > 254 || typeof body.password !== 'string' ||
      body.password.length < 12 || body.password.length > 128 ||
      typeof body.displayName !== 'string' || body.displayName.length > 120) invalid();
  const initial = await db.runTransaction(tx => membership(db, tx, uid), { readOnly: true });
  if (initial.role !== 'admin') forbid();
  let user;
  try {
    user = await auth.createUser({ email: body.email, password: body.password });
  } catch (error) {
    if (error.code === 'auth/email-already-exists') conflict();
    if (error.code === 'auth/invalid-email' || error.code === 'auth/invalid-password') invalid();
    throw error;
  }
  // Until this transaction commits the Auth account has no workspace access.
  await db.runTransaction(async tx => {
    const actor = await membership(db, tx, uid);
    if (actor.role !== 'admin' || initial.orgId !== actor.orgId) forbid();
    tx.create(db.collection('users').doc(user.uid), { email: user.email, role: body.role,
      displayName: body.displayName, orgId: actor.orgId, active: true, createdAt: new Date().toISOString() });
    tx.create(db.collection('accessAudit').doc(user.uid), { actor: uid, target: user.uid,
      orgId: actor.orgId, role: body.role, action: 'invite', createdAt: new Date() });
  });
  return { success: true };
}

module.exports = { RequestError, membership, financeRoles, digest, getWorkspace, saveWorkspace,
  listUsers, changeUser, inviteUser };
