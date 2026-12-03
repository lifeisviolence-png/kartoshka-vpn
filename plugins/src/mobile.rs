use serde::de::DeserializeOwned;
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_vpn);

// initializes the Kotlin or Swift plugin classes
pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<Vpn<R>> {
  #[cfg(target_os = "android")]
  let handle = api.register_android_plugin("com.plugin.vpn", "VpnPlugin")?;
  #[cfg(target_os = "ios")]
  let handle = api.register_ios_plugin(init_plugin_vpn)?;
  Ok(Vpn(handle))
}

/// Access to the vpn APIs.
pub struct Vpn<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Vpn<R> {
  pub fn ping(&self, payload: PingRequest) -> crate::Result<PingResponse> {
    self
      .0
      .run_mobile_plugin("ping", payload)
      .map_err(Into::into)
  }

  pub fn start_test(&self) -> crate::Result<TunnelStatus> {
    self
      .0
      .run_mobile_plugin("startTest", ())
      .map_err(Into::into)
  }

  pub fn stop_test(&self) -> crate::Result<TunnelStatus> {
    self
      .0
      .run_mobile_plugin("stopTest", ())
      .map_err(Into::into)
  }

  pub fn status(&self) -> crate::Result<TunnelStatus> {
    self
      .0
      .run_mobile_plugin("status", ())
      .map_err(Into::into)
  }

  pub fn android_connect(&self, payload: AndroidConnectRequest) -> crate::Result<TunnelStatus> {
    self
      .0
      .run_mobile_plugin("connect", payload)
      .map_err(Into::into)
  }

  pub fn android_disconnect(&self) -> crate::Result<TunnelStatus> {
    self
      .0
      .run_mobile_plugin("disconnect", ())
      .map_err(Into::into)
  }

  pub fn android_apps(&self) -> crate::Result<AndroidAppsResponse> {
    self
      .0
      .run_mobile_plugin("listApps", ())
      .map_err(Into::into)
  }

  pub fn notification_permission(&self) -> crate::Result<NotificationPermission> {
    self
      .0
      .run_mobile_plugin("requestNotificationPermission", ())
      .map_err(Into::into)
  }

  pub fn android_info(&self) -> crate::Result<AndroidInfo> {
    self
      .0
      .run_mobile_plugin("info", ())
      .map_err(Into::into)
  }

  pub fn open_notification_settings(&self) -> crate::Result<NotificationSettingsResult> {
    self
      .0
      .run_mobile_plugin("openNotificationSettings", ())
      .map_err(Into::into)
  }
}
