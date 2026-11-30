# Контракты ENOT Order, Space и Cloud

Контракты сверены с маршрутами и компонентами `app.mjs`, `order.mjs`, `space.mjs`, `cloud.mjs`, `session.mjs` и UI-библиотекой в [PR №3](https://github.com/Enot3D/EnotSpace/pull/3). Типы запросов и ответов генерируются из Pydantic в `/openapi.json`.

В таблице **Public** означает `/v1/public/{slug}`, **Studio** означает `/v1/studios/{slug}`. Идентификаторы UUID. Денежные поля `*_cents` передают целые копейки RUB, количество материала передаётся десятичной строкой в `g`, `ml` или `pcs`. Периоды используют RFC 3339 со смещением и полуоткрытые интервалы `[start, end)`. Точки финансового графика агрегируются по дню UTC.

| Экран TASK-003 | Контракт |
| --- | --- |
| `#order` | Public `POST /files?filename=…`, `GET /files/{id}`, `POST /requests`, `GET /requests/{id}`, `GET /requests/{id}/quotes`, `POST /quotes/{id}/accept`; статус заказа в `GET /orders/{id}` |
| `#catalog` | Public `GET /catalog`. В заявку передать `kind=catalog` и `catalog_id` |
| `#how`, `#contact` | Public `GET /storefront` для отображаемых контактов и информации студии |
| `#space` | Studio `GET /dashboard`, `GET /me`, `GET /notifications` |
| `#inbox` | Studio `GET /requests?status=received`, `GET /requests/{id}`, `PUT /requests/{id}/review`, `GET /requests/{id}/files` |
| `#orders`, `#order-detail/1047` | Studio `GET /orders`, `GET/PUT /orders/{uuid}`, `POST /orders/{uuid}/transitions`, `GET /jobs?order_id=…`, `GET/POST /orders/{uuid}/payments`. Значение 1047 в прототипе иллюстративное |
| `#calculator` | Studio `POST /requests/{id}/quotes` создаёт снимок ручной сметы. `GET /requests/{id}/quotes` возвращает версии |
| `#production`, `#queue` | Studio `GET/POST /jobs`, `POST /jobs/{id}/transitions`, `GET/POST /jobs/{id}/materials` |
| `#calendar` | Studio `GET /jobs?start=…&end=…`, поле `scheduled_at` при создании задания |
| `#printers` | Studio `GET/POST /printers`, `PUT /printers/{id}` |
| `#warehouse` | Studio `GET/POST /materials`, `PUT /materials/{id}`, `GET/POST /materials/{id}/movements` |
| `#catalog-space` | Studio `GET/POST /catalog`, `PUT /catalog/{id}` |
| `#clients` | Studio `GET/POST /clients`, `PUT /clients/{id}` |
| `#finance`, `#analytics` | Studio `GET/POST /expenses`, `GET/POST /orders/{id}/payments`, `GET /dashboard`, `GET /finance/timeline` |
| `#employees` | Studio `GET/POST /members`, `PUT /members/{id}`. Приглашение назначает роль проверенному Firebase UID |
| `#settings`, `#storefront` | Studio `GET/PUT /storefront`, `GET /audit`, публичный предпросмотр через Public `GET /storefront` |
| `#cloud` | `GET /v1/studios` возвращает студии владельца. Сотрудники открывают выданный slug и проверяют его через Studio `GET /me` |
| `#pricing`, `#subscription` | `GET /v1/plans`, Studio `GET /subscription`. Пилотный план возвращает лимиты и отсутствие утверждённой публичной цены |
| `#register`, `#onboarding` | Firebase Auth с подтверждённой почтой, `POST /v1/studios`, Studio `PUT /storefront` |
| `#system`, `#icons` | Статические компоненты дизайн-системы |

## Авторизация и ошибки

К публичным данным витрины и тарифа можно обращаться без токена. Все приватные действия принимают `Authorization: Bearer <Firebase ID token>`. Для первой заявки браузер может использовать Firebase Anonymous Auth. Для доступа с другого устройства клиент привязывает постоянный способ входа к тому же Firebase UID. Смена UID лишает новый аккаунт прежнего клиентского доступа. Сотрудники проходят проверку членства и активной роли на сервере.

Для повторов храните один `Idempotency-Key` на логическое действие. Успешная команда и её ответ записываются в той же транзакции. Ключ привязан к студии, UID, текущей роли, действию и содержимому запроса. При новом действии используйте новый ключ. После `revision_conflict` загрузите актуальную карточку. Во время редактирования передаётся `revision`, при согласовании сметы — `request_revision` из текущей заявки. Новый ключ при сетевом повторе может создать второе самостоятельное действие.

Ошибки имеют форму `{"detail":{"code":"…"}}`. `401` требует актуальной сессии, `403` означает блокировку или запрет действия, `404` скрывает чужой ресурс, `409` означает конфликт состояния, `422` содержит коды полей без введённых значений, `429` и временные `503` допускают повтор с прежним ключом. Пагинация использует `limit` 1–100 и `offset`. Финансовые поля отсутствуют в ответе роли, которой они недоступны.

## Загрузка и заявка

1. Передать файл необработанными байтами с `Content-Type: application/octet-stream`. Допускаются STL, OBJ, 3MF, PNG, JPEG и PDF. Дождаться `ready` через `GET /files/{id}` или прикрепить файл в статусе `pending` и показать проверку.
2. Создать заявку с `kind` (`model`, `reference`, `catalog`, `brief`), пользовательскими `priority`, `load`, `detail`, `color`, `quantity`, `comment` и `asset_ids`. Новый клиент передаёт `customer`. Для ответственной детали передать `responsible_part: true`.
3. При `rejected` загрузить новый файл и передать его ID вместе с текущей ревизией в `POST /requests/{id}/files/attach`. Имена файлов и комментарии выводить как текст.
4. Владелец или администратор отправляет проверенную смету. Технические параметры идут в `lines[].technical` и сохраняются отдельно от предпочтений. Заказчик получает сумму и срок, согласовывает доступную версию и получает ID заказа.
5. Для скачивания получить ссылку `POST /files/{id}/download-link`. Вызвать возвращённый URL через `fetch` с токеном того же UID. Ссылка действует 60 секунд. Скачивание повторно проверяет членство и принадлежность ресурса.
