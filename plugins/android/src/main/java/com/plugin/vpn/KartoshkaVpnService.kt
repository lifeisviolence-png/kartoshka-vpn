package com.plugin.vpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.drawable.Icon
import android.net.ConnectivityManager
import android.net.IpPrefix
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.VpnService
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.util.Log
import libXray.LibXray
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.InetAddress

/**
 * Production Android tunnel service.
 *
 * The service receives a complete Xray JSON configuration from the UI, creates
 * a TUN interface, passes its fd through `env.xray.tun.fd` and runs the
 * official libXray 26.10.31 in this process. Besides the TUN it opens one
 * HTTP inbound on a Unix-domain socket in the app-private directory. The
 * socket is created with mode 0600; the liveness probe uses it because Android
 * does not let the VPN owner bind a socket to its own VPN network (EPERM when
 * the app is excluded by UID). No TCP port is opened by the application.
 *
 * The last bundle is encrypted with Android Keystore so a null-intent start
 * (always-on VPN, tile) can reconnect without the WebView. No wake lock is
 * held; the watchdog uses the main looper and therefore respects Doze.
 */
class KartoshkaVpnService : VpnService() {
    companion object {
        private const val TAG = "KPV_PHASE1"
        const val ACTION_START = "com.plugin.vpn.action.START"
        const val ACTION_STOP = "com.plugin.vpn.action.STOP"
        const val ACTION_TOGGLE = "com.plugin.vpn.action.TOGGLE"
        const val EXTRA_CONFIG = "config"
        const val EXTRA_SPLIT_MODE = "splitMode"
        const val EXTRA_INCLUDE = "includePackages"
        const val EXTRA_EXCLUDE = "excludePackages"
        const val EXTRA_LOCAL_NETWORK = "localNetwork"
        const val EXTRA_NODE_LABEL = "nodeLabel"
        const val EXTRA_COUNTRY = "country"
        const val EXTRA_AUTO_MODE = "autoMode"
        const val CHANNEL_ID = "kartoshka_vpn"
        const val STATUS_CHANNEL_ID = "kartoshka_vpn_status"
        const val NOTIFICATION_ID = 7301
        const val PROBLEM_NOTIFICATION_ID = 7302
        const val PERMISSION_REQUEST_CODE = 7303
        private const val PREFS_NAME = "kpv_service"
        private const val PREF_ALWAYS_ON = "always_on_desired"

        @Volatile
        var running: Boolean = false
            private set

        @Volatile
        var lastError: String? = null
            private set

        @Volatile
        var latencyMs: Long? = null
            private set

        @Volatile
        var startedAt: Long = 0L
            private set

        @Volatile
        var activeCountry: String? = null
            private set

        @Volatile
        var activeNodeLabel: String? = null
            private set

        @Volatile
        var activeAutoMode: Boolean = false
            private set

        @Volatile
        var configAvailable: Boolean = false
            private set

        fun clearError() {
            lastError = null
            latencyMs = null
        }

        fun setError(message: String?) {
            lastError = message
        }

        // Kept for the phase-0 smoke test and for a deliberately explicit test
        // start. It is never used by VpnPlugin.load().
        val DEFAULT_CONFIG = """
            {
              "log": { "loglevel": "warning" },
              "inbounds": [
                { "tag": "tun-in", "protocol": "tun", "settings": { "name": "kpv0", "mtu": 1500 } }
              ],
              "outbounds": [
                { "tag": "test-out", "protocol": "freedom", "settings": { "redirect": "127.0.0.1:8081" } }
              ]
            }
        """.trimIndent()
    }

    private var tun: ParcelFileDescriptor? = null
    private var coreStarted = false
    private var destroying = false
    @Volatile private var stopRequested = false
    // Written by the restart thread and read by the main-thread health
    // runnable. Without @Volatile the main thread may keep seeing a stale
    // "restarting" value and defer health checks for minutes.
    @Volatile private var restarting = false
    @Volatile private var restartAttempts = 0
    private var lastBundleJson: String? = null
    private var underlyingNetwork: Network? = null
    private val activeUnderlyingNetworks =
        java.util.Collections.synchronizedSet(mutableSetOf<Network>())
    private var connectivity: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var networkMonitorCallback: ConnectivityManager.NetworkCallback? = null
    private val handler = Handler(Looper.getMainLooper())
    @Volatile private var healthFailures = 0
    @Volatile private var healthChecking = false
    // Set after a core restart so the first successful probe is reported as a
    // recovery even though the failure counter was reset for the new core.
    @Volatile private var healthRecoveryPending = false
    @Volatile private var healthSocketPath = ""
    private var healthSocketFile: File? = null
    // A network change starts a short burst of probes. Two consecutive
    // failures restart the core; the normal 30-second loop keeps the previous
    // three-failure budget.
    @Volatile private var fastCheckMode = false
    @Volatile private var fastChecksRemaining = 0
    @Volatile private var healthProbeIndex = 0
    private val healthRandom = java.util.Random()
    // VpnService.isAlwaysOn() only reports true after the VPN is established
    // (VpnManager needs the owner UID). Persist the last confirmed value so a
    // null-intent restart can decide before establishing a new tunnel.
    @Volatile private var alwaysOnDesired = false

    private val watchdog = object : Runnable {
        override fun run() {
            if (!running) return
            refreshAlwaysOnState()
            if (!xrayRunning()) restartCore("watchdog")
            handler.postDelayed(this, 15_000)
        }
    }

    /**
     * Liveness probe through the running core. The VPN owner is deliberately
     * excluded from TUN by UID so the core's own sockets cannot loop back into
     * its own interface. Android then rejects Network.bindSocket() to the VPN
     * network for this UID (EPERM), so the probe uses the private Unix-domain
     * HTTP inbound created in startCore(): it exercises the same outbound and
     * proxy path without opening a TCP listener and without routing the app's
     * private traffic through the VPN server. TUN interception itself is
     * covered by the probe APK in CI (see docs/android-verification.md).
     */
    private val healthCheck: Runnable = object : Runnable {
        override fun run() {
            if (!running) {
                Log.w(TAG, "health check stopped: service is not running")
                return
            }
            if (restarting || healthChecking) {
                Log.i(TAG, "health check deferred restarting=$restarting checking=$healthChecking")
                handler.postDelayed(this, 2_000)
                return
            }
            healthChecking = true
            Thread({
                if (activeUnderlyingNetworks.isEmpty()) {
                    // Airplane mode is not a core failure: wait for the
                    // network callback instead of burning the restart budget.
                    Log.w(TAG, "health check skipped: no active network")
                    handler.post {
                        healthChecking = false
                        if (!running) return@post
                        scheduleHealth(if (fastCheckMode) 3_000L else 5_000L)
                    }
                    return@Thread
                }
                val ok = probeCoreHttp()
                handler.post {
                    healthChecking = false
                    if (!running) return@post
                    handleHealthResult(ok)
                }
            }, "kpv-health").start()
        }
    }

    private fun handleHealthResult(ok: Boolean) {
        if (restarting) {
            Log.i(TAG, "health result ignored while core is restarting")
            return
        }
        val fast = fastCheckMode
        if (ok) {
            if (healthFailures > 0 || healthRecoveryPending) {
                Log.i(TAG, "health probe recovered")
            }
            healthRecoveryPending = false
            healthFailures = 0
            if (fast) {
                fastCheckMode = false
                fastChecksRemaining = 0
                Log.i(TAG, "fast health checks recovered")
            }
            scheduleHealth(nextIdleDelay())
            return
        }

        healthFailures += 1
        val limit = if (fast) 2 else 3
        Log.w(TAG, "health probe failed ($healthFailures/$limit fast=$fast)")
        if (fast) {
            fastChecksRemaining = maxOf(0, fastChecksRemaining - 1)
            if (healthFailures >= 2) {
                healthFailures = 0
                fastCheckMode = false
                fastChecksRemaining = 0
                Log.w(TAG, "fast health failed twice; restarting core")
                restartCore("network")
                return
            }
            if (fastChecksRemaining <= 0) {
                fastCheckMode = false
                Log.i(TAG, "fast health checks exhausted; returning to idle")
                scheduleHealth(nextIdleDelay())
            } else {
                scheduleHealth(3_000)
            }
            return
        }

        if (healthFailures >= 3) {
            healthFailures = 0
            Log.w(TAG, "health probe failed three times; restarting core")
            restartCore("health")
            return
        }
        scheduleHealth(5_000)
    }

    private fun scheduleHealth(delayMs: Long) {
        handler.removeCallbacks(healthCheck)
        handler.postDelayed(healthCheck, delayMs)
        Log.i(TAG, "health check scheduled in ${delayMs}ms")
    }

    private fun nextIdleDelay(): Long {
        // 30 s with a small ±3 s jitter so many clients do not probe in lockstep.
        return (30_000 + healthRandom.nextInt(6_001) - 3_000).toLong()
    }

    override fun onCreate() {
        super.onCreate()
        ensureChannels()
        alwaysOnDesired = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .getBoolean(PREF_ALWAYS_ON, false)
        configAvailable = SecureConfigStore(this).hasConfig()
        Log.i(TAG, "service onCreate")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Log.i(TAG, "service onStartCommand action=${intent?.action ?: "null"} alwaysOn=$alwaysOnDesired")
        if (destroying) {
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_START -> {
                if (running) {
                    Log.i(TAG, "start ignored: tunnel already running")
                    return START_STICKY
                }
                stopRequested = false
                startForegroundNotification("Подключение…", null)
                val config = intent.getStringExtra(EXTRA_CONFIG)
                if (config.isNullOrBlank()) {
                    startFromSaved()
                } else {
                    val bundle = bundleFromIntent(intent, config)
                    lastBundleJson = bundle
                    Thread({ startTunnel(bundle) }, "kpv-start").start()
                }
            }
            ACTION_STOP -> {
                stopRequested = true
                // startTunnel holds a lock during the bounded network probe.
                // Never wait for that lock on the Android main thread.
                Thread({ stopTunnel() }, "kpv-stop").start()
            }
            "android.net.VpnService" -> {
                // AOSP Vpn.startAlwaysOnVpn() starts the service with this
                // explicit action after boot, user unlock or package replace.
                // Trust the system action even if the persisted flag is stale:
                // the user may have enabled always-on after the last refresh
                // and rebooted immediately. Persist it before starting so a
                // later process kill also takes the always-on path.
                alwaysOnDesired = true
                getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putBoolean(PREF_ALWAYS_ON, true)
                    .commit()
                if (running) {
                    Log.i(TAG, "system always-on start ignored: tunnel already running")
                    return START_STICKY
                }
                startForegroundNotification("Подключение…", null)
                startFromSaved()
            }
            else -> {
                if (!alwaysOnDesired) {
                    // A sticky restart after the user disabled always-on must
                    // not silently reconnect the tunnel. Only the explicit
                    // Android always-on setting may start us with a null intent.
                    Log.i(TAG, "null-intent start ignored: always-on is off")
                    stopSelf()
                    return START_NOT_STICKY
                }
                if (running) {
                    Log.i(TAG, "null-intent start ignored: tunnel already running")
                    return START_STICKY
                }
                // Always-on VPN starts the service either with a null intent
                // (sticky restart) or with the system action
                // android.net.VpnService (AOSP Vpn.startAlwaysOnVpn). This is
                // not an automatic start from the UI: the user enabled it in
                // Android settings, and it reconnects only to the last bundle.
                startForegroundNotification("Подключение…", null)
                startFromSaved()
            }
        }
        // Always ask for a sticky restart: the null-intent path above is the
        // guard that refuses to reconnect when always-on is off. Returning
        // NOT_STICKY here would make a later always-on setting ineffective
        // until the next manual start. A normal manual connection therefore
        // may be recreated once after a kill, but it immediately stops without
        // establishing a tunnel because alwaysOnDesired is false. Force-stop
        // still disables restarts, as Android requires.
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? {
        Log.i(TAG, "onBind action=${intent?.action ?: "null"}")
        // The system binds a VpnService with android.net.VpnService. On some
        // Android versions a process kill is followed by a rebind without a
        // new onStartCommand; starting from here keeps always-on recovery
        // independent of that ordering. The synchronized startTunnel() guard
        // makes a simultaneous null-intent start harmless.
        if (intent?.action == VpnService.SERVICE_INTERFACE &&
            alwaysOnDesired && !running && !destroying
        ) {
            Log.i(TAG, "onBind starting always-on tunnel")
            startForegroundNotification("Подключение…", null)
            startFromSaved()
        }
        return super.onBind(intent)
    }

    private fun refreshAlwaysOnState() {
        val actual = try {
            // Public API; Settings.Secure.ALWAYS_ON_VPN_APP is @hide and throws
            // SecurityException for third-party apps on Android 12+. The call
            // is meaningful only after establish(), when VpnManager knows the
            // owner UID, so startTunnel() and the watchdog call it here.
            isAlwaysOn()
        } catch (error: Throwable) {
            Log.w(TAG, "always-on state read failed: ${error.javaClass.simpleName}")
            alwaysOnDesired
        }
        if (actual != alwaysOnDesired) {
            Log.i(TAG, "always-on state changed to $actual")
        }
        Log.i(TAG, "always-on confirmed=$actual")
        alwaysOnDesired = actual
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_ALWAYS_ON, actual)
            .apply()
    }

    private fun startFromSaved() {
        Thread({
            val store = SecureConfigStore(this)
            val saved = store.load()
            configAvailable = saved != null
            if (saved == null) {
                lastError = store.lastError ?: "Нет сохранённого конфига. Подключитесь в приложении."
                Log.w(TAG, "always-on start without a usable config")
                // A missing key or a corrupted record is actionable for the
                // user, unlike a cold boot with no saved config at all.
                stopTunnelInternal(notifyProblem = store.lastError != null)
                return@Thread
            }
            lastBundleJson = saved
            startTunnel(saved)
        }, "kpv-always-on").start()
    }

    private fun bundleFromIntent(intent: Intent, config: String): String {
        val bundle = JSONObject()
            .put("config", config)
            .put("splitMode", intent.getStringExtra(EXTRA_SPLIT_MODE) ?: "off")
            .put("includePackages", JSONArray(intent.getStringArrayListExtra(EXTRA_INCLUDE) ?: emptyList<String>()))
            .put("excludePackages", JSONArray(intent.getStringArrayListExtra(EXTRA_EXCLUDE) ?: emptyList<String>()))
            .put("localNetwork", intent.getBooleanExtra(EXTRA_LOCAL_NETWORK, false))
            .put("nodeLabel", intent.getStringExtra(EXTRA_NODE_LABEL) ?: "")
            .put("country", intent.getStringExtra(EXTRA_COUNTRY) ?: "")
            .put("autoMode", intent.getBooleanExtra(EXTRA_AUTO_MODE, false))
        return bundle.toString()
    }

    @Synchronized
    private fun startTunnel(bundleJson: String) {
        if (destroying) return
        if (tun != null || coreStarted) {
            Log.i(TAG, "tunnel already running")
            return
        }
        lastError = null
        try {
            val (pfd, xrayConfig) = establishTun(bundleJson)
            tun = pfd

            if (!startCore(xrayConfig, pfd)) error(lastError ?: "runXray failed")
            // Starting Xray is not proof that the chosen server accepts traffic.
            // Probe through its private HTTP inbound and the same proxy outbound
            // before exposing running=true to the UI.
            if (!probeCoreHttp()) error("Сервер не подтвердил передачу данных через VPN. Проверьте сервер, подписку или сеть.")
            if (stopRequested) error("Подключение отменено")
            running = true
            startedAt = System.currentTimeMillis()
            restartAttempts = 0
            SecureConfigStore(this).save(bundleJson)
            configAvailable = SecureConfigStore(this).hasConfig()
            registerNetworkCallback()
            // VpnManager can report the always-on owner only after establish().
            refreshAlwaysOnState()
            startWatchdog()
            startHealthChecks()
            updateNotification(connectionText(), activeCountry)
            Log.i(TAG, "tunnel started fd=${pfd.fd}")
            Log.i(TAG, "xray version: ${xrayVersion()}")
            Log.i(TAG, "xray state: ${xrayRunning()}")
        } catch (error: Throwable) {
            lastError = error.message ?: error.javaClass.simpleName
            Log.e(TAG, "tunnel start failed: $lastError", error)
            stopTunnelInternal(notifyProblem = true)
        }
    }

    /**
     * Creates a fresh TUN interface from the saved bundle. libXray owns the
     * fd while the core runs and closes it when the core stops, so a core
     * restart must establish a new interface instead of reusing the old fd.
     */
    @Synchronized
    private fun establishTun(bundleJson: String): Pair<ParcelFileDescriptor, JSONObject> {
        val bundle = JSONObject(bundleJson)
        val configJson = bundle.optString("config")
        if (configJson.isBlank()) error("empty Xray configuration")
        val xrayConfig = JSONObject(configJson)
        val mtu = xrayConfig.optJSONArray("inbounds")
            ?.optJSONObject(0)
            ?.optJSONObject("settings")
            ?.optInt("mtu", 1500)
            ?.coerceIn(1280, 1500) ?: 1500

        val builder = Builder()
            .setSession("KartoshkaVPN")
            .setMtu(mtu)
            .addAddress("10.8.0.2", 32)
            .addRoute("0.0.0.0", 0)
            .addDnsServer("1.1.1.1")
            .setBlocking(true)

        // Keep the Android TUN IPv4-only by default. Many proxy exits are
        // IPv4-only; advertising an IPv6 default route makes Android prefer
        // AAAA connections, which surface as ERR_CONNECTION_CLOSED instead
        // of falling back quickly to IPv4. This does not disable IPv6 on the
        // physical network; it only avoids black-holing IPv6 in the TUN.

        applySplitTunnelling(builder, bundle)
        if (bundle.optBoolean("localNetwork", false)) addLocalNetworkExclusions(builder)

        val pfd = builder.establish() ?: error("VpnService.establish() returned null")
        lastBundleJson = bundleJson
        activeAutoMode = bundle.optBoolean("autoMode", false)
        // In auto mode the core may move to another node inside the balancer
        // pool. libXray does not expose the selected member reliably, so the
        // notification must not keep claiming the original country.
        activeCountry = if (activeAutoMode) null else bundle.optString("country").ifBlank { null }
        activeNodeLabel = if (activeAutoMode) null else bundle.optString("nodeLabel").ifBlank { null }
        return pfd to xrayConfig
    }

    private fun applySplitTunnelling(builder: Builder, bundle: JSONObject) {
        val self = packageName
        val mode = bundle.optString("splitMode", "off")
        val include = stringList(bundle.optJSONArray("includePackages"))
            .filter { it != self }
            .filter { isInstalled(it) }
        if (mode == "include" && include.isNotEmpty()) {
            include.forEach { builder.addAllowedApplication(it) }
            // The app itself is not in the allowed list, so its own sockets
            // bypass the TUN without addDisallowedApplication (the two calls
            // are mutually exclusive on VpnService.Builder).
            return
        }
        builder.addDisallowedApplication(self)
        if (mode == "exclude") {
            stringList(bundle.optJSONArray("excludePackages"))
                .filter { it != self && isInstalled(it) }
                .forEach { builder.addDisallowedApplication(it) }
        }
    }

    private fun addLocalNetworkExclusions(builder: Builder) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            // excludeRoute() exists from API 33. On 26–32 a local-network
            // bypass cannot be expressed together with 0.0.0.0/0; the UI
            // disables the switch there and the report says so.
            Log.i(TAG, "local-network exclusion requires API 33")
            return
        }
        for (prefix in listOf("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10")) {
            val parts = prefix.split('/')
            builder.excludeRoute(IpPrefix(InetAddress.getByName(parts[0]), parts[1].toInt()))
        }
    }

    private fun isInstalled(packageName: String): Boolean {
        return try {
            packageManager.getApplicationInfo(packageName, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }
    }

    private fun stringList(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        return (0 until array.length()).mapNotNull { index ->
            array.optString(index).takeIf { it.isNotBlank() }
        }
    }

    @Synchronized
    private fun startCore(xrayConfig: JSONObject, pfd: ParcelFileDescriptor): Boolean {
        prepareHealthInbound(xrayConfig)
        xrayConfig.put("env", JSONObject().put("xray.tun.fd", pfd.fd.toString()))
        // No access log in production: destinations and credentials must not
        // land in app-private files. The phase-0 access log is not used here.
        xrayConfig.optJSONObject("log")?.remove("access")
        val request = JSONObject()
            .put("apiVersion", 3)
            .put("method", "runXray")
            .put("payload", JSONObject().put("xrayJson", xrayConfig.toString()))
        val response = JSONObject(LibXray.invoke(request.toString()))
        if (!response.optBoolean("success")) {
            lastError = "runXray failed: ${response.optString("error", "unknown error")}"
            return false
        }
        coreStarted = true
        return true
    }

    /**
     * Adds an HTTP inbound on a Unix-domain socket for the liveness probe.
     * The socket lives in the app-private files directory and Xray creates it
     * with mode 0600; no TCP port is allocated. The path is not a secret and
     * may be logged, but it is not reachable from another application.
     */
    private fun prepareHealthInbound(xrayConfig: JSONObject) {
        val socketFile = File(filesDir, "health.sock")
        try {
            if (socketFile.exists() && !socketFile.delete()) {
                Log.w(TAG, "stale health socket could not be removed")
            }
        } catch (error: Throwable) {
            Log.w(TAG, "stale health socket cleanup failed: ${error.javaClass.simpleName}")
        }
        healthSocketFile = socketFile
        healthSocketPath = socketFile.absolutePath

        val inbounds = xrayConfig.optJSONArray("inbounds") ?: JSONArray()
        val filtered = JSONArray()
        for (index in 0 until inbounds.length()) {
            val inbound = inbounds.optJSONObject(index) ?: continue
            if (inbound.optString("tag") != "health-in") filtered.put(inbound)
        }
        filtered.put(
            JSONObject()
                .put("tag", "health-in")
                .put("protocol", "http")
                .put("listen", "${socketFile.absolutePath},0600")
                .put("port", 0)
                .put("settings", JSONObject())
        )
        xrayConfig.put("inbounds", filtered)

        // Pin the probe to the proxy/balancer even if a subscription rule
        // matches the connectivity-check hosts. The rule is first so it wins
        // over user rules.
        val routing = xrayConfig.optJSONObject("routing") ?: JSONObject()
        val rules = routing.optJSONArray("rules") ?: JSONArray()
        val balancers = routing.optJSONArray("balancers")
        val balanced = balancers != null && balancers.length() > 0
        val healthRule = JSONObject()
            .put("type", "field")
            .put("inboundTag", JSONArray().put("health-in"))
            .put(
                if (balanced) "balancerTag" else "outboundTag",
                if (balanced) "auto" else (xrayConfig.optJSONArray("outbounds")?.optJSONObject(0)?.optString("tag") ?: "proxy")
            )
        val reordered = JSONArray().put(healthRule)
        for (index in 0 until rules.length()) reordered.put(rules.opt(index))
        routing.put("rules", reordered)
        xrayConfig.put("routing", routing)
        Log.i(TAG, "health inbound ready on unix:${socketFile.name} target=${healthRule.optString(if (balanced) "balancerTag" else "outboundTag")}")
    }

    private fun cleanupHealthSocket() {
        try {
            healthSocketFile?.delete()
        } catch (error: Throwable) {
            Log.w(TAG, "health socket cleanup failed: ${error.javaClass.simpleName}")
        }
        healthSocketFile = null
        healthSocketPath = ""
    }

    @Synchronized
    private fun stopCore() {
        try {
            val request = JSONObject()
                .put("apiVersion", 3)
                .put("method", "stopXray")
            val response = JSONObject(LibXray.invoke(request.toString()))
            if (!response.optBoolean("success")) {
                Log.w(TAG, "stopXray failed: ${response.optString("error", "unknown error")}")
            }
        } catch (error: Throwable) {
            Log.w(TAG, "stopXray failed: ${error.javaClass.simpleName}")
        }
        coreStarted = false
        cleanupHealthSocket()
    }

    private fun restartCore(reason: String) {
        if (restarting || !running) return
        restarting = true
        Thread({
            try {
                if (restartAttempts >= 3) {
                    lastError = "Ядро не запускается после трёх попыток."
                    Log.e(TAG, "watchdog gave up: $lastError")
                    stopTunnelInternal(notifyProblem = true)
                    return@Thread
                }
                restartAttempts += 1
                Log.i(TAG, "restarting core ($reason), attempt $restartAttempts")
                val bundleJson = lastBundleJson ?: error("configuration is gone")
                // Establish the replacement interface first. Android then
                // keeps the VPN route installed while the old core is torn
                // down and the new one starts, avoiding a direct-traffic
                // window during recovery.
                val previousTun = tun
                val (pfd, xrayConfig) = establishTun(bundleJson)
                tun = pfd
                stopCore()
                try {
                    previousTun?.close()
                } catch (_: Throwable) {
                }
                if (!startCore(xrayConfig, pfd)) error(lastError ?: "runXray failed")
                updateNotification(connectionText(), activeCountry)
                Log.i(TAG, "core restarted: ${xrayRunning()}")
                healthRecoveryPending = true
                // startCore() prepared a new health Unix socket; the previous
                // health runnable was removed by stopCore(). Resume probing the
                // new socket, otherwise a single restart disables health checks
                // for the rest of the session.
                startHealthChecks(fast = reason == "network")
                // Three attempts are a budget for one failure episode, not for
                // the whole lifetime of the service. After a minute of a
                // healthy core the next failure starts with a fresh budget.
                handler.postDelayed({
                    if (running && xrayRunning()) restartAttempts = 0
                }, 60_000)
            } catch (error: Throwable) {
                lastError = error.message ?: error.javaClass.simpleName
                Log.e(TAG, "core restart failed: $lastError", error)
            } finally {
                restarting = false
            }
        }, "kpv-restart").start()
    }

    private fun startWatchdog() {
        handler.removeCallbacks(watchdog)
        handler.postDelayed(watchdog, 15_000)
    }

    private fun startFastHealthChecks(reason: String) {
        if (!running || restarting) return
        fastCheckMode = true
        fastChecksRemaining = 6
        healthFailures = 0
        Log.i(TAG, "fast health checks started reason=$reason")
        handler.removeCallbacks(healthCheck)
        handler.postDelayed(healthCheck, 1_000)
    }

    private fun registerNetworkCallback() {
        try {
            val manager = getSystemService(ConnectivityManager::class.java)
            connectivity = manager
            underlyingNetwork = manager.activeNetwork
            manager.activeNetwork?.let { setUnderlyingNetworks(arrayOf(it)) }
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    activeUnderlyingNetworks.add(network)
                    val previous = underlyingNetwork
                    underlyingNetwork = network
                    setUnderlyingNetworks(arrayOf(network))
                    if (running && previous != network) {
                        // Keep the existing TUN and core for the first probe:
                        // Android routes new outbound sockets through the
                        // updated underlying network. If two quick probes fail,
                        // restartCore() recreates the TUN and the core.
                        Log.i(TAG, "underlying network available; core kept for now")
                        startFastHealthChecks("onAvailable")
                    }
                }

                override fun onLost(network: Network) {
                    activeUnderlyingNetworks.remove(network)
                    if (underlyingNetwork == network) {
                        underlyingNetwork = activeUnderlyingNetworks.firstOrNull()
                        setUnderlyingNetworks(underlyingNetwork?.let { arrayOf(it) })
                        Log.i(TAG, "underlying network lost; starting fast checks")
                        if (running) startFastHealthChecks("onLost")
                    }
                }
            }
            manager.registerDefaultNetworkCallback(callback)
            networkCallback = callback

            // The default callback follows the app's default network. Once the
            // VPN is established, that default can be the VPN itself, so an
            // underlying Wi-Fi/Ethernet change may not produce onAvailable or
            // onLost. Monitor non-VPN networks explicitly to start the fast
            // series on every real underlying change.
            val monitor = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    activeUnderlyingNetworks.add(network)
                    underlyingNetwork = network
                    Log.i(TAG, "underlying network available (monitor)")
                    if (running) startFastHealthChecks("underlying-available")
                }

                override fun onLost(network: Network) {
                    activeUnderlyingNetworks.remove(network)
                    if (underlyingNetwork == network) {
                        underlyingNetwork = activeUnderlyingNetworks.firstOrNull()
                    }
                    Log.i(TAG, "underlying network lost (monitor)")
                    if (running) startFastHealthChecks("underlying-lost")
                }
            }
            manager.registerNetworkCallback(
                NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                    .build(),
                monitor
            )
            networkMonitorCallback = monitor
        } catch (error: Throwable) {
            Log.w(TAG, "network callback failed: ${error.javaClass.simpleName}")
        }
    }

    private fun unregisterNetworkCallback() {
        try {
            networkCallback?.let { connectivity?.unregisterNetworkCallback(it) }
        } catch (_: Throwable) {
        }
        try {
            networkMonitorCallback?.let { connectivity?.unregisterNetworkCallback(it) }
        } catch (_: Throwable) {
        }
        networkCallback = null
        networkMonitorCallback = null
        activeUnderlyingNetworks.clear()
    }

    @Synchronized
    private fun stopTunnelInternal(notifyProblem: Boolean) {
        if (destroying) return
        running = false
        startedAt = 0L
        activeAutoMode = false
        activeCountry = null
        activeNodeLabel = null
        healthFailures = 0
        healthChecking = false
        fastCheckMode = false
        fastChecksRemaining = 0
        handler.removeCallbacks(watchdog)
        handler.removeCallbacks(healthCheck)
        unregisterNetworkCallback()
        stopCore()
        try {
            tun?.close()
        } catch (_: Throwable) {
        }
        tun = null
        if (notifyProblem) notifyProblem(lastError ?: "VPN остановлен")
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Throwable) {
        }
        Log.i(TAG, "tunnel stopped")
    }

    private fun stopTunnel() {
        lastError = null
        alwaysOnDesired = false
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_ALWAYS_ON, false)
            .apply()
        stopTunnelInternal(notifyProblem = false)
    }

    private fun xrayVersion(): String {
        return try {
            val request = JSONObject()
                .put("apiVersion", 3)
                .put("method", "xrayVersion")
            val response = JSONObject(LibXray.invoke(request.toString()))
            if (response.optBoolean("success")) {
                response.optJSONObject("data")?.optString("version") ?: "unknown"
            } else "unknown"
        } catch (error: Throwable) {
            Log.w(TAG, "xray version check failed: ${error.javaClass.simpleName}")
            "unknown"
        }
    }

    private fun xrayRunning(): Boolean {
        return try {
            val request = JSONObject()
                .put("apiVersion", 3)
                .put("method", "getXrayState")
            val response = JSONObject(LibXray.invoke(request.toString()))
            response.optBoolean("success") &&
                (response.optJSONObject("data")?.optBoolean("running") == true)
        } catch (error: Throwable) {
            Log.w(TAG, "xray state check failed: ${error.javaClass.simpleName}")
            false
        }
    }

    private fun connectionText(): String = if (activeAutoMode) "Авто-режим" else "Подключено"

    private fun startHealthChecks(fast: Boolean = false) {
        Log.i(TAG, "health checks scheduled running=$running restarting=$restarting")
        handler.removeCallbacks(healthCheck)
        healthFailures = 0
        healthChecking = false
        if (fast) {
            fastCheckMode = true
            fastChecksRemaining = 6
            handler.postDelayed(healthCheck, 1_000)
        } else {
            fastCheckMode = false
            fastChecksRemaining = 0
            handler.postDelayed(healthCheck, 8_000)
        }
    }

    private fun probeCoreHttp(): Boolean {
        val path = healthSocketPath
        if (path.isBlank()) return false
        val endpoints = listOf(
            "http://connectivitycheck.gstatic.com/generate_204",
            "http://clients3.google.com/generate_204"
        )
        // Alternate the first endpoint so both are exercised over time, while
        // still trying the other one in the same probe if the first fails.
        val start = (healthProbeIndex++ and Int.MAX_VALUE) % endpoints.size
        for (offset in endpoints.indices) {
            val endpoint = endpoints[(start + offset) % endpoints.size]
            val host = endpoint.substringAfter("://").substringBefore('/')
            Log.i(TAG, "health probe start endpoint=$host")
            val probeStarted = android.os.SystemClock.elapsedRealtime()
            if (probeHttpEndpoint(path, endpoint)) {
                latencyMs = android.os.SystemClock.elapsedRealtime() - probeStarted
                Log.i(TAG, "health probe ok endpoint=$host")
                return true
            }
        }
        latencyMs = null
        return false
    }

    private fun probeHttpEndpoint(path: String, endpoint: String): Boolean {
        return try {
            LocalSocket().use { socket ->
                socket.connect(LocalSocketAddress(path, LocalSocketAddress.Namespace.FILESYSTEM))
                socket.soTimeout = 4_000
                val host = endpoint.substringAfter("://").substringBefore('/')
                val request = "GET $endpoint HTTP/1.1\r\n" +
                    "Host: $host\r\n" +
                    "User-Agent: KartoshkaVPN-health\r\n" +
                    "Connection: close\r\n\r\n"
                socket.outputStream.write(request.toByteArray(Charsets.US_ASCII))
                socket.outputStream.flush()
                val statusLine = readHttpStatusLine(socket.inputStream)
                val status = statusLine.split(' ').getOrNull(1)?.toIntOrNull()
                if (status != 204) {
                    Log.w(TAG, "health probe unexpected status=$status")
                }
                status == 204
            }
        } catch (error: Throwable) {
            Log.w(TAG, "health probe error: ${error.javaClass.simpleName}")
            false
        }
    }

    private fun readHttpStatusLine(input: InputStream): String {
        val line = StringBuilder()
        while (line.length < 512) {
            val byte = input.read()
            if (byte < 0 || byte == '\n'.code) break
            if (byte != '\r'.code) line.append(byte.toChar())
        }
        return line.toString()
    }

    override fun onRevoke() {
        lastError = "VPN отключён другим приложением или пользователем."
        Log.i(TAG, "VPN permission revoked")
        alwaysOnDesired = false
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_ALWAYS_ON, false)
            .apply()
        notifyProblem(lastError!!)
        stopTunnelInternal(notifyProblem = false)
        super.onRevoke()
    }

    override fun onDestroy() {
        Log.i(TAG, "service onDestroy")
        stopTunnelInternal(notifyProblem = false)
        destroying = true
        super.onDestroy()
    }

    private fun ensureChannels() {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val tunnel = NotificationChannel(
                CHANNEL_ID,
                "KartoshkaVPN",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Состояние VPN-подключения"
                setShowBadge(false)
            }
            manager.createNotificationChannel(tunnel)
            val status = NotificationChannel(
                STATUS_CHANNEL_ID,
                "Состояние KartoshkaVPN",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Отключение VPN и ошибки"
                setShowBadge(true)
            }
            manager.createNotificationChannel(status)
        }
    }

    private fun startForegroundNotification(text: String, country: String?) {
        ensureChannels()
        val notification = buildNotification(text, country)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                } else {
                    0
                }
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateNotification(text: String, country: String?) {
        try {
            getSystemService(NotificationManager::class.java)
                .notify(NOTIFICATION_ID, buildNotification(text, country))
        } catch (error: Throwable) {
            Log.w(TAG, "notification update failed: ${error.javaClass.simpleName}")
        }
    }

    private fun buildNotification(text: String, country: String?): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val contentIntent = launchIntent?.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, KartoshkaVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        val countryText = country?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""
        val notification = builder
            .setContentTitle("KartoshkaVPN")
            .setContentText("$text$countryText")
            .setSmallIcon(R.drawable.ic_vpn_notification)
            .setColor(Color.rgb(124, 58, 237))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(contentIntent)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, R.drawable.ic_vpn_notification),
                    "Отключить",
                    stopIntent
                ).build()
            )
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            val publicBuilder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(this, CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(this)
            }
            notification.publicVersion = publicBuilder
                .setContentTitle("KartoshkaVPN")
                .setContentText("VPN активен")
                .setSmallIcon(R.drawable.ic_vpn_notification)
                .setColor(Color.rgb(124, 58, 237))
                .setOngoing(true)
                .setShowWhen(false)
                .build()
        }
        return notification
    }

    private fun notifyProblem(message: String) {
        try {
            ensureChannels()
            val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
            val contentIntent = launchIntent?.let {
                PendingIntent.getActivity(
                    this,
                    2,
                    it,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            }
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(this, STATUS_CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(this)
            }
            val notification = builder
                .setContentTitle("KartoshkaVPN")
                .setContentText(message)
                .setSmallIcon(R.drawable.ic_vpn_notification)
                .setColor(Color.rgb(124, 58, 237))
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .build()
            getSystemService(NotificationManager::class.java)
                .notify(PROBLEM_NOTIFICATION_ID, notification)
        } catch (error: Throwable) {
            Log.w(TAG, "problem notification failed: ${error.javaClass.simpleName}")
        }
    }
}
