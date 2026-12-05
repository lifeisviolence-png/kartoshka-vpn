// macOS implementation of the platform surface used by the proxy transaction.
//
// macOS keeps proxy settings per network service (Wi-Fi, Ethernet, ...). The
// Windows transaction stores five registry values, which cannot represent
// heterogeneous services. This module therefore captures a complete snapshot of
// every enabled service and applies/restores it exactly. The generic transaction
// in main.rs calls this module directly for macOS snapshots.
use super::RawValue;
use serde::{Deserialize, Serialize};
use std::{
    ffi::c_void,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs},
    os::fd::AsRawFd,
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::mpsc,
    time::{Duration, Instant},
};

const NETWORKSETUP: &str = "/usr/sbin/networksetup";
const LSOF: &str = "/usr/sbin/lsof";
const INSTANCE_LOCK: &str = "/tmp/ru.kartoshka.vpn.instance.lock";
const TRANSACTION_LOCK: &str = "/tmp/ru.kartoshka.vpn.transaction.lock";
const STATE_PREFIX: &[u8] = b"KPV3-MAC\0";
const LOCAL_HOST: &str = "127.0.0.1";
const LOCAL_PORT: u16 = 2080;
const LOCAL_SOCKS_PORT: u16 = 2081;
// `networksetup` takes a space-separated bypass list. `<local>` is a WinINet
// token and must never be passed to macOS. Loopback literals are enough for the
// local Xray listener; `localhost` also covers IPv6 resolution.
const LOCAL_BYPASS_DOMAINS: [&str; 2] = ["127.0.0.1", "localhost"];
const KEYCHAIN_SERVICE: &[u8] = b"ru.kartoshka.vpn";
const KEYCHAIN_ACCOUNT: &[u8] = b"secure-state";
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProxyConfig {
    pub enabled: bool,
    pub server: String,
    pub port: u16,
    pub authenticated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutoProxyConfig {
    pub enabled: bool,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceState {
    pub name: String,
    pub web: ProxyConfig,
    pub secure_web: ProxyConfig,
    pub socks: ProxyConfig,
    pub bypass: Vec<String>,
    pub auto_proxy: AutoProxyConfig,
    pub auto_discovery: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub services: Vec<ServiceState>,
}

impl Snapshot {
    pub fn validate(&self) -> Result<(), String> {
        if self.services.is_empty() {
            return Err("В снимке macOS нет ни одного сетевого сервиса".into());
        }
        let mut names = std::collections::HashSet::new();
        for service in &self.services {
            if service.name.trim().is_empty() || !names.insert(service.name.as_str()) {
                return Err("В снимке macOS повторяется или пустое имя сетевого сервиса".into());
            }
            for (label, proxy) in [
                ("HTTP", &service.web),
                ("HTTPS", &service.secure_web),
                ("SOCKS", &service.socks),
            ] {
                if proxy.enabled && (proxy.server.trim().is_empty() || proxy.port == 0) {
                    return Err(format!(
                        "Некорректный {label}-proxy в сервисе «{}»: включён без адреса",
                        service.name
                    ));
                }
            }
            if service.auto_proxy.enabled && service.auto_proxy.url.trim().is_empty() {
                return Err(format!(
                    "Некорректный PAC в сервисе «{}»: включён без URL",
                    service.name
                ));
            }
        }
        Ok(())
    }
}

pub struct Instance {
    file: File,
}
pub struct ResourceLock {
    file: File,
}

fn flock(file: &File, operation: i32) -> Result<(), String> {
    if unsafe { libc::flock(file.as_raw_fd(), operation) } == 0 {
        Ok(())
    } else {
        Err(format!(
            "Не удалось заблокировать файл: {}",
            std::io::Error::last_os_error()
        ))
    }
}

fn open_lock(path: &str) -> Result<File, String> {
    OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| format!("Не удалось открыть блокировку {path}: {e}"))
}

impl Drop for Instance {
    fn drop(&mut self) {
        let _ = flock(&self.file, libc::LOCK_UN);
    }
}
impl Drop for ResourceLock {
    fn drop(&mut self) {
        let _ = flock(&self.file, libc::LOCK_UN);
    }
}

pub fn one_instance() -> Result<Instance, String> {
    let file = open_lock(INSTANCE_LOCK)?;
    for _ in 0..20 {
        match flock(&file, libc::LOCK_EX | libc::LOCK_NB) {
            Ok(()) => return Ok(Instance { file }),
            Err(_) => std::thread::sleep(Duration::from_millis(250)),
        }
    }
    Err("Уже запущен другой экземпляр КартошкаVPN".into())
}

pub fn lock() -> Result<ResourceLock, String> {
    let file = open_lock(TRANSACTION_LOCK)?;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match flock(&file, libc::LOCK_EX | libc::LOCK_NB) {
            Ok(()) => return Ok(ResourceLock { file }),
            Err(_) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(e) => return Err(format!("Не удалось дождаться блокировки proxy: {e}")),
        }
    }
}

// Proxy snapshot contains only proxy endpoints, not subscription credentials.
// It is written with mode 0600 and marked as a macOS-format file. Secrets live in
// the login Keychain (see keychain_* below), not in this file.
pub fn protect(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = STATE_PREFIX.to_vec();
    out.extend_from_slice(input);
    Ok(out)
}

pub fn unprotect(input: &[u8]) -> Result<Vec<u8>, String> {
    input
        .strip_prefix(STATE_PREFIX)
        .map(|value| value.to_vec())
        .ok_or_else(|| "state.locked".to_string())
}

pub fn parent_identity() -> Result<(u32, u64), String> {
    // PID identity is checked again by proc_pidpath before the watchdog sends a
    // signal. macOS does not expose the Windows creation-time tuple through this
    // small platform surface.
    Ok((std::process::id(), 0))
}

pub fn child_identity(child: &Child) -> Result<(u32, u64), String> {
    Ok((child.id(), 0))
}

pub fn ensure_core_job() -> Result<(), String> {
    // macOS has no Windows Job Object. The watchdog below is the containment
    // mechanism: it restores proxy settings and terminates an orphaned Xray.
    Ok(())
}

pub fn core_in_job(_: &Child) -> Result<bool, String> {
    // Kept for the shared transaction API. The actual macOS safety property is
    // the independent watchdog, not a Job Object.
    Ok(true)
}

#[allow(dead_code)]
pub fn watchdog_creation_flags() -> Result<u32, String> {
    Ok(0)
}

pub fn show_error(message: &str) {
    if std::env::var_os("KARTOVPN_WATCHDOG_NO_MODAL").is_none() {
        let escaped = message
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', " ");
        let script = format!(
            "display alert \"КартошкаVPN\" message \"{escaped}\" as critical buttons {{\"OK\"}} default button \"OK\""
        );
        let _ = Command::new("/usr/bin/osascript")
            .args(["-e", &script])
            .status();
    }
    eprintln!("{message}");
}

fn services() -> Result<Vec<String>, String> {
    let output = Command::new(NETWORKSETUP)
        .arg("-listallnetworkservices")
        .output()
        .map_err(|e| format!("Не удалось получить список сетевых сервисов macOS: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "networksetup не вернул список сервисов: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut result = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.contains("asterisk") {
            continue;
        }
        // Disabled services are prefixed with an asterisk.
        if line.starts_with('*') {
            continue;
        }
        result.push(line.to_string());
    }
    if result.is_empty() {
        return Err("В macOS нет включённых сетевых сервисов для настройки proxy".into());
    }
    Ok(result)
}

fn run(args: &[&str]) -> Result<String, String> {
    let output = Command::new(NETWORKSETUP)
        .args(args)
        .output()
        .map_err(|e| format!("Не удалось выполнить networksetup: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "networksetup {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn permission_error(error: &str) -> bool {
    let text = error.to_ascii_lowercase();
    text.contains("must be root")
        || text.contains("administrator")
        || text.contains("not authorized")
        || text.contains("permission denied")
        || text.contains("authorization")
}

fn run_admin_script(body: &str) -> Result<(), String> {
    let script = std::env::temp_dir().join(format!(
        "kartoshka-network-{}.sh",
        std::process::id()
    ));
    fs::write(&script, body).map_err(|error| format!("Не удалось создать admin-скрипт: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&script, fs::Permissions::from_mode(0o700));
    }
    let apple = format!(
        "do shell script \"/bin/sh {}\" with administrator privileges",
        shell_quote(&script.to_string_lossy())
    );
    let status = Command::new("/usr/bin/osascript")
        .args(["-e", &apple])
        .status()
        .map_err(|error| format!("Не удалось запросить права администратора: {error}"))?;
    let _ = fs::remove_file(&script);
    if status.success() {
        Ok(())
    } else {
        Err("macOS не разрешила изменить системный proxy. Нажмите «Разрешить» в запросе пароля администратора."
            .into())
    }
}

fn push_command(lines: &mut Vec<String>, args: &[&str]) {
    let mut line = shell_quote(NETWORKSETUP);
    for arg in args {
        line.push(' ');
        line.push_str(&shell_quote(arg));
    }
    lines.push(line);
}

fn normalized_server(server: &str) -> String {
    let server = server.trim();
    if server.eq_ignore_ascii_case("(null)") || server == "0.0.0.0" {
        String::new()
    } else {
        server.to_string()
    }
}

fn parse_proxy(output: &str) -> ProxyConfig {
    let mut enabled = false;
    let mut server = String::new();
    let mut port = 0u16;
    let mut authenticated = false;
    for line in output.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "Enabled" => enabled = value.eq_ignore_ascii_case("Yes"),
            "Server" => server = normalized_server(value),
            "Port" => port = value.parse().unwrap_or(0),
            "Authenticated Proxy Enabled" => {
                authenticated = matches!(value, "1" | "Yes" | "true")
            }
            _ => {}
        }
    }
    if server.is_empty() {
        port = 0;
    }
    ProxyConfig {
        enabled,
        server,
        port,
        authenticated,
    }
}

fn get_proxy(service: &str, secure: bool) -> Result<ProxyConfig, String> {
    let option = if secure {
        "-getsecurewebproxy"
    } else {
        "-getwebproxy"
    };
    run(&[option, service]).map(|out| parse_proxy(&out))
}

fn get_socks_proxy(service: &str) -> Result<ProxyConfig, String> {
    run(&["-getsocksfirewallproxy", service]).map(|out| parse_proxy(&out))
}

fn get_bypass(service: &str) -> Result<Vec<String>, String> {
    let output = run(&["-getproxybypassdomains", service])?;
    let mut domains = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() || line.contains("aren't any") || line.contains("are no") {
            continue;
        }
        domains.push(line.to_string());
    }
    Ok(normalize_domains(domains))
}

fn normalize_domains(mut domains: Vec<String>) -> Vec<String> {
    for domain in &mut domains {
        *domain = domain.trim().to_lowercase();
    }
    domains.sort();
    domains.dedup();
    domains
}

fn get_auto_proxy(service: &str) -> Result<AutoProxyConfig, String> {
    let output = run(&["-getautoproxyurl", service])?;
    let mut url = String::new();
    let mut enabled = false;
    for line in output.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        match key.trim() {
            "URL" => {
                let value = value.trim();
                if !value.eq_ignore_ascii_case("(null)") {
                    url = value.to_string();
                }
            }
            "Enabled" => enabled = value.trim().eq_ignore_ascii_case("Yes"),
            _ => {}
        }
    }
    if url.is_empty() {
        enabled = false;
    }
    Ok(AutoProxyConfig { enabled, url })
}

fn get_auto_discovery(service: &str) -> Result<bool, String> {
    let output = run(&["-getproxyautodiscovery", service])?;
    Ok(output
        .lines()
        .any(|line| line.contains("Auto Proxy Discovery: On")))
}

fn capture_service(name: &str) -> Result<ServiceState, String> {
    Ok(ServiceState {
        name: name.to_string(),
        web: get_proxy(name, false)?,
        secure_web: get_proxy(name, true)?,
        socks: get_socks_proxy(name)?,
        bypass: get_bypass(name)?,
        auto_proxy: get_auto_proxy(name)?,
        auto_discovery: get_auto_discovery(name)?,
    })
}

pub fn capture() -> Result<Snapshot, String> {
    let mut result = Vec::new();
    for service in services()? {
        result.push(capture_service(&service)?);
    }
    let snapshot = Snapshot { services: result };
    snapshot.validate()?;
    Ok(snapshot)
}

fn local_proxy() -> ProxyConfig {
    ProxyConfig {
        enabled: true,
        server: LOCAL_HOST.into(),
        port: LOCAL_PORT,
        authenticated: false,
    }
}

fn local_socks_proxy() -> ProxyConfig {
    ProxyConfig {
        enabled: true,
        server: LOCAL_HOST.into(),
        port: LOCAL_SOCKS_PORT,
        authenticated: false,
    }
}

fn applied_service(before: &ServiceState) -> ServiceState {
    ServiceState {
        name: before.name.clone(),
        web: local_proxy(),
        secure_web: local_proxy(),
        socks: local_socks_proxy(),
        bypass: normalize_domains(
            LOCAL_BYPASS_DOMAINS.iter().map(|s| s.to_string()).collect(),
        ),
        // We only switch PAC/auto-discovery off; the configured PAC URL is left
        // untouched so restoring it does not depend on a URL write succeeding.
        auto_proxy: AutoProxyConfig {
            enabled: false,
            url: before.auto_proxy.url.clone(),
        },
        auto_discovery: false,
    }
}

fn applied_snapshot(before: &Snapshot) -> Snapshot {
    Snapshot {
        services: before.services.iter().map(applied_service).collect(),
    }
}

pub fn require_no_foreign_proxy(snapshot: &Snapshot) -> Result<(), String> {
    for service in &snapshot.services {
        for (label, proxy) in [
            ("HTTP", &service.web),
            ("HTTPS", &service.secure_web),
            ("SOCKS", &service.socks),
        ] {
            if proxy.authenticated {
                return Err(format!(
                    "В macOS для сервиса «{}» настроен {label}-proxy с авторизацией. Подключение заблокировано, чтобы не потерять учётные данные. Отключите его в «Системных настройках → Сеть → Прокси» и повторите.",
                    service.name
                ));
            }
            if proxy.enabled && foreign_proxy_is_active(proxy) {
                return Err(format!(
                    "В macOS уже включён работающий другой {label}-proxy ({}) для сервиса «{}». Подключение заблокировано, чтобы не перезаписать настройки другого VPN. Отключите его в «Системных настройках → Сеть → Прокси» и повторите.",
                    if proxy.server.is_empty() {
                        "без адреса".to_string()
                    } else {
                        format!("{}:{}", proxy.server, proxy.port)
                    },
                    service.name
                ));
            }
        }
    }
    Ok(())
}

fn foreign_proxy_is_active(proxy: &ProxyConfig) -> bool {
    let host = proxy.server.trim();
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false);
    if !is_loopback {
        // A remote proxy may be intentional even when its owner is not local;
        // never overwrite it based on a network probe.
        return true;
    }
    let addresses = if host.eq_ignore_ascii_case("localhost") {
        (host, proxy.port)
            .to_socket_addrs()
            .ok()
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
    } else {
        host.parse::<IpAddr>()
            .ok()
            .map(|ip| vec![SocketAddr::new(ip, proxy.port)])
            .unwrap_or_default()
    };
    addresses.into_iter().any(|address| {
        TcpStream::connect_timeout(&address, Duration::from_millis(150)).is_ok()
    })
}

fn verify(expected: &Snapshot) -> Result<(), String> {
    let current = capture()?;
    if current != *expected {
        return Err("Настройки proxy изменились во время запуска; изменения не применены".into());
    }
    Ok(())
}

fn check(watchdog: &mut Child) -> Result<(), String> {
    super::check_watchdog(watchdog)
}

fn write_counted(
    expected: &Snapshot,
    watchdog: &mut Child,
    writes: &mut usize,
    fail_after: Option<usize>,
    args: &[&str],
) -> Result<(), String> {
    check(watchdog)?;
    verify(expected)?;
    run(args)?;
    *writes += 1;
    if fail_after == Some(*writes) {
        return Err("Тестовая ошибка записи proxy".into());
    }
    Ok(())
}

pub fn apply(
    before: &Snapshot,
    fail_after: Option<usize>,
    watchdog: &mut Child,
) -> Result<(), String> {
    before.validate()?;
    match apply_standard(before, fail_after, watchdog) {
        Err(error) if permission_error(&error) => {
            apply_admin(before, watchdog)
        }
        result => result,
    }
}

fn apply_standard(
    before: &Snapshot,
    fail_after: Option<usize>,
    watchdog: &mut Child,
) -> Result<(), String> {
    before.validate()?;
    require_no_foreign_proxy(before)?;
    let mut expected = before.clone();
    let mut writes = 0usize;

    // 1. Set both proxy endpoints before enabling anything.
    for index in 0..expected.services.len() {
        let name = expected.services[index].name.clone();
        write_counted(
            &expected,
            watchdog,
            &mut writes,
            fail_after,
            &["-setwebproxy", &name, LOCAL_HOST, "2080"],
        )?;
        expected.services[index].web = local_proxy();
        write_counted(
            &expected,
            watchdog,
            &mut writes,
            fail_after,
            &["-setsecurewebproxy", &name, LOCAL_HOST, "2080"],
        )?;
        expected.services[index].secure_web = local_proxy();
        write_counted(
            &expected,
            watchdog,
            &mut writes,
            fail_after,
            &[
                "-setsocksfirewallproxy",
                &name,
                LOCAL_HOST,
                &LOCAL_SOCKS_PORT.to_string(),
            ],
        )?;
        expected.services[index].socks = local_socks_proxy();
    }

    // 2. Set the bypass list.
    for index in 0..expected.services.len() {
        let name = expected.services[index].name.clone();
        let mut args = vec!["-setproxybypassdomains", name.as_str()];
        args.extend(LOCAL_BYPASS_DOMAINS);
        write_counted(&expected, watchdog, &mut writes, fail_after, &args)?;
        expected.services[index].bypass =
            normalize_domains(LOCAL_BYPASS_DOMAINS.iter().map(|s| s.to_string()).collect());
    }

    // 3. Turn off PAC and auto-discovery, then enable the local proxy.
    for index in 0..expected.services.len() {
        let name = expected.services[index].name.clone();
        if expected.services[index].auto_proxy.enabled {
            write_counted(
                &expected,
                watchdog,
                &mut writes,
                fail_after,
                &["-setautoproxystate", &name, "off"],
            )?;
            expected.services[index].auto_proxy.enabled = false;
        }
        if expected.services[index].auto_discovery {
            write_counted(
                &expected,
                watchdog,
                &mut writes,
                fail_after,
                &["-setproxyautodiscovery", &name, "off"],
            )?;
            expected.services[index].auto_discovery = false;
        }
        write_counted(
            &expected,
            watchdog,
            &mut writes,
            fail_after,
            &["-setwebproxystate", &name, "on"],
        )?;
        expected.services[index].web = local_proxy();
        write_counted(
            &expected,
            watchdog,
            &mut writes,
            fail_after,
            &["-setsecurewebproxystate", &name, "on"],
        )?;
        expected.services[index].secure_web = local_proxy();
        write_counted(
            &expected,
            watchdog,
            &mut writes,
            fail_after,
            &["-setsocksfirewallproxystate", &name, "on"],
        )?;
        expected.services[index].socks = local_socks_proxy();
    }

    let applied = applied_snapshot(before);
    let current = capture()?;
    if current != applied {
        return Err("Системный proxy macOS не включился полностью; проверьте настройки сети".into());
    }
    check(watchdog)
}

fn apply_admin(before: &Snapshot, watchdog: &mut Child) -> Result<(), String> {
    before.validate()?;
    let mut lines = vec!["#!/bin/sh".to_string(), "set -e".to_string()];
    for service in &before.services {
        let name = service.name.as_str();
        push_command(&mut lines, &["-setwebproxy", name, LOCAL_HOST, "2080"]);
        push_command(&mut lines, &["-setsecurewebproxy", name, LOCAL_HOST, "2080"]);
        push_command(&mut lines, &[
            "-setsocksfirewallproxy",
            name,
            LOCAL_HOST,
            &LOCAL_SOCKS_PORT.to_string(),
        ]);
        let mut bypass = vec!["-setproxybypassdomains", name];
        bypass.extend(LOCAL_BYPASS_DOMAINS);
        push_command(&mut lines, &bypass);
        push_command(&mut lines, &["-setautoproxystate", name, "off"]);
        push_command(&mut lines, &["-setproxyautodiscovery", name, "off"]);
        push_command(&mut lines, &["-setwebproxystate", name, "on"]);
        push_command(&mut lines, &["-setsecurewebproxystate", name, "on"]);
        push_command(&mut lines, &["-setsocksfirewallproxystate", name, "on"]);
    }
    run_admin_script(&(lines.join("\n") + "\n"))?;
    check(watchdog)?;
    let current = capture()?;
    if current != applied_snapshot(before) {
        return Err("Системный proxy macOS не включился полностью после запроса администратора".into());
    }
    Ok(())
}

fn compatible(current: &ServiceState, before: &ServiceState) -> bool {
    let applied = applied_service(before);
    let proxy_ok = |now: &ProxyConfig, was: &ProxyConfig, target: &ProxyConfig| {
        // networksetup disables a proxy before restoring its endpoint. A crash
        // between those writes leaves OUR endpoint disabled, not a foreign one.
        now == was || (now.server == target.server
            && now.port == target.port
            && now.authenticated == target.authenticated)
    };
    current.name == before.name
        && proxy_ok(&current.web, &before.web, &applied.web)
        && proxy_ok(&current.secure_web, &before.secure_web, &applied.secure_web)
        && proxy_ok(&current.socks, &before.socks, &applied.socks)
}

fn restoration_plan(before: &Snapshot, current: &Snapshot) -> Result<Snapshot, String> {
    before.validate()?;
    current.validate()?;
    let mut result = current.clone();
    // Service order and membership can change when USB/VPN interfaces appear.
    // Preserve new services and skip removed ones; never zip unrelated services.
    for now in &mut result.services {
        let Some(was) = before.services.iter().find(|service| service.name == now.name) else {
            continue;
        };
        if !compatible(now, was) {
            let applied = applied_service(was);
            let field = [
                ("HTTP", &now.web, &was.web, &applied.web),
                ("HTTPS", &now.secure_web, &was.secure_web, &applied.secure_web),
                ("SOCKS", &now.socks, &was.socks, &applied.socks),
            ].into_iter().find(|(_, n, w, a)| {
                *n != *w && !(n.server == a.server && n.port == a.port && n.authenticated == a.authenticated)
            }).map(|(label, _, _, _)| label).unwrap_or("proxy");
            return Err(format!("Сервис «{}»: {field}-proxy отличается от исходного и proxy КартошкаVPN; snapshot сохранён, чужие настройки не перезаписаны", now.name));
        }
        let applied = applied_service(was);
        let mut target = was.clone();
        // Three-way merge: restore our changes; retain unrelated user/app edits.
        if now.bypass != was.bypass && now.bypass != applied.bypass {
            target.bypass = now.bypass.clone();
        }
        if now.auto_proxy != was.auto_proxy && now.auto_proxy != applied.auto_proxy {
            target.auto_proxy = now.auto_proxy.clone();
        }
        if now.auto_discovery != was.auto_discovery && now.auto_discovery != applied.auto_discovery {
            target.auto_discovery = now.auto_discovery;
        }
        *now = target;
    }
    Ok(result)
}

fn restore_service(service: &ServiceState) -> Result<(), String> {
    let name = &service.name;
    // Disable before changing endpoints so a half-restored service never points
    // at a stale local listener.
    run(&["-setwebproxystate", name, "off"])?;
    run(&["-setsecurewebproxystate", name, "off"])?;
    run(&["-setsocksfirewallproxystate", name, "off"])?;

    if !service.auto_proxy.url.is_empty() {
        run(&["-setautoproxyurl", name, &service.auto_proxy.url])?;
    }
    run(&[
        "-setautoproxystate",
        name,
        if service.auto_proxy.enabled { "on" } else { "off" },
    ])?;
    run(&[
        "-setproxyautodiscovery",
        name,
        if service.auto_discovery { "on" } else { "off" },
    ])?;

    if service.bypass.is_empty() {
        // The documented sentinel for clearing the list is the literal "Empty".
        // Passing no domain at all is rejected by some macOS releases.
        run(&["-setproxybypassdomains", name, "Empty"])?;
    } else {
        let mut args = vec!["-setproxybypassdomains", name.as_str()];
        args.extend(service.bypass.iter().map(String::as_str));
        run(&args)?;
    }

    if service.web.server.is_empty() {
        // `-setwebproxy` both sets the server and turns the proxy on. 0.0.0.0:0
        // is normalized back to an empty server; the state is restored below.
        run(&["-setwebproxy", name, "0.0.0.0", "0"])?;
    } else {
        run(&[
            "-setwebproxy",
            name,
            &service.web.server,
            &service.web.port.to_string(),
        ])?;
    }
    if !service.web.enabled {
        run(&["-setwebproxystate", name, "off"])?;
    }
    if service.secure_web.server.is_empty() {
        run(&["-setsecurewebproxy", name, "0.0.0.0", "0"])?;
    } else {
        run(&[
            "-setsecurewebproxy",
            name,
            &service.secure_web.server,
            &service.secure_web.port.to_string(),
        ])?;
    }
    if !service.secure_web.enabled {
        run(&["-setsecurewebproxystate", name, "off"])?;
    }
    if service.socks.server.is_empty() {
        run(&["-setsocksfirewallproxy", name, "0.0.0.0", "0"])?;
    } else {
        run(&[
            "-setsocksfirewallproxy",
            name,
            &service.socks.server,
            &service.socks.port.to_string(),
        ])?;
    }
    if !service.socks.enabled {
        run(&["-setsocksfirewallproxystate", name, "off"])?;
    }
    run(&[
        "-setwebproxystate",
        name,
        if service.web.enabled { "on" } else { "off" },
    ])?;
    run(&[
        "-setsecurewebproxystate",
        name,
        if service.secure_web.enabled { "on" } else { "off" },
    ])?;
    run(&[
        "-setsocksfirewallproxystate",
        name,
        if service.socks.enabled { "on" } else { "off" },
    ])?;
    Ok(())
}

pub fn restore(before: &Snapshot) -> Result<(), String> {
    before.validate()?;
    match restore_standard(before) {
        Err(error) if permission_error(&error) => restore_admin(before),
        result => result,
    }
}

fn restore_standard(before: &Snapshot) -> Result<(), String> {
    before.validate()?;
    let current = capture()?;
    let target = restoration_plan(before, &current)?;
    let mut expected = current;
    for (index, service) in target.services.iter().enumerate() {
        if expected.services[index] != *service {
            verify(&expected)?;
            restore_service(service)?;
            expected.services[index] = service.clone();
        }
    }
    let final_state = capture()?;
    if final_state != target {
        return Err("Не удалось вернуть точные настройки proxy macOS; snapshot сохранён для ручного восстановления".into());
    }
    Ok(())
}

fn restore_admin(before: &Snapshot) -> Result<(), String> {
    let current = capture()?;
    let target = restoration_plan(before, &current)?;
    let mut lines = vec!["#!/bin/sh".to_string(), "set -e".to_string()];
    for service in &target.services {
        if current.services.iter().any(|now| now == service) {
            continue;
        }
        let name = service.name.as_str();
        push_command(&mut lines, &["-setwebproxystate", name, "off"]);
        push_command(&mut lines, &["-setsecurewebproxystate", name, "off"]);
        push_command(&mut lines, &["-setsocksfirewallproxystate", name, "off"]);
        if service.auto_proxy.url.is_empty() {
            push_command(&mut lines, &["-setautoproxystate", name, "off"]);
        } else {
            push_command(&mut lines, &["-setautoproxyurl", name, &service.auto_proxy.url]);
            push_command(&mut lines, &[
                "-setautoproxystate",
                name,
                if service.auto_proxy.enabled { "on" } else { "off" },
            ]);
        }
        push_command(&mut lines, &[
            "-setproxyautodiscovery",
            name,
            if service.auto_discovery { "on" } else { "off" },
        ]);
        if service.bypass.is_empty() {
            push_command(&mut lines, &["-setproxybypassdomains", name, "Empty"]);
        } else {
            let mut args = vec!["-setproxybypassdomains", name];
            args.extend(service.bypass.iter().map(String::as_str));
            push_command(&mut lines, &args);
        }
        for (kind, proxy) in [
            ("-setwebproxy", &service.web),
            ("-setsecurewebproxy", &service.secure_web),
            ("-setsocksfirewallproxy", &service.socks),
        ] {
            if proxy.server.is_empty() {
                push_command(&mut lines, &[kind, name, "0.0.0.0", "0"]);
            } else {
                push_command(&mut lines, &[kind, name, &proxy.server, &proxy.port.to_string()]);
            }
        }
        push_command(&mut lines, &[
            "-setwebproxystate",
            name,
            if service.web.enabled { "on" } else { "off" },
        ]);
        push_command(&mut lines, &[
            "-setsecurewebproxystate",
            name,
            if service.secure_web.enabled { "on" } else { "off" },
        ]);
        push_command(&mut lines, &[
            "-setsocksfirewallproxystate",
            name,
            if service.socks.enabled { "on" } else { "off" },
        ]);
    }
    run_admin_script(&(lines.join("\n") + "\n"))?;
    let final_state = capture()?;
    if final_state != target {
        return Err("Не удалось вернуть точные настройки proxy macOS после запроса администратора".into());
    }
    Ok(())
}

pub fn dump(snapshot: &Snapshot) -> String {
    serde_json::to_string_pretty(snapshot).unwrap_or_else(|e| format!("<ошибка снимка proxy: {e}>"))
}

pub fn dump_current() -> String {
    capture()
        .map(|snapshot| dump(&snapshot))
        .unwrap_or_else(|e| format!("<ошибка чтения proxy macOS: {e}>"))
}

pub fn points_to_local_proxy() -> Result<bool, String> {
    let snapshot = capture()?;
    Ok(snapshot.services.iter().any(|service| {
        [&service.web, &service.secure_web, &service.socks]
            .iter()
            .any(|proxy| {
                proxy.enabled
                    && proxy.server == LOCAL_HOST
                    && (proxy.port == LOCAL_PORT || proxy.port == LOCAL_SOCKS_PORT)
            })
    }))
}

pub fn flags() -> Result<u32, String> {
    let snapshot = capture()?;
    let mut value = 0;
    if snapshot.services.iter().any(|service| {
        service.web.enabled || service.secure_web.enabled || service.socks.enabled
    }) {
        value |= 2;
    }
    if snapshot
        .services
        .iter()
        .any(|service| service.auto_proxy.enabled && !service.auto_proxy.url.is_empty())
    {
        value |= 4;
    }
    if snapshot
        .services
        .iter()
        .any(|service| service.auto_discovery)
    {
        value |= 8;
    }
    Ok(value)
}

pub fn set_flags(_: u32) -> Result<(), String> {
    Ok(())
}

pub fn notify() -> Result<(), String> {
    Ok(())
}

pub fn get(name: &str) -> Result<Option<RawValue>, String> {
    let snapshot = capture()?;
    let first = |f: &dyn Fn(&ServiceState) -> Option<String>| {
        snapshot.services.iter().find_map(f)
    };
    let value = match name {
        "ProxyServer" => first(&|service| {
            let proxy = if service.web.server.is_empty() {
                &service.secure_web
            } else {
                &service.web
            };
            (!proxy.server.is_empty()).then(|| format!("{}:{}", proxy.server, proxy.port))
        }),
        "ProxyOverride" => first(&|service| {
            (!service.bypass.is_empty()).then(|| service.bypass.join(";"))
        }),
        "AutoConfigURL" => first(&|service| {
            (service.auto_proxy.enabled && !service.auto_proxy.url.is_empty())
                .then(|| service.auto_proxy.url.clone())
        }),
        "AutoDetect" => Some(
            u32::from(snapshot.services.iter().any(|service| service.auto_discovery)).to_string(),
        ),
        "ProxyEnable" => Some(
            u32::from(
                snapshot
                    .services
                    .iter()
                    .any(|service| service.web.enabled || service.secure_web.enabled),
            )
            .to_string(),
        ),
        other => return Err(format!("Неизвестный параметр proxy: {other}")),
    };
    Ok(value.and_then(|value| {
        if name == "AutoDetect" || name == "ProxyEnable" {
            value.parse::<u32>().ok().map(super::dword).flatten()
        } else {
            super::text(&value)
        }
    }))
}

pub fn set(_: &str, _: &Option<RawValue>) -> Result<(), String> {
    Err("На macOS proxy изменяется только транзакционным путём".into())
}

pub fn owned_listener(pid: u32, port: u16) -> Result<bool, String> {
    let output = Command::new(LSOF)
        .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"])
        .output()
        .map_err(|e| format!("Не удалось проверить TCP listener: {e}"))?;
    if !output.status.success() {
        return Ok(false);
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .any(|line| line.trim().parse::<u32>().ok() == Some(pid)))
}

fn alive(pid: u32) -> bool {
    pid > 1 && unsafe { libc::kill(pid as i32, 0) } == 0
}

fn process_path(pid: u32) -> Option<String> {
    let mut buffer = vec![0u8; 4096];
    let result = unsafe {
        proc_pidpath(
            pid as i32,
            buffer.as_mut_ptr() as *mut c_void,
            buffer.len() as u32,
        )
    };
    if result <= 0 {
        return None;
    }
    let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
    Some(String::from_utf8_lossy(&buffer[..end]).to_string())
}

fn is_xray(pid: u32) -> bool {
    process_path(pid)
        .map(|path| path.ends_with("/xray"))
        .unwrap_or(false)
}

pub fn watchdog(path: &Path, parent: (u32, u64), core: (u32, u64)) -> Result<(), String> {
    if !alive(parent.0) || !alive(core.0) {
        return Err("Процесс завершился до готовности watchdog".into());
    }
    // PID alone is not an identity: macOS can reuse it. Remember the executable
    // paths and treat a different path as process death before restoring.
    let parent_path = process_path(parent.0);
    let core_path = process_path(core.0);
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut byte = [0u8; 1];
        if std::io::stdin().read_exact(&mut byte).is_ok() && byte[0] == 0x5a {
            let _ = sender.send(());
        }
    });
    std::io::stdout()
        .write_all(b"READY\n")
        .and_then(|_| std::io::stdout().flush())
        .map_err(|e| e.to_string())?;
    loop {
        if receiver.try_recv().is_ok() {
            return Ok(());
        }
        let parent_gone = !alive(parent.0)
            || parent_path
                .as_ref()
                .map(|path| process_path(parent.0).as_ref() != Some(path))
                .unwrap_or(false);
        let core_gone = !alive(core.0)
            || core_path
                .as_ref()
                .map(|path| process_path(core.0).as_ref() != Some(path))
                .unwrap_or(false);
        if parent_gone || core_gone {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let parent_alive = alive(parent.0)
        && parent_path
            .as_ref()
            .map(|path| process_path(parent.0).as_ref() == Some(path))
            .unwrap_or(true);
    let recovered = lock().and_then(|_lock| {
        if path.exists() {
            super::restore_snapshot_locked(path)
        } else if !super::points_to_local_proxy()? {
            Ok(())
        } else {
            Err("Snapshot отсутствует, но macOS всё ещё указывает на локальный proxy".into())
        }
    });
    if !parent_alive && alive(core.0) && is_xray(core.0) {
        // No Windows Job Object on macOS: an orphaned core would otherwise keep
        // listening after the GUI crash. Only signal a verified Xray executable.
        unsafe {
            libc::kill(core.0 as i32, libc::SIGTERM);
        }
    }
    if let Err(ref error) = recovered {
        if parent_alive {
            show_error(&format!(
                "Аварийное восстановление proxy не выполнено: {error}\nSnapshot сохранён, проверьте настройки прокси macOS вручную."
            ));
        }
    }
    recovered
}

// LaunchAgent path is used by the frontend's "start at login" switch.
pub fn autostart_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("Не найден домашний каталог")?;
    Ok(PathBuf::from(home).join("Library/LaunchAgents/ru.kartoshka.vpn.plist"))
}

pub fn set_autostart(enabled: bool) -> Result<bool, String> {
    let path = autostart_path()?;
    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Не удалось определить путь приложения: {e}"))?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Не удалось создать LaunchAgents: {e}"))?;
        }
        let escaped = exe
            .display()
            .to_string()
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>Label</key><string>ru.kartoshka.vpn</string><key>ProgramArguments</key><array><string>{escaped}</string><string>--minimized</string></array><key>RunAtLoad</key><true/></dict></plist>\n"
        );
        fs::write(&path, plist).map_err(|e| format!("Не удалось записать LaunchAgent: {e}"))?;
        let _ = Command::new("/bin/launchctl")
            .args(["load", "-w"])
            .arg(&path)
            .status();
    } else {
        let _ = Command::new("/bin/launchctl")
            .args(["unload", "-w"])
            .arg(&path)
            .status();
        let _ = fs::remove_file(&path);
    }
    Ok(enabled)
}

pub fn autostart_enabled() -> bool {
    autostart_path().map(|path| path.exists()).unwrap_or(false)
}

// ---- Keychain-backed application state -----------------------------------
//
// Windows uses DPAPI. macOS has no DPAPI equivalent; a plain 0600 file is not
// enough for subscription URLs, UUIDs and passwords. The login Keychain is the
// platform facility designed for this data. These are the small, stable
// SecKeychain generic-password APIs; the app never writes the secret to disk.
#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecKeychainAddGenericPassword(
        keychain: *const c_void,
        service_name_length: u32,
        service_name: *const u8,
        account_name_length: u32,
        account_name: *const u8,
        password_length: u32,
        password_data: *const c_void,
        item_ref: *mut *mut c_void,
    ) -> i32;
    fn SecKeychainFindGenericPassword(
        keychain: *const c_void,
        service_name_length: u32,
        service_name: *const u8,
        account_name_length: u32,
        account_name: *const u8,
        password_length: *mut u32,
        password_data: *mut *mut c_void,
        item_ref: *mut *mut c_void,
    ) -> i32;
    fn SecKeychainItemDelete(item_ref: *const c_void) -> i32;
    fn SecKeychainItemFreeContent(attr_list: *mut c_void, data: *mut c_void) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: *const c_void);
}

#[link(name = "System")]
extern "C" {
    fn proc_pidpath(pid: i32, buffer: *mut c_void, buffer_size: u32) -> i32;
}

struct KeychainItem {
    item: *mut c_void,
    data: Vec<u8>,
}

impl Drop for KeychainItem {
    fn drop(&mut self) {
        if !self.item.is_null() {
            unsafe { CFRelease(self.item) };
        }
    }
}

fn keychain_find() -> Result<Option<KeychainItem>, String> {
    let mut length = 0u32;
    let mut data: *mut c_void = std::ptr::null_mut();
    let mut item: *mut c_void = std::ptr::null_mut();
    let status = unsafe {
        SecKeychainFindGenericPassword(
            std::ptr::null(),
            KEYCHAIN_SERVICE.len() as u32,
            KEYCHAIN_SERVICE.as_ptr(),
            KEYCHAIN_ACCOUNT.len() as u32,
            KEYCHAIN_ACCOUNT.as_ptr(),
            &mut length,
            &mut data,
            &mut item,
        )
    };
    if status == ERR_SEC_ITEM_NOT_FOUND {
        return Ok(None);
    }
    if status != 0 {
        return Err(format!("macOS Keychain: ошибка чтения ({status})"));
    }
    let bytes = if length == 0 || data.is_null() {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(data as *const u8, length as usize).to_vec() }
    };
    unsafe {
        SecKeychainItemFreeContent(std::ptr::null_mut(), data);
    }
    Ok(Some(KeychainItem { item, data: bytes }))
}

pub fn keychain_load() -> Result<Option<Vec<u8>>, String> {
    Ok(keychain_find()?.map(|item| item.data.clone()))
}

pub fn keychain_save(contents: &[u8]) -> Result<(), String> {
    if let Some(existing) = keychain_find()? {
        let status = unsafe { SecKeychainItemDelete(existing.item) };
        if status != 0 {
            return Err(format!("macOS Keychain: ошибка замены ({status})"));
        }
    }
    let mut item: *mut c_void = std::ptr::null_mut();
    let status = unsafe {
        SecKeychainAddGenericPassword(
            std::ptr::null(),
            KEYCHAIN_SERVICE.len() as u32,
            KEYCHAIN_SERVICE.as_ptr(),
            KEYCHAIN_ACCOUNT.len() as u32,
            KEYCHAIN_ACCOUNT.as_ptr(),
            contents.len() as u32,
            contents.as_ptr() as *const c_void,
            &mut item,
        )
    };
    if !item.is_null() {
        unsafe { CFRelease(item) };
    }
    if status != 0 {
        return Err(format!("macOS Keychain: ошибка сохранения ({status})"));
    }
    Ok(())
}

pub fn keychain_delete() -> Result<(), String> {
    if let Some(existing) = keychain_find()? {
        let status = unsafe { SecKeychainItemDelete(existing.item) };
        if status != 0 {
            return Err(format!("macOS Keychain: ошибка удаления ({status})"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service() -> ServiceState {
        ServiceState {
            name: "Wi-Fi".into(),
            web: ProxyConfig {
                enabled: false,
                server: "corp.example".into(),
                port: 3128,
                authenticated: false,
            },
            secure_web: ProxyConfig {
                enabled: false,
                server: String::new(),
                port: 0,
                authenticated: false,
            },
            socks: ProxyConfig {
                enabled: false,
                server: "socks.corp.example".into(),
                port: 1080,
                authenticated: false,
            },
            bypass: vec!["*.corp.example".into()],
            auto_proxy: AutoProxyConfig {
                enabled: true,
                url: "https://pac.example/proxy.pac".into(),
            },
            auto_discovery: true,
        }
    }

    #[test]
    fn parses_networksetup_proxy_output() {
        let parsed = parse_proxy(
            "Enabled: Yes\nServer: 127.0.0.1\nPort: 2080\nAuthenticated Proxy Enabled: 0\n",
        );
        assert!(parsed.enabled);
        assert_eq!(parsed.server, "127.0.0.1");
        assert_eq!(parsed.port, 2080);
        assert!(!parsed.authenticated);
    }

    #[test]
    fn normalizes_empty_server_and_zero_port() {
        let parsed = parse_proxy("Enabled: No\nServer: 0.0.0.0\nPort: 0\n");
        assert!(!parsed.enabled);
        assert!(parsed.server.is_empty());
        assert_eq!(parsed.port, 0);
    }

    #[test]
    fn applied_state_is_exactly_the_local_proxy() {
        let before = Snapshot {
            services: vec![service()],
        };
        let applied = applied_snapshot(&before);
        let actual = &applied.services[0];
        assert_eq!(actual.web, local_proxy());
        assert_eq!(actual.secure_web, local_proxy());
        assert_eq!(actual.socks, local_socks_proxy());
        assert_eq!(actual.bypass, vec!["127.0.0.1", "localhost"]);
        assert!(!actual.auto_proxy.enabled);
        assert_eq!(actual.auto_proxy.url, before.services[0].auto_proxy.url);
        assert!(!actual.auto_discovery);
        assert!(compatible(&applied.services[0], &before.services[0]));
        assert!(compatible(&before.services[0], &before.services[0]));
    }

    #[test]
    fn foreign_proxy_is_not_compatible() {
        let before = Snapshot {
            services: vec![service()],
        };
        let mut foreign = applied_snapshot(&before);
        foreign.services[0].web.server = "10.0.0.1".into();
        assert!(!compatible(&foreign.services[0], &before.services[0]));
    }

    #[test]
    fn restores_real_usb_partial_rollback_with_disabled_https_endpoint() {
        let mut usb = service();
        usb.name = "USB 10/100 LAN".into();
        usb.web = parse_proxy("Enabled: No\nServer: (null)\nPort: 0\n");
        usb.secure_web = usb.web.clone();
        usb.socks = usb.web.clone();
        usb.auto_proxy = AutoProxyConfig { enabled: false, url: String::new() };
        usb.auto_discovery = false;
        usb.bypass = vec!["*.local".into(), "169.254/16".into()];
        let before = Snapshot { services: vec![usb.clone()] };
        let mut current = before.clone();
        current.services[0].secure_web = local_proxy();
        current.services[0].secure_web.enabled = false;
        assert!(compatible(&current.services[0], &usb));
        assert_eq!(restoration_plan(&before, &current).unwrap(), before);
    }

    #[test]
    fn every_partial_proxy_restore_is_retryable() {
        let before = Snapshot { services: vec![service()] };
        for web in 0..3 {
            for secure in 0..3 {
                for socks in 0..3 {
                    let mut current = applied_snapshot(&before);
                    for (state, now, was) in [
                        (web, &mut current.services[0].web, &before.services[0].web),
                    ] {
                        if state == 0 { *now = was.clone(); }
                        if state == 1 { now.enabled = false; }
                    }
                    if secure == 0 { current.services[0].secure_web = before.services[0].secure_web.clone(); }
                    if secure == 1 { current.services[0].secure_web.enabled = false; }
                    if socks == 0 { current.services[0].socks = before.services[0].socks.clone(); }
                    if socks == 1 { current.services[0].socks.enabled = false; }
                    assert_eq!(restoration_plan(&before, &current).unwrap(), before,
                        "partial state {web}/{secure}/{socks}");
                }
            }
        }
    }

    #[test]
    fn service_order_additions_and_removals_do_not_block_restore() {
        let mut second = service();
        second.name = "USB".into();
        let before = Snapshot { services: vec![service(), second.clone()] };
        let mut extra = service();
        extra.name = "New interface".into();
        let current = Snapshot { services: vec![extra.clone(), applied_service(&second), applied_service(&service())] };
        assert_eq!(restoration_plan(&before, &current).unwrap().services,
            vec![extra.clone(), second, service()]);
        let current = Snapshot { services: vec![extra.clone(), applied_service(&service())] };
        assert_eq!(restoration_plan(&before, &current).unwrap().services, vec![extra, service()]);
    }

    #[test]
    fn preserves_external_bypass_and_pac_edits_while_restoring_our_endpoints() {
        let before = Snapshot { services: vec![service()] };
        let mut current = applied_snapshot(&before);
        current.services[0].bypass = vec!["new-user-rule.example".into()];
        current.services[0].auto_proxy = AutoProxyConfig {
            enabled: true, url: "https://new-pac.example/proxy.pac".into(),
        };
        let target = restoration_plan(&before, &current).unwrap();
        assert_eq!(target.services[0].web, before.services[0].web);
        assert_eq!(target.services[0].bypass, current.services[0].bypass);
        assert_eq!(target.services[0].auto_proxy, current.services[0].auto_proxy);
    }

    #[test]
    fn foreign_disabled_endpoint_and_authenticated_local_endpoint_are_not_overwritten() {
        let before = Snapshot { services: vec![service()] };
        let mut current = applied_snapshot(&before);
        current.services[0].web.server = "10.0.0.1".into();
        current.services[0].web.enabled = false;
        let error = restoration_plan(&before, &current).unwrap_err();
        assert!(error.contains("Wi-Fi") && error.contains("HTTP"));
        current.services[0].web = local_proxy();
        current.services[0].web.authenticated = true;
        assert!(restoration_plan(&before, &current).is_err());
    }

    #[test]
    fn rejects_duplicate_or_incomplete_services() {
        let mut snapshot = Snapshot {
            services: vec![service()],
        };
        assert!(snapshot.validate().is_ok());
        snapshot.services.push(service());
        assert!(snapshot.validate().is_err());

        let mut incomplete = Snapshot {
            services: vec![service()],
        };
        incomplete.services[0].auto_proxy.url.clear();
        assert!(incomplete.validate().is_err());
    }
}
