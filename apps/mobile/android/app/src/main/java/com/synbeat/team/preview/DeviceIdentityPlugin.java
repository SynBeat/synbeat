package com.synbeat.team.preview;

import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.UUID;

/** App-scoped random identity; no IP address or hardware identifier is collected. */
@CapacitorPlugin(name = "DeviceIdentity")
public class DeviceIdentityPlugin extends Plugin {
    private static boolean valid(String value) {
        return value != null && value.matches("[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}");
    }

    @PluginMethod
    public synchronized void getIdentity(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences("synbeat_device_identity", Context.MODE_PRIVATE);
        String id = prefs.getString("installation_id", null);
        if (!valid(id)) {
            String legacy = call.getString("legacyId");
            id = valid(legacy) ? legacy : UUID.randomUUID().toString();
            // Persist before reporting presence so a failed write cannot create duplicates.
            if (!prefs.edit().putString("installation_id", id).commit()) {
                call.reject("无法保存设备标识，请稍后重试。");
                return;
            }
        }
        JSObject result = new JSObject();
        result.put("id", id);
        call.resolve(result);
    }
}
