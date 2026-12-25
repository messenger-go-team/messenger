# #443: объединение Compose без обновления приложения

Отдельная подготовка к #287. PR не запускает копирование, не устанавливает
активную конфигурацию бэкапа и не меняет ни staging, ни production.
Применение инструкции требует отдельного согласования.

## Зафиксированная исходная точка

- Приложение: `0bb01db2306223b0479f33ef9502f599d989fdff`. База:
  Auth v3, History v9, обе схемы без dirty. Не запускаем мигратор.
- В работающем проекте `messenger-production` семь контейнеров: Auth,
  History, Chat 1/2, внутренний Nginx, PostgreSQL, Redis. Первые пять
  созданы из Compose приложения, последние два из более старого
  Compose. Имя проекта, тома `postgres_data` и `attachments_data`, сети
  `default` и `chat-redis` сохраняются.
- Сверка исходников без интерполяции: у PostgreSQL отличаются только
  тег образа и параметры логирования, у Redis только логирование.
  Старый data Compose объявляет только том PostgreSQL; том вложений
  определён в Compose приложения. Сравниваем объявления по владельцу
  ресурса, а подключение обоих томов проверяем в запущенных контейнерах.
  Образы и schema текущего релиза не выбираются по новому main.
- На первом месте всегда [Compose приложения из 0bb01db][source].
  Он уже содержит нужные семь контейнеров и монтирует Nginx из того же
  исходника. **Не заменять его Compose из нового main**: в main уже
  обновились общие Nginx snippets. Используем две независимые версии:
  app SHA выше и SHA checkout с этим override. Для восстановления
  необходимы оба исходника и точный порядок `-f`.
- Вторым файлом добавляем [override](compose.unify-0bb01db.yaml). Он
  закрепляет фактический PostgreSQL `sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71`, а не другой
  digest из базового файла, и явно сохраняет прежний драйвер без настройки ротации логов
  PostgreSQL/Redis. У них фактически `json-file` с пустыми опциями,
  у остальных остаются 10m/3. Redis не хранит данные на диске; его
  временное состояние очистится при пересоздании.
- Используются фактические образы и проверенный `images.env` текущего
  релиза; проверка ID, OCI revision и linux/amd64 обязательна. Не
  загружать образ по короткому тегу, не строить и не обновлять образы.
  Внешний Nginx, TLS, ACME и HTTP/2 из #442 не меняем. Уже установленный
  web bundle остаётся на месте, ссылку `current` не переключаем.

## Перед согласованным окном

1. Отдельно согласуйте и проверьте восстановление **реальной** копии БД
   и вложений, вне этих команд. Сохраните оба старых Compose без правок,
   прежние исходники Nginx, конфиг edge, обе версии, проверенный релиз и
   внутренние контрольные суммы. Секреты остаются в приватном
   `secrets.env`; не публикуйте вывод `docker compose config` или
   параметры запущенных контейнеров.
2. Запланируйте паузу WSS. Закройте только production для новых
   подключений штатным maintenance edge. Подтвердите 503 снаружи,
   живой staging, дождитесь согласованного завершения старых WSS.
   Изменение TLS/vhost, его настроек HTTP/2 и edge-контейнера не нужно.
3. Исключите любые параллельные deploy, backup, рестарты и ручные записи.
   Если захват #287 установлен, приостановите новые запуски на всё
   окно, проверьте отсутствие неразрешённого восстановления, запустите
   **весь** блок изменения внутреннего Compose под [блокировкой
   захвата](README.md#резервные-копии-вне-vps), без вложенного захвата.
   Команды edge, которые сами берут эту блокировку, выполняются
   отдельными согласованными фазами. Не снимайте её удалением файла.
4. Под `messenger-production` на том же rootless Docker проверьте, что
   заданный в override `json-file` для новых PostgreSQL/Redis
   остаётся с пустыми опциями после применения настроек демона. Сверьте настройки демона; при необходимости
   создайте без запуска согласованный тестовый контейнер из **точного**
   postgres-образа, с `--pull never --network none --read-only --log-driver json-file
   --tmpfs /var/lib/postgresql`, без подключённых данных и секретов.
   Проверьте `HostConfig.LogConfig`, затем удалите только этот пробник.
   При другом результате не продолжайте.

## Команды в согласованном окне

Пути назначаются оператором из зафиксированной инвентаризации, а не
из произвольного working directory. `RELEASE_SOURCE` содержит точные
файлы исходного приложения по указанному SHA, `LEGACY_FILE` указывает
на прежний data Compose, `CONFIG_SOURCE` на проверенный checkout
этого PR, `RELEASE_DIR` на прежний каталог проверенного релиза.
Используйте постоянные пути в защищённом каталоге учётной записи, не
`/tmp` и не общий checkout. Файлы и все предки принадлежат root либо
`messenger-production`, не доступны на запись группе/прочим и не
являются symlink. Те же условия нужны для последующей регистрации #287.
В production используйте тот же инструмент Compose 2.40.3 и его
rootless сокет. Guard печатает только fingerprint исходных ресурсов,
а не развёрнутую конфигурацию.

```bash
set -euo pipefail
PROJECT=messenger-production
DOCKER_HOST_CHECKED="unix:///run/user/$(id -u)/docker.sock"
SECRETS="$HOME/messenger-production/secrets.env"
IMAGES="$RELEASE_DIR/images.env"
BASE="$RELEASE_SOURCE/deploy/production/compose.yaml"
OVERLAY="$CONFIG_SOURCE/deploy/production/compose.unify-0bb01db.yaml"
clean_docker() {
  env -i HOME="$HOME" PATH="$PATH" LC_ALL=C DOCKER_HOST="$DOCKER_HOST_CHECKED" docker "$@"
}
compose_scope() {
  local mode="$1" first
  shift
  local -a config
  case "$mode" in
    app) first="$BASE"; config=(-f "$first") ;;
    unified) first="$BASE"; config=(-f "$first" -f "$OVERLAY") ;;
    rollback-data) first="$LEGACY_FILE"; config=(-f "$first" -f "$OVERLAY") ;;
    *) return 2 ;;
  esac
  clean_docker compose -p "$PROJECT" --project-directory "$(dirname "$first")" \
    --env-file "$SECRETS" --env-file "$IMAGES" "${config[@]}" "$@"
}
guard() {
  python3 -B "$CONFIG_SOURCE/deploy/production/verify-compose-unification.py" \
    "$@" --release-source "$RELEASE_SOURCE" --legacy-file "$LEGACY_FILE" \
    --images "$IMAGES" --secrets "$SECRETS"
}
FINGERPRINT="$(guard split)"
printf '%s\n' "$FINGERPRINT"
```

Сохраните fingerprint в ведомости окна. При повторном переходе **после
отката по этой инструкции** не запускайте `guard split`: data Compose
уже содержит закрепляющий override. Вместо двух последних строк блока
возьмите **сохранённый** `FINGERPRINT` первого preflight и выполните
`guard rollback --expect-resources "$FINGERPRINT"`. Не вычисляйте
новый fingerprint взамен утраченного: потребуется отдельная проверка
текущих данных и происхождения ресурсов. Это вход из двух известных
состояний, а не разрешение продолжить с частично выполненным переходом.

Несовпадение образа, схемы, provenance, проверенного SHA override,
действующего семантического хеша, путей mounts, логов, restart policy
или лимитов ресурсов означает **остановку до пересоздания**. Правки,
внесённые `docker update`, не меняют Compose-метку. Поэтому сверяем
также действующие restart/resource настройки всех семи контейнеров. Guard сравнивает
эффективные Compose-хеши, в том числе старой конфигурации с закреплённым
образом и новой конфигурации. Это не сравнение значений секретов в логах.
Не продолжайте с изменившимися файлами или daemon.

Переключение под maintenance и общей блокировкой. Если PostgreSQL не
завершился чисто, не пересоздавайте его вслепую. Неперсистентный Redis
может завершиться по таймауту остановки, его временное состояние не сохраняется:

```bash
stop_ordered() {
  compose_scope unified stop -t 20 ingress
  compose_scope unified stop -t 20 chat history auth
  compose_scope unified stop -t 30 redis postgres
  test "$(clean_docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' \
    "$PROJECT-postgres-1")" = 'exited 0'
}
start_ordered() {
  local data="$1" app="$2"
  local -a args=(up -d --no-deps --force-recreate --no-build --pull never \
    --wait --wait-timeout 65)
  compose_scope "$data" "${args[@]}" postgres redis
  compose_scope "$app" "${args[@]}" auth history chat
  compose_scope "$app" "${args[@]}" ingress
}
stop_ordered
start_ordered unified unified
guard unified --expect-resources "$FINGERPRINT"
```

Сохраните `compose_scope unified` и проверенные пути как канонический
способ обслуживания того же релиза. После успешного объединения
любое повторное создание контейнера выполняется с этой парой файлов
и обоими env-файлами. **Не используйте** старый `prod_compose` с одним
`-f` из README даже для единственного Redis или ingress: он изменит
параметры или разорвёт единое происхождение проекта. Если потребуется
новый релиз, другая схема, масштабирование или изменение edge, сначала
согласуйте отдельный план и новую регистрацию происхождения.

Не используйте `down`, `--remove-orphans`, `--renew-anon-volumes`, очистку
томов, миграции, обновление веба или автоматический rollback. Порядок
пересоздания оставляет закрытым ingress до готовности data plane.
После `--wait` отдельно подтвердите `/readyz` Auth/History и обоих Chat
по отдельным адресам сети. `running` не подтверждает готовность.

Внутри окна используйте [loopback TLS-пробник](../message-frame-cutover.md#wss-до-открытия-edge)
или регламент локально доступного TLS. Проверьте HTTPS и два
одновременных авторизованных WSS: 101, `messenger.v1`, ACK отправителю,
доставка получателю, две разные успешные реплики по адресам upstream
в журналах внутреннего Nginx. См. правила подтверждения адреса в
[инструкции для двух Chat](README.md#две-реплики-chat-применение-приёмка-и-возврат-к-одной).
Проверьте доступность прежнего сообщения и файла. Закройте пробник и
временно оставьте maintenance при любом несоответствии. Назначение
тестовых аккаунтов и пробные записи на рабочем окружении требуется
согласовать отдельно.

## Возврат к раздельной конфигурации

Оставьте внешний route в maintenance. Не заменяйте том или базу данными
копии. Под той же блокировкой сначала определите, на каком этапе
остановился переход, и сверяйте точные образы и существующие сети/тома.
Не повторяйте создание при неизвестном исходе Docker-операции; восстановите
известное состояние по инвентаризации. При подтверждённых ресурсах
и остановленных старых процессах возвращайте старые группы по тому же
порядку. Для PostgreSQL в data Compose **обязателен** тот же override:
откат в непроверенный mutable `postgres:18-alpine` запрещён. Прежний
Compose приложения для остальных запускается без override.

```bash
stop_ordered
start_ordered rollback-data app
guard rollback --expect-resources "$FINGERPRINT"
```

Тома, сети, версии контейнерных образов, схемы, веб и edge остаются теми
же, что до перехода. Повторите readiness, WSS обеих реплик и чтение
ранее созданного сообщения и вложения. Только после успешной проверки
и согласования можно вернуть публичный route и повторить снаружи
короткий smoke. При сомнении оставайтесь в maintenance и не запускайте
захват. Раздельная конфигурация после отката намеренно не удовлетворяет
единому источнику #287.

Перед первым настоящим бэкапом зарегистрируйте фактические эффективные
конфиги и комплект восстановления по [регламенту #287](../backup/operations.md).
Порядок их регистрации, первый захват, внешний перенос, проверка
восстановления и таймер не входят в #443.

## Воспроизводимая изолированная репетиция

Скрипт [test-compose-unification.py](test-compose-unification.py) требует
локальный Docker, Compose 2.40.3, OpenSSL, закрытый каталог WSL HOME, точные образы и два артефакта
GitHub Actions `0bb01db`: [backend][backend] и [web][web]. Используйте
только отдельный непродовый daemon. Скрипт проверяет контрольные суммы
архивов, разворачивает временный Compose-проект, инициализирует новую
синтетическую базу и выполняет репетицию. Реальные файлы и пароли не
используются. Проверяется исходная раскладка, единая раскладка, её
откат и повторный переход из подтверждённого отката. На данных
одноразовой лаборатории `compose_sums` из #287 подтверждает единую
раскладку и отклоняет обе раздельные. Для трёх импортированных app-образов используются их
точные immutable IDs, поскольку Docker load может не вернуть
registry-имена; рабочая проверка использует проверенные RepoDigest.
Локальный TLS edge на loopback использует тот же внешний образ
и шаблон, но вместо адреса хостового upstream использует DNS отдельной
Docker-сети. Файлы рабочего edge не читаются.

```bash
python3 -B deploy/production/test-compose-unification.py \
  --isolated-fixture --compose "$LOCAL_COMPOSE_2403" \
  --backend "$VERIFIED_BACKEND_ZIP" --web "$VERIFIED_WEB_ZIP"
```

[source]: https://github.com/messenger-go-team/messenger/blob/0bb01db2306223b0479f33ef9502f599d989fdff/deploy/production/compose.yaml
[backend]: https://github.com/messenger-go-team/messenger/actions/runs/50306202525
[web]: https://github.com/messenger-go-team/messenger/actions/runs/50306202394
