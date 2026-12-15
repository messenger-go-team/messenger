# Автодеплой staging с отдельными правами (#37)

Actions проверяет успешность Go CI и Frontend CI для точного SHA ветки
`main`. Завершение любого из двух CI запускает эту проверку. Выкат и
публикация статуса занимают один общий слот GitHub для staging. Если
ожидающее задание заменено или `main` продвинулся, получившее слот
задание сверяет оба CI для актуального SHA `main` и продолжает только
при их успехе. На VPS под файловой блокировкой приёмник проверяет SHA
и оба CI до и после подготовки комплекта.

Go CI публикует три linux/amd64 образа в GHCR и
`staging-backend-<SHA>-attempt-<номер>` с двумя статическими бинарниками
и манифестом их SHA-256 и OCI digest образов. До публикации CI проверяет
непривилегированного пользователя в образах. Frontend CI публикует
`web-dist-<SHA>-attempt-<номер>` со staging-сборкой. Deploy staging
загружает оба ZIP из последних проверенных запусков для текущего
`main`. Подходят запуски на push и вручную через `workflow_dispatch`.
Для бэкенда номер попытки берётся из задания публикации в выбранном
Go CI. При `Re-run failed jobs` оно может остаться из предыдущей попытки.
GitHub API также может возвращать копии успешного задания с новым `run_attempt`
и прежним `started_at`. Селектор выбирает последнее фактическое выполнение
публикации и первый номер попытки этого выполнения, включая все страницы API.
Новая неуспешная публикация блокирует выкат: старый архив её не подменяет.
В лог выводятся ID Go CI, время выполнения и выбранная попытка артефакта.
Отправитель и приёмник используют один алгоритм выбора.
При обновлении этого селектора оператору нужно установить приёмник из
смёрженного SHA в `/usr/local/sbin/messenger-staging-receive` по порядку
из раздела «Первый выкат готового комплекта (#180)» ниже, временно поставив
CD на паузу. Checkout в Actions не обновляет установленный на VPS файл.
Команда `deploy-bundle <SHA>` получает по stdin ZIP бэкенда, затем ZIP
фронтенда. Приёмник использует размеры из GitHub API как границы двух
архивов и сверяет SHA-256 каждого. Приёмник проверяет манифест и бинарники,
загружает три образа по digest из ожидаемых пакетов GHCR и сверяет
платформу и OCI-метку ревизии каждого образа. Оба ZIP ограничены 64 МиБ.
На VPS для этого пути нужны доступ на чтение закрытых пакетов GHCR
и обычный доступ к публичному GitHub API. [Переключение и откат](staging-release.md).

GitHub Deployments отражает подтверждённые выкаты через Actions.
При временном сбое GitHub API повторите запуск для того же SHA, пока
он актуален. Ответ `already_active` подтверждает рабочий релиз и даёт
тот же идентификатор переключения. Workflow находит запись для этого
переключения и дописывает недостающий статус. Состояние после ручного
отката смотрите на VPS в `.release-state/current` и в журнале оператора.

## Граница полномочий на общем VPS

- Отдельный пользователь Linux `messenger-stage`, без `sudo`, группы
  `docker` и доступа к системному `/var/run/docker.sock`. У него свой
  rootless Docker на `/run/user/<UID>/docker.sock`.
- Отдельные домашний каталог, Compose project, Docker-сеть, том
  PostgreSQL и секреты staging. В пользовательские контейнеры
  не монтируются системный сокет Docker, системные файлы, каталоги
  чужих сервисов, TLS-ключи и данные production.
- Администратор управляет внешним Nginx и TLS. Внешний Nginx
  отдаёт веб-сборку staging под `/app/` и проксирует REST и WSS
  этого домена на `127.0.0.1:18080`. На этом порту работает
  внутренний Nginx rootless-контейнера. Он использует
  публичные snippets и пересылает запросы в Auth, History и Chat.
  Перед выкладкой Auth v2 администратор добавляет точное правило
  `location = /me/avatar` с `client_max_body_size 2m` из
  [примера](staging-rootless/outer-location.conf.example). На production
  примените тот же лимит 2 МиБ на этом маршруте внешнего Nginx.
  Остальные маршруты сохраняют прежние лимиты тела.
- Производственный Nginx, системный Docker и production Compose
  остаются за пределами доступа `messenger-stage`. Rootless
  делит ядро и ресурсы VPS; отдельная VM создаёт более жёсткую границу.

Перед включением вложений выполните [проверки тома, обоих прокси и резервного копирования](attachment-storage.md).

## Digital Asset Links для Android staging (#265)

Проверяйте после выката через корень домена, не через `/app/`:

```bash
curl -fsS -D - https://staging.tidingm.ru/.well-known/assetlinks.json
apksigner verify --print-certs /path/to/tiding-staging.apk
```

Ответ без перенаправления: `200`, `Content-Type: application/json`,
`delegate_permission/common.handle_all_urls` для `ru.tidingm.staging`.
SHA-256 из фактической подписи APK должен совпасть с отпечатком в массиве
`sha256_cert_fingerprints` (регистр и двоеточия несущественны).
Обычный внешний staging Nginx уже передаёт этот путь и `Host`
в rootless ingress через [`location /`](staging-rootless/outer-location.conf.example).
Если на внешнем сервере особое правило для скрытых путей, администратор
должен пропустить этот точный путь только для staging, не меняя production.
Подпись APK проверяется на отдельном устройстве после публикации ассоциации.

## Подготовка новой копии staging

1. Администратор создаёт `messenger-stage`, настраивает rootless Docker
   для этого пользователя и включает его пользовательский сервис.
   Следуйте [инструкции Docker Rootless](https://docs.docker.com/engine/security/rootless/).
   На общем VPS системный Docker нужен остальным сервисам; при
   установке отдельного rootless daemon оставьте системный запущенным.
   Проверьте `docker info` на пользовательском сокете. Системный сокет
   должен быть недоступен тому же пользователю.
2. В `~/messenger36-stage` скопируйте
   [compose.yaml](staging-rootless/compose.yaml), внутренний
   [nginx.conf](staging-rootless/nginx.conf) и необходимые snippets из
   `deploy/nginx/snippets`. До старта ingress создайте
   `nginx/snippets/release-marker.conf` со строкой
   `return 200 "baseline";`. Запишите staging-only параметры Compose
   в файл `.env` с правами 0600. `STAGING_BASE_SHA` ссылается на
   подготовленные образы baseline из проверенного main, а остальные
   переменные описаны в Compose. Пароли DSN кодируются для URL.
3. Запустите PostgreSQL нового проекта. Восстановите staging-дамп в
   его отдельный том. Владельцев объектов и рабочие роли Auth/History
   подготовьте в новой БД до восстановления ACL. Прежний VPS-стенд
   продолжает обслуживать домен на время подготовки. Загрузите
   три готовых образа baseline и запустите Auth/Chat/History/ingress.
   Проверьте готовность и доступ по локальному HTTP `127.0.0.1:18080`.
4. Переключите staging в согласованное окно по инструкции ниже.
5. От имени `messenger-stage` проверьте, что он управляет своим Docker,
   не член групп `sudo`/ `docker`, не может открыть системный сокет и
   менять файлы внешнего Nginx и TLS. Эти проверки проводятся на
   целевом VPS до выдачи ключа Actions.

## Подготовка двух реплик Chat

Для существующего rootless staging оператор один раз устанавливает
[обновлённый Compose](staging-rootless/compose.yaml) и
[внутренний Nginx](staging-rootless/nginx.conf) с
[обновлённым backends.conf](nginx/snippets/backends.conf). Выберите окно
с командой QA, приостановите CD и дождитесь окончания активного job
`Release to staging`. Сохраните три текущих файла перед заменой.
`public-locations.conf` и `release-marker.conf` остаются в ведении CD.

Под учёткой `messenger-stage` используйте её rootless Docker. Проверьте,
что образ Nginx поддерживает параметр резолвинга `resolve` в upstream
(OSS Nginx 1.27.3 или новее). Образ Redis закреплён по digest в шаблоне
Compose. Скопируйте шаблоны, сохранив локальные настройки проекта и путь к `.env`. Проверьте итоговый Compose и замените
только ingress. В командах ниже рабочий каталог `~/messenger36-stage`,
имя проекта `messenger36-stage` и существующий override.

```bash
docker compose -p messenger36-stage -f compose.yaml -f compose.release.yaml config --quiet
docker compose -p messenger36-stage -f compose.yaml -f compose.release.yaml \
  up -d --no-deps --force-recreate --pull never ingress
docker exec messenger36-ingress nginx -t
docker compose -p messenger36-stage -f compose.yaml pull redis
docker compose -p messenger36-stage -f compose.yaml up -d --no-recreate --pull never --wait redis
```

Пересоздание перечитывает bind mount `nginx.conf` после замены файла.
При ошибке верните сохранённые файлы и снова запустите ingress.
На существующей сборке проверьте HTTPS и WSS. После возврата CD в
рабочий режим первый релиз проверит уже запущенный Redis и переключит
Chat на две реплики. Обновляйте Redis отдельной операцией в согласованное
окно. Проверьте публичный сценарий по [чек-листу QA](../docs/staging.md#две-реплики-chat).

## Вместимость внутреннего ingress для T156

Для подготовленного staging установка конфигурации из репозитория выполняется
отдельно: CD не заменяет базовый Compose и `nginx.conf`. В согласованное окно
приостановите CD и дождитесь завершения активного job. Зафиксируйте SHA,
сохраните действующие `compose.yaml` и `nginx/nginx.conf`, затем примените
изменения к локальному Compose и Nginx, сохранив параметры стенда. Проверяйте
имя проекта и rootless Docker пользователя `messenger-stage`.

В шаблоне один worker и `worker_connections 16384`. Каждое проксируемое WSS
занимает два соединения; 4 000 WSS требуют около 8 000 соединений, остальные
предназначены для прочего трафика и запаса. `nofile` ingress задан 32768.
Перед нагрузкой отдельно проверьте число workers, фактический лимит дескрипторов
внутреннего и внешнего Nginx и их `worker_connections`. Эти значения не
гарантируют доступность CPU и RAM на общем VPS.

В каталоге `~/messenger36-stage` проверьте итоговый Compose и пересоздайте
только ingress, как в разделе выше. Проверьте `nginx -t`, лимиты процессов,
readiness, публичные HTTPS и WSS. Пересоздание закрывает открытые соединения.
При ошибке верните оба сохранённых файла, повторно пересоздайте ingress и
проверьте HTTPS и WSS. Затем восстановите исходное состояние CD.

## Переключение staging и возврат

1. Оставьте CD отключённым. Переведите публичный staging в режим
   обслуживания и остановите Auth, Chat, History и другие процессы,
   пишущие в старую БД. Остановка Chat закрывает и уже открытые WSS.
   Остановите приложения на новой стороне на время восстановления.
   Оставьте PostgreSQL доступным администратору для дампа и сверки.
   Для выделенных рабочих ролей старого staging запретите вход
   (`ALTER ROLE ... NOLOGIN`), завершите их оставшиеся сессии и проверьте
   `pg_stat_activity`. Держите прежнюю сторону без записи до окончания
   переключения.
2. Снимите финальный дамп старой БД. Восстановите его в чистой целевой
   БД с подготовленными ролями и ACL. Сверьте версии и чистоту схемы,
   количество и последние ID или контрольные записи в таблицах Auth,
   History и Later, а также доступ под рабочими ролями. Храните финальный
   дамп и прежний том до окончания приёмки.
3. Запустите новый Compose и проверьте readiness через loopback.
   Направьте внешний Nginx на
   [внутренний loopback-порт](staging-rootless/outer-location.conf.example).
   Если Nginx в контейнере, заранее проверьте доступ к loopback хоста.
   Проверьте `nginx -t` перед reload, затем HTTPS и публичный WSS.
   На время этих проверок ограничьте доступ оператором, затем снова
   откройте staging команде.
   Сохраните домен, ACME и сертификаты под управлением администратора.
   Используйте тестовый аккаунт, сохранённый финальным дампом, или
   создайте его после восстановления. Сохраните его
   `{"username":"…","password":"…"}` в
   `~/messenger36-stage/wss-probe.json` с правами 0600.
4. Если требуется вернуть старый стенд, снова закройте трафик и
   остановите запись. Пока в новой БД после восстановления не было
   записей, прежняя БД остаётся актуальной. После первой записи,
   включая записи от smoke, источником считается новая БД. Снимите
   с неё дамп после остановки всех писателей, восстановите в отдельной
   чистой БД старого стенда и проверьте совместимость его приложений,
   схему и данные. До успешной сверки держите трафик закрытым. После
   неё верните вход только рабочим ролям выбранной БД, запустите старый
   стек с этой БД и верните маршрут Nginx.
   Сохраните обе исходные копии на случай ошибки восстановления.

## Одноразовая настройка публикации веб-сборки

1. Подготовьте рабочую веб-версию, которую можно вернуть. На действующем
   стенде она уже лежит в `/var/lib/messenger/acme/staging-web` после #46.
   На новом стенде разместите под `releases/<SHA>/app/` файлы проверенного
   staging `dist`, запишите полный SHA в `releases/<SHA>/REVISION` и
   создайте относительный симлинк `current → releases/<SHA>`. Проверьте
   `/app/login`, `/app/contacts` и MIME-типы JS/CSS через HTTPS.
2. Выдайте пользователю `messenger-stage` право писать только в каталоги
   веб-публикации. Команды администратора для уже работающего staging:

   ```bash
   web=/var/lib/messenger/acme/staging-web
   install -d -m 0755 -o messenger-stage -g messenger-stage "$web" "$web/releases"
   sudo -u messenger-stage test -w "$web/releases"
   sudo -u messenger-stage test -r "$web/current/app/index.html"
   ```

   Оставьте родительский ACME-каталог и конфигурацию внешнего Nginx под
   управлением администратора. Передаваемый архив распаковывается от
   имени `messenger-stage`. Nginx требуется доступ для чтения.
3. Во внешнем TLS-сервере staging подключите
   [outer-web-app.conf.example](staging-rootless/outer-web-app.conf.example)
   рядом с [прокси для API и WebSocket](staging-rootless/outer-location.conf.example).
   Перед reload опубликуйте ассеты текущей и резервных рабочих версий
   в общей папке. От имени messenger-stage вызовите
   python3 deploy/staging-web.py seed "$web" "$ref" для каждой сохранённой
   ссылки releases/... . После HTTPS smoke текущего релиза сохраните
   отдельную копию командой python3 deploy/staging-web.py confirm "$web" "$ref".
   Файлы общей папки app/assets сохраняются между релизами и откатами.
   Путь `/var/www/acme` внутри контейнера прокси соответствует
   `/var/lib/messenger/acme` на VPS. Выполните `nginx -t` и reload,
   если конфигурация изменилась. Убедитесь, что ассеты обеих версий доступны.
4. После выката откройте и обновите `/app/login` и `/app/contacts` в браузере.

## Первый выкат готового комплекта (#180)

1. До merge выставьте repository variable `STAGING_CD_ENABLED=false`.
   Отмените ожидающие запуски Deploy staging. Дождитесь завершения
   активного `Release to staging`, включая публикацию статуса.
2. После merge, пока CD на паузе, оператор устанавливает
   [приёмник из смерженного SHA](staging-ssh-receiver.sh) по штатному пути
   `/usr/local/sbin/messenger-staging-receive`. Установите файл с владельцем
   root, режимом 0755 и атомарной заменой в том же каталоге. Существующая
   строка forced command в `authorized_keys` остаётся точкой входа.
   Проверьте ответ `probe` через закреплённый SSH-ключ.
   Ожидается `staging receiver ready (rootless, deploy-bundle)`.

   Из чистой копии смерженного SHA:

   ```bash
   bash -n deploy/staging-ssh-receiver.sh &&
     sudo install -o root -g root -m 0755 deploy/staging-ssh-receiver.sh \
       /usr/local/sbin/messenger-staging-receive.new &&
     sudo mv -fT /usr/local/sbin/messenger-staging-receive.new /usr/local/sbin/messenger-staging-receive
   ```
3. Проверьте доступ к GHCR от имени `messenger-stage` в его rootless Docker.
   Для закрытых пакетов используйте GitHub-учётку с доступом на чтение
   всех трёх пакетов и classic PAT со scope `read:packages`. Авторизуйте
   этот PAT в организации, если это требуется её настройками. Авторизация
   в GHCR принадлежит пользователю `messenger-stage`.
   [Доступ к GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry).

   В shell пользователя `messenger-stage`:

   ```bash
   unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
   export XDG_RUNTIME_DIR="/run/user/$(id -u)"
   export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
   docker version --format '{{.Server.Os}}/{{.Server.Arch}}'
   umask 077
   read -r -p 'GitHub login: ' ghcr_user
   read -r -s -p 'GHCR read token: ' ghcr_token
   printf '\n'
   printf '%s' "$ghcr_token" | docker login ghcr.io --username "$ghcr_user" --password-stdin
   unset ghcr_token ghcr_user
   ```

   Ожидается `linux/amd64`. Возьмите три digest из манифеста Go CI и
   сверяйте доступ каждого пакета по точному digest командой
   `docker manifest inspect ghcr.io/messenger-go-team/messenger-<service>@<digest>`.
4. Дождитесь успешных Go CI и Frontend CI и обоих артефактов для
   итогового SHA `main`. Выставьте `STAGING_CD_ENABLED=true` и вручную
   запустите `Deploy staging` на `main`.
   Сверьте SHA в отчёте Actions, работающих образах и веб-релизе.
   Запишите readiness Auth/Chat/History, HTTPS и WSS, ссылку на Actions и
   графики CPU и памяти за окно выката. Повторный запуск с теми же
   артефактами должен вернуть `already_active` с прежней точкой отката.
5. Ошибка комплекта или GHCR останавливает попытку до миграций и
   переключения. Текущий релиз продолжает работать. Для повтора исправьте
   причину ошибки и запустите актуальный `main` с полным комплектом.
   При ошибке после начала переключения проверьте автоматический откат
   по [инструкции оператора](staging-release.md#откат).

## Перепубликация комплекта для текущего SHA

1. Если срок хранения ZIP истёк или артефакт удалён, запишите текущий SHA
   `main`. Выставьте `STAGING_CD_ENABLED=false`, отмените ожидающие
   выкаты и дождитесь завершения активного `Release to staging`.
2. В Actions откройте `Go CI` и `Frontend CI`. В каждом выберите
   `Run workflow` и ветку `main`. Эти запуски выполняют проверки и
   публикуют комплект заново для выбранного SHA. Они доступны и после
   окончания срока перезапуска исходного CI.
3. Сверьте SHA, оба новых артефакта и успех проверок. При продвижении
   `main` используйте комплект для нового SHA. Выставьте
   `STAGING_CD_ENABLED=true` и запустите `Deploy staging` на `main`.
   До переключения принимающая сторона проверит ZIP и образы по прежним
   правилам. После выката сверьте SHA, readiness, HTTPS и WSS.

## GitHub и SSH после подтверждения границы

- Repository variable `STAGING_CD_ENABLED=false`. Эта переменная
  читается до входа в Environment. Старый флаг
  `STAGING_DEPLOY_ENABLED` больше не используется.
- Environment `staging` разрешает только `main`. Переменные:
  `STAGING_SSH_HOST` и `STAGING_KNOWN_HOSTS` с закреплённым ключом
  хоста. Secret: отдельный закрытый ключ `STAGING_SSH_KEY`.
- Установите SSH-приёмник как root-owned
  `/usr/local/sbin/messenger-staging-receive` с режимом 0755.
  Разрешённый открытый ключ добавляется к `messenger-stage`, не к root:

  ```text
  restrict,command="/usr/local/sbin/messenger-staging-receive" ssh-ed25519 <public-key> messenger-staging-actions
  ```

  Проверьте `probe` со строгой проверкой host key, отказ для
  произвольной команды, старого формата `deploy-web` и отказ сменить
  релиз на непроверенный SHA.
  Публичные API GitHub читаются по HTTPS. Если состояние SHA или CI
  нельзя подтвердить, приёмник прекращает попытку.
- Включите CD по порядку первого выката выше. Для остановки выкатов
  используйте `STAGING_CD_ENABLED=false` и дождитесь завершения активного
  запуска. Удаление строки открытого ключа на VPS отзывает доступ.

## Мониторинг staging (#147)

Prometheus и Grafana устанавливаются отдельным Compose-проектом
в том же rootless Docker. Запуск, доступ и приёмку выполняйте по
[инструкции мониторинга](staging-rootless/monitoring/README.md).
