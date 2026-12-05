const COMMANDS: &[&str] = &[
  "ping",
  "start_test",
  "stop_test",
  "status",
  "android_connect",
  "android_disconnect",
  "android_apps",
  "android_notification_permission",
  "android_info",
  "android_open_notification_settings",
  "android_dns_check",
];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .android_path("android")
    .ios_path("ios")
    .build();
}
