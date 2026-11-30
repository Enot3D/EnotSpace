# ENOT Space 2.0 Backend

FastAPI, PostgreSQL 17, SQLAlchemy 2 Core, Alembic, Pydantic, Redis и приватное S3-хранилище. API и воркер запускаются из одного образа. Firebase Auth предоставляет идентификатор пользователя. Роли студии определяет PostgreSQL.

## Локальный запуск

Требуются Docker с Compose v2 и OpenSSL. Запускайте из каталога `backend/`.

```bash
sh ops/local-env.sh
docker compose up -d --build --wait
curl --fail http://127.0.0.1:8000/readyz
docker compose exec api python -m enot.local_smoke
```

Первое включение может занять несколько минут, пока устанавливается Firebase CLI. Скрипт создания секретов сохраняет существующий `.env`. Compose поднимает PostgreSQL, Redis, SeaweedFS и локальный Firebase Auth Emulator для проекта `demo-enot`. Одноразовые сервисы выполняют миграцию и создают закрытый bucket. Smoke-сценарий создаёт синтетическую студию, загружает и скачивает модель через воркер и проходит заявку, согласование со стороны студии и заказчика, производство, резерв, расход, оплату и расчёт прибыли. Он выводит суммы в копейках и slug студии. `docker compose down` останавливает сервисы и сохраняет данные в томах.

- [Swagger UI](http://127.0.0.1:8000/docs)
- [OpenAPI JSON](http://127.0.0.1:8000/openapi.json)
- [Контракты экранов TASK-003](../docs/backend/api-contracts.md)
- [Импорт, проверка и откат](../docs/backend/firebase-migration.md)
- [Архитектура, QA и Railway](../docs/backend/task-004-report.md)

### Запуск с собственными сервисами

Установите Python 3.12, uv и `libseccomp2` для воркера на Linux. В пустой БД создайте групповую роль `enot_runtime NOLOGIN NOBYPASSRLS` и отдельный runtime-логин без права владения таблицами, выдайте ему членство в `enot_runtime`. Систему миграций запускайте под отдельным логином с правом создания объектов в `public`. Compose выполняет этот шаг с помощью `ops/init-role.sh`.

```bash
uv sync --locked
uv run alembic upgrade head
uv run uvicorn enot.main:app --host 127.0.0.1 --port 8000 --no-access-log
# Во втором терминале с теми же runtime-переменными
uv run python -m enot.worker
```

| Переменная | Назначение |
| --- | --- |
| `ENOT_MIGRATION_DATABASE_URL` | DSN владельца схемы для Alembic. Формат `postgresql+psycopg://…` |
| `ENOT_DATABASE_URL` | DSN ограниченного runtime-логина |
| `ENOT_REDIS_URL` | Redis для лимитов запросов |
| `ENOT_FIREBASE_PROJECT_ID` | Проект Firebase Auth. В staging задайте отдельный проект и Application Default Credentials |
| `GOOGLE_APPLICATION_CREDENTIALS` | Путь к смонтированным учётным данным Firebase Admin, если ADC не выдаются инфраструктурой |
| `ENOT_ORIGINS` | JSON-массив разрешённых web origins |
| `ENOT_S3_ENDPOINT`, `ENOT_S3_REGION`, `ENOT_S3_BUCKET` | S3 endpoint, регион и имя приватного bucket |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Учётные данные S3 при отсутствии роли поставщика. Временные credentials включают session token |
| `ENOT_FILE_LINK_SECRET` | Случайный секрет от 32 байт, одинаковый на всех репликах API |
| `ENOT_MAX_UPLOAD_BYTES` | Максимум 25 МиБ по умолчанию, допускается не более 50 МиБ |
| `FIREBASE_AUTH_EMULATOR_HOST`, `ENOT_ALLOW_FIREBASE_EMULATOR` | Только локальный стенд. Приложение отвергает переменную эмулятора без явного включения |

### Тесты

```bash
uv run ruff check .
uv run ruff format --check .
uv run pytest -q
```

Для полного прогона экспортируйте `ENOT_TEST_DATABASE_URL`, `ENOT_TEST_REDIS_URL` и `ENOT_TEST_FIREBASE_HOST` для локальных одноразовых сервисов. Выполните `alembic upgrade head` перед тестами. Integration-тесты создают собственные синтетические студии. S3 подменяется совместимым эмулятором Moto. Workflow [ENOT Backend](../.github/workflows/backend.yml) создаёт сервисы для проверок PR.

## Анализ и слайсинг

[TASK-005](../docs/backend/task-005-engineering.md) описывает API, профили, формулу,
примеры расчёта и изолированный сервис `enot.engineering.worker`.
