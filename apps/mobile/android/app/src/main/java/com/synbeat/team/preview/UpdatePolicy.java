package com.synbeat.team.preview;

import java.net.URI;

/** Shared validation for the feed, redirects and downloaded APK metadata. */
final class UpdatePolicy {
    static final long MAX_APK_BYTES = 256L * 1024 * 1024;

    static String httpsUrl(String value) {
        try {
            URI uri = new URI(value);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null
                    || uri.getRawUserInfo() != null || uri.getRawFragment() != null) throw new Exception();
            return uri.toASCIIString();
        } catch (Exception e) { throw new IllegalArgumentException("请使用不含账号和片段的 HTTPS 更新地址。"); }
    }

    static void validate(int schema, String platform, String appId, String channel, String version,
                         long code, long size, String sha, int minSdk, String url,
                         String installedId, String installedChannel) {
        if (schema != 1 || !"android".equals(platform)) throw new IllegalArgumentException("不支持此更新信息格式。");
        if (!installedId.equals(appId) || !installedChannel.equals(channel)) throw new IllegalArgumentException("更新不适用于当前应用或发布通道。");
        if (version.trim().isEmpty() || version.length() > 80 || code < 1 || code > 2100000000L
                || size < 1 || size > MAX_APK_BYTES || minSdk < 24
                || !sha.matches("[a-fA-F0-9]{64}")) throw new IllegalArgumentException("更新信息不完整或无效。");
        httpsUrl(url);
    }
}
