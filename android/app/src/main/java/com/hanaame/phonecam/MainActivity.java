package com.hanaame.phonecam;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;

/**
 * 手机摄像头 Android 壳：WebView 加载打包在 APK assets 里的本地网页（来自仓库 web/），
 * 不依赖 GitHub Pages 在所在地区可访问；由 KeepAliveService 以 camera|microphone
 * 前台服务 + WakeLock/WifiLock 保活，让推流/录像在息屏后继续。
 */
public class MainActivity extends Activity {
    // 用 WebViewAssetLoader 同款虚拟 https 源加载 APK 内置页面：安全上下文，可申请摄像头/麦克风与 OPFS
    private static final String LOCAL_HOST = "appassets.androidplatform.net";
    private static final String WEB_ASSET_PREFIX = "/phone-cam/";
    private static final String LOCAL_PREFIX = "https://" + LOCAL_HOST + WEB_ASSET_PREFIX;
    private static final String HOME_URL = LOCAL_PREFIX + "cam.html";
    private static final int REQ_PERMS = 1001;

    private static WeakReference<MainActivity> sInstance = new WeakReference<>(null);

    private WebView webView;
    private boolean serviceStarted = false;
    private long serviceStartedAt = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        sInstance = new WeakReference<>(this);

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(0xFF0B1220);
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " PhoneCamApp/0.2.3");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    String origin = request.getOrigin() != null ? request.getOrigin().toString() : "";
                    String page = webView != null ? webView.getUrl() : null;
                    boolean originOk = origin.equals("https://" + LOCAL_HOST) ||
                            origin.equals("https://" + LOCAL_HOST + "/");
                    if (!originOk || page == null || !page.startsWith(LOCAL_PREFIX)) {
                        request.deny();
                        return;
                    }
                    for (String res : request.getResources()) {
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                            if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                                request.deny();
                                return;
                            }
                        } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                                request.deny();
                                return;
                            }
                        } else {
                            request.deny();
                            return;
                        }
                    }
                    request.grant(request.getResources());
                });
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serveLocalAsset(request != null ? request.getUrl() : null);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isLocalUrl(uri)) return false;
                if (uri != null && ("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {}
                }
                return true;
            }
        });

        setContentView(webView);
        // 固定加载 APK 内置页面，不接受外部传入的 url（Activity 是 exported，防任意 URL 注入）
        webView.loadUrl(HOME_URL);

        requestNeededPermissions();
    }

    private static boolean isLocalUrl(Uri uri) {
        if (uri == null) return false;
        String path = uri.getPath();
        return "https".equals(uri.getScheme()) &&
                LOCAL_HOST.equals(uri.getHost()) &&
                path != null && path.startsWith(WEB_ASSET_PREFIX);
    }

    // 把 https://appassets.androidplatform.net/phone-cam/<path> 映射到 APK assets 根目录里的文件
    // （Gradle 把仓库 web/ 打包到 assets 根目录）
    private WebResourceResponse serveLocalAsset(Uri uri) {
        if (!isLocalUrl(uri)) return null;
        String path = uri.getPath();
        String rel = path.substring(WEB_ASSET_PREFIX.length());
        if (rel.isEmpty() || rel.endsWith("/")) rel += "cam.html";
        if (rel.contains("..") || rel.startsWith("/")) return null;
        try {
            InputStream in = getAssets().open(rel);
            WebResourceResponse resp = new WebResourceResponse(mimeTypeFor(rel), "utf-8", in);
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            resp.setResponseHeaders(headers);
            return resp;
        } catch (IOException e) {
            return null;
        }
    }

    private static String mimeTypeFor(String name) {
        String n = name.toLowerCase();
        if (n.endsWith(".html") || n.endsWith(".htm")) return "text/html";
        if (n.endsWith(".js") || n.endsWith(".mjs")) return "application/javascript";
        if (n.endsWith(".css")) return "text/css";
        if (n.endsWith(".json") || n.endsWith(".map")) return "application/json";
        if (n.endsWith(".webmanifest")) return "application/manifest+json";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".ico")) return "image/x-icon";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    private void requestNeededPermissions() {
        ArrayList<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.CAMERA);
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.RECORD_AUDIO);
        }
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (need.isEmpty()) {
            startKeepAlive();
            return;
        }
        requestPermissions(need.toArray(new String[0]), REQ_PERMS);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_PERMS) return;
        boolean cam = checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
        boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (cam && mic) {
            startKeepAlive();
        } else {
            Toast.makeText(this, "需要摄像头和麦克风权限（请到系统设置里允许后重开 App）", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        // 服务若被系统回收，回到前台时确认重新拉起；通知栏「停止」会直接结束 Activity
        if (KeepAliveService.running) {
            serviceStarted = true;
        } else if (serviceStarted && SystemClock.elapsedRealtime() - serviceStartedAt > 2500) {
            // 刚 startForegroundService 时 onStartCommand 可能还没执行，2.5s 内不重复拉起
            serviceStarted = false;
        }
        if (!serviceStarted &&
                checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED &&
                checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startKeepAlive();
        }
    }

    private void startKeepAlive() {
        if (serviceStarted && KeepAliveService.running) return;
        try {
            Intent i = new Intent(this, KeepAliveService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
            else startService(i);
            serviceStarted = true;
            serviceStartedAt = SystemClock.elapsedRealtime();
        } catch (Exception e) {
            serviceStarted = false;
            Toast.makeText(this, "启动常驻服务失败: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    // 通知栏「停止」：连同 Activity/WebView 一起结束，释放摄像头并允许下次重新启动
    static void finishFromService() {
        MainActivity a = sInstance != null ? sInstance.get() : null;
        if (a == null) return;
        a.runOnUiThread(() -> {
            try {
                if (!a.isFinishing()) a.finishAndRemoveTask();
            } catch (Exception ignored) {}
        });
    }

    @Override
    protected void onDestroy() {
        if (sInstance != null && sInstance.get() == this) sInstance.clear();
        serviceStarted = false;
        try { stopService(new Intent(this, KeepAliveService.class)); } catch (Exception ignored) {}
        if (webView != null) {
            try {
                webView.loadUrl("about:blank");
                webView.destroy();
            } catch (Exception ignored) {}
            webView = null;
        }
        super.onDestroy();
    }
}