package com.synbeat.team.preview;

import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.HttpsURLConnection;

@CapacitorPlugin(name = "AppUpdates")
public class AppUpdatesPlugin extends Plugin {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloading = new AtomicBoolean(false);
    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private volatile HttpsURLConnection activeDownload;
    private long received;

    private SharedPreferences prefs() { return getContext().getSharedPreferences("app-updates", 0); }
    private File apk() { return new File(getContext().getCacheDir(), "updates/update.apk"); }
    private void delete(File file) throws Exception { if (file.exists() && !file.delete()) throw new Exception("无法清理旧的更新文件，请重试。"); }
    private String feed() { return prefs().getString("feed", BuildConfig.UPDATE_FEED_URL); }
    private long code(PackageInfo info) { return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode; }
    @SuppressWarnings("deprecation")
    private PackageInfo installed() throws Exception { return getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), signatureFlags()); }
    @SuppressWarnings("deprecation")
    private int signatureFlags() { return Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES; }

    private JSONObject validate(JSONObject item) throws Exception {
        UpdatePolicy.validate(item.getInt("schemaVersion"), item.getString("platform"), item.getString("appId"),
            item.getString("channel"), item.getString("version"), item.getLong("versionCode"), item.getLong("size"),
            item.getString("sha256"), item.getInt("minSdk"), item.getString("url"), getContext().getPackageName(), BuildConfig.UPDATE_CHANNEL);
        if (item.optString("releaseNotes").length() > 20000) throw new Exception("更新说明过长。");
        return item;
    }
    private JSONObject available() throws Exception {
        String value = prefs().getString("available", "");
        if (value.isEmpty()) return null;
        try {
            JSONObject item = validate(new JSONObject(value));
            return item.getLong("versionCode") > code(installed()) ? item : null;
        } catch (Exception e) {
            prefs().edit().remove("available").remove("ready").apply();
            return null;
        }
    }
    private boolean ready(JSONObject item) throws Exception {
        return item != null && apk().isFile() && apk().length() == item.getLong("size")
            && item.getString("sha256").equals(prefs().getString("ready", ""));
    }
    private JSObject state() throws Exception {
        JSONObject item = available();
        PackageInfo current = installed();
        JSObject result = new JSObject();
        result.put("version", current.versionName); result.put("versionCode", code(current));
        result.put("channel", BuildConfig.UPDATE_CHANNEL); result.put("feedUrl", feed());
        result.put("available", item == null ? JSONObject.NULL : item);
        result.put("ready", ready(item)); result.put("downloading", downloading.get());
        result.put("received", received); result.put("lastChecked", prefs().getLong("lastChecked", 0));
        result.put("canInstall", Build.VERSION.SDK_INT < 26 || getContext().getPackageManager().canRequestPackageInstalls());
        return result;
    }
    private interface Action { void run() throws Exception; }
    private void execute(PluginCall call, Action action) {
        worker.execute(() -> { try { action.run(); } catch (Exception e) { call.reject(e.getMessage() == null ? "更新失败，请稍后重试。" : e.getMessage()); } });
    }
    @PluginMethod public void getState(PluginCall call) { execute(call, () -> call.resolve(state())); }

    @PluginMethod public void configure(PluginCall call) {
        if (downloading.get()) { call.reject("请先取消下载再更换更新源。"); return; }
        execute(call, () -> {
            String value = call.getString("feedUrl", "").trim();
            if (!value.isEmpty()) value = UpdatePolicy.httpsUrl(value);
            prefs().edit().putString("feed", value).remove("available").remove("ready").remove("lastChecked").apply();
            delete(apk());
            call.resolve(state());
        });
    }

    /** Redirects may point to a release CDN, but must stay HTTPS; no Hub credentials/cookies are sent. */
    private HttpsURLConnection connect(String address) throws Exception {
        for (int hops = 0; hops <= 5; hops++) {
            HttpsURLConnection connection = (HttpsURLConnection) new URL(UpdatePolicy.httpsUrl(address)).openConnection();
            connection.setInstanceFollowRedirects(false); connection.setConnectTimeout(15000); connection.setReadTimeout(20000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("User-Agent", "SynBeat-Android-Updater");
            int status;
            try { status = connection.getResponseCode(); } catch (Exception e) { connection.disconnect(); throw e; }
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String location = connection.getHeaderField("Location"); connection.disconnect();
                if (location == null) throw new Exception("更新服务器返回了无效跳转。");
                address = new URL(new URL(address), location).toString(); continue;
            }
            if (status != 200) { connection.disconnect(); throw new Exception("更新服务器暂不可用（HTTP " + status + "）。"); }
            return connection;
        }
        throw new Exception("更新服务器跳转次数过多。");
    }

    @PluginMethod public void check(PluginCall call) {
        if (downloading.get()) { call.reject("正在下载更新。"); return; }
        execute(call, () -> {
            if (feed().isEmpty()) throw new Exception("请先配置更新源。");
            HttpsURLConnection connection = connect(feed());
            JSONObject item;
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192]; int count; long started = System.currentTimeMillis();
                while ((count = input.read(buffer)) != -1) {
                    if (System.currentTimeMillis() - started > 60000) throw new Exception("读取更新信息超时，请重试。");
                    if (bytes.size() + count > 128 * 1024) throw new Exception("更新信息过大。");
                    bytes.write(buffer, 0, count);
                }
                item = validate(new JSONObject(bytes.toString(StandardCharsets.UTF_8.name())));
            } finally { connection.disconnect(); }
            if (item.getInt("minSdk") > Build.VERSION.SDK_INT) throw new Exception("新版本需要更高版本的 Android。");
            boolean newer = item.getLong("versionCode") > code(installed());
            if (!newer || !item.getString("sha256").equals(prefs().getString("ready", ""))) {
                delete(apk()); prefs().edit().remove("ready").apply();
            }
            prefs().edit().putString("available", newer ? item.toString() : "").putLong("lastChecked", System.currentTimeMillis()).apply();
            call.resolve(state());
        });
    }

    private static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder(); for (byte b : bytes) result.append(String.format("%02x", b & 255)); return result.toString();
    }
    @SuppressWarnings("deprecation")
    private Set<String> signers(PackageInfo info) throws Exception {
        Signature[] signatures = Build.VERSION.SDK_INT >= 28 && info.signingInfo != null ? info.signingInfo.getApkContentsSigners() : info.signatures;
        Set<String> result = new HashSet<>();
        if (signatures != null) for (Signature signature : signatures) result.add(hex(MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())));
        return result;
    }
    private void verify(File file, JSONObject item) throws Exception {
        if (file.length() != item.getLong("size")) throw new Exception("安装包大小不符，请重新下载。");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) { byte[] buffer = new byte[65536]; int n; while ((n = input.read(buffer)) != -1) digest.update(buffer, 0, n); }
        if (!hex(digest.digest()).equalsIgnoreCase(item.getString("sha256"))) throw new Exception("安装包校验失败，请重新下载。");
        PackageInfo candidate = getContext().getPackageManager().getPackageArchiveInfo(file.getAbsolutePath(), signatureFlags());
        PackageInfo current = installed();
        if (candidate == null || !current.packageName.equals(candidate.packageName) || code(candidate) != item.getLong("versionCode")
                || !item.getString("version").equals(candidate.versionName) || code(candidate) <= code(current)) throw new Exception("安装包与更新信息不匹配。");
        if (candidate.applicationInfo != null && candidate.applicationInfo.minSdkVersion > Build.VERSION.SDK_INT) throw new Exception("安装包需要更高版本的 Android。");
        Set<String> expected = signers(current);
        if (expected.isEmpty() || !expected.equals(signers(candidate))) throw new Exception("安装包签名与当前应用不一致，无法覆盖更新。");
    }

    @PluginMethod public void download(PluginCall call) {
        if (!downloading.compareAndSet(false, true)) { call.reject("正在下载更新。"); return; }
        cancelled.set(false);
        execute(call, () -> {
            File part = new File(apk().getParentFile(), "update.part");
            try {
                JSONObject item = available();
                if (item == null) throw new Exception("请先检查更新。");
                received = 0;
                if (!part.getParentFile().isDirectory() && !part.getParentFile().mkdirs()) throw new Exception("无法创建更新下载目录。");
                activeDownload = connect(item.getString("url"));
                long started = System.currentTimeMillis(), notified = 0;
                try (InputStream input = activeDownload.getInputStream(); FileOutputStream output = new FileOutputStream(part)) {
                    byte[] buffer = new byte[65536]; int n;
                    while ((n = input.read(buffer)) != -1) {
                        if (cancelled.get()) throw new Exception("已取消下载。");
                        received += n;
                        if (received > item.getLong("size") || System.currentTimeMillis() - started > 15 * 60 * 1000) throw new Exception("下载大小或时长超出限制，请重试。");
                        output.write(buffer, 0, n);
                        if (System.currentTimeMillis() - notified > 200) {
                            JSObject progress = new JSObject(); progress.put("received", received); progress.put("total", item.getLong("size"));
                            notifyListeners("downloadProgress", progress); notified = System.currentTimeMillis();
                        }
                    }
                }
                if (cancelled.get()) throw new Exception("已取消下载。");
                verify(part, item);
                delete(apk());
                if (!part.renameTo(apk())) throw new Exception("无法保存安装包，请重试。");
                prefs().edit().putString("ready", item.getString("sha256")).apply();
            } finally {
                if (activeDownload != null) activeDownload.disconnect(); activeDownload = null;
                downloading.set(false); delete(part);
            }
            call.resolve(state());
        });
    }
    @PluginMethod public void cancelDownload(PluginCall call) {
        cancelled.set(true);
        HttpsURLConnection connection = activeDownload; if (connection != null) connection.disconnect();
        call.resolve();
    }
    @PluginMethod public void openInstallSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 26) {
            try { getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()))); }
            catch (Exception e) { call.reject("无法打开安装权限设置，请在系统设置中允许 SynBeat 安装应用。"); return; }
        }
        call.resolve();
    }
    @PluginMethod public void install(PluginCall call) {
        execute(call, () -> {
            JSONObject item = available();
            if (!ready(item)) throw new Exception("请先下载更新。");
            try { verify(apk(), item); }
            catch (Exception error) { prefs().edit().remove("ready").apply(); delete(apk()); throw error; }
            if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) throw new Exception("请先允许 SynBeat 安装应用，再点击安装更新。");
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk());
            Intent intent = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent); call.resolve();
        });
    }
    @Override protected void handleOnDestroy() { cancelled.set(true); if (activeDownload != null) activeDownload.disconnect(); worker.shutdownNow(); }
}
