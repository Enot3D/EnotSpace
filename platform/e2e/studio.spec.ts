import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Contract } from '../lib/api';

const apiUrl = process.env.ENOT_E2E_API ?? 'http://127.0.0.1:8000';
const authUrl = process.env.ENOT_E2E_AUTH ?? 'http://127.0.0.1:9099';
const fdm = process.env.ENOT_E2E_REQUIRE_SLICER === '1';
const tech = fdm ? 'fdm' : 'sla';

function assertLocal(endpoint: string) {
  const url = new URL(endpoint);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Playwright uses an isolated local test backend.');
}

assertLocal(apiUrl);
assertLocal(authUrl);

function box(x: number, y: number, z: number) {
  const points = [[0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0], [0, 0, z], [x, 0, z], [x, y, z], [0, y, z]];
  const faces = [[1, 3, 2], [1, 4, 3], [5, 6, 7], [5, 7, 8], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 4, 8], [3, 8, 7], [4, 1, 5], [4, 5, 8]];
  return Buffer.from(points.map(p => 'v ' + p.join(' ')).join('\n') + '\n' + faces.map(f => 'f ' + f.join(' ')).join('\n') + '\n');
}

async function api<T>(request: APIRequestContext, path: string, token?: string, opts?: { method: 'POST' | 'PUT'; data: object }, expected = 200) {
  const response = await request.fetch(apiUrl + path, {
    ...opts,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts ? { 'Idempotency-Key': randomUUID() } : {}) },
  });
  expect(response.status(), `${path} ${response.status() === expected ? '' : await response.text()}`).toBe(expected);
  return await response.json() as T;
}

async function verifyEmail(request: APIRequestContext, email: string) {
  const url = authUrl + '/emulator/v1/projects/demo-enot/oobCodes';
  let code: string | undefined;
  await expect.poll(async () => {
    const response = await request.get(url);
    expect(response.ok()).toBeTruthy();
    const { oobCodes } = await response.json() as { oobCodes: { email: string; oobCode: string }[] };
    code = oobCodes.find(item => item.email === email)?.oobCode;
    return Boolean(code);
  }).toBe(true);
  const result = await request.post(authUrl + '/identitytoolkit.googleapis.com/v1/accounts:update?key=local-emulator', { data: { oobCode: code } });
  expect(result.ok()).toBeTruthy();
}

async function signUp(page: Page, request: APIRequestContext, slug: string, name: string) {
  const credentials = { email: `${slug}@example.test`, password: randomUUID() };
  await page.goto('/');
  await page.getByRole('link', { name: 'Регистрация', exact: true }).click();
  await page.getByLabel('Почта', { exact: true }).fill(credentials.email);
  await page.getByLabel('Пароль', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
  await verifyEmail(request, credentials.email);
  await page.getByRole('button', { name: 'Проверить подтверждение' }).click();
  await page.getByLabel('Название студии').fill(name);
  await page.getByRole('button', { name: 'Создать студию' }).click();
  await expect(page).toHaveURL(/\/space\/studio-[0-9a-f]{8}-[0-9a-f]{3}\/setup$/);
  const createdSlug = new URL(page.url()).pathname.split('/')[2];
  const found = await request.post(authUrl + '/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-emulator', { data: { ...credentials, returnSecureToken: true } });
  expect(found.ok()).toBeTruthy();
  return { slug: createdSlug, token: (await found.json()).idToken as string };
}

async function publish(page: Page) {
  await page.getByRole('button', { name: 'Витрина', exact: true }).click();
  await page.getByLabel('Описание студии').fill('Испытательная студия ENOT');
  await page.getByLabel('Опубликовать витрину').check();
  await page.getByRole('button', { name: 'Сохранить витрину' }).click();
  await expect(page.getByRole('button', { name: 'Сохранить витрину' })).toBeEnabled();
}

async function measure(page: Page) {
  const sizes = await page.evaluate(() => ({ screen: window.innerWidth, content: document.documentElement.scrollWidth }));
  expect(sizes.content).toBeLessThanOrEqual(sizes.screen + 1);
}

async function submitModel(page: Page, slug: string, index: number) {
  await page.goto(`/order/${slug}/new`);
  await page.getByLabel('3D-модель', { exact: true }).setInputFiles({ name: `деталь-${index}.obj`, mimeType: 'application/octet-stream', buffer: box(10 + index * 2, 9, 5) });
  await page.getByLabel('Единицы модели').selectOption('millimeter');
  await expect(page.getByRole('region', { name: '3D-просмотр' }).locator('canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Повернуть модель' }).click();
  await page.getByLabel('Как к вам обращаться').fill('Тестовый клиент');
  await page.getByLabel('Телефон или почта').fill('buyer@example.test');
  await page.getByLabel('Комментарии и требования').fill(`Синтетическая деталь ${index}`);
  await page.getByRole('button', { name: 'Продолжить к оформлению', exact: true }).click();
  await expect(page).toHaveURL(/\/track\/[0-9a-f-]{36}/);
  await expect(page.getByText(`деталь-${index}.obj`, { exact: true }).first()).toBeVisible();
  return new URL(page.url()).pathname.split('/').at(-1)!;
}

test('единая точка входа, профиль, ручной заказ и мобильная навигация', async ({ browser, request }, info) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const owner = await context.newPage();
  const guest = await guestContext.newPage();
  const suffix = randomUUID().slice(0, 8);
  const name = `ENOT QA ${suffix}`;
  const { slug, token } = await signUp(owner, request, 'enot-qa-' + suffix, name);
  await publish(owner);

  await owner.goto('/');
  await owner.screenshot({ path: info.outputPath('home-1440.png') });
  await owner.getByRole('link', { name: 'Управление студией', exact: true }).click();
  await expect(owner).toHaveURL(new RegExp(`/space/${slug}$`));
  await owner.getByRole('link', { name: 'Создать заказ', exact: true }).click();
  await owner.getByLabel('Название заказа', { exact: true }).fill('Ручной заказ QA');
  await owner.getByLabel('Цена за штуку, ₽').fill('240');
  await owner.getByRole('button', { name: 'Сохранить новый заказ' }).click();
  await expect(owner.getByRole('heading', { name: 'Ручной заказ QA' })).toBeVisible();
  await owner.getByRole('link', { name: 'Профиль', exact: true }).click();
  await expect(owner.getByRole('heading', { name: 'Учётная запись' })).toBeVisible();
  await owner.getByRole('link', { name: 'Открыть кабинет' }).click();

  const second = await api<Contract['StudioView']>(request, '/v1/studios', token, {
    method: 'POST', data: { slug: 'enot-qa-extra-' + suffix, name: 'Вторая QA студия' },
  }, 201);
  await owner.reload();
  await owner.getByLabel('Переключить студию').selectOption(second.slug);
  await expect(owner).toHaveURL(new RegExp(`/space/${second.slug}$`));
  await owner.getByLabel('Переключить студию').selectOption(slug);
  await expect(owner).toHaveURL(new RegExp(`/space/${slug}$`));
  await expect(owner.getByRole('heading', { name: 'Активные заказы' })).toBeVisible();
  await owner.screenshot({ path: info.outputPath('owner-1440.png') });

  await guest.goto('/');
  await guest.screenshot({ path: info.outputPath('home-390.png') });
  await guest.getByRole('link', { name: 'Заказать 3D-печать', exact: true }).click();
  await guest.getByRole('article').filter({ has: guest.getByRole('heading', { name, exact: true }) }).getByRole('link', { name: 'Открыть витрину' }).click();
  await expect(guest).toHaveURL(new RegExp(`/order/${slug}$`));
  await expect(guest.getByRole('heading', { name, exact: true })).toBeVisible();
  await guest.screenshot({ path: info.outputPath('storefront-390.png') });
  await measure(guest);

  await owner.setViewportSize({ width: 390, height: 844 });
  const navigation = owner.getByRole('navigation', { name: 'Основные разделы' });
  await navigation.getByRole('link', { name: 'Склад' }).click();
  await expect(owner.getByRole('heading', { name: 'Склад', exact: true })).toBeVisible();
  await owner.getByText('Ещё', { exact: true }).click();
  await owner.getByRole('navigation', { name: 'Все разделы' }).getByRole('link', { name: 'Финансы' }).click();
  await expect(owner).toHaveURL(/\/finance$/);
  await navigation.getByRole('link', { name: 'Главная' }).click();
  await expect(owner.getByRole('heading', { name: 'Активные заказы' })).toBeVisible();
  await measure(owner);
  await owner.screenshot({ path: info.outputPath('owner-390.png') });
  await owner.getByRole('link', { name: 'Профиль', exact: true }).click();
  await owner.getByRole('button', { name: 'Выйти' }).click();
  await expect(owner.getByRole('heading', { name: 'Вход по почте' })).toBeVisible();
  await owner.getByRole('button', { name: 'Забыли пароль?' }).click();
  await owner.getByLabel('Почта', { exact: true }).fill(`enot-qa-${suffix}@example.test`);
  await owner.getByRole('button', { name: 'Отправить письмо' }).click();
  await expect(owner.getByText('Если адрес зарегистрирован, на него придёт письмо для сброса пароля.')).toBeVisible();
  await context.close();
  await guestContext.close();
});

test('две студии, модель, предложение, размещение и финансовый учёт', async ({ browser, request }, info) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const otherContext = await browser.newContext();
  const owner = await context.newPage();
  const guest = await guestContext.newPage();
  const other = await otherContext.newPage();
  const { slug, token: ownerToken } = await signUp(owner, request, 'enot-qa-' + randomUUID().slice(0, 8), 'ENOT QA');
  const base = `/v1/studios/${slug}`;
  await publish(owner);
  const { slug: otherSlug, token: otherToken } = await signUp(other, request, 'enot-qa-' + randomUUID().slice(0, 8), 'Другая QA студия');
  await publish(other);
  await api(request, base + '/dashboard', otherToken, undefined, 404);

  await owner.goto(`/space/${slug}/printers`);
  await owner.getByRole('button', { name: 'Добавить принтер' }).click();
  await owner.getByLabel('Название', { exact: true }).fill('Стендовый принтер');
  await owner.getByLabel('Технология', { exact: true }).selectOption(tech);
  await owner.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(owner.getByRole('heading', { name: 'Стендовый принтер' })).toBeVisible();
  const [printer] = await api<Contract['PrinterView'][]>(request, base + '/printers', ownerToken);
  await owner.goto(`/space/${slug}/warehouse`);
  await owner.getByRole('navigation', { name: 'Разделы склада' }).getByRole('link', { name: 'Справочник' }).click();
  await owner.getByRole('button', { name: 'Добавить материал' }).click();
  await owner.getByLabel('Название материала').fill('Стендовый материал');
  await owner.getByLabel('Единица', { exact: true }).selectOption(fdm ? 'g' : 'ml');
  await owner.getByLabel('Цена за единицу, ₽').fill('2');
  await owner.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(owner.getByRole('heading', { name: 'Стендовый материал' })).toBeVisible();
  await owner.getByText('Движения материала', { exact: true }).click();
  await owner.getByRole('spinbutton', { name: 'Количество,' }).fill('5000');
  await owner.getByLabel('Причина', { exact: true }).fill('Тестовый приход');
  await owner.getByRole('button', { name: 'Записать движение' }).click();
  await expect(owner.getByText(/В наличии 5000/)).toBeVisible();
  const [material] = await api<Contract['MaterialView'][]>(request, base + '/materials', ownerToken);

  await owner.goto(`/space/${slug}/settings`);
  await owner.getByText('Новый профиль', { exact: true }).first().click();
  const printerForm = owner.locator('section.card').filter({ has: owner.getByRole('heading', { name: 'Профили принтеров' }) });
  await printerForm.getByLabel('Код профиля').fill('test-printer');
  await printerForm.getByLabel('Принтер для профиля').selectOption(printer.id);
  await printerForm.getByLabel('Шаблон оборудования').selectOption(fdm ? 'bambu-a1-mini' : 'elegoo-saturn-4-ultra-12k');
  await printerForm.getByLabel('Мощность, кВт').fill('0.15');
  await printerForm.getByLabel('Амортизация, ₽/ч').fill('20');
  await printerForm.getByLabel('Обслуживание, ₽/ч').fill('10');
  await printerForm.getByLabel('Источник настроек').fill('Синтетический профиль исключительно для CI');
  if (fdm) await printerForm.getByLabel('Подтверждаю калибровку этого варианта профиля на оборудовании').check();
  await printerForm.getByRole('button', { name: 'Сохранить профиль принтера' }).click();
  await expect(printerForm.getByText(/test-printer · v1/)).toBeVisible();
  const materialForm = owner.locator('section.card').filter({ has: owner.getByRole('heading', { name: 'Профили материалов и цветов' }) });
  await materialForm.getByText('Новый профиль', { exact: true }).click();
  await materialForm.getByLabel('Код профиля').fill('test-material');
  await materialForm.getByLabel('Материал со склада').selectOption(material.id);
  await materialForm.getByLabel('Цвет для витрины').fill('Синий');
  await materialForm.getByLabel('Плотность, г/см³').fill('1.24');
  if (fdm) {
    await materialForm.getByLabel('Диаметр нити, мм').fill('1.75');
    await materialForm.getByLabel('Сопло, °C').fill('210');
    await materialForm.getByLabel('Стол, °C').fill('60');
    await materialForm.getByLabel('Поток, мм³/с').fill('8');
    await materialForm.getByLabel('Обдув, %').fill('100');
  }
  await materialForm.getByLabel('Источник настроек').fill('Ручные значения тестового профиля CI');
  await materialForm.getByRole('button', { name: 'Сохранить профиль материала' }).click();
  await expect(materialForm.getByText(/test-material · v1/)).toBeVisible();
  await owner.getByLabel('Электричество, ₽/кВт·ч').fill('7');
  await owner.getByLabel('Рабочее время, ₽/ч').fill('300');
  await owner.getByLabel('Процент', { exact: true }).fill('30');
  await owner.getByLabel('Минимальная стоимость заказа, ₽').fill('1200');
  await owner.getByRole('button', { name: 'Сохранить тариф расчёта' }).click();
  await expect.poll(async () => (await api<unknown[]>(request, base + '/engineering/profiles/tariff', ownerToken)).length).toBe(1);

  const approved: string[] = [];
  for (const index of [1, 2]) {
    const id = await submitModel(guest, slug, index);
    await api(request, base + `/requests/${id}`, otherToken, undefined, 404);
    await api(request, `/v1/studios/${otherSlug}/requests/${id}`, otherToken, undefined, 404);
    const path = new URL(guest.url()).pathname;
    await expect(guest.getByText(/Готово/, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    if (fdm) await expect(guest.getByText(/Ориентировочный срок изготовления/)).toBeVisible({ timeout: 120_000 });
    await api(request, base + `/requests/${id}`, ownerToken, undefined, 404);
    await guest.getByRole('button', { name: /Отправить заявку в студию|Отправить без ожидания расчёта/ }).click();
    await expect(guest.getByRole('heading', { name: /^Заявка №/ })).toBeVisible();

    await owner.goto(`/space/${slug}/inbox`);
    await owner.locator('article.card').filter({ hasText: `Синтетическая деталь ${index}` }).getByRole('link', { name: 'Открыть заявку' }).click();
    await expect(owner).toHaveURL(new RegExp(id + '$'));
    const [asset] = await api<Contract['FileInfo'][] >(request, base + `/requests/${id}/files`, ownerToken);
    await api(request, base + `/files/${asset.id}`, otherToken, undefined, 404);
    const downloadPromise = owner.waitForEvent('download');
    await owner.getByRole('button', { name: 'Скачать файл', exact: true }).click();
    expect((await downloadPromise).suggestedFilename()).toBe(`деталь-${index}.obj`);
    if (fdm) {
      await owner.locator('details').filter({ has: owner.locator('summary').filter({ hasText: 'test-printer ·' }) }).first().locator('summary').click();
      const offer = owner.locator('details[open]').filter({ has: owner.getByRole('button', { name: 'Отправить рассчитанное предложение' }) });
      await offer.getByLabel('Название позиции').fill(`Тестовая деталь ${index}`);
      await offer.getByLabel('Проверены файлы, требования и возможность изготовления').check();
      await offer.getByRole('button', { name: 'Отправить рассчитанное предложение' }).click();
    } else {
      await owner.getByLabel('Название позиции').fill(`Тестовая деталь ${index}`);
      await owner.getByLabel('Цена за изделие, ₽').fill('1200');
      await owner.getByLabel('Себестоимость всей заявки, ₽').fill('150');
      await owner.getByLabel('Проверены файлы, требования и возможность изготовления').check();
      await owner.getByText('Технологические параметры производства', { exact: true }).click();
      await owner.getByLabel('Технология изготовления').selectOption('sla');
      await owner.getByLabel('Материал изготовления').selectOption(material.id);
      await owner.getByLabel('Зафиксировать параметры совместной печати').check();
      await owner.getByRole('button', { name: 'Отправить предложение', exact: true }).click();
    }

    await expect(owner.getByText(/Версия 1/)).toBeVisible();
    await guest.goto(path);
    await guest.getByRole('button', { name: 'Согласовать предложение' }).click();
    await expect(guest).toHaveURL(/\/status\/[0-9a-f-]{36}/);
    approved.push(new URL(guest.url()).pathname.split('/').at(-1)!);
    await guest.reload();
    await expect(guest.getByRole('heading', { name: `Тестовая деталь ${index}` })).toBeVisible();
    await measure(guest);
  }

  await owner.goto(`/space/${slug}/nesting`);
  for (const index of [1, 2]) {
    const detail = owner.locator('details').filter({ has: owner.locator('summary').filter({ hasText: `Тестовая деталь ${index} · №` }) });
    await detail.locator('summary').click();
    await detail.getByLabel('Единицы', { exact: true }).selectOption('millimeter');
    await detail.getByRole('button', { name: 'Добавить позицию' }).click();
  }
  await owner.getByRole('button', { name: 'Найти размещение' }).click();
  await expect(owner).toHaveURL(/\/nesting\/[0-9a-f-]{36}/);
  const batchPath = new URL(owner.url()).pathname;
  await expect(owner.getByRole('img', { name: 'Контуры изделий на печатной платформе' })).toBeVisible({ timeout: 150_000 });
  await expect(owner.locator('path[data-piece]')).toHaveCount(2);
  await expect(owner.getByText(fdm ? 'FDM · Проверено слайсером' : 'SLA · Геометрическая проверка')).toBeVisible();
  if (fdm) await expect(owner.getByRole('heading', { name: 'Распределение расходов' })).toBeVisible();
  const batchId = batchPath.split('/').at(-1)!;
  await api(request, base + `/engineering/nesting/${batchId}`, otherToken, undefined, 404);
  await owner.reload();
  await expect(owner.locator('path[data-piece]')).toHaveCount(2);

  await owner.goto(`/space/${slug}/orders/${approved[0]}`);
  await owner.getByLabel('Сумма, ₽', { exact: true }).fill('1000');
  await owner.getByLabel('Номер операции или способ оплаты').fill('Тестовый платёж');
  await owner.getByRole('button', { name: 'Сохранить платёж' }).click();
  await expect(owner.getByText('Тестовый платёж', { exact: true })).toBeVisible();
  await owner.getByText('Добавить задание', { exact: true }).click();
  await owner.getByRole('button', { name: 'Поставить в очередь' }).click();
  await expect(owner.getByRole('heading', { name: 'Стендовый принтер' })).toBeVisible();
  await owner.getByText('Расход и резерв материала').click();
  await owner.getByLabel('Количество материала').fill('10');
  await owner.getByRole('button', { name: 'Учесть материал' }).click();
  await expect.poll(async () => Number((await api<Contract['MaterialView'][] >(request, base + '/materials', ownerToken))[0].reserved)).toBe(10);
  await owner.goto(`/space/${slug}/finance`);
  await owner.getByLabel('Заказ для расхода').selectOption(approved[0]);
  await owner.getByLabel('Сумма расхода, ₽').fill('130');
  await owner.getByLabel('Описание расхода').fill('Тестовый расход');
  await owner.getByRole('button', { name: 'Добавить расход' }).click();
  await expect(owner.getByText('Тестовый расход', { exact: true })).toBeVisible();
  const order = await api<Contract['OrderView']>(request, base + '/orders/' + approved[0], ownerToken);
  expect(order.actual_profit_cents).toBe(87000);
  await api(request, base + '/finance/timeline?start=2026-01-01T00:00:00Z&end=2026-12-31T00:00:00Z', otherToken, undefined, 404);

  await guest.goto(`/order/${slug}/new`);
  await expect(guest.getByLabel('3D-модель', { exact: true })).toBeVisible();
  await owner.goto(batchPath);
  await expect(owner.locator('path[data-piece]')).toHaveCount(2);
  const dashboard = await context.newPage();
  await dashboard.goto(`/space/${slug}`);
  await expect(dashboard.getByRole('heading', { name: 'Главная' })).toBeVisible();
  await expect(dashboard.getByRole('heading', { name: 'Выручка за вычетом возвратов' })).toBeVisible();
  for (const width of [320, 390, 768, 1440]) {
    await guest.setViewportSize({ width, height: 900 });
    await owner.setViewportSize({ width, height: 900 });
    await dashboard.setViewportSize({ width, height: 900 });
    await measure(guest);
    await measure(owner);
    await measure(dashboard);
    const sidebar = owner.locator('.sidebar');
    if (width <= 850) {
      await expect(sidebar).toBeHidden();
      await expect(owner.getByRole('navigation', { name: 'Основные разделы' })).toBeVisible();
      await owner.getByText('Ещё', { exact: true }).click();
      await expect(owner.getByRole('navigation', { name: 'Все разделы' }).getByRole('link', { name: 'Финансы' })).toBeVisible();
      await owner.getByText('Ещё', { exact: true }).click();
      const content = await owner.locator('main').boundingBox();
      expect(content!.width).toBeGreaterThanOrEqual(width - 26);
    } else {
      await expect(sidebar).toBeVisible();
    }
    if (width === 390 || width === 1440) {
      await guest.screenshot({ path: info.outputPath(`order-${width}.png`), fullPage: true });
      await owner.screenshot({ path: info.outputPath(`nesting-${width}.png`), fullPage: true });
      await dashboard.screenshot({ path: info.outputPath(`space-${width}.png`), fullPage: true });
    }
  }

  await owner.getByLabel('Изделие на платформе').selectOption({ index: 1 });
  const x = owner.getByLabel('X, мм', { exact: true });
  await x.fill((Number(await x.inputValue()) + 0.05).toFixed(2));
  await owner.getByRole('button', { name: 'Проверить изменённое размещение' }).click();
  await expect(owner).not.toHaveURL(new RegExp(batchId + '$'));
  await expect(owner.getByRole('link', { name: 'Исходное размещение' })).toBeVisible();

  await context.close();
  await guestContext.close();
  await otherContext.close();
});

test('заявка без модели, предложение с несколькими позициями и подтверждение', async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const owner = await context.newPage();
  const guest = await guestContext.newPage();
  const { slug, token } = await signUp(owner, request, 'enot-brief-' + randomUUID().slice(0, 8), 'ENOT QA Brief');
  await publish(owner);

  await guest.goto(`/order/${slug}/new`);
  await guest.getByRole('button', { name: 'Только идея' }).click();
  await guest.getByLabel('Опишите изделие и укажите размеры').fill('Эскиз детали 20 × 20 мм');
  await guest.getByLabel('Пожелание по цвету').fill('Белый');
  await guest.getByLabel('Как к вам обращаться').fill('Тестовый клиент');
  await guest.getByLabel('Телефон или почта').fill('buyer@example.test');
  await guest.getByRole('button', { name: 'Продолжить к оформлению', exact: true }).click();
  await expect(guest).toHaveURL(/\/track\/[0-9a-f-]{36}/);
  await expect(guest.getByText('Эскиз детали 20 × 20 мм')).toBeVisible();
  const draftPath = new URL(guest.url()).pathname;
  const draftId = draftPath.split('/').at(-1)!;
  await guest.getByRole('button', { name: 'Отправить заявку в студию', exact: true }).click();
  await expect(guest.getByRole('heading', { name: /^Заявка №/ })).toBeVisible();
  const saved = await api<Contract['RequestView']>(request, `/v1/studios/${slug}/requests/${draftId}`, token);
  expect(saved.color).toBe('Белый');
  await owner.goto(`/space/${slug}/inbox`);
  await owner.getByLabel('Поиск по номеру и описанию').fill(draftId.slice(0, 8));
  await owner.getByRole('link', { name: 'Открыть заявку', exact: true }).click();
  await expect(owner).toHaveURL(new RegExp(draftId + '$'));
  await owner.getByLabel('Название позиции', { exact: true }).fill('Основная часть');
  await owner.getByLabel('Цена за изделие, ₽', { exact: true }).fill('350');
  await owner.getByLabel('Себестоимость всей заявки, ₽').fill('100');
  await owner.getByLabel('Проверены файлы, требования и возможность изготовления').check();
  await owner.getByRole('button', { name: 'Добавить позицию', exact: true }).click();
  await owner.getByLabel('Название позиции 2', { exact: true }).fill('Дополнительная часть');
  await owner.getByLabel('Количество по позиции 2').fill('2');
  await owner.getByLabel('Цена за изделие по позиции 2, ₽').fill('150');
  await owner.getByRole('button', { name: 'Отправить предложение', exact: true }).click();
  await expect(owner.getByText(/Версия 1/)).toBeVisible();
  await guest.goto(draftPath);
  await expect(guest.getByText(/Основная часть · 1 шт./)).toBeVisible();
  await expect(guest.getByText(/Дополнительная часть · 2 шт./)).toBeVisible();
  await guest.getByRole('button', { name: 'Согласовать предложение' }).click();
  await expect(guest.getByText(/Дополнительная часть · 2 шт./)).toBeVisible();
  await context.close();
  await guestContext.close();
});

test('корзина сохраняет разные модели, оператор проходит брак и повтор', async ({ browser, request }, info) => {
  const owner = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const guest = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const operator = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const suffix = randomUUID().slice(0, 8);
  const { slug, token } = await signUp(owner, request, 'cart-' + suffix, 'QA корзина');
  await owner.screenshot({ path: info.outputPath('setup-1440.png') });
  await publish(owner);

  await guest.goto(`/order/${slug}/new`);
  await guest.getByLabel('3D-модель', { exact: true }).setInputFiles({ name: 'first.obj', mimeType: 'application/octet-stream', buffer: box(12, 14, 8) });
  await guest.getByLabel('Количество', { exact: true }).fill('3');
  await guest.getByRole('button', { name: 'Добавить изделие' }).click();
  await guest.getByLabel('3D-модель', { exact: true }).setInputFiles({ name: 'second.obj', mimeType: 'application/octet-stream', buffer: box(22, 16, 5) });
  await guest.getByLabel('Пожелание по цвету').fill('Синий');
  await guest.getByLabel('Как к вам обращаться').fill('QA клиент');
  await guest.getByLabel('Телефон или почта').fill('qa@example.test');
  await guest.reload();
  await expect(guest.getByRole('heading', { name: 'first.obj' })).toBeVisible();
  await expect(guest.getByRole('heading', { name: 'second.obj' })).toBeVisible();
  await expect(guest.getByLabel('Как к вам обращаться')).toHaveValue('QA клиент');
  await guest.context().setOffline(true);
  await expect(guest.getByText('Нет интернета. Корзина доступна на этом устройстве.')).toBeVisible();
  await expect(guest.getByRole('button', { name: 'Продолжить к оформлению' })).toBeDisabled();
  await guest.context().setOffline(false);
  await guest.screenshot({ path: info.outputPath('cart-restored-390.png'), fullPage: true });
  await guest.getByRole('button', { name: 'Продолжить к оформлению' }).click();
  await expect(guest).toHaveURL(/\/track\/[0-9a-f-]{36}/);
  const id = new URL(guest.url()).pathname.split('/').at(-1)!;
  await guest.getByRole('button', { name: 'Отправить заявку в студию', exact: true }).click();
  await expect(guest.getByRole('heading', { name: /^Заявка №/ })).toBeVisible();
  const base = `/v1/studios/${slug}`;
  const created = await api<Contract['RequestView']>(request, base + '/requests/' + id, token);
  expect(created.positions?.map(item => [item.name, item.quantity, item.color])).toEqual([['first.obj', 3, null], ['second.obj', 1, 'Синий']]);

  const email = `operator-${suffix}@example.test`;
  await owner.goto(`/space/${slug}/employees`);
  await owner.getByLabel('Почта сотрудника (необязательно)').fill(email);
  await owner.getByRole('button', { name: 'Создать ссылку' }).click();
  const invite = await owner.getByLabel('Ссылка на приглашение').inputValue();
  await operator.goto(invite);
  await operator.getByRole('button', { name: 'Регистрация', exact: true }).click();
  await operator.getByLabel('Почта', { exact: true }).fill(email);
  await operator.getByLabel('Пароль', { exact: true }).fill(randomUUID());
  await operator.getByRole('button', { name: 'Создать аккаунт' }).click();
  await verifyEmail(request, email);
  await operator.getByRole('button', { name: 'Проверить подтверждение' }).click();
  await operator.getByRole('button', { name: 'Принять приглашение' }).click();
  await expect(operator).toHaveURL(/\/production$/);

  const printer = await api<Contract['PrinterView']>(request, base + '/printers', token, { method: 'POST', data: { name: 'QA принтер', technology: 'fdm' } }, 201);
  const material = await api<Contract['MaterialView']>(request, base + '/materials/with-stock', token, {
    method: 'POST', data: { name: 'QA PLA', unit: 'g', unit_cost_cents: 500, initial_stock: '100' },
  }, 201);
  const order = await api<Contract['OrderView']>(request, base + '/orders', token, {
    method: 'POST', data: { title: 'QA изготовление', quantity: 1, unit_price_cents: 50000 },
  }, 201);
  await api(request, base + '/jobs', token, { method: 'POST', data: { order_id: order.id, printer_id: printer.id } }, 201);
  const transition = base + '/orders/' + order.id + '/transitions';
  const planned = await api<Contract['OrderView']>(request, transition, token, { method: 'POST', data: { status: 'planned', revision: order.revision } });
  await api(request, transition, token, { method: 'POST', data: { status: 'production', revision: planned.revision } });
  await operator.reload();
  await operator.getByRole('button', { name: 'Начать выполнение', exact: true }).click();
  await operator.getByRole('button', { name: 'Зафиксировать брак', exact: true }).click();
  await operator.getByLabel('Время печати, мин').fill('7');
  await operator.getByLabel('Причина', { exact: true }).fill('Тестовый брак');
  await operator.getByLabel('Израсходованный материал').selectOption(material.id);
  await operator.getByLabel('Дополнительный расход').fill('2');
  await operator.locator('form').getByRole('button', { name: 'Зафиксировать брак', exact: true }).click();
  await operator.getByRole('button', { name: 'Повторить печать', exact: true }).click();
  await operator.getByRole('button', { name: 'Начать выполнение', exact: true }).click();
  await operator.getByRole('button', { name: 'Передать на контроль', exact: true }).click();
  await operator.locator('form').getByRole('button', { name: 'Передать на контроль', exact: true }).click();
  await operator.getByRole('button', { name: 'Завершить задание', exact: true }).click();
  await operator.locator('form').getByRole('button', { name: 'Завершить задание', exact: true }).click();
  await operator.goto(`/space/${slug}/orders/${order.id}`);
  await operator.getByRole('button', { name: 'Передать на контроль', exact: true }).click();
  await operator.getByRole('button', { name: 'Готов к выдаче', exact: true }).click();
  await operator.getByRole('button', { name: 'Подтвердить выдачу', exact: true }).click();
  await expect(operator.getByText('Выдан', { exact: true })).toBeVisible();
  await operator.reload();
  await expect(operator.getByText('Выдан', { exact: true })).toBeVisible();
  await measure(operator);
  await operator.screenshot({ path: info.outputPath('production-390.png'), fullPage: true });
  const saved = await api<Contract['OrderView']>(request, base + '/orders/' + order.id, token);
  expect(saved.actual_cost_cents).toBe(1000);
  await Promise.all([owner.close(), guest.close(), operator.close()]);
});

test('Smart Inventory: поступление, паспорт, камера и мобильное взвешивание', async ({ browser, request }, info) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const { slug, token } = await signUp(page, request, 'inv-' + randomUUID().slice(0, 8), 'ENOT · Склад проверки');
  const studio = `/v1/studios/${slug}`;
  const warehouse = `/space/${slug}/warehouse`;
  const material = await api<Contract['MaterialView']>(request, studio + '/materials', token, {
    method: 'POST', data: { name: 'PLA чёрный', unit: 'g', unit_cost_cents: 90 },
  }, 201);
  const printer = await api<Contract['PrinterView']>(request, studio + '/printers', token, {
    method: 'POST', data: { name: 'Bambu Lab A1 mini', technology: 'fdm' },
  }, 201);
  const inventory = studio + '/inventory';
  await api(request, inventory + '/suppliers', token, { method: 'POST', data: { name: 'Поставщик стенда' } }, 201);
  await page.goto(warehouse + '/receipts');
  await page.getByLabel('Импорт CSV или Excel (.xlsx)', { exact: true }).setInputFiles({
    name: 'warehouse.csv', mimeType: 'text/csv',
    buffer: Buffer.from(`material,name,initial,count,purchase_cents,brand,color,tare_g\n${material.id},PLA чёрный · стенд,1000,2,90000,REC,Чёрный,210\n`),
  });
  await expect(page.getByRole('heading', { name: 'Позиции документа' })).toBeVisible();
  await page.getByLabel('Документ или номер закупки').fill('Синтетическая закупка ENOT');
  await page.getByLabel('Поставщик', { exact: true }).selectOption({ label: 'Поставщик стенда' });
  await page.getByRole('button', { name: 'Подтвердить приход', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Записано 2 ед.' })).toBeVisible();
  await page.goto(warehouse);
  await expect(page.getByText('Стоимость запасов')).toBeVisible();
  await measure(page);
  await page.screenshot({ path: info.outputPath('inventory-overview-1440.png'), type: 'png', fullPage: true });

  const units = await api<{ items: { id: string; reserved: string }[] }>(request, inventory + '/units', token);
  expect(units.items).toHaveLength(2);
  const selected = units.items[0];
  const unitPath = warehouse + '/' + selected.id;
  await page.goto(unitPath);
  const qr = page.getByRole('img', { name: 'QR-код материала' });
  await expect(qr).toBeVisible();
  const pixels = (await qr.getAttribute('src'))!;
  await page.addInitScript(encoded => {
    const devices = navigator.mediaDevices;
    devices.getUserMedia = async () => {
      const image = new Image();
      image.src = encoded;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = image.naturalWidth + 64;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 32, 32);
      const stream = canvas.captureStream(10);
      const tick = window.setInterval(() => {
        if (stream.getVideoTracks().every(track => track.readyState === 'ended')) window.clearInterval(tick);
        ctx.drawImage(image, 32, 32);
      }, 100);
      return stream;
    };
  }, pixels);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(warehouse);
  await page.getByRole('button', { name: 'Сканировать камерой' }).click();
  await expect(page).toHaveURL(new RegExp(selected.id + '$'));
  await expect(page.getByRole('heading', { name: 'PLA чёрный · стенд', exact: true })).toBeVisible();
  await page.getByLabel('Вес брутто, г').fill('910');
  await page.getByLabel('Причина взвешивания').fill('Контрольный замер');
  await page.getByRole('button', { name: 'Записать взвешивание' }).click();
  await expect(page.getByText('Контрольный замер')).toBeVisible();
  await expect(page.getByText('700 г', { exact: true })).toBeVisible();
  await page.getByLabel('Принтер', { exact: true }).selectOption(printer.id);
  await page.getByLabel('Слот подачи').fill('AMS A1');
  await page.getByRole('button', { name: 'Подтвердить установку' }).click();
  await expect(page.getByText('Bambu Lab A1 mini · AMS A1')).toBeVisible();
  await measure(page);
  await page.screenshot({ path: info.outputPath('inventory-passport-390.png'), fullPage: true });
  await page.setViewportSize({ width: 320, height: 844 });
  await measure(page);
  const guest = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await guest.goto(unitPath);
  await expect(guest.getByRole('heading', { name: 'Кабинет студии' })).toBeVisible();
  await expect(guest.getByText('PLA чёрный · стенд')).toHaveCount(0);
  await guest.close();
  await context.close();
});
