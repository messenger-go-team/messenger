# Tiding

Tiding — командный веб-мессенджер на Go и React для личной переписки. Сообщения доставляются в реальном времени по WebSocket, а история сохраняется в PostgreSQL.

Публичный адрес: [tidingm.ru/app/](https://tidingm.ru/app/). Обновление от **18 декабря 2026 года** описывает релизный кандидат [`0bb01db`](https://github.com/messenger-go-team/messenger/commit/0bb01db2306223b0479f33ef9502f599d989fdff). [Выкат на staging](https://github.com/messenger-go-team/messenger/actions/runs/50307656790/job/155177559709) подтвердил этот SHA у веб-клиента, Auth, History и обеих реплик Chat. Автоматический smoke прошёл; это не итог ручной приёмки. Статус публичного выката и сверку production-реплик ведём отдельно в [#220](https://github.com/messenger-go-team/messenger/issues/220).

## Что есть в сборке

- Регистрация, вход, контакты, фото профиля и личные чаты.
- Переписка в реальном времени, статусы доставки и прочтения, поиск по сообщениям и догрузка истории после переподключения.
- «Вернуться позже»: сохранить сообщение, открыть его из списка «Требует внимания» и завершить запись.
- Фото и файлы в личных чатах, миниатюры новых поддерживаемых фото и просмотр оригинала по нажатию. При включённых загрузках: до трёх файлов, до 10 МиБ на файл и до 30 МиБ на сообщение при стандартных настройках.
- Адаптивный веб-клиент для телефона, планшета и компьютера. Установка как PWA и Web Push в поддерживаемых браузерах при настроенном сервере и разрешении пользователя.

Групповые чаты не входят в этот сценарий. Требования и границы этапов: [SPEC](docs/SPEC.md).

## Сценарий показа

1. Войти в двух браузерных сессиях, найти собеседника и открыть личный чат.
2. Обменяться сообщениями, показать статусы доставки и прочтения. Найти сообщение поиском и, если фото включены на стенде, открыть фото из чата.
3. Сохранить сообщение через «Вернуться позже», открыть его из списка «Требует внимания» и завершить запись.
4. На одном клиенте кратко отключить сеть, отправить сообщение со второго и после переподключения показать, как первый догружает историю.

В [исходном плане #221](https://github.com/messenger-go-team/messenger/issues/221) указано 15 декабря 2026 года. [Сценарий на двух аккаунтах (#218)](https://github.com/messenger-go-team/messenger/issues/218) · [Репетиция и резервная запись (#222)](https://github.com/messenger-go-team/messenger/issues/222)

## Архитектура

Схема показывает production-конфигурацию кандидата `0bb01db`, а не результат проверки работающих контейнеров production. [Production Compose](deploy/production/compose.yaml) задаёт две реплики одного сервиса Chat на одном VPS, по одной копии Auth и History и общий Redis. Две реплики распределяют подключения, но не страхуют от отказа VPS.

```mermaid
flowchart TB
    Browser["Браузер"] -->|"HTTPS и WSS"| Edge["Внешний Nginx · TLS"]
    Edge -->|"/app/"| Web["React · веб-клиент"]
    Edge -->|"REST и WebSocket"| Ingress["Внутренний Nginx · маршрутизация"]
    Ingress -->|"Вход, сессии, контакты и аватары"| Auth["Auth"]
    Ingress -->|"/ws"| Chat1["Chat · реплика 1"]
    Ingress -->|"/ws"| Chat2["Chat · реплика 2"]
    Ingress -->|"Чаты, поиск, файлы и Вернуться позже"| History["History"]
    Chat1 -->|"gRPC"| History
    Chat2 -->|"gRPC"| History
    History -->|"Внутренний HTTP · пользователи"| Auth
    Auth -->|"SQL"| Postgres[("PostgreSQL")]
    History -->|"SQL"| Postgres
    History -->|"Оригиналы вложений"| Files[("Файловый том")]
    Chat1 <-->|"Pub/Sub и временные состояния"| Redis[("Redis")]
    Chat2 <-->|"Pub/Sub и временные состояния"| Redis
```

- **Nginx.** [Внешний слой](deploy/production/edge-route.conf) принимает HTTPS/WSS и отдаёт `/app/`. [Внутренний слой](deploy/production/nginx.conf) направляет API к сервисам и распределяет новые WebSocket-подключения между репликами Chat. При отказе до открытия сокета запрос может перейти на вторую реплику.
- **Chat и History.** Chat вызывает History по gRPC. History записывает сообщение и его порядковый номер в PostgreSQL. После записи Chat подтверждает отправку, а Redis Pub/Sub передаёт событие между репликами. Подтверждение записи не равно прочтению. После разрыва клиент догружает сообщения из истории.
- **Фото.** Браузер отправляет файл по HTTPS через оба Nginx в History. Оригинал хранится в файловом томе, метаданные и миниатюра, если она создана, — в PostgreSQL. Через WebSocket передаётся идентификатор вложения, а не файл.

## Локальный запуск

Для личного чата с реальными Auth, History и Chat нужен Docker с Compose v2 и Linux-контейнерами. Склонируйте репозиторий и из его корня запустите изолированный стенд Playwright:

```bash
git clone https://github.com/messenger-go-team/messenger.git
cd messenger
docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml up -d --build --wait --wait-timeout 120
docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml port gateway 8080
```

Вторая команда выведет адрес вида `127.0.0.1:49153`. Откройте `http://<адрес>/app/` в двух отдельных профилях браузера, зарегистрируйте два аккаунта и обменяйтесь сообщениями. Здесь одна реплика Chat и временная PostgreSQL; это стенд для базового сценария, не копия production. Остановить его: `docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml down`. [Стенд Playwright](docs/qa/playwright-ci.md#локальный-прогон) · [Веб-клиент с Vite и моками](web/README.md#локальный-запуск) · [Локальная инфраструктура](deploy/README.md)

## QA и нагрузка

| Проверка | Результат |
| --- | --- |
| [Приёмка MVP (#50)](docs/qa/reports/2026-11-29-t50-later-21/mvp-report.md) · [Этап 2 (#140)](docs/qa/reports/2026-12-09-t140-staging-f453fb9.md) · [Восстановление (#155)](docs/qa/reports/2026-12-09-t155-reliability.md) | Исторические результаты; датировка, SHA и границы проверок находятся в самих отчётах. |
| [Сводка этапа 3 (#157)](docs/qa/reports/2026-12-12-t157-reliability-regression.md) | Исторические результаты надёжности и регрессии по проверенным SHA. |
| [Поиск (#216)](docs/qa/reports/2026-12-10-t216-staging-search.md) | 12 из 12 на staging `4bba838`. |
| [Фото профиля (#212)](docs/qa/reports/2026-12-15-t212-avatar-checklist.md) | Чек-лист и локальная подготовка, не протокол ретеста на `0bb01db`. |
| [Финальная приёмка (#219)](https://github.com/messenger-go-team/messenger/issues/219#issuecomment-7829550076) | [Отчёт по `f06235e`](https://github.com/messenger-go-team/messenger/blob/c29f8b0e39cd34f395160901a5f7828afbea55ee/docs/qa/reports/2026-12-12-t219-release-readiness.md): 18 PASS, 2 BLOCKED. Не подтверждены обновление установленной PWA на Windows и целевая нагрузка; дефект [#417](https://github.com/messenger-go-team/messenger/issues/417) учтён отдельно. Результат не переносится на новый SHA. |
| [Нагрузочный отчёт k6 (#156)](docs/load-report.md) | На staging `90d347b` на одной реплике пройдены 250 WSS, 50 сообщений/с, p95 доставки 30 мс. Прогон на 500 WSS и 100 сообщениях/с остановлен из-за задержек. Цель NFR-1 остаётся неподтверждённой; повтор в [#241](https://github.com/messenger-go-team/messenger/issues/241). |
| [Проверка двух реплик (#418)](https://github.com/messenger-go-team/messenger/pull/418) | Изолированный тест: при всплеске с 40 параллельными попытками 1 884 из 2 000 подключений прошли, остальные получили 503, ответов 502 не было. Подтверждённые сообщения сохранились. Это не результат нагрузочной приёмки. |

## Документация проекта

- Контракты API: [REST, WebSocket и gRPC](api/README.md).
- Сервисы Go и веб-клиент: [Backend](services/README.md) · [Frontend](web/README.md).
- Окружения и проверки: [Деплой](deploy/README.md) · [Production runbook](deploy/production/README.md) · [CI](docs/ci.md).
- Участие в проекте: [Правила](CONTRIBUTING.md) · [Команда](docs/team.md).
- Лицензия: [MIT](LICENSE).
