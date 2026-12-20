# Tiding

**Чтобы не забыть вернуться к важному.**

Tiding помогает переписываться и не забывать о сообщениях, которые требуют внимания. Если не можете ответить сразу, выберите «Вернуться позже». Сообщение можно сохранить без срока или поставить себе напоминание. Когда будете готовы, откройте исходное сообщение прямо из раздела «Требует внимания». Собеседник не видит ни отметку, ни напоминание.

[Открыть Tiding](https://tidingm.ru/app/) · [Локальный запуск](#локальный-запуск) · [Архитектура](#архитектура)

## Попробовать на двух аккаунтах

1. Подрядчик отправляет заказчику в личном чате PDF со сметой и фото материала.
2. Заказчик открывает фото в чате, скачивает PDF и ставит напоминание на сообщение со сметой. Позже он открывает исходное сообщение из раздела «Требует внимания» и нажимает «Готово».
3. Отключите сеть у заказчика. Пока он офлайн, подрядчик отправляет два сообщения. После переподключения проверьте, что каждое сообщение появилось в истории ровно один раз и оба идут в порядке отправки.

## Локальный запуск

Для личного чата с реальными Auth, History и Chat нужен Docker с Compose v2 и Linux-контейнерами. Склонируйте репозиторий и из его корня запустите изолированный стенд Playwright:

```bash
git clone https://github.com/messenger-go-team/messenger.git
cd messenger
docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml up -d --build --wait --wait-timeout 120
docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml port gateway 8080
```

Вторая команда выведет адрес вида `127.0.0.1:49153`. Откройте `http://<адрес>/app/` в двух отдельных профилях браузера, зарегистрируйте два аккаунта и обменяйтесь сообщениями. Здесь одна реплика Chat и временная PostgreSQL; это стенд для базового сценария, не копия production. Остановить его: `docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml down`. [Стенд Playwright](docs/qa/playwright-ci.md#локальный-прогон) · [Веб-клиент с Vite и моками](web/README.md#локальный-запуск) · [Локальная инфраструктура](deploy/README.md)

## Архитектура

Веб-клиент написан на React, а серверная часть состоит из трёх Go-сервисов: Auth, Chat и History. Auth отвечает за вход, сессии и контакты. Chat держит WebSocket-подключения, а Redis передаёт события между его репликами. History сохраняет переписку в PostgreSQL и хранит оригиналы вложений в файловом томе. В первом публичном релизе две реплики Chat работали на одном VPS: они распределяют подключения, но не защищают от отказа всего сервера.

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

- **Nginx.** [Внешний слой](deploy/production/edge-route.conf) принимает HTTPS и WSS и отдаёт `/app/`. [Внутренний слой](deploy/production/nginx.conf) направляет API к сервисам и распределяет новые WebSocket-подключения между репликами Chat. При отказе до открытия сокета запрос может перейти на вторую реплику.
- **Сообщения.** Chat вызывает History по gRPC. History записывает сообщение и его порядковый номер в PostgreSQL. После записи Chat подтверждает отправку, а Redis Pub/Sub передаёт событие между репликами. Подтверждение записи не равно прочтению. После разрыва клиент догружает сообщения из истории.
- **Фото.** Браузер отправляет файл по HTTPS через оба Nginx в History. Оригинал хранится в файловом томе. Метаданные и миниатюра, если она создана, хранятся в PostgreSQL. Через WebSocket передаётся идентификатор вложения, а не файл.

## Выкладка и проверки

- **Production:** первый публичный релиз состоялся 18 декабря 2026 года. На [tidingm.ru](https://tidingm.ru/app/) развернули сборку [`0bb01db`](https://github.com/messenger-go-team/messenger/commit/0bb01db2306223b0479f33ef9502f599d989fdff).
- **Staging:** на `0bb01db` прошла [автоматическая проверка выката](https://github.com/messenger-go-team/messenger/actions/runs/50307656790/job/155177559709). Это не ручная приёмка.
- **Ручная приёмка:** на предыдущей сборке `f06235e` результат [18 PASS / 2 BLOCKED](https://github.com/messenger-go-team/messenger/pull/271). Обновление установленной PWA на Windows и [целевая нагрузка](https://github.com/messenger-go-team/messenger/issues/241) ещё не подтверждены. [Задача #219](https://github.com/messenger-go-team/messenger/issues/219) остаётся открытой.

## Документация проекта

- Требования и границы этапов: [SPEC](docs/SPEC.md).
- Контракты API: [REST, WebSocket и gRPC](api/README.md).
- Сервисы Go и веб-клиент: [Backend](services/README.md) · [Frontend](web/README.md).
- Окружения и проверки: [Деплой](deploy/README.md) · [Production runbook](deploy/production/README.md) · [CI](docs/ci.md) · [Нагрузочные замеры](docs/load-report.md).
- Участие в проекте: [Правила](CONTRIBUTING.md) · [Команда](docs/team.md).
- Лицензия: [MIT](LICENSE).
