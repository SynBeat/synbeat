package com.synbeat.team.preview;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppUpdatesPlugin.class);
        registerPlugin(DeviceIdentityPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
