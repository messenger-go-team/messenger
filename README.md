# Tiding

Tiding - командный веб-мессенджер на Go и React для личной переписки. Сообщения доставляются в реальном времени по WebSocket, а история сохраняется в PostgreSQL.

**Показ руководителю практики - 15 декабря 2026 года.** Публичный адрес показа - [tidingm.ru](https://tidingm.ru/).

На 13 декабря публичный адрес отвечает HTTP 503. Финальное решение QA и SHA первого публичного релиза ожидаются. [Приёмка релизной сборки (#219)](https://github.com/messenger-go-team/messenger/issues/219) · [Публичный выкат (#220)](https://github.com/messenger-go-team/messenger/issues/220)

## Сценарий показа

1. Войти в двух браузерных сессиях, найти собеседника и открыть личный чат.
2. Обменяться сообщениями и показать, как меняются статусы доставки и прочтения.
3. Сохранить сообщение через «Вернуться позже», открыть его из списка «Требует внимания» и завершить запись.
4. На одном клиенте кратко отключить сеть, отправить сообщение со второго и после переподключения показать, как первый клиент догружает историю.

Поиск по сообщениям и фото профиля входят в сценарий после приёмки на выбранном SHA. Сценарий на двух аккаунтах и резервная запись ведутся в задачах #218 и #222. Ссылка на запись пока не опубликована в задаче. [Сценарий (#218)](https://github.com/messenger-go-team/messenger/issues/218) · [Репетиция и видео (#222)](https://github.com/messenger-go-team/messenger/issues/222)

## Архитектура показа

Схема соответствует подготовленному production Compose и маршруту публичного Nginx. Compose задаёт по одному контейнеру Auth, Chat, History, PostgreSQL и Redis. Число работающих контейнеров и SHA сборки предстоит подтвердить при публичной приёмке. [Production Compose](deploy/production/compose.yaml) · [Маршрут Nginx](deploy/production/edge-route.conf) · [Выкат (#220)](https://github.com/messenger-go-team/messenger/issues/220)

```mermaid
flowchart LR
    Browser["Браузер"] -->|"HTTPS и WSS"| Edge["Внешний Nginx · TLS"]
    Edge -->|"/app/"| Web["Веб-клиент"]
    Edge -->|"REST и WebSocket"| Ingress["Внутренний Nginx"]
    Ingress -->|"/auth/*, /me, /users/search, /contacts, фото"| Auth["Auth"]
    Ingress -->|"/ws"| Chat["Chat"]
    Ingress -->|"/chats, /later"| History["History"]
    Chat -->|"gRPC"| History
    History -->|"Внутренний HTTP · пользователи"| Auth
    Auth -->|"SQL"| Postgres[("PostgreSQL")]
    History -->|"SQL"| Postgres
    Chat <-->|"События, присутствие и набор текста"| Redis[("Redis")]
```

Auth ведёт учётные записи, сессии и контакты. Chat держит WebSocket-соединения и рассылает события. History сохраняет чаты, сообщения, позиции чтения и отложенные записи. На staging работа двух реплик Chat с общим Redis подтверждена отдельно. [Приёмка staging (#143)](https://github.com/messenger-go-team/messenger/issues/143#issuecomment-7325101322) · [Восстановление staging после k6](docs/load-report.md#условия-и-восстановление)

## Локальный запуск

Для личного чата с реальными Auth, History и Chat нужен Docker с Compose v2 и Linux-контейнерами. Склонируйте репозиторий и из его корня соберите изолированный стенд Playwright.

```bash
docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml up -d --build --wait --wait-timeout 120
docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml port gateway 8080
```

Вторая команда выведет адрес вида `127.0.0.1:49153`. Откройте `http://<адрес>/app/` в двух отдельных профилях браузера, зарегистрируйте два аккаунта и обменяйтесь сообщениями. Стенд использует временную PostgreSQL и одну реплику Chat. Чтобы завершить работу, выполните из корня репозитория `docker compose -p tiding-local-e2e -f qa/e2e/compose.yaml down`. [Стенд Playwright](docs/qa/playwright-ci.md#локальный-прогон)

Для разработки интерфейса с Vite и моками используйте инструкцию веб-клиента. Для настройки PostgreSQL и Redis отдельно от приложения используйте корневой Compose. [Веб-клиент](web/README.md#локальный-запуск) · [Локальная инфраструктура](deploy/README.md)

## QA и нагрузка

| Проверка | Результат |
| --- | --- |
| [Приёмка MVP (#50)](docs/qa/reports/2026-11-29-t50-later-21/mvp-report.md) | 91 из 91 кейсов по сводке прогонов, включая «Вернуться позже». |
| [Приёмка этапа 2 (#140)](docs/qa/reports/2026-12-09-t140-staging-f453fb9.md) | На `f453fb9` пройдены smoke и 18 из 18 проверок доставки, прочтения, присутствия и набора текста на трёх ширинах. |
| [Восстановление после отказов (#155)](docs/qa/reports/2026-12-09-t155-reliability.md) | 116 из 116 проверок на изолированном Compose `f453fb9`, браузерный smoke 10 из 10 на staging `5250602`. |
| [Нагрузочный отчёт k6 (#156)](docs/load-report.md) | На staging `90d347b` последняя пройденная ступень на одной реплике - 250 WSS, 50 сообщений/с, p95 доставки 30 мс. На 500 WSS и 100 сообщениях/с p95 вырос до 905,05 мс, серия остановлена. Цели 2 000 WSS на реплику и p95 ≤ 300 мс при ~200 сообщениях/с остаются неподтверждёнными. |
| [Надёжность и регрессия (#157)](https://github.com/messenger-go-team/messenger/issues/157) | Сводная приёмка этапа 3 открыта. |
| [Поиск по сообщениям (#216)](https://github.com/messenger-go-team/messenger/issues/216) | [Отчёт в PR #236](https://github.com/messenger-go-team/messenger/pull/236) подтверждает 11 из 12 сценариев на `0c7d451`. Переключение чата при активном запросе ждёт ретеста. |
| [Фото профиля (#212)](https://github.com/messenger-go-team/messenger/issues/212) | Веб-реализация и приёмка открыты. [Задача веб-клиента (#211)](https://github.com/messenger-go-team/messenger/issues/211) |
| [Финальная приёмка (#219)](https://github.com/messenger-go-team/messenger/issues/219) | Решение QA по конкретному кандидату в релиз ожидается. |

## Документация проекта

- Требования и этапы работы. [SPEC](docs/SPEC.md)
- Серверные и клиентские контракты. [REST, WebSocket и gRPC](api/README.md)
- Сервисы Go и веб-клиент. [Backend](services/README.md) · [Frontend](web/README.md)
- Подготовка окружений, проверки и работа над изменениями. [Деплой](deploy/README.md) · [CI](docs/ci.md) · [Правила участия](CONTRIBUTING.md) · [Команда](docs/team.md)
- Лицензия. [MIT](LICENSE)
