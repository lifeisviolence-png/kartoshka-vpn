package com.plugin.vpn

import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.util.Log

/**
 * Debug-only entry point used by the emulator test.
 *
 * The production service is intentionally not exported, so `adb shell am
 * start-foreground-service` cannot start it. This activity exists only in the
 * debug manifest and refuses to do anything when the APK is not debuggable.
 * It never ships in a release build.
 */
class KpvTestStartActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
            Log.w("KPV_PHASE1", "test start rejected: application is not debuggable")
            finish()
            return
        }

        val stopping = intent.getBooleanExtra("stop", false)
        if (!stopping) {
            // establish() returns null until the package is authorized. The
            // emulator test grants ACTIVATE_VPN, but prepare() is still the
            // documented way to make that authorization visible to VpnService.
            val consent = VpnService.prepare(this)
            if (consent != null) {
                Log.i("KPV_PHASE1", "VPN consent dialog requested")
                startActivity(consent)
                finish()
                return
            }
        }

        val service = Intent(this, KartoshkaVpnService::class.java)
        when {
            stopping -> {
                service.action = KartoshkaVpnService.ACTION_STOP
                startService(service)
            }
            intent.getBooleanExtra("nullStart", false) -> {
                // No action: exercises the same branch as Android's always-on
                // null-intent start and loads the Keystore-protected bundle.
                startServiceCompat(service)
            }
            else -> {
                val config = intent.getStringExtra(KartoshkaVpnService.EXTRA_CONFIG)
                if (config.isNullOrBlank()) {
                    Log.w("KPV_PHASE1", "test start rejected: missing config")
                    finish()
                    return
                }
                service.action = KartoshkaVpnService.ACTION_START
                service.putExtra(KartoshkaVpnService.EXTRA_CONFIG, config)
                service.putExtra(
                    KartoshkaVpnService.EXTRA_SPLIT_MODE,
                    intent.getStringExtra(KartoshkaVpnService.EXTRA_SPLIT_MODE) ?: "off"
                )
                service.putStringArrayListExtra(
                    KartoshkaVpnService.EXTRA_INCLUDE,
                    intent.getStringArrayListExtra(KartoshkaVpnService.EXTRA_INCLUDE) ?: arrayListOf()
                )
                service.putStringArrayListExtra(
                    KartoshkaVpnService.EXTRA_EXCLUDE,
                    intent.getStringArrayListExtra(KartoshkaVpnService.EXTRA_EXCLUDE) ?: arrayListOf()
                )
                service.putExtra(
                    KartoshkaVpnService.EXTRA_LOCAL_NETWORK,
                    intent.getBooleanExtra(KartoshkaVpnService.EXTRA_LOCAL_NETWORK, false)
                )
                service.putExtra(
                    KartoshkaVpnService.EXTRA_NODE_LABEL,
                    intent.getStringExtra(KartoshkaVpnService.EXTRA_NODE_LABEL) ?: ""
                )
                service.putExtra(
                    KartoshkaVpnService.EXTRA_COUNTRY,
                    intent.getStringExtra(KartoshkaVpnService.EXTRA_COUNTRY) ?: ""
                )
                service.putExtra(
                    KartoshkaVpnService.EXTRA_AUTO_MODE,
                    intent.getBooleanExtra(KartoshkaVpnService.EXTRA_AUTO_MODE, false)
                )
                startServiceCompat(service)
            }
        }
        finish()
    }

    private fun startServiceCompat(service: Intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(service)
        } else {
            startService(service)
        }
    }
}
