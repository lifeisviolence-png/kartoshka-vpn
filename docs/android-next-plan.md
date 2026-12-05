# KartoshkaVPN Android — план после Phase 1.6

Дата: 5 декабря 2026
Ветка: `feature/android-0.10-phase1-6`
Базовый коммит до изменений: `9633c28253f4819760e911d025305c60e27144a2`

## Что исправлено в текущей рабочей итерации

1. Импорт HTTP(S)-подписок переведён с `fetch()` в Android WebView на нативную Tauri/Rust-команду `fetch_subscription_android`. Это устраняет типичный `Failed to fetch`, вызванный CORS/ограничениями локального WebView, добавляет таймауты, редиректы до 5 переходов, проверку HTTP-статуса и понятные сообщения ошибки.
2. Для Android добавлен отдельный mobile UI layer: нижняя навигация, полноширинные страницы, крупные touch-targets, bottom-sheet импорт и мобильная плотность карточек. Desktop sidebar/layout не переиспользуется как основной мобильный каркас.
3. Пройдены JS-регрессии и Vite production build.

## Следующая последовательность

### Этап A — локальная сборка и smoke test

- Установить только user-level Rust stable, `cargo-ndk` и JDK 17.
- Выполнить `pnpm install --frozen-lockfile`, frontend build и Android ARM64 debug build.
- Установить APK на AVD API 36 и проверить: запуск, открытие импорта, HTTPS-подписка, прямой VLESS/VMess/Trojan/SS/Hysteria2 URI.
- Проверить, что ошибка подписки показывает HTTP/network diagnostic, а не безымянный `Failed to fetch`.

### Этап B — Android VPN end-to-end

- На тестовом Android-устройстве импортировать тестовую подписку и выдать системное VPN-разрешение.
- Подключить TUN и проверить внешний IP, DNS и фактический HTTP-трафик через тестовый сервер.
- Проверить отключение, повторное подключение, смену Wi-Fi/LTE и восстановление после потери сети.
- Отдельно проверить API 34: `kill`, `am crash`, Always-on, dumpsys и возврат сервиса.
- Не считать APK рабочим VPN только по факту запуска Activity или успешной сборки.

### Этап C — hardening и release

- Добавить UI/CDP smoke test для import → permission → connect → traffic → disconnect.
- Зафиксировать plugin permissions и Android API matrix 30/34/35/36.
- Собрать ARM64 и x86_64 release-size артефакты.
- Унифицировать versionName/versionCode/filename/tag; текущий исторический prerelease содержит расхождение `0.9.10` и `0.10-preview`.
- Использовать release signing key владельца; debug APK не продвигать в stable.
- Выпустить новый prerelease только после сохранения checksum и логов реального подключения.

## Что нельзя честно заявить до завершения этапа B

- Реальное VPN-подключение к серверу.
- Работу на физическом телефоне.
- Always-on после убийства процесса.
- Hysteria2 UDP handover.
- Production readiness или release signing.

## Текущий блокер окружения

Android SDK и AVD найдены на Mac. В стандартных пользовательских путях отсутствуют Rust/cargo-ndk и JDK. Без них нельзя пересобрать изменённый Rust/Tauri Android APK в этой сессии. Установка требует отдельного разрешения, потому что изменяет user-level toolchain; проектные JS-зависимости уже доступны и тестируются локально.
