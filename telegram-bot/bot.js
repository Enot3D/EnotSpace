const http = require('node:http');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');
const { RequestError, getWorkspace, saveWorkspace, listUsers, changeUser, inviteUser } = require('./workspace');
const { createLink, unlink, startTelegram } = require('./telegram');

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 1100000) reject(new RequestError(413, 'Операция превышает допустимый размер.'));
      else chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        resolve(value);
      } catch {
        reject(new RequestError(400, 'Некорректный запрос.'));
      }
    });
  });
}

function createServer(db, auth, origin, telegramEnabled = false) {
  const endpoints = new Map([
    ['GET /workspace', uid => getWorkspace(db, uid)],
    ['POST /workspace', (uid, body) => saveWorkspace(db, uid, body)],
    ['POST /orders', (uid, body) => saveWorkspace(db, uid, body, 'order')],
    ['POST /stock', (uid, body) => saveWorkspace(db, uid, body, 'stock')],
    ['GET /users', uid => listUsers(db, uid)],
    ['POST /users/update', (uid, body) => changeUser(db, uid, body)],
    ['POST /users/invite', (uid, body) => inviteUser(db, auth, uid, body)],
    ['POST /telegram/link', uid => {
      if (!telegramEnabled) throw new RequestError(503, 'Telegram пока не настроен.');
      return createLink(db, uid);
    }],
    ['POST /telegram/unlink', uid => unlink(db, uid)],
  ]);
  return http.createServer({ requestTimeout: 20000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');
    const respond = (status, value) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };
    if (req.url === '/health' && req.method === 'GET') return respond(200, { status: 'ok' });
    if (req.headers.origin && req.headers.origin !== origin) return respond(403, { error: 'Запрос отклонён.' });
    if (req.headers.origin === origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const route = endpoints.get(req.method + ' ' + req.url);
    if (!route) return respond(404, { error: 'Маршрут не найден.' });
    const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '')?.[1];
    const claims = token && await auth.verifyIdToken(token, true).catch(() => null);
    if (!claims) return respond(401, { error: 'Сессия завершена. Войдите снова.' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      respond(200, await route(claims.uid, body));
    } catch (error) {
      if (error instanceof RequestError) return respond(error.status, { error: error.message });
      console.error('Workspace operation failed');
      respond(500, { error: 'Сервер не подтвердил операцию. Проверьте данные и повторите.' });
    }
  });
}

if (require.main === module) {
  const { FIREBASE_PROJECT_ID: projectId, WORKSPACE_WEB_ORIGIN: origin, TELEGRAM_BOT_TOKEN: token, PORT } = process.env;
  if (!projectId || !origin || new URL(origin).origin !== origin) {
    throw new Error('FIREBASE_PROJECT_ID and a canonical WORKSPACE_WEB_ORIGIN are required');
  }
  if (token && !/^\d{5,14}:[A-Za-z0-9_-]{25,}$/.test(token)) throw new Error('Invalid bot configuration');
  const app = initializeApp({ projectId });
  const db = getFirestore(app);
  createServer(db, getAuth(app), origin, Boolean(token)).listen(Number(PORT || 3000));
  if (token) startTelegram(db, token);
}

module.exports = { createServer };
