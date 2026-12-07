# Подготовка production

Файлы в этом каталоге подготавливают отдельный Compose-проект
`messenger-production`. Публичный выкат выполняется по задаче #220.

Compose публикует только внутренний ingress на `127.0.0.1:18081`.
PostgreSQL хранится в отдельном томе проекта, Redis доступен только в
отдельной сети Chat. Образы приложений задаются через `AUTH_IMAGE`,
`CHAT_IMAGE` и `HISTORY_IMAGE`. Перед запуском значения необходимо
получить из проверенного манифеста и закрепить по OCI digest.

Для Redis задайте отдельный случайный `REDIS_PASSWORD` в закрытом файле
окружения production с правами 0600. Используйте 64 строчных шестнадцатеричных
символа, чтобы пароль одинаково интерпретировался Redis и URL Chat. Redis
получает его через стандартный ввод конфигурации, а Chat - через `REDIS_URL`.
Не выводите развёрнутую конфигурацию Compose и переменные контейнеров в логи.

## Проверка комплекта

Из CI для принятого SHA нужно получить backend ZIP и web ZIP, а также
независимо получить digest каждого архива из метаданных соответствующего
артефакта GitHub Actions. Проверить, что оба запуска CI успешны и относятся
к одному SHA и ожидаемому репозиторию. Затем из корня репозитория запустить:

```bash
python3 deploy/production/verify-bundle.py \
  "$SHA" "$BACKEND_ZIP" "$BACKEND_ARTIFACT_DIGEST" \
  "$WEB_ZIP" "$WEB_ARTIFACT_DIGEST"
```

Скрипт сверяет оба ZIP с переданными digest, SHA манифеста и контрольные
суммы бинарников. Он печатает OCI-ссылки образов для Compose. Его результат
зависит от достоверности переданных метаданных. После загрузки каждого образа
нужно дополнительно сверить платформу и OCI-метку ревизии с `$SHA`, как это
делает staging-приёмник в [staging-ssh-receiver.sh](../staging-ssh-receiver.sh).

Для подготовки каталога релиза на VPS под учёткой `messenger-production`
запустите из Git checkout с доступным коммитом `$SHA`:

```bash
python3 deploy/production/prepare-images.py \
  "$SHA" "$BACKEND_ZIP" "$BACKEND_ARTIFACT_DIGEST" \
  "$WEB_ZIP" "$WEB_ARTIFACT_DIGEST" "$RELEASE_DIR"
```

Команда создаёт новый `$RELEASE_DIR`, загружает образы по проверенным digest,
проверяет метки ревизии и платформу, извлекает бинарники и копирует SQL
миграций из Git-объектов указанного SHA. В каталог попадают `images.env`,
`web.zip`, `REVISION`, `release-manifest.json`, `binaries/` и
`services/*/migrations/`. Манифест фиксирует SHA-256 подготовленных файлов.
Каталог
публикуется после успешной проверки всех трёх образов. Для закрытых пакетов
учётке нужен собственный токен GHCR с правом чтения. Токен передаётся в
`docker login --password-stdin` через защищённый канал и хранится в приватном
Docker config. Не используйте учётные данные staging.

До загрузки и после неё команда повторно получает метаданные GitHub Actions,
используя селекторы staging CD. Она проверяет успешные Go CI и Frontend CI
для запрошенного SHA и сравнивает переданные digest с метаданными выбранных
артефактов. Изменение результатов CI или метаданных во время подготовки
останавливает операцию. Для выбора версии отдельно требуется приёмка QA.

Frontend CI публикует сборку с профилем staging. Его настройки в репозитории
используют `/app/` и относительные адреса API и WebSocket. Перед выпуском
нужно проверить именно выбранный CI-артефакт и принять этот SHA на staging.

## Первое заполнение и запуск

Администратор готовит отдельную учётную запись `messenger-production`, её
rootless Docker и приватный каталог `~/messenger-production`. Файл
`secrets.env` с правами 0600 содержит независимые `POSTGRES_PASSWORD`,
`AUTH_DB_PASSWORD`, `HISTORY_DB_PASSWORD`, `AUTH_INTERNAL_TOKEN`, `JWT_SECRET`,
`REDIS_PASSWORD`, `AUTH_DATABASE_URL` и `HISTORY_DATABASE_URL`. Пароли ролей
имеют по 64 шестнадцатеричных символа. DSN используют роли `production_auth`
и `production_history`, хост `postgres` и БД `messenger_production`.

Следующие команды выполняются на VPS под учёткой `messenger-production` из
каталога checkout, после подготовки `$RELEASE_DIR` и отдельных секретов.
Они проверяют Compose, поднимают новую PostgreSQL и ждут её healthcheck:

```bash
docker compose --project-name messenger-production --env-file ~/messenger-production/secrets.env \
  --env-file "$RELEASE_DIR/images.env" -f deploy/production/compose.yaml config --quiet
docker compose --project-name messenger-production --env-file ~/messenger-production/secrets.env \
  --env-file "$RELEASE_DIR/images.env" -f deploy/production/compose.yaml up -d --wait postgres
```

До первой миграции проверьте, что база новая и пуста, и сохраните её копию.
Примените только проверенный и принятый QA комплект:

```bash
python3 deploy/production/migrate-empty.py "$RELEASE_DIR"
```

Команда откажется работать, если в БД есть пользовательские таблицы или
запущен любой сервис приложения. Перед миграцией она сверяет содержимое
каталога релиза и ревизии локальных образов. Она применяет миграции и создаёт роли с
необходимыми правами. Если миграция завершилась ошибкой, проверьте версии и
признак `dirty` обеих схем перед дальнейшими действиями. Обновление рабочей
БД и откат схемы выполняются по отдельной согласованной процедуре.

После миграций на VPS под учёткой `messenger-production` из каталога checkout
запустите сервисы с проверенными образами:

```bash
docker compose --project-name messenger-production --env-file ~/messenger-production/secrets.env \
  --env-file "$RELEASE_DIR/images.env" -f deploy/production/compose.yaml \
  up -d --no-deps --no-build --pull never --wait auth history chat
docker compose --project-name messenger-production --env-file ~/messenger-production/secrets.env \
  --env-file "$RELEASE_DIR/images.env" -f deploy/production/compose.yaml \
  up -d --no-deps --no-build --pull never --wait ingress
```

Для этих сервисов статус `running` сам по себе не подтверждает готовность.
Из внутреннего ingress проверьте `/readyz` каждого из `auth:8080`,
`history:8080` и `chat:8080`, затем сверяйте ID контейнерных образов с
digest и ревизией выбранного комплекта. Проверьте аутентификацию Redis.
После проверки создайте и проверьте копию уже мигрированной БД.

Для веб-сборки администратор создаёт отдельные каталоги
`/var/lib/messenger/acme/production-web` и `production-web/releases`,
принадлежащие `messenger-production` и доступные Nginx на чтение. Внутри
контейнера внешнего Nginx этот путь доступен как
`/var/www/acme/production-web`. Под учёткой `messenger-production` из
checkout установите проверенный `web.zip`:

```bash
python3 deploy/staging-web.py install /var/lib/messenger/acme/production-web \
  "$SHA" "${WEB_ARTIFACT_DIGEST#sha256:}" "$RELEASE_DIR/web.zip"
```

Установщик проверяет digest и структуру архива, публикует неизменяемые
assets и возвращает относительный путь `releases/...`. Создайте `current` как
относительную ссылку на этот путь. При замене веб-версии подготовьте новую
ссылку и переименуйте её атомарно. Пока используется режим обслуживания,
этот каталог не выдаётся посетителям.

Первый публичный релиз требует проверки TLS, HTTPS и авторизованного WSS.
Результаты и SHA фиксируются в #220.

## Внешний Nginx и TLS

Администратор сохраняет текущую конфигурацию и готовит её возврат. В `http`
включаются `edge-http.conf` и `edge-rate-zones.conf`. HTTP-хост обслуживает
ACME для `tidingm.ru` через `/var/www/acme`, остальные запросы получают 503.
После проверки конфигурации и reload выпускается сертификат Let's Encrypt с
webroot `/var/lib/messenger/acme` на хосте. Затем включается
`edge-https.conf`, а `/etc/nginx/messenger-edge/production-route.inc`
заполняется содержимым `edge-maintenance.conf`. Сначала выполните `nginx -t`,
после reload проверьте TLS, 503 и сохранность staging.

Текущий внешний Nginx смонтировал `nginx.conf` как отдельный bind mount.
Замена файла через `rename` изменяет inode на хосте и не обновляет файл внутри
существующего контейнера. Используйте согласованную процедуру изменения,
проверки и восстановления именно смонтированного файла. Установите
`certbot-reload.sh` как root-owned исполняемый файл с правами 0755 в
`/etc/letsencrypt/renewal-hooks/deploy/40-reload-messenger-production`.
Он действует для сертификата `tidingm.ru`, проверяет конфигурацию и выполняет
reload внешнего Nginx. Проверьте таймер Certbot и пробное продление с
deploy-hook, затем убедитесь, что Nginx действительно перечитал сертификат.

Перед включением маршрута в #220 проверенный веб-релиз размещается в
`/var/www/acme/production-web`, затем `production-route.inc` заменяется
содержимым `edge-route.conf`. При сбое верните `edge-maintenance.conf`,
проверьте `nginx -t`, выполните reload и убедитесь в ответе 503. Внутренние
маршруты закрываются существующими публичными Nginx snippets. Откат схемы БД
при возврате маршрута не выполняется.

Для возврата в режим обслуживания администратор запускает на VPS из checkout:

```bash
python3 deploy/production/disable-route.py
```

Скрипт сохраняет текущий `production-route.inc`, атомарно устанавливает
ответ 503, проверяет `nginx -t`, выполняет reload и проверяет HTTPS. Если новая
конфигурация не прошла проверку, скрипт восстанавливает прежний include.
Если reload или HTTPS-проверка завершились ошибкой, include с ответом 503
сохраняется на диске для диагностики и повторного reload. Схема БД не меняется.
Администратор затем проверяет доступность staging. Этот скрипт относится к
конкретному размещению внешнего Nginx в контейнере `messenger36-ingress`.

## Резервное копирование на компьютер оператора

Из корня репозитория на компьютере оператора, когда WSL и компьютер включены,
запустите:

```bash
rtk proxy python3 deploy/production/backup-postgres.py
```

Скрипт подключается к VPS как `root` с обязательной проверкой сохранённого
SSH-ключа хоста. Он выбирает один работающий контейнер PostgreSQL проекта
`messenger-production` в rootless Docker одноимённой учётки, проверяет имя
БД и передаёт `pg_dump -Fc` по SSH. Он проверяет каталог архива через
`pg_restore --list` и сохраняет SHA-256 в `manifest.json`. При обработанной
ошибке незавершённая копия удаляется. После внезапного завершения процесса
может остаться каталог `.incoming-*`, который не считается готовой копией.

Результат находится в отдельном каталоге внутри
`~/.local/share/tiding/backups/production` с правами 0700. Дамп и manifest
имеют права 0600. Дамп содержит данные пользователей и не зашифрован.
Скрипт выполняется вручную, расписание и удаление старых копий он не задаёт.
Для другого частного каталога задайте `--directory`.

Перед восстановлением проверьте SHA-256 дампа по `manifest.json`. Для
проверки восстановления создайте отдельную пустую PostgreSQL 18 с отдельным
хранилищем и подайте ей дамп через `pg_restore --exit-on-error --no-owner
--no-acl`. Сверьте версии миграций и контрольные данные, а также подготовьте
рабочие роли и права Auth и History. Проверка содержимого архива через
`--list` и SHA-256 не заменяет пробное восстановление.

При восстановлении production согласуйте операцию отдельно, остановите
пишущие сервисы и убедитесь в наличии пригодной копии текущего состояния.
Сначала восстановите выбранный дамп в отдельную пустую БД, проверьте схему,
данные, роли и права, затем согласуйте переключение приложения. Не выполняйте
очистку или восстановление поверх работающей production БД.
