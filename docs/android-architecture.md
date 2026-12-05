# Android-клиент KartoshkaVPN: решение фазы 0

Статус: **spike, не релиз**. Ветка `feature/android-0.10-phase0`. Проверки на реальном телефоне не выполнялись.

## Решение

Выбран вариант **A: Tauri 2 Android + собственный Kotlin-плагин `tauri-plugin-vpn`**. Веб-интерфейс и JS-код остаются общими с десктопом; VPN-служба живёт в Kotlin и не зависит от Activity/WebView.

Для конфигурации выбран вариант **2**: JS один раз собирает полный конфиг Xray со всеми кандидатами, balancer/observatory и передаёт его службе. Служба не запускает WebView и не разбирает подписки; она только запускает/перезапускает ядро и хранит последний конфиг. Это сохраняет один источник логики с десктопом и не требует встраивать QuickJS в Android-процесс. Вариант 1 (JS в Rust через QuickJS) отложен: он добавляет движок и второй жизненный цикл JS; вариант 3 (портирование парсера) создаёт дублирование и расхождение с десктопными тестами.

Для ядра и туннеля выбран вариант **(c), исправленный после CI**: официальная библиотека **XTLS/libXray 26.10.31** (AAR, Xray-core 26.10.31) работает **в процессе приложения**, а `VpnService` передаёт TUN fd через корневой `env` конфига:

```json
"env": { "xray.tun.fd": "<fd>" }
```

Это тот же официальный Xray-core 26.10.31, что на Windows/macOS. Отдельный `tun2socks` не нужен: TUN inbound ядра принимает fd напрямую. Fork/exec и передача fd дочернему процессу не используются.

### Почему не официальный binary + `ProcessBuilder`

Первая версия spike запускала `libxray.so` как исполняемый файл из `nativeLibraryDir` через `ProcessBuilder` и передавала fd в переменной `XRAY_TUN_FD`. На CI-эмуляторе (run `44709119808`) Xray получил:

```text
KPV_PHASE0: tunnel started fd=204
KPV_PHASE0: xray: Failed to start: app/proxyman/inbound: failed to start proxy > bad file descriptor
```

Причина не в конфиге и не в `FD_CLOEXEC`. AOSP `UNIXProcess_md.c` в `childProcess()` после `fork()` вызывает `closeDescriptors()` и закрывает **все** fd, кроме stdin/stdout/stderr и fail-pipe, независимо от `FD_CLOEXEC`. Поэтому `Os.fcntlInt(F_SETFD, 0)` не помог: fd 204 закрывался до `exec`. Это подтверждает, что Java `ProcessBuilder` принципиально не подходит для передачи TUN fd отдельному процессу.

Рассмотренные варианты:

- **JNI fork/exec с сохранением fd** — снимает проблему, но добавляет свой native-launcher, обработку stdout/stderr, zombie-процессы и риск для каждой прошивки. Для spike это больше подвижных частей, чем libXray.
- **tun2socks** — требует либо in-process native-библиотеку, либо тот же fork/exec для передачи fd; плюс второй локальный SOCKS-вход и ещё один компонент.
- **libXray AAR** — официальная библиотека, тот же Xray-core, fd остаётся в процессе, нет `exec`, нет `closeDescriptors`. Выбран.

### Что является только spike-поведением

- `VpnPlugin.load()` автоматически запускает тестовый туннель, чтобы CI мог
  проверить транспорт без ручных нажатий. В фазе 1 подключение должно быть
  только по явному действию пользователя.
- Тестовый конфиг включает `logLevel: info` и access-лог, чтобы в CI было
  видно прохождение соединения. В production access-лог должен быть
  выключен (`"access": "none"`), а логи не должны содержать адреса серверов
  и секреты.
- `freedom.redirect` на `10.0.2.2:8081` — только маркер теста. В реальном
  клиенте outbound'ы строятся из подписки.
- В конфиге задаётся непустое `name`-заглушка (`kpv0`). Android-сборка Xray
  использует отдельный `AndroidTun`: значение `name` она не применяет, а
  фактическое имя читает из fd через `TUNGETIFF`. Пустое `name` использовать
  нельзя: generic-конфигуратор вызывает `net.Interfaces()`, а Android
  запрещает `NETLINK_ROUTE` (`netlinkrib: permission denied`). Это и было
  причиной падения run `44716801743`.

Почему не другие UI-варианты:

- **B, нативная Kotlin-оболочка с WebView**: пришлось бы дублировать мост, обновления, i18n и жизненный цикл UI; Tauri уже даёт WebView и Rust-команды.
- **C, полностью Compose**: максимальная стоимость и потеря общей JS-логики; для текущего продукта не оправдано.

### Сравнение A/B/C

Измеренных чисел для B и C нет: они не реализовывались в этом spike. Поэтому
сравнение ниже отделяет факты от оценки, а не выдаёт оценку за замер.

| Вариант | Что уже проверено | Цена | Решение |
|---|---|---|---|
| **A. Tauri Android + Kotlin VpnService** | debug APK x86_64 собран; Kotlin-плагин и сервис компилируются; libXray AAR загружается в APK; JS-код общий с десктопом | плагин, сервис, CI и скрипты; APK 63 411 493 байта | выбран |
| **B. Нативная Kotlin-оболочка + WebView** | не собирался | пришлось бы заново сделать bridge, i18n, обновления и жизненный цикл UI | отклонён без замера: нет причин отступать от A |
| **C. Полностью Compose** | не собирался | переписать экраны и потерять общую JS-логику | отклонён без замера: нет причин отступать от A |

Если A не пройдёт CI-проверку TUN/fd, отступление к B или C всё равно не
решает главную проблему: TUN и Xray придётся проверять в любом варианте.
Поэтому решение по ядру и способу передачи fd важнее выбора UI-фреймворка.

## Доказательства локальной сборки

Собрано на Linux (не на macOS/Windows):

| Инструмент | Версия |
|---|---|
| Tauri CLI / crate | 2.12.4 / 2.12.5 |
| Rust | 1.99.1 (CI: stable на момент прогона; точный пин — задача фазы 4) |
| Gradle / AGP / Kotlin | 9.6.1 / 9.3.1 / 2.2.10 (генерирует Tauri 2.12.4) |
| JDK | 17 (CI: Temurin 17) |
| Android NDK | 27.0.12077973 |
| Node / pnpm | 22 / 11.25.0 |
| Xray-core в libXray | 26.10.31 |
| libXray AAR | 26.10.31 |

| Проверка | Результат |
|---|---|
| Tauri Android init | `src-tauri/gen/android` создан |
| Debug APK x86_64 | собран, `app-universal-debug.apk` |
| Размер debug APK | 63 411 493 байта |
| SHA-256 debug APK | `31cc2cb615c20c8fd394e2df3c1c9d005e4d6de056caf8855dac70cf47d7268f` (локальная сборка; CI-артефакт может отличаться) |
| `minSdk` / `targetSdk` | 26 / 35 |
| `compileSdk` | 37 (требование Tauri 2.12.5) |
| `extractNativeLibs` | `true` |
| В APK | `lib/x86_64/libkartoshka_vpn_lib.so` (149 447 320 байт), `lib/x86_64/libgojni.so` (36 433 872 байта) |
| Старый `libxray.so` | отсутствует; бинарный запуск удалён |
| Rust Windows target | `cargo check --target x86_64-pc-windows-gnu --tests` успешно, только существующее предупреждение `doh.rs` |

Официальный libXray Android:

```text
release: v26.10.31
asset: libxray-android.zip
sha256: fb99f04acf379cc2957c1e1d0ce2b3c0005d3f49974a44c09a11242a0562c1ca
AAR: libXray.aar, 52 829 875 байт
native: jni/x86_64/libgojni.so, 36 433 872 байта
```

AAR не коммитится: `scripts/android-phase0-prepare.sh` скачивает его с GitHub
Release, проверяет SHA-256 и кладёт в `app/libs` и `plugins/android/libs`.
Версия AAR и Xray-core закреплена; при обновлении нужно менять обе версии и
хеш осознанно.

Локальный эмулятор без KVM не использовался как доказательство: software TCG
загружался слишком медленно, установка APK не завершилась. Это ограничение
среды, а не вывод о работоспособности. В CI используется тот же x86_64 API 34,
но с принудительным TCG (`ANDROID_I_WANT_MY_TCG=yes`) и таймаутом загрузки
1800 секунд; это медленнее аппаратного ускорения, однако функциональные
проверки не ослаблены.

## Локальные проверки libXray + TUN

Проверка сделана на Linux-сборке libXray 26.10.31
(`libxray-linux-x64.zip`, SHA-256
`27b9afad1c5ad4817c8fade6861f706906d2447f6a20090a69dccfdf3959b1ff`),
не на Android. Она доказывает семантику `env.xray.tun.fd` и TUN inbound, но не
заменяет Android-эмулятор.

Сценарий:

1. Создан TUN `kpv0` (`IFF_TUN | IFF_NO_PI`), fd 3.
2. Конфиг: TUN inbound `{"name":"kpv0","mtu":1500}`, freedom outbound
   `redirect: "127.0.0.1:8081"`, `env: {"xray.tun.fd":"3"}`.
3. `CGoInvoke` с `runXray` вернул `{"success":true,"data":{},"error":""}`;
   в логе `proxy/tun: kpv0 created`, `kpv0 up`, `Xray 26.10.31 started`.
4. На TUN назначен `10.9.0.2/24`, маршрут `10.9.0.1/32`; HTTP-серверы
   слушали 8080 и 8081.
5. `curl http://10.9.0.1:8080/` вернул `200 OK` и directory listing.
6. Лог 8081 получил `GET / HTTP/1.1`; лог 8080 остался пустым.

Это подтверждает, что тест в эмуляторе не может случайно «пройти» при обходе
TUN: запрос, не попавший в Xray, придёт на 8080, а не на 8081.

## Что должен доказать CI

Workflow `.github/workflows/android-phase0.yml` на `ubuntu-latest` с эмулятором
x86_64 API 34 (TCG, без KVM):

1. APK устанавливается и Activity запускается.
2. `libgojni.so` загружается, `xrayVersion` возвращает версию Xray.
3. `VpnService` поднимает TUN, `runXray` получает fd через `env.xray.tun.fd`
   и запускается в процессе приложения.
4. `getXrayState` возвращает `true`.
5. HTTP-запрос с эмулятора к `10.0.2.2:8080` проходит через TUN/Xray,
   Xray перенаправляет его на `127.0.0.1:8081`, опубликованный на хосте
   через `adb reverse`, а ответ возвращается клиенту. Это не зависит от
   внешней сети эмулятора, которая на TCG может не подняться.
6. Служба и состояние Xray остаются живыми после ухода Activity на Home.

CI также проверяет наличие `libgojni.so` и `libkartoshka_vpn_lib.so`,
`minSdk 26`, `targetSdk 35` и печатает logcat только с меткой `KPV_PHASE0`;
конфигурация и секреты в лог не попадают.

## История CI

| Run | Где упало | Причина |
|---|---|---|
| `44703208665` | Setup pnpm | конфликт `version: 10` и `packageManager: pnpm@11.25.0` |
| `44703367125` | Setup Android SDK | `sdkmanager` licenses; перешли на предустановленный SDK |
| `44703589415` | запуск эмулятора | у `ubuntu-latest` нет `/dev/kvm`; emulator 37 отказался от `-accel off` без `ANDROID_I_WANT_MY_TCG=yes` |
| `44705873986` | `adb install` | `android-emulator-runner` выполняет строки `script` по одной, переменная `APK` не сохранялась между строками |
| `44709119808` | запуск Xray | `tunnel started fd=204`, затем `bad file descriptor`: AOSP `closeDescriptors()` закрыл fd перед `exec` |
| `44716801743` | сборка TUN inbound | пустое `name` вызвало `net.Interfaces()`; Android запретил `NETLINK_ROUTE`: `netlinkrib: permission denied` |
| `44721901490` | `adb install` | PackageManager ещё не был готов: `Failure calling service package: Broken pipe (32)`; добавлены ожидание `pm`, `--no-streaming` и три попытки |
| `44725148006` | тест трафика | HTTP-клиент образа и буферизация логов Python-серверов; добавлены отдельный клиент и `python3 -u` |
| `44729064453` | post-boot шаг action | `android-emulator-runner` вызвал `input keyevent 82`, пока `InputManager` ещё не был готов: `Broken pipe` |
| `44732153599` | запуск эмулятора | AVD создался не в том каталоге, который искал `emulator`; задан явный `ANDROID_AVD_HOME` |
| `44734668107` | жизненный цикл сервиса | `am start -W` отвалился по таймауту, сервис преждевременно остановился; убран `-W`, сервис стартует явно |
| `44739817923` | исходящее соединение Xray | у эмулятора не поднялись `eth0`/`wlan0`; `dial tcp 10.0.2.2:8081: network is unreachable` |
| `44744072111` | проверка ответа | TUN и ответ 200 уже работали, но тест ожидал `Directory listing`, а сервер отдавал `index.html` |
| `44748613879` | — | **успех**: TUN→Xray→`127.0.0.1:8081`, HTTP 200, сервис пережил Home |

После `44709119808` вариант с binary + `ProcessBuilder` признан негодным для
передачи fd; spike переведён на libXray AAR. Это не ослабление проверки: тест
по-прежнему требует реального TUN→Xray→8081 и падает при обходе TUN.

## Результат успешного прогона

Прогон `44748613879`, HEAD `4148e19`, workflow «Android Phase 0 spike» —
`success`.

```text
APK: 59 718 269 байт
SHA-256: aa730ce96276e872c9081cda2077e377c0064c96ceb6b85938de8f8b2b72ea74
package: ru.kartoshka.vpn, versionCode 9010, versionName 0.9.10
minSdk 26, targetSdk 35, compileSdk 37
lib/x86_64/libgojni.so: 36 433 872 байта
lib/x86_64/libkartoshka_vpn_lib.so: 139 783 560 байт
libxray.so: отсутствует
```

Ключевые строки logcat:

```text
KPV_PHASE0: service onCreate
KPV_PHASE0: service onStartCommand action=com.plugin.vpn.action.START
KPV_PHASE0: xray version: 26.10.31
KPV_PHASE0: tunnel started fd=168
KPV_PHASE0: xray state: true
```

Access-лог Xray подтвердил приём запроса из TUN:

```text
from tcp:10.8.0.2:46072 accepted tcp:10.0.2.2:8080 [tun-in >> test-out]
```

Сервер на 8081 получил `GET / HTTP/1.0` и ответил `200`; в логе 8080 нет
`GET /`, только строка запуска сервера. Клиент получил `HTTP/1.0 200 OK`.
После `input keyevent 3` (Home) проверки `dumpsys activity services` и
`ps -A` прошли, тест завершился `PHASE0_EMULATOR_OK`.

## Риски, которые нельзя скрывать

- libXray AAR добавляет Go runtime и `libgojni.so` (36,4 МБ на x86_64) в APK.
  Это влияет на размер и память; точные цифры — после CI/замера, не по оценке.
- AAR скачивается при сборке, а не лежит в git. Без сети/без GitHub Release
  сборка не начнётся; SHA-256 и версия закреплены, но доступность ассета
  зависит от GitHub.
- `specialUse` foreground service type и `BIND_VPN_SERVICE` проверяются на API 34; на API 26–33 поведение отличается.
- Нет проверки 16-КБ страниц, подписи APK, Android 15/16, real device, смены сети, Doze, always-on VPN, split tunneling, DNS/IPv6 leaks. Это следующие фазы.
- Debug APK не подписан ключом владельца и не предназначен для распространения.
- Tauri Android всё ещё требует `compileSdk 37` из-за `tauri-android`; `targetSdk` остаётся 35. Это не то же самое, что target 37.
- Сервис в spike запускает тестовый конфиг `freedom` без реального сервера. Это проверка транспорта TUN→Xray→loopback, а не VPN-подписки.
- Проверка «после Home» не равна удалению задачи из recents или убийству
  процесса: это отдельный сценарий фазы 1.
- Автозапуск туннеля при загрузке Activity и access-лог — только для spike;
  в production их быть не должно.
- libXray — сторонняя официальная библиотека XTLS, но не часть Tauri. Её API
  может меняться между релизами; версия и хеш закреплены, обновление — отдельная
  задача с проверкой.

## Следующая фаза

Фаза 1: постоянный foreground service, consent/onRevoke, always-on, IPv6/DNS leak protection, сетевые callback'и, health-check/failover, уведомление, Quick Settings, split tunneling. Только после зелёного Phase 0 CI и отчёта.

## Фаза 1: решение по логике без UI

Рассматривались три варианта для health-check, failover, обновления подписок и
перезапуска ядра при закрытом WebView.

### Вариант 1. QuickJS/rquickjs в Rust

Rust-служба исполняет `src/subscription.js` и `src/xray-config.js` через
встроенный JS-движок. Плюс: один исходник правил и парсера. Минусы: нужно
встроить JS-движок и все зависимости модулей, пробросить `fetch`, `crypto`,
`URL`, `TextDecoder` и файловые API; растёт размер; появляется второй рантайм
рядом с WebView. В фазе 0 это не проверялось ни на одном прогоне. Оценивать
выигрыш не на чем, поэтому вариант не выбран.

### Вариант 2. Конфиг со всеми кандидатами собирается в UI один раз

UI (существующий общий JS) собирает полный Xray-конфиг: TUN inbound, выбранный
узел, пул кандидатов, `balancer`/`observatory`, DNS и правила. Конфиг передаётся
службе; служба хранит его зашифрованным, запускает libXray и перезапускает ядро
при падении. Failover выполняет сам Xray через `observatory` и `leastPing`, без
участия WebView. Это ровно та схема, которая уже доказана в фазе 0: прогон
`44748613879` передал JSON в `runXray`, получил `tunnel started fd=168` и
`xray state: true`, трафик прошёл через TUN. Новых подвижных частей нет.

Ограничение варианта: обновление подписок при полностью закрытом WebView не
реализуется в фазе 1. Это задача `WorkManager` фазы 3; в фазе 1 always-on
подключается к последнему сохранённому конфигу, а список подписок обновляется
при открытии приложения. В отчёте это будет указано как непроверенное/не
сделанное, без заявления о фоновом обновлении.

### Вариант 3. Портировать парсер и сборку конфига на Rust/Kotlin

Плюс: нет JS-рантайма в службе. Минус: дублирование `subscription.js` и
`xray-config.js` на двух языках, риск расхождения с десктопом и потери
паритета тестов. В фазе 0 не проверялось; объём работы несопоставим с фазой 1.

### Выбор

Выбран **вариант 2**. Доказательства: успешный прогон фазы 0 с JSON-конфигом и
TUN fd; отсутствие необходимости в новом рантайме; минимальное число подвижных
частей. Health-check и failover делегируются Xray (`observatory`,
`leastPing`), перезапуск ядра — службе. Обновление подписок при закрытом
WebView сознательно не входит в фазу 1 и будет отдельной задачей с
`WorkManager`.

### Как это применяется в фазе 1

- `buildAndroidXrayConfig()` собирает TUN-конфиг в общем JS; пользовательских
  HTTP/SOCKS inbound'ов нет. В фазе 1 служба добавляла loopback-only SOCKS
  inbound `health-in`; в фазе 1.6 он заменён на Unix-domain HTTP inbound
  `files/health.sock` с правами `0600`, TCP-порт не слушается (см. ниже).
- Служба получает только JSON, TUN fd и параметры split tunneling; не парсит
  ссылки и не знает UUID/пароли.
- Последний конфиг хранится в Android Keystore (AES-GCM) для always-on
  восстановления по null-intent или системному action `android.net.VpnService`.
- `observatory`/`balancer` работают при закрытой Activity; служба следит за
  `getXrayState` и перезапускает ядро без wake lock.

## Фаза 1.5: DNS, сеть, уведомления и отзыв согласия

Статус: ветка `feature/android-0.10-phase1-5`, Android-релиз не публикуется.
Проверки, которые требуют реального телефона, вынесены в
[`android-verification.md`](android-verification.md).

### DNS: почему одного блока `dns` недостаточно

До фазы 1.5 Android-конфиг содержал блок `dns` и правило
`inboundTag: ["dns-query"] -> proxy`, но не содержал outbound `dns` и правила
для порта 53. TUN принимает сырые IP-пакеты, поэтому DNS-запрос приложения —
это обычный UDP/TCP-пакет на порт 53. Без правила он уходил бы в proxy-outbound
как обычный DNS-пакет, а встроенный DoH-модуль вообще не участвовал бы. Это
означало бы либо открытый DNS через выход провайдера, либо отказ DNS.

Исправление в `buildAndroidXrayConfig()`:

1. Добавлен outbound `{ "tag": "dns-out", "protocol": "dns" }`.
2. Первым правилом добавлен перехват всего порта 53 из `tun-in`:
   `{"type":"field","inboundTag":["tun-in"],"port":"53","outboundTag":"dns-out"}`.
3. Встроенный DNS резолвит имена через DoH-серверы, а его собственные запросы
   помечены тегом `dns-query` и правилом отправляются в тот же proxy-outbound.

Итоговый путь: приложение → TUN → `dns-out` → встроенный DNS → DoH
(`https://1.1.1.1/dns-query` или `https://77.88.8.8/dns-query`) → proxy-outbound
→ сервер. Проверка `xray run -test` на ядре 26.10.31 проходит; в CI путь
доказывается ответом probe-приложения на запрос к `192.0.2.53:53` (TEST-NET-1,
не маршрутизируется в интернете) и строкой `CONNECT 1.1.1.1:443` в журнале
локального SOCKS5-сервера.

### DoH по IP и SAN

`shared/dns-providers.json` содержит только IP-адреса DoH-серверов; имена
провайдеров не используются ни в `doh.rs`, ни в `builtinDns()`. Для каждого
IPv4-адреса CI выполняет `openssl s_client -verify_ip` и требует IP SAN.
Проверены 4 провайдера и 8 адресов:

| Провайдер | IPv4 |
|---|---|
| Яндекс | `77.88.8.8`, `77.88.8.1` |
| Cloudflare | `1.1.1.1`, `1.0.0.1` |
| Google | `8.8.8.8`, `8.8.4.4` |
| Quad9 | `9.9.9.9`, `149.112.112.112` |

Скрипт `scripts/check-doh-san.py` завершает работу с ошибкой, если адрес не
имеет IP SAN или сертификат недействителен. Это проверка сертификата, а не
доступности конкретного провайдера из конкретной сети.

### Geodata в APK

APK не содержит `geosite.dat` и `geoip.dat`. libXray ищет их относительно
`/system/bin`, поэтому Android-конфиг с `geosite:category-ru` падал ещё до
запуска ядра:

```text
illegal domain rule: geosite:category-ru
failed to open geosite.dat > stat /system/bin/geosite.dat: no such file or directory
```

`buildAndroidXrayConfig()` передаёт `geodata: false`. Встроенные direct-правила
в этом режиме используют только `domain:ru`, `domain:xn--p1ai`,
`domain:localhost` и явные private CIDR; `builtinDns()` не добавляет
`geosite:category-ru`. Desktop сохраняет полный набор `geosite:`/`geoip:`.

Ограничение: routing-профиль из подписки, содержащий `geosite:`/`geoip:`, в
этой фазе не фильтруется. Такой профиль нужно либо поддержать вместе с
geodata в APK, либо отклонить с понятной ошибкой в следующей фазе.

### Смена сети и health-check

`KartoshkaVpnService` регистрирует `registerDefaultNetworkCallback()`.
При смене сети TUN и ядро не пересоздаются сразу: Android направляет новые
сокеты через новую underlying-сеть, а разрыв старого TUN закрыл бы fd, которым
владеет libXray. После `onAvailable`, `onLost` и смены default-сети служба
запускает серию быстрых проверок: первый probe через 1 с, затем каждые 3 с, не
более шести попыток. После двух неудач подряд вызывается
`restartCore("network")`: ядро останавливается, старый TUN закрывается,
создаётся новый TUN и ядро запускается с тем же конфигом. Бюджет перезапусков
(три попытки на эпизод, сброс после минуты здоровой работы) сохраняется.
Цель — вернуть трафик за 10–15 с на эмуляторе; фактическое время печатается в
CI как `NETWORK_RECOVERY_SECONDS`.

CI отдельно проверяет сам механизм двух неудач: при выключенном локальном
SOCKS-сервере после возврата сети печатаются `NETWORK_FAST_CHECKS_OK`,
`fast health failed twice; restarting core`, `restarting core (network)`,
`core restarted`, `NETWORK_FAST_TWO_FAILURES_OK`, `NETWORK_FAST_RESTART_OK`;
после восстановления сервера — `health probe recovered`. Это проверка
перезапуска с пересозданием TUN, а не только факта «трафик пошёл».

Health-inbound `health-in` — HTTP-прокси на Unix-domain сокете
`files/health.sock`, который Xray создаёт с правами `0600`; TCP-порт не
выделяется и не слушается. Правило `health-in -> proxy` (или
`balancerTag: auto` в авто-режиме) ставится первым, чтобы правила подписки не
увели проверку в `direct`. Проверка отправляет HTTP `generate_204` через этот
сокет к двум адресам по очереди:
`http://connectivitycheck.gstatic.com/generate_204` и
`http://clients3.google.com/generate_204`. Ответ `204` хотя бы от одного
адреса означает, что живы ядро и proxy-outbound. В покое проверка идёт каждые
30 с с джиттером ±3 с. После трёх неудач подряд в обычном режиме вызывается
`restartCore("health")`. Если активной сети нет (авиарежим), неудачи не
считаются: ждём network callback, а не сжигаем бюджет перезапуска.

CI отдельно подтверждает оба адреса: `HEALTH_ENDPOINT_OK endpoint=
connectivitycheck.gstatic.com`, `HEALTH_ENDPOINT_OK endpoint=
clients3.google.com` и итог `HEALTH_ENDPOINTS_OK`. Если один адрес недоступен,
health остаётся живым по второму, а тест печатает `HEALTH_ENDPOINTS_PARTIAL`,
а не выдаёт один endpoint за два.

CI проверяет, что у UID приложения нет ни одного TCP-сокета в состоянии
`LISTEN` (`/proc/net/tcp` и `/proc/net/tcp6`) в состояниях connected,
auto-mode, during-health-check и после UI-подключения. Это строже прежней
проверки «разрешён только loopback-слушатель».

Почему не `Network.bindSocket` к VPN-сети: приложение-владелец VPN обязано
быть исключено из TUN по UID, иначе собственные исходящие сокеты ядра уходят
в собственный TUN и зацикливаются. Android в этом случае отклоняет
`Network.bindSocket` к своей VPN-сети с `EPERM` (см. обсуждение
ics-openvpn#1058), поэтому UDP-проверка «изнутри TUN» из основного процесса
невозможна. Перехват TUN и встроенный DNS проверяются отдельным probe-APK в
CI: он не исключён из VPN и отвечает на запрос к `192.0.2.53:53` только если
пакет прошёл TUN и `dns-out`. Это разделение зафиксировано в отчёте: health
проверяет живость ядра и proxy, probe — сам перехват.

Для Hysteria2 (UDP) риск другой: после смены сети старый UDP-сокет может
остаться «залипшим» и не получать ответы. Быстрая серия проверяет путь теми же
HTTP-запросами через прокси; после двух неудач `restartCore("network")`
закрывает ядро и пересоздаёт UDP-сокет вместе с TUN. Это не проверено на
реальном Hysteria2-сервере в CI; сценарий описан в ручном чек-листе.

### Авто-режим и уведомление

libXray 26.10.31 не отдаёт надёжный активный узел balancer'а. Поэтому в
авто-режиме (`autoMode=true`) служба не показывает страну и имя узла: в
уведомлении только «Авто-режим». Это осознанно нейтральный текст, а не
подстановка первого узла пула. При переключении balancer'а Xray уведомление не
меняется, потому что достоверного события о новом узле нет; ложные данные
запрещены. Если libXray добавит API активного узла, это будет отдельная задача.

### Локальная сеть до API 33

`VpnService.Builder.excludeRoute()` существует с API 33. На API 26–32 нельзя
одновременно поставить маршрут `0.0.0.0/0` и исключить `10/8`, `172.16/12`,
`192.168/16`, `fc00::/7`, `fe80::/10`. Служба в этом случае пишет
`local-network exclusion requires API 33` и не делает вид, что ограничение
применено. UI получает `localNetworkSupported=false` из команды `info` и
показывает «Недоступно на Android 12 и ниже», отключая переключатель.

### POST_NOTIFICATIONS и onRevoke

На Android 13+ отказ в `POST_NOTIFICATIONS` не останавливает foreground
service и туннель. UI получает `notificationsGranted=false`, показывает
подсказку и кнопку «Открыть настройки уведомлений». Это проверяется в CI:
после `pm revoke` служба и процесс живы, а JS-тест подтверждает текст
подсказки.

`onRevoke()` вызывается, когда согласие на VPN отозвано пользователем или
другое приложение стало активным VPN. Служба пишет ошибку, показывает
уведомление «VPN отключён другим приложением или пользователем», закрывает TUN
и ядро и останавливается. Повторное подключение снова требует системного
согласия; это проверяется вторым probe-VpnService в CI.

Always-on VPN — механизм Android, но приложение обязано не мешать системе
перезапустить службу. Читать `Settings.Secure.ALWAYS_ON_VPN_APP` нельзя: это
`@hide`-ключ, а на Android 12+ обращение из стороннего приложения даёт
`SecurityException` (подтверждено логом CI). Публичный
`VpnService.isAlwaysOn()` тоже нельзя использовать до `establish()`: пока
`VpnManager` не знает owner UID, метод возвращает false. Поэтому служба хранит
persisted-флаг `always_on_desired` в `SharedPreferences` (`kpv_service` /
`always_on_desired`), выставляет его при явном подключении и подтверждает
`VpnService.isAlwaysOn()` после `establish()` и в watchdog каждые 15 с
(`always-on confirmed=true/false`). Явная остановка и `onRevoke` очищают флаг.

`onStartCommand()` всегда возвращает `START_STICKY`; null-intent после kill
проверяет persisted-флаг. Если always-on включён, служба загружает конфиг из
Android Keystore и снова поднимает TUN. Если флаг снят, служба пишет
`onStartCommand action=null alwaysOn=false`, не создаёт туннель и вызывает
`stopSelf()`; обычное подключение не восстанавливается молча. `force-stop`
по-прежнему запрещает перезапуск — это поведение платформы, а не приложения.

После перезагрузки AOSP `Vpn.startAlwaysOnVpn()` запускает службу явным
действием `android.net.VpnService`. Persisted-флаг мог остаться `false`, если
пользователь включил always-on уже после подключения и сразу перезагрузил
телефон. Поэтому в фазе 1.6 добавлена отдельная ветка `onStartCommand` для
этого действия: она считает системный запуск доказательством always-on,
записывает `always_on_desired=true` в `SharedPreferences` и поднимает туннель
из сохранённого конфига. Ветка для null-intent по-прежнему требует флаг, чтобы
обычный `START_STICKY` не включал VPN самовольно. CI проверяет после reboot не
только `tunnel started fd=`, но и строки
`onStartCommand action=android.net.VpnService` и
`onBind action=android.net.VpnService`.

`onBind()` логирует действие и вызывает `super.onBind()`, поэтому системная
привязка `android.net.VpnService` обрабатывается базовым `VpnService`. Если
система привязывается с `android.net.VpnService`, persisted-флаг включён,
туннель ещё не запущен и служба не останавливается, `onBind()` сам поднимает
always-on-туннель из сохранённого конфига (`onBind starting always-on tunnel`).
Это закрывает случай, когда после kill приходит rebind без нового
`onStartCommand`.

CI ждёт не менее 120 с после `kill -9` и после `am crash` (без `force-stop`) и
проверяет новый PID, `dumpsys vpn_management` (на старых образах — `dumpsys
vpn`), строки `onStartCommand action=null alwaysOn=true` или
`onBind starting always-on tunnel`, `onBind action=android.net.VpnService` и
`tunnel started fd=`. Перед kill тест отдельно требует
`startRequested=true` и `stopIfKilled=false`, иначе это дефект приложения.

На Android 14 обнаружена гонка платформы, которая иногда отменяет sticky
перезапуск. AOSP `Vpn.interfaceRemoved()` при исчезновении TUN вызывает
`unbindService(mConnection)` и `cleanupVpnStateLocked()`
(`services/core/java/com/android/server/connectivity/Vpn.java`, android14-release,
строки 2181–2215). Если процесс уже мёртв, `unbindService` бросает
`DeadObjectException`; `ActiveServices` в этот момент удаляет запись службы
через `serviceProcessGoneLocked()`/`serviceDoneExecutingLocked(finishing)`, и
последующий `killServicesLocked()` уже не видит `ServiceRecord`, поэтому
`scheduleServiceRestartLocked()` не вызывается. В `dumpsys vpn_management`
остаётся `Active vpn type: -1`, `sessionId=null`; в `dumpsys activity services`
запись может остаться с `app=null`, `startRequested=true`,
`stopIfKilled=false`, но без `Scheduling restart of crashed service`.

Тест не выдаёт это за успех. При наличии ровно таких доказательств он печатает
`ALWAYS_ON_KILL_UNVERIFIED` или `ALWAYS_ON_CRASH_UNVERIFIED` и продолжает
проверку второго способа; при любом другом расхождении — падает. Пометка
означает: восстановление после SIGKILL/`am crash` на эмуляторе API 34 не
подтверждено, причина в гонке AOSP, на реальном телефоне не проверено.
`ALWAYS_ON_REBOOT_OK` при этом подтверждён отдельно. Это не отменяет
требование к приложению принимать системный action и null-intent: обе ветки
проверяются в rebind/reboot сценариях.

Ссылки на исходники AOSP:
[`Vpn.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android14-release/services/core/java/com/android/server/connectivity/Vpn.java)
и
[`ActiveServices.java`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android14-release/services/core/java/com/android/server/am/ActiveServices.java).
Независимое воспроизведение той же гонки на Android 14:
[LxBox issue #115](https://github.com/Leadaxe/LxBox/issues/115).

Порядок проверок в CI важен: `onRevoke` выполняется до always-on. Если
always-on уже активен, второй `VpnService` не может забрать туннель:
`Vpn.prepare()` возвращает false для нового пакета, пока always-on-пакет
текущий. Поэтому CI сначала проверяет отзыв согласия вторым приложением,
восстанавливает обычное подключение, и только затем включает always-on и
перезагружает эмулятор.

Для тестового согласия CI использует `cmd appops set --uid <uid> ACTIVATE_VPN
allow`, а не запись package-mode. На API 35 запись package-mode из shell без
проверенного пакета не сохраняется, и `cmd appops get` показывает
`No operations`; UID-режим — тот же fallback, который
`VpnService.prepare()` читает, когда package-mode равен default. Это только
тестовая настройка эмулятора, в приложении она не используется.

### Разрешения Tauri и диагностика

Команды Android-плагина должны быть перечислены в `plugins/build.rs`
(`COMMANDS`), в `plugins/permissions/default.toml` и в
`src-tauri/capabilities/default.json`. Если команда есть в обработчике
Rust/Kotlin, но отсутствует в `COMMANDS`, Tauri отклоняет вызов из UI:
подключение и `info` молча не доходят до службы. В фазе 1.5 список был
неполным (`ping`, `start_test`, `stop_test`, `status`), поэтому UI не мог
вызвать `android_info`, `android_connect`, `android_open_notification_settings`
и остальные команды. Список синхронизирован, добавлен тест
`tests/plugin-permissions.test.js`, который сверяет обработчик, `COMMANDS` и
`default.toml`, а также каждый вызов `plugin('...')` из
`src/android-bridge.js` с `COMMANDS`, `default.toml` и наличием `vpn:default`
в `src-tauri/capabilities/default.json`. После исправления в logcat
появляется `KPV_PHASE1: info sdk=... notificationsGranted=...`.

### Итог проверок в CI

Финальный прогон Android: `47154162006` (commit `87ba180`), Desktop builds:
`47154178862`. Все job'ы зелёные: build, release-size x86_64 и arm64-v8a,
эмуляторы API 30, 34, 35, 36. Это тот же код, что проверялся прогоном
`47147011629` (commit `d38feac`); коммит `87ba180` добавляет только печать
доказательств в тестовый скрипт.

Подтверждено в API 34:

- `DOH_SAN_OK providers=4 ipv4=8` — IP SAN всех адресов из
  `shared/dns-providers.json`.
- `PROBE_DNS_OK server=192.0.2.53 rcode=0 answers=2`, `DNS_E2E_OK`, строки
  ядра `taking detour [dns-out]`, `from udp:... [tun-in -> dns-out]`,
  `from DNS accepted https://1.1.1.1/dns-query [dns-query -> proxy]`.
- `AUTO_NOTIFICATION_OK` — в авто-режиме нет страны и имени узла.
- `POST_NOTIFICATIONS_STATE ... granted=false`, `POST_NOTIFICATIONS_UI_HINT_OK`,
  `POST_NOTIFICATIONS_RUNTIME_OK` — отказ не убивает службу и туннель.
- `HEALTH_ENDPOINT_OK endpoint=connectivitycheck.gstatic.com`,
  `HEALTH_ENDPOINT_OK endpoint=clients3.google.com`, `HEALTH_ENDPOINTS_OK` —
  оба адреса `generate_204` ответили; в logcat отдельно видны
  `health probe start/ok endpoint=...` для каждого. Приложение считается
  живым, если отвечает хотя бы один адрес.
- `NETWORK_RECOVERY_SECONDS=0`, `NETWORK_CHANGE_CORE_KEPT`,
  `NETWORK_CHANGE_OK`, `EXCLUDED_APP_OK` — после выключения и включения
  airplane mode ядро не перезапускалось, исключённое приложение ходит
  напрямую. Ноль секунд — это восстановление уже существующего ядра на
  эмуляторе, а не реальный handover Wi-Fi/LTE.
- `NETWORK_FAST_CHECKS_OK`, `NETWORK_FAST_TWO_FAILURES_OK`,
  `NETWORK_FAST_RESTART_SECONDS=14`, `NETWORK_FAST_RESTART_OK` — после смены
  сети две быстрые проверки подряд завершились ошибкой; logcat подтверждает
  `fast health failed twice; restarting core`, `restarting core (network),
  attempt 2`, `core restarted: true`, затем `health probe recovered`.
  Бюджет перезапусков сохранён: второй attempt, не бесконечный цикл.
- `HEALTH_RESTART_OK`, `HEALTH_RECOVERY_SECONDS=31`, `HEALTH_RECOVERY_OK`.
- `ON_REVOKE_OK`, `REVOKE_CONSENT_REQUIRED`, `REVOKE_CONSENT_OK` — отзыв
  согласия, остановка службы, уведомление и повторный запрос согласия.
- `ALWAYS_ON_CONFIGURED`, `ALWAYS_ON_REBOOT_OK` — автозапуск после перезагрузки.
- `ALWAYS_ON_KILL_UNVERIFIED` и `ALWAYS_ON_CRASH_UNVERIFIED` — отдельные
  сценарии SIGKILL и `am crash` не приводят к перезапуску always-on на
  Android 14. Evidence: `app=null`, `startRequested=true`,
  `stopIfKilled=false`, `Active vpn type: -1`,
  `Vpn$1.interfaceRemoved(Vpn.java:2302)`, `DeadObjectException`, нет строки
  `Scheduling restart`. Это подтверждённая гонка AOSP при unbind, а не
  ослабление теста; сценарий остаётся UNVERIFIED.
- `SHORTCUT_OK kpv_toggle`; `TILE_UNVERIFIED` — `cmd statusbar add-tile`
  возвращает успех, но плитка не появляется в `dumpsys statusbar`, поэтому
  плитка не считается проверенной.
- `NO_TCP_LISTEN_OK` для состояний connected, during-health-check,
  auto-mode, before-health-failure, after-health-restart,
  after-ui-disconnect; `HEALTH_SOCKET_MODE_OK state=during-health-check
  mode=600 type=socket` — health-канал остаётся Unix-сокетом, TCP-порт не
  слушается.
- `UI_CDP_OK`, `UI_CDP_E2E_OK` — реальный WebView-тест через CDP, не только
  сборка APK.

API 30: `LOCAL_NETWORK_HINT_OK`, `PHASE15_SMOKE_OK api=30`. API 35 и 36:
`PHASE15_SMOKE_OK`. Release-манифест: `RELEASE_MANIFEST_OK package=ru.kartoshka.vpn
permissions=6`, `16KB_ALIGNMENT_OK` для обеих ABI. Размер release APK:
x86_64 — `17592770` байт, arm64-v8a — `16410432` байта.

### Что осталось за пределами фазы 1.5

- Реальный телефон, реальные VLESS Reality/XHTTP/Trojan/Hysteria2-серверы,
  внешний IP и DNS-leak тесты — только ручной чек-лист.
- Автоматический выбор узла при сбое ядра (failover) и уведомление о смене
  узла остаются в существующей логике JS; в этой фазе они не менялись.
- Обновление подписок при закрытом WebView, WorkManager, port hopping,
  DPAPI/Keystore для всех данных — следующие задачи, не эта фаза.
