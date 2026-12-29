package com.softbankair6.cpe;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.RouteInfo;
import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;

public class MainActivity extends Activity {

    private WebView web;
    private Bridge bridge;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        // 允许 file:// 页面直接发起跨域请求，作为桥不可用时的兜底
        s.setAllowUniversalAccessFromFileURLs(true);
        s.setAllowFileAccessFromFileURLs(true);

        web.setBackgroundColor(0xFFF1F5F9);
        bridge = new Bridge();
        web.addJavascriptInterface(bridge, "AndroidBridge");
        web.setWebViewClient(new WebViewClient());
        web.loadUrl("file:///android_asset/www/index.html");
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && web != null && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /** 把 JS 里的 fetch 请求转到原生 HTTP，绕开 WebView 的跨域限制 */
    public class Bridge {

        /** 当前 Wi-Fi 的默认网关地址，页面据此自动填出设备地址 */
        @JavascriptInterface
        public String getGateway() {
            try {
                ConnectivityManager cm = (ConnectivityManager)
                        getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm == null) return "";
                Network net = cm.getActiveNetwork();
                if (net == null) return "";
                LinkProperties lp = cm.getLinkProperties(net);
                if (lp == null) return "";
                for (RouteInfo r : lp.getRoutes()) {
                    if (r.isDefaultRoute() && !r.isIPv6Route()) {
                        InetAddress gw = r.getGateway();
                        if (gw != null) {
                            String ip = gw.getHostAddress();
                            if (ip != null && ip.length() > 0) return ip;
                        }
                    }
                }
                return "";
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String request(String url, String method, String body) {
            HttpURLConnection c = null;
            try {
                String m = (method == null || method.isEmpty()) ? "GET" : method.toUpperCase();
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setRequestMethod(m);
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                c.setInstanceFollowRedirects(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setRequestProperty("Accept", "application/json");
                c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) SoftBankCPE/1.0");

                if (body != null && body.length() > 0 && !"GET".equals(m) && !"HEAD".equals(m)) {
                    c.setDoOutput(true);
                    c.setFixedLengthStreamingMode(body.getBytes("UTF-8").length);
                    OutputStream os = c.getOutputStream();
                    os.write(body.getBytes("UTF-8"));
                    os.flush();
                    os.close();
                }

                int code = c.getResponseCode();
                InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                if (is != null) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = is.read(buf)) > 0) {
                        bos.write(buf, 0, n);
                    }
                    is.close();
                }

                JSONObject o = new JSONObject();
                o.put("status", code);
                o.put("body", bos.toString("UTF-8"));
                return o.toString();

            } catch (Exception e) {
                String msg = String.valueOf(e.getMessage())
                        .replace("\\", " ").replace("\"", "'").replace("\n", " ");
                try {
                    JSONObject o = new JSONObject();
                    o.put("status", 0);
                    o.put("body", "");
                    o.put("error", msg);
                    return o.toString();
                } catch (Exception ignored) {
                    return "{\"status\":0,\"body\":\"\",\"error\":\"network\"}";
                }
            } finally {
                if (c != null) {
                    c.disconnect();
                }
            }
        }
    }
}
