# TASK-006B — запуск публичного staging

## Состояние площадок

Firebase-проект [enot-space-staging](https://console.firebase.google.com/project/enot-space-staging/authentication/providers) создан на Spark. Веб-приложение ENOT Space Staging Web зарегистрировано. Провайдеры Email/Password и Anonymous включены. Проект `enot-space` используется отдельно.

В подключённых аккаунтах Railway и Vercel отдельные проекты ENOT Space Staging пока отсутствуют. Пользователь ограничил Railway ресурсами в рамках действующей подписки. Для оценки доступности нужен остаток включённого потребления с учётом уже работающих проектов. [Railway Workspace Usage](https://docs.railway.com/projects/project-usage)

## Стоимость

| Ресурс | Расчёт при тестовой нагрузке | Оценка в месяц |
| --- | --- | --- |
| Railway compute | Суммарно 0,8–1,6 ГБ средней RAM и 0,10–0,35 vCPU в среднем. Тарифы $10 за ГБ RAM и $20 за vCPU в месяц | $10–23 |
| Railway storage и сеть | 1–2 ГБ volumes, 1–5 ГБ объектов, 3–10 ГБ исходящего трафика | $0,32–0,88 |
| Firebase Authentication | Spark, Email/Password и Anonymous | $0 в пределах квот |
| Vercel | В рамках действующего подходящего тарифа при свободной квоте. Если нужен отдельный Pro, базовая цена $20 в месяц | $0 дополнительных или $20 при новом Pro |

Ориентир для постоянно включённого Railway — **$11–25 в месяц до налогов**, включая запас на колебания. Для одного дня запуска compute при тех же средних показателях — **примерно $0,33–0,77** плюс сохраняемые volumes, bucket и egress. Это расчёт по предположениям, фактическое потребление нужно замерить после первого прогона. Railway засчитывает абонентскую плату в счёт потребления, поэтому остаток зависит от нагрузки всей рабочей области. Vercel Hobby допускает персональное или некоммерческое использование. [Railway Pricing](https://docs.railway.com/pricing) · [Storage Buckets Billing](https://docs.railway.com/storage-buckets/billing) · [Vercel Pricing](https://vercel.com/pricing) · [Vercel Terms](https://vercel.com/legal/terms) · [Firebase Authentication Limits](https://firebase.google.com/docs/auth/limits)

Владелец может открыть Railway → workspace `enot3d's Projects` → Settings → Usage и передать название плана, остаток включённого потребления и прогноз до конца периода. Снимок этого экрана подходит, реквизиты можно скрыть. Глобальный hard limit способен остановить другие проекты в этой же рабочей области, поэтому его изменение требует отдельного решения. Если остатка хватает только на короткую сессию, разумный первый запуск — согласованное окно с измерением потребления и последующей остановкой только тестовых сервисов. [Railway Cost Control](https://docs.railway.com/pricing/cost-control)

## Доступ Railway к Firebase Auth

Для браузера в Firebase → Project settings → General → Your apps → ENOT Space Staging Web скопируйте `apiKey`, `authDomain`, `projectId` и `appId` в одноимённые `NEXT_PUBLIC_FIREBASE_*` переменные Vercel. В Firebase → Authentication → Settings → Authorized domains добавьте фактический домен frontend после деплоя.

Серверу требуется Google ADC для проверки отзыва Firebase ID-токенов. Если автоматическая федерация Railway с Google Cloud недоступна, владелец выполняет один раз следующие шаги.

1. В [Google Cloud Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts?project=enot-space-staging) убедитесь, что выбран `enot-space-staging`. Создайте отдельный service account `enot-staging-api`.
2. В IAM назначьте ему **Firebase Authentication Viewer**. Эта роль включает `firebaseauth.users.get`.
3. Откройте service account → Keys → Add key → Create new key → JSON. Если это запрещено политикой организации, нужен администратор для настройки федерации или выдачи разрешённого ключа.
4. В Variables сервиса **только тестового API** в Railway установите sealed variable `ENOT_FIREBASE_SERVICE_ACCOUNT_JSON` с содержимым JSON и `ENOT_FIREBASE_PROJECT_ID=enot-space-staging`. Передавайте ключ напрямую в Railway, без чата, Git и frontend.

[Firebase Authentication IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/firebaseauth)

## Деплой и проверка

[Уже подготовленные настройки Railway, Vercel и Linux Worker](task-006-staging.md). Деплой привязывается к `integration/task-006-platform`. Для новой БД сначала создаются разделённые роли миграции и приложения, затем запускаются Alembic до `0005`, API, File Worker и Slicer Worker. Для CORS используется только фактический HTTPS-origin Vercel. Параметры S3 указывают на отдельный закрытый bucket. Проверяются `/readyz`, закрытая загрузка и скачивание с авторизацией. Для Slicer Worker выполните `python -m enot.engineering.worker --self-test` внутри Railway. Если проверка на Railway падает, используйте выделенный Linux Worker из инструкции, сохранив Bubblewrap и ограниченный доступ к данным.

После публикации зарегистрируйте владельца через `/cloud`, подтвердите email и наполните тестовую базу через `python -m enot.staging_demo --api <HTTPS-ORIGIN> --firebase-api-key <PUBLIC-WEB-KEY>` из каталога backend. Скрипт запросит токен сессии владельца тестового Firebase. Он создаёт отдельную студию с уникальным slug и проводит реальные API-операции. Bambu Lab A1 mini и Elegoo Saturn 4 Ultra 12K сохраняются без отметки о калибровке. Для слайсинга предусмотрен отдельно обозначенный виртуальный профиль PrusaSlicer. Скрипт загружает две разные модели, оформляет два подтверждённых заказа и делает тестовые записи об оплатах и расходах. Для раскладки STL в Smart Nesting выберите миллиметры.

Тестовая приёмка проводится по публичным адресам витрины, кабинета, `/cloud`, API и на двух разных аккаунтах студий. Клиент проверяет предварительный расчёт до отправки заявки. Владелец проверяет отправку нескольких позиций в одном предложении, размещение, сохранение после обновления и недоступность чужих данных. На телефоне проверяются загрузка, 3D-просмотр, подтверждение и меню. Браузерный сценарий в CI выполняется на изолированном контуре.

Черновик доступен своему клиенту. Студия получает заявку и уведомление после подтверждения. При наличии черновиков обратная миграция до 0004 отклонит старое ограничение статусов и оставит текущую транзакцию без изменений. Поиск основных списков выполняется сервером до пагинации. Списки выбора связанных записей пока загружают ограниченные выборки, автоматический SLA остаётся вне этапа.
