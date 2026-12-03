package ru.kartoshka.vpn.probe;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Log;

/**
 * A minimal second VPN. Establishing it makes Android revoke the consent of
 * the previously active VPN, which is exactly the production onRevoke() path.
 * It installs no routes, so it does not blackhole the emulator network.
 */
public class ProbeVpnService extends VpnService {
    private static final String TAG = "KPV_PROBE";
    private static final String CHANNEL = "kpv_probe";
    private static final int NOTIFICATION_ID = 9911;
    private ParcelFileDescriptor tun;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForegroundNotification();
        if (tun == null) {
            try {
                tun = new Builder()
                        .setSession("KPV probe VPN")
                        .addAddress("10.9.0.2", 32)
                        .establish();
                Log.i(TAG, tun != null ? "PROBE_VPN_ESTABLISHED" : "PROBE_VPN_FAILED null");
            } catch (Throwable error) {
                Log.e(TAG, "PROBE_VPN_FAILED " + error.getClass().getSimpleName() + ": " + error.getMessage());
            }
        }
        return START_NOT_STICKY;
    }

    private void startForegroundNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(new NotificationChannel(
                    CHANNEL, "KPV probe", NotificationManager.IMPORTANCE_LOW));
        }
        Intent launch = new Intent(this, ProbeActivity.class);
        PendingIntent pending = PendingIntent.getActivity(
                this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        Notification notification = builder
                .setContentTitle("KPV probe VPN")
                .setContentText("Test VPN is active")
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentIntent(pending)
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification,
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                            ? android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                            : 0);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    @Override
    public void onRevoke() {
        Log.i(TAG, "PROBE_VPN_REVOKED");
        closeTun();
        stopSelf();
        super.onRevoke();
    }

    @Override
    public void onDestroy() {
        closeTun();
        super.onDestroy();
    }

    private void closeTun() {
        if (tun != null) {
            try {
                tun.close();
            } catch (Throwable ignored) {
            }
            tun = null;
        }
    }
}
