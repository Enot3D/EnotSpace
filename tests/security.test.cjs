const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, collection, getDoc, getDocs, setDoc } = require('firebase/firestore');
const { createRequire } = require('node:module');
const requireServer = createRequire(require.resolve('../telegram-bot/package.json'));
const { initializeApp, deleteApp } = requireServer('firebase-admin/app');
const { getAuth } = requireServer('firebase-admin/auth');
const { getFirestore } = requireServer('firebase-admin/firestore');
const { createServer } = require('../telegram-bot/bot');
const { bindChat, deliverDue } = require('../telegram-bot/telegram');

const projectId = 'demo-enot-space';
const origin = 'http://localhost:3000';
const password = 'synthetic-password-38';
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (authHost !== '127.0.0.1:9099' || process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080') {
  throw new Error('Start the two local test emulators first.');
}

let server, base, environment, app, auth, db;
const tokens = {};
const accounts = {
  alice: { orgId: 'alpha', role: 'admin', active: true },
  beth: { orgId: 'beta', role: 'admin', active: true },
  assistant: { orgId: 'alpha', role: 'owner_assistant', active: true },
  manager: { orgId: 'alpha', role: 'manager', active: true },
  operator: { orgId: 'alpha', role: 'operator', active: true },
  blocked: { orgId: 'alpha', role: 'admin', active: false },
  unknown: { orgId: 'alpha', role: 'future', active: true },
  missingOrg: { role: 'admin', active: true },
  missing: null,
};

async function login(email, pass = password) {
  const response = await fetch('http://' + authHost +
    '/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: pass, returnSecureToken: true }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).idToken;
}

async function request(user, path, body, requestOrigin = origin) {
  const headers = { Origin: requestOrigin, 'Content-Type': 'application/json' };
  if (user) headers.Authorization = 'Bearer ' + tokens[user];
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, payload: await response.json() };
}

async function mutation(user, fields) {
  const { payload } = await request(user, '/workspace');
  return { orgId: payload.orgId, role: payload.role, revision: payload.revision,
    operationId: randomUUID(), ...fields };
}

before(async () => {
  environment = await initializeTestEnvironment({
    projectId, firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  });
  await environment.clearFirestore();
  app = initializeApp({ projectId });
  auth = getAuth(app);
  db = getFirestore(app);
  for (const [uid, profile] of Object.entries(accounts)) {
    const email = uid.toLowerCase() + '@example.test';
    await auth.createUser({ uid, email, password });
    tokens[uid] = await login(email);
    if (profile) await db.collection('users').doc(uid).set({ email, ...profile });
  }
  await db.collection('organizations').doc('alpha').set({
    orders: [{ id: 'first', title: 'Print', status: 'new', materialId: 'pla', materialGrams: 20,
      quantity: 2, price: 100, cost: 45, nestedFinance: { amount: 45 }, paid: false }],
    transactions: [{ id: 'opening', amount: 160, type: 'income' }],
    settings: { reservePercent: 10, telegramChatId: 'disabled-legacy-binding' },
    materials: [{ id: 'pla', quantity: 80, costPer100g: 45 }],
    products: [{ id: 'product', quantity: 3, price: 18 }],
    purchases: [],
    dailyTasks: { '2026-11-30': { alice: [{ id: 'a' }], operator: [{ id: 'o' }] } },
    untouchedField: { example: true },
  });
  await db.collection('organizations').doc('beta').set({ orders: [{ id: 'beta', title: 'Other tenant' }] });
  server = createServer(db, auth, origin, true);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (environment) await environment.cleanup();
  if (app) await deleteApp(app);
});

test('Firestore rules expose only the caller profile, with direct workspace access denied for all roles', async () => {
  for (const uid of [null, ...Object.keys(accounts)]) {
    const client = (uid ? environment.authenticatedContext(uid) : environment.unauthenticatedContext()).firestore();
    await assertFails(getDoc(doc(client, 'organizations/alpha')));
    await assertFails(getDoc(doc(client, 'organizations/beta')));
    await assertFails(getDocs(collection(client, 'users')));
    await assertFails(setDoc(doc(client, 'users/new'), { active: true, role: 'admin', orgId: 'alpha' }));
    await assertFails(setDoc(doc(client, 'organizations/alpha'), { revision: 99 }));
    if (uid) {
      await assertFails(getDoc(doc(client, 'users/another')));
      await assertFails(setDoc(doc(client, 'users', uid), { active: true, role: 'admin', orgId: 'beta' }));
      await assertSucceeds(getDoc(doc(client, 'users', uid)));
    }
  }
});

test('API rejects bad sessions and confines financial reads to designated members of each organization', async () => {
  assert.equal((await request(null, '/workspace')).status, 401);
  for (const uid of ['missing', 'blocked', 'missingOrg', 'unknown']) {
    assert.equal((await request(uid, '/workspace')).status, 403);
  }
  assert.equal((await request('alice', '/workspace', undefined, 'https://other.example')).status, 403);
  const own = (await request('alice', '/workspace')).payload.data;
  assert.equal(own.orders[0].price, 100);
  assert.equal(own.transactions[0].amount, 160);
  assert.equal(own.settings.telegramChatId, undefined);
  assert.equal((await request('beth', '/workspace')).payload.data.orders[0].id, 'beta');
  assert.equal((await request('assistant', '/workspace')).payload.data.orders[0].price, 100);
  for (const uid of ['operator', 'manager']) {
    const data = (await request(uid, '/workspace')).payload.data;
    assert.equal(data.orders[0].id, 'first');
    for (const field of ['price', 'cost', 'paid', 'nestedFinance']) assert.equal(data.orders[0][field], undefined);
    for (const field of ['transactions', 'settings', 'purchases']) assert.equal(data[field], undefined);
    assert.equal(data.dailyTasks['2026-11-30']?.alice, undefined);
    assert.equal(data.materials?.[0]?.costPer100g, undefined);
    assert.equal((await request(uid, '/users')).status, 403);
  }
  assert.equal((await request('alice', '/workspace', await mutation('alice', {
    orgId: 'beta', patch: { orders: [] },
  }))).status, 403);
});

test('staff invitation preserves admin session and administration stays within its organization', async () => {
  const invite = { email: 'new@example.test', password, displayName: 'Synthetic', role: 'operator' };
  assert.equal((await request('operator', '/users/invite', invite)).status, 403);
  assert.equal((await request('alice', '/users/invite', { ...invite, role: 'admin' })).status, 400);
  assert.equal((await request('alice', '/users/invite', invite)).status, 200);
  tokens.invited = await login(invite.email);
  assert.equal((await request('invited', '/workspace')).payload.orgId, 'alpha');
  const list = (await request('alice', '/users')).payload.users;
  assert.ok(!list.some(user => user.id === 'beth'));
  const uid = list.find(user => user.email === invite.email).id;
  assert.equal((await request('beth', '/users/update', { uid, active: false })).status, 403);
  assert.equal((await request('alice', '/users/update', { uid: 'alice', active: false })).status, 400);
  assert.equal((await request('alice', '/users/update', { uid, active: false })).status, 200);
  assert.equal((await request('invited', '/workspace')).status, 403);
  await auth.updateUser('assistant', { disabled: true });
  assert.equal((await request('assistant', '/workspace')).status, 401);
});

test('orders, materials and payment advance atomically with conflicts and retries handled', async () => {
  const transition = await mutation('operator', { transition: true, orderId: 'first', status: 'in_progress' });
  const rival = await mutation('alice', { patch: { notes: [{ id: 'rival' }] } });
  assert.equal((await request('operator', '/orders', transition)).status, 200);
  assert.equal((await request('operator', '/orders', transition)).status, 200);
  assert.equal((await request('operator', '/orders', { ...transition, status: 'done' })).status, 409);
  assert.equal((await request('alice', '/workspace', rival)).status, 409);
  const raw = async () => (await db.collection('organizations').doc('alpha').get()).data();
  assert.equal((await raw()).materials[0].quantity, 40);
  assert.equal((await raw()).orders[0].stockDeducted, true);
  const order = { ...(await raw()).orders[0], status: 'new', paid: true };
  assert.equal((await request('alice', '/orders', await mutation('alice', { order }))).status, 200);
  assert.equal((await request('operator', '/orders', await mutation('operator', {
    transition: true, orderId: 'first', status: 'in_progress',
  }))).status, 200);
  assert.equal((await raw()).materials[0].quantity, 40);
  assert.equal((await raw()).transactions.filter(row => row.orderId === 'first').length, 2);
  const unavailable = await mutation('alice', {
    order: { id: 'too-large', title: 'Large', status: 'in_progress', materialId: 'pla', materialGrams: 1000 },
  });
  assert.equal((await request('alice', '/orders', unavailable)).status, 409);
  assert.ok(!(await raw()).orders.some(row => row.id === 'too-large'));
  assert.equal((await raw()).materials[0].quantity, 40);
  assert.deepEqual((await raw()).untouchedField, { example: true });

  const purchase = await mutation('alice', { kind: 'purchase', movementId: 'purchase',
    itemId: 'pla', quantity: 1, spoolWeightKg: 1, spoolPrice: 500,
    supplier: '', notes: '', date: '2026-11-30' });
  assert.equal((await request('alice', '/stock', purchase)).status, 200);
  assert.equal((await request('alice', '/stock', purchase)).status, 200);
  assert.equal((await raw()).purchases.length, 1);
  assert.equal((await raw()).transactions.filter(row => row.purchaseId === 'purchase').length, 1);
  assert.equal((await raw()).materials[0].quantity, 1040);
  const sale = await mutation('alice', { kind: 'sale', movementId: 'sale',
    itemId: 'product', quantity: 1, client: '', notes: '' });
  assert.equal((await request('alice', '/stock', sale)).status, 200);
  assert.equal((await request('alice', '/stock', await mutation('alice', {
    kind: 'sale', movementId: 'sale', itemId: 'product', quantity: 1, client: '', notes: '',
  }))).status, 200);
  assert.equal((await request('alice', '/orders', await mutation('alice', {
    archive: true, orderId: 'first',
  }))).status, 200);
  assert.equal((await raw()).orders[0].archived, true);
  assert.equal((await raw()).transactions.length, 5);
  assert.equal((await raw()).products[0].quantity, 2);
});

test('parallel writes to one revision produce exactly one commit', async () => {
  const first = await mutation('alice', { patch: { notes: [{ id: 'parallel-a' }] } });
  const second = { ...first, operationId: randomUUID(), patch: { notes: [{ id: 'parallel-b' }] } };
  const results = await Promise.all([
    request('alice', '/workspace', first), request('alice', '/workspace', second),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const { payload } = await request('alice', '/workspace');
  assert.equal(payload.revision, first.revision + 1);
  assert.equal(payload.data.notes.length, 1);
});

test('manager can create and edit production orders while financial fields stay protected', async () => {
  const order = { id: 'manager-order', title: 'Production', status: 'new', quantity: 1 };
  assert.equal((await request('operator', '/orders', await mutation('operator', { order }))).status, 403);
  assert.equal((await request('manager', '/orders', await mutation('manager', {
    order: { ...order, price: 100, paid: true },
  }))).status, 403);
  assert.equal((await request('manager', '/orders', await mutation('manager', { order }))).status, 200);
  assert.equal((await request('manager', '/orders', await mutation('manager', {
    order: { ...order, title: 'Updated production' },
  }))).status, 200);
  assert.equal((await request('alice', '/workspace')).payload.data.orders.find(row => row.id === order.id).title,
    'Updated production');
});

test('personal planner writes preserve others and do not grant finance writes', async () => {
  assert.equal((await request('operator', '/workspace', await mutation('operator', {
    patch: { transactions: [] },
  }))).status, 403);
  const date = '2026-11-30';
  assert.equal((await request('operator', '/workspace', await mutation('operator', {
    patch: { dailyTasks: { [date]: { operator: [], alice: [] } } },
  }))).status, 400);
  assert.equal((await request('operator', '/workspace', await mutation('operator', {
    patch: { dailyTasks: { [date]: { operator: [{ id: 'new-task' }] } } },
  }))).status, 200);
  const { payload } = await request('alice', '/workspace');
  assert.deepEqual(payload.data.dailyTasks[date].alice, [{ id: 'a' }]);
  assert.deepEqual(payload.data.dailyTasks[date].operator, [{ id: 'new-task' }]);
});

test('Telegram binds only eligible users in private chats and retries within the lease', async () => {
  const now = Date.now();
  await db.collection('organizations').doc('alpha').update({
    reminders: [{ id: 'reminder', title: 'Private title', repeatInterval: 'daily', telegramNotify: true, dueDate: new Date(now).toISOString() }],
  });
  assert.equal((await request('operator', '/telegram/link', {})).status, 403);
  const link = await request('alice', '/telegram/link', {});
  const text = '/link ' + link.payload.code;
  assert.equal(await bindChat(db, { text, chat: { id: 42, type: 'group' }, from: { id: 42 } }), false);
  assert.equal(await bindChat(db, { text, chat: { id: 42, type: 'private' }, from: { id: 42 } }), true);
  assert.equal(await bindChat(db, { text, chat: { id: 43, type: 'private' }, from: { id: 43 } }), false);
  const sends = [];
  const send = async (...args) => {
    sends.push(args);
    if (sends.length === 1) throw new Error('Synthetic timeout');
  };
  await deliverDue(db, send, now);
  await deliverDue(db, send, now + 1);
  assert.equal(sends.length, 1);
  await deliverDue(db, send, now + 300001);
  await deliverDue(db, send, now + 600001);
  assert.equal(sends.length, 2);
  assert.ok(sends.every(([chat, message]) => chat === 42 && !message.includes('Private title')));
  await deliverDue(db, send, now + 24 * 60 * 60000);
  assert.equal(sends.length, 3);
  await db.collection('users').doc('alice').update({ active: false });
  await db.collection('organizations').doc('alpha').update({
    reminders: [{ id: 'other', telegramNotify: true, dueDate: new Date(now).toISOString() }],
  });
  await deliverDue(db, send, now + 600002);
  assert.equal(sends.length, 3);
});
