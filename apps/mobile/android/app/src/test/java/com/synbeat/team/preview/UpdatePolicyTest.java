package com.synbeat.team.preview;

import org.junit.Test;
import static org.junit.Assert.*;

public class UpdatePolicyTest {
    @Test public void acceptsHttpsFeedAndSignedCdnQuery() {
        assertEquals("https://example.com/update.json", UpdatePolicy.httpsUrl("https://example.com/update.json"));
        assertEquals("https://cdn.example.com/a.apk?signature=test", UpdatePolicy.httpsUrl("https://cdn.example.com/a.apk?signature=test"));
    }
    @Test public void rejectsCleartextCredentialsFragmentsAndNonNetworkUrls() {
        for (String url : new String[]{"http://example.com/a", "https://user:pass@example.com/a", "https://example.com/a#x", "file:///tmp/app.apk", "https:///a", "invalid"})
            assertThrows(IllegalArgumentException.class, () -> UpdatePolicy.httpsUrl(url));
    }
    private void validate(String id, String channel, long code, long size, String hash) {
        UpdatePolicy.validate(1, "android", id, channel, "0.1.7", code, size, hash, 24,
            "https://example.com/app.apk", "com.synbeat.team.preview", "preview");
    }
    private final String sha = new String(new char[64]).replace('\0', 'a');
    @Test public void acceptsMatchingPackageAndChannel() { validate("com.synbeat.team.preview", "preview", 8, 1024, sha); }
    @Test public void rejectsOtherApplicationsAndChannels() {
        assertThrows(IllegalArgumentException.class, () -> validate("other.app", "preview", 8, 1024, sha));
        assertThrows(IllegalArgumentException.class, () -> validate("com.synbeat.team.preview", "stable", 8, 1024, sha));
    }
    @Test public void rejectsUnboundedDownloadsAndInvalidHashes() {
        for (long size : new long[]{0, -1, UpdatePolicy.MAX_APK_BYTES + 1})
            assertThrows(IllegalArgumentException.class, () -> validate("com.synbeat.team.preview", "preview", 8, size, sha));
        assertThrows(IllegalArgumentException.class, () -> validate("com.synbeat.team.preview", "preview", 8, 1024, "broken"));
        assertThrows(IllegalArgumentException.class, () -> validate("com.synbeat.team.preview", "preview", 0, 1024, sha));
    }
}
