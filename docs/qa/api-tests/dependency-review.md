# T49: зависимости Bruno для API-коллекции

Актуализация: 2 января 2027. Область: только `docs/qa/api-tests`, Node.js 24.16.0/npm 11.13.0, Bruno CLI 4.3.0. Исходный [разбор T24](../t24-dependency-review.md) остаётся историческим отчётом другого lock-файла; для него исключений нет.

## Текущее решение

Axios закреплён на **1.23.0**. Обновление устраняет Axios advisories, включая [GHSA-6746-99mh-37fc](https://github.com/axios/axios/security/advisories/GHSA-6746-99mh-37fc), из дерева этого QA-профиля. Это изменение не обновляет и не исключает зависимости фронтенда или production.

Обновление от 2 января: `glob` **15.0.21**, `minimatch` **11.0.33**, `@isaacs/nonrecursive-glob-match` **1.1.15**, `js-yaml` **4.4.1**, `ws` **8.23.4**. Эти изменения устраняют новые блокеры аудита QA. Отпечатки проверенных manifest и lock обновлены для нового дерева. Список разрешённых advisories, ветка зависимостей domutils и срок исключения не меняются. Сам domutils пока не исправлен.

Обычный порог `npm audit` остаётся **moderate**. Отчёт не пуст: опубликованный Cheerio 1.2.0 нужен Bruno и использует domutils 3.x. Bruno CLI 4.4.0 не устраняет эту зависимость. У domutils 3.x нет исправленной версии, а принудительная подмена на 4.x ломает адаптер Cheerio. Поэтому только для запертого QA-дерева с **domutils 3.2.2** до **2027-01-06 00:00 UTC** разрешены шесть известных advisories:

- [GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf)
- [GHSA-qx47-vpjg-465w](https://github.com/advisories/GHSA-qx47-vpjg-465w)
- [GHSA-f3vc-4w2g-4762](https://github.com/advisories/GHSA-f3vc-4w2g-4762)
- [GHSA-5pwf-qwq7-cwxj](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj)
- [GHSA-pvqx-4ghw-x6gp](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp)
- [GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr)

Обоснование: известный остаточный риск связан с обработкой недоверенных HTML/XML и DOM-данных. В этом профиле Bruno запускает репозиторную HTTP-коллекцию с синтетическими данными в приватном Compose без доступа в интернет, а проверки на хосте используют временные loopback-серверы. У коллекции нет production credentials, у checkout нет сохранённых GitHub credentials, а Bruno не входит в зависимости приложения. Такая изоляция не делает domutils исправленным и не допускает запуска профиля против внешних API, импорта недоверенных коллекций или использования реальных данных.

`npm run audit:ci` на хосте и при каждой поддерживаемой сборке Compose запрашивает свежий аудит официального npm registry. Полный список находок виден в логе. Проверка разрешает только указанные advisories на точной версии и lock-пути, плюс известные производные записи, **если все их причины** сводятся к этим advisories. SHA-256 обоих проверенных файлов (package.json и package-lock.json) должен совпасть; при расчёте CRLF приводятся к LF. При наличии npm-shrinkwrap.json исключение не применяется: npm читает этот файл первым. Поэтому даже новый потребитель той же версии domutils без новой находки npm требует отдельного ревью. Чистый аудит не зависит от этих отпечатков и срока исключения. Любая другая находка от moderate, изменение разрешённой записи или цепочки, и недоступность registry/невалидный ответ блокируют job. Идентификатор сборки заставляет повторить проверку независимо от cache установки. Если исправится совместимое дерево, исключение и его правила удаляем после чистого `npm ci`, обычного audit и обоих полноценных Bruno-прогонов. Истечение срока автоматически закрывает исключение; срок не продлевается автоматически.

## Другие закреплённые версии и история профиля

Обновлены все разрешённые копии следующих пакетов:

- axios **1.23.0** и form-data **4.0.6**: пути от CLI напрямую и через `@usebruno/requests`, а также унаследованный риск gaxios через его axios. Проверяются реальные HTTP-запросы Bruno, авторизация, обработка ошибочных ответов, HTTPS и cookies; form-data — создание корректного multipart в compatibility check. Multipart endpoint в T49 отсутствует.
- `@faker-js/faker` **10.5.0**: `CLI → @usebruno/requests → Faker`. Проверяется загрузка из CommonJS на Node 24 и обычный `helpers.fake` с генерацией UUID. Недоверенные шаблоны не используются.
- js-yaml **4.4.1**: CLI/converters; yaml **2.9.1**: filestore/js и прямой парсер OpenAPI. Проверяется обычный разбор обоими парсерами и реальная компиляция обоих контрактов через yaml/Ajv.
- csv-parse **7.0.2**: CLI. Проверяется синхронный API и настоящий CLI-прогон с однострочным `compatibility.csv`; первый запрос обязательно проверяет полученное значение итерации.
- glob **15.0.21**, minimatch **11.0.33** и `@isaacs/nonrecursive-glob-match` **1.1.15**: `requests → secret-manager → google-gax → rimraf → glob → minimatch → @isaacs/nonrecursive-glob-match`. Проверяются globSync/minimatch на файлах коллекции. Для rimraf остаётся override за пределами объявленного major; Google Secret Manager не используется, временные файлы runner удаляет штатным fs.
- ws **8.23.4**: зависимость `@usebruno/requests`. Собственные WebSocket-сценарии Bruno не входят в область этой HTTP-коллекции.
- cross-spawn **7.1.2**: транзитивный запуск процессов. Поднят с 7.1.0 5 декабря 2026 из‑за [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f). Ранее: [cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) · [glob](https://github.com/advisories/GHSA-qxr8-q827-836c)
- uuid **11.1.1**: js/requests и их зависимости. Проверяются CommonJS загрузка, v4 и validate.

Пути и конкретные GHSA исходного уязвимого дерева перечислены в разборе T24. Для текущего дерева повторить:

```sh
npm --prefix docs/qa/api-tests ci --ignore-scripts
npm --prefix docs/qa/api-tests audit --json --audit-level=moderate
# Сырой audit возвращает 1, пока registry сообщает описанные выше находки.
npm --prefix docs/qa/api-tests run check:audit
npm --prefix docs/qa/api-tests run audit:ci
npm --prefix docs/qa/api-tests explain axios form-data @faker-js/faker js-yaml yaml csv-parse glob minimatch uuid --json
npm --prefix docs/qa/api-tests run check
npm --prefix docs/qa/api-tests run compose
npm --prefix docs/qa/api-tests run check:reports
```

## Совместимость и пределы решения

Major-переходы Faker/csv-parse/glob/minimatch/uuid проверяются на закреплённом Node 24.16.0. Позитивный Compose-прогон, единственное ожидаемое падение схемы, cookie-ротация, последовательные переменные, CSV и JSON/JUnit подтверждают совместимость **используемой HTTP-коллекции**. Из этого не следует проверка всех функций Bruno: gRPC-генерация Faker, Google/GCP-auth/Secret Manager, импорт произвольных коллекций и multipart загрузки в сервис не входят в область T49. Для их добавления нужны отдельные проверки совместимости; текущая коллекция не вызывает эти пути.

План сопровождения: при обновлении Bruno проверить возможность удаления overrides, выполнить clean npm ci, audit и оба полных прогона. Новый advisory уровня moderate и выше блокирует этот job. Как только выйдет совместимый Cheerio/Bruno, первым делом проверить обновление без исключения. Не применять `npm audit fix --force` автоматически. Старый T24-профиль сохраняет ранее описанные ограничения; этот профиль не следует использовать для внешнего API, потому что fixture/fault injection рассчитаны исключительно на приватный Compose-стенд.

Механизм overrides: [npm package.json](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#overrides). CLI-флаги: [Bruno run options](https://docs.usebruno.com/bru-cli/run/options). Здесь используется закреплённый CLI 4.3.0 с `--experimental-cache-modules`; не подменять его флагом от другой версии без повторного прогона.
