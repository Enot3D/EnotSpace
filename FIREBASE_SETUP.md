# Firebase для ENOT Space

Локальные проверки используют проект `demo-enot-space` в Firebase Auth и
Firestore Emulator. Установите Node.js 22 и Java 21. Из корня репозитория:

```bash
npm ci
npm --prefix telegram-bot ci
npm run test:security
```

Для ручного стенда запустите Auth и Firestore Emulator с тем же demo-проектом
и используйте [настройки сервера](telegram-bot/README.md). Регистрация доступа
требует отдельного документа `users/{uid}` с подтверждёнными `orgId`,
`active: true` и ролью. Заказы и остальная история по-прежнему хранятся в
`organizations/{orgId}`. В клиенте чтение доступно только для собственного
профиля. Доступ к данным выполняет сервер по проверенному Firebase-токену.

Для изолированного Firebase-проекта задайте при сборке публичные параметры
`REACT_APP_FIREBASE_PROJECT_ID`, `REACT_APP_FIREBASE_AUTH_DOMAIN`,
`REACT_APP_FIREBASE_API_KEY`, `REACT_APP_FIREBASE_APP_ID` и
`REACT_APP_WORKSPACE_API_URL`. Проверьте принадлежность API и приложения одному
Firebase-проекту. Порядок переноса профилей, проверки, переключения и отката
описан в [плане обновления](docs/security/rollout.md).
