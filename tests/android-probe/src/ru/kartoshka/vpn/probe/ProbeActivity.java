package ru.kartoshka.vpn.probe;

import android.app.Activity;
import android.content.Intent;
import android.net.VpnService;
import android.os.Bundle;
import android.util.Log;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;

/**
 * Test-only probe. It never ships with the application.
 *
 * `action=dns` sends a raw DNS query to 192.0.2.53:53. That address is not
 * routable on the internet, so an answer can only come from the VPN tunnel.
 * `action=vpn` starts a second VpnService, which makes Android call onRevoke()
 * on the previous VPN.
 */
public class ProbeActivity extends Activity {
    private static final String TAG = "KPV_PROBE";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TextView view = new TextView(this);
        view.setText("KPV probe");
        setContentView(view);

        String action = getIntent().getStringExtra("action");
        if ("dns".equals(action)) {
            view.setText("DNS probe running");
            runDnsProbe();
        } else if ("vpn".equals(action)) {
            startProbeVpn();
        } else if ("stopvpn".equals(action)) {
            stopService(new Intent(this, ProbeVpnService.class));
            Log.i(TAG, "PROBE_VPN_STOP_REQUESTED");
            finish();
        } else if ("ping".equals(action)) {
            runTcpPing();
        } else if ("http".equals(action)) {
            runHttpProbe();
        } else {
            Log.i(TAG, "PROBE_IDLE");
            finish();
        }
    }

    private void startProbeVpn() {
        Intent consent = VpnService.prepare(this);
        if (consent != null) {
            Log.i(TAG, "PROBE_VPN_CONSENT_REQUIRED");
            startActivityForResult(consent, 1);
            return;
        }
        startService(new Intent(this, ProbeVpnService.class));
        finish();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 1) {
            if (resultCode == RESULT_OK) {
                startService(new Intent(this, ProbeVpnService.class));
            } else {
                Log.e(TAG, "PROBE_VPN_CONSENT_DENIED");
            }
            finish();
        }
    }

    private void runDnsProbe() {
        new Thread(new Runnable() {
            @Override
            public void run() {
            DatagramSocket socket = null;
            try {
                byte[] query = buildQuery("example.com");
                socket = new DatagramSocket();
                socket.setSoTimeout(8000);
                socket.send(new DatagramPacket(query, query.length, InetAddress.getByName("192.0.2.53"), 53));
                byte[] buffer = new byte[1024];
                DatagramPacket response = new DatagramPacket(buffer, buffer.length);
                socket.receive(response);
                // DNS header: byte 2 is QR/opcode/AA/TC/RD, byte 3 is
                // RA/Z/AD/CD/RCODE. Reading the low nibble of byte 2 printed
                // a bogus rcode even for a successful answer.
                int rcode = buffer[3] & 0x0F;
                int answers = ((buffer[6] & 0xFF) << 8) | (buffer[7] & 0xFF);
                Log.i(TAG, "PROBE_DNS_OK server=192.0.2.53 rcode=" + rcode
                        + " answers=" + answers + " bytes=" + response.getLength());
                String first = firstAnswer(buffer, response.getLength());
                if (first != null) Log.i(TAG, "PROBE_DNS_ANSWER " + first);
            } catch (Throwable error) {
                Log.e(TAG, "PROBE_DNS_FAIL " + error.getClass().getSimpleName() + ": " + error.getMessage());
            } finally {
                if (socket != null) socket.close();
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        finish();
                    }
                });
            }
            }
        }, "kpv-probe-dns").start();
    }

    private void runTcpPing() {
        new Thread(new Runnable() {
            @Override
            public void run() {
            try (java.net.Socket socket = new java.net.Socket()) {
                socket.connect(new java.net.InetSocketAddress("10.0.2.2", 8080), 8000);
                Log.i(TAG, "PROBE_TCP_OK 10.0.2.2:8080");
            } catch (Throwable error) {
                Log.e(TAG, "PROBE_TCP_FAIL " + error.getClass().getSimpleName() + ": " + error.getMessage());
            } finally {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        finish();
                    }
                });
            }
            }
        }, "kpv-probe-tcp").start();
    }

    private void runHttpProbe() {
        final String url = getIntent().getStringExtra("url");
        new Thread(new Runnable() { public void run() {
            java.net.HttpURLConnection connection = null;
            try {
                long started = System.nanoTime();
                connection = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                connection.setConnectTimeout(12000);
                connection.setReadTimeout(12000);
                connection.setRequestProperty("User-Agent", "KartoshkaVPN-E2E-Probe");
                int status = connection.getResponseCode();
                byte[] buffer = new byte[1024];
                String body = "";
                if (status == 200) {
                    try (java.io.InputStream input = connection.getInputStream()) {
                        int count = input.read(buffer);
                        if (count > 0) body = new String(buffer, 0, count, StandardCharsets.UTF_8);
                    }
                }
                long ms = (System.nanoTime() - started) / 1000000;
                Log.i(TAG, "PROBE_HTTP status=" + status + " ms=" + ms + " body=" + body);
            } catch (Throwable error) {
                Log.e(TAG, "PROBE_HTTP_FAIL " + error.getClass().getSimpleName());
            } finally {
                if (connection != null) connection.disconnect();
                runOnUiThread(new Runnable() { public void run() { finish(); } });
            }
        } }, "kpv-probe-http").start();
    }

    private static byte[] buildQuery(String name) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int id = (int) (System.nanoTime() & 0xFFFF);
        out.write(id >> 8);
        out.write(id & 0xFF);
        out.write(0x01);
        out.write(0x00);
        out.write(0x00);
        out.write(0x01);
        out.write(0x00);
        out.write(0x00);
        out.write(0x00);
        out.write(0x00);
        out.write(0x00);
        out.write(0x00);
        for (String label : name.split("\\.")) {
            byte[] bytes = label.getBytes(StandardCharsets.US_ASCII);
            out.write(bytes.length);
            out.write(bytes);
        }
        out.write(0);
        out.write(0x00);
        out.write(0x01);
        out.write(0x00);
        out.write(0x01);
        return out.toByteArray();
    }

    /** Returns the first A/AAAA answer in dotted form, or null. */
    private static String firstAnswer(byte[] data, int length) {
        try {
            int offset = 12;
            while (offset < length && data[offset] != 0) {
                offset += (data[offset] & 0xFF) + 1;
            }
            offset += 1 + 4;
            int answers = ((data[6] & 0xFF) << 8) | (data[7] & 0xFF);
            for (int index = 0; index < answers && offset + 12 <= length; index += 1) {
                if ((data[offset] & 0xC0) == 0xC0) {
                    offset += 2;
                } else {
                    while (offset < length && data[offset] != 0) {
                        offset += (data[offset] & 0xFF) + 1;
                    }
                    offset += 1;
                }
                if (offset + 10 > length) return null;
                int type = ((data[offset] & 0xFF) << 8) | (data[offset + 1] & 0xFF);
                int dataLength = ((data[offset + 8] & 0xFF) << 8) | (data[offset + 9] & 0xFF);
                offset += 10;
                if (offset + dataLength > length) return null;
                if (type == 1 && dataLength == 4) {
                    return (data[offset] & 0xFF) + "." + (data[offset + 1] & 0xFF) + "."
                            + (data[offset + 2] & 0xFF) + "." + (data[offset + 3] & 0xFF);
                }
                offset += dataLength;
            }
        } catch (Throwable ignored) {
        }
        return null;
    }
}
