// Android/mobile entry point for the Phase 0 spike. The desktop binary keeps
// using main.rs; this library target is what Tauri's Android build links.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[derive(serde::Serialize)]
struct SubscriptionResponse {
    body: String,
    userinfo: Option<String>,
}

#[tauri::command]
async fn fetch_subscription_android(url: String) -> Result<SubscriptionResponse, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|_| "subscription.invalidUrl".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("subscription.invalidUrl".to_string());
    }
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|error| format!("subscription.client: {error}"))?;
    let response = client
        .get(parsed)
        .header(reqwest::header::ACCEPT, "text/plain, text/*, application/json, */*")
        .send()
        .await
        .map_err(|error| format!("subscription.network: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("subscription.http:{}", status.as_u16()));
    }
    let userinfo = response
        .headers()
        .get("subscription-userinfo")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response
        .text()
        .await
        .map_err(|error| format!("subscription.body: {error}"))?;
    if body.trim().is_empty() {
        return Err("subscription.empty".to_string());
    }
    Ok(SubscriptionResponse { body, userinfo })
}

#[tauri::command]
fn android_phase0_ping() -> &'static str {
    "kartoshka-android-phase0"
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_vpn::init())
        .invoke_handler(tauri::generate_handler![android_phase0_ping, fetch_subscription_android])
        .run(tauri::generate_context!())
        .expect("ошибка запуска KartoshkaVPN Android");
}
