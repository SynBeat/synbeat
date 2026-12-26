SynBeat Desktop 0.1.4 Preview

- Use your connected Codex and Claude Code tools from your phone or browser. Keep SynBeat running on the computer. Remote access is enabled by default for existing and new connections. You can turn it off per tool under **Connectors**.
- Resumed chats keep their original titles. SynBeat explains when another client is using a Codex chat and how to release it.
- If Codex can only start in read-only mode on Windows, you can still chat. Set up the Windows sandbox in **Connectors** to enable edits in writable folders.
- Improved account recognition after signing back in and proxy handling for desktop updates.
- Large chats now load in parts. Expand a tool entry to fetch its full input and output. Follow-up messages can reuse a local process for up to five minutes while the same chat remains authorized.
- Optional unattended mode requires confirmation on the computer for each chat and ends at sign-out. Commands can run without further approval and may have access to files and network resources available to your system account. Only enable it in trusted chats.

If you host SynBeat, back up your database and upgrade the Hub and web client first. Apply database migrations through v11 before starting the new Hub.

Windows x64 builds are unsigned. The Apple silicon build is ad hoc signed and has not been notarized. Linux packages are available for x64 and arm64.

---

简体中文

SynBeat 桌面端 0.1.4 预览版

- 电脑保持 SynBeat 运行时，可在手机和浏览器上使用已连接的 Codex 和 Claude Code。已有和新增连接默认开启远程访问，可在「连接器」中按工具关闭。
- 接续会话时沿用原标题。Codex 会话被占用时，界面会提示如何释放会话。
- Windows 上的 Codex 只能以只读模式启动时，仍可正常对话。如需在可写目录修改文件，请在「连接器」中设置 Windows 沙箱。
- 改进重新登录后的账号识别，以及桌面更新时对系统代理的支持。
- 长会话分块加载，展开工具记录时再读取完整输入和输出。同一会话的授权仍然有效时，后续消息可在五分钟内复用本机进程。
- 无人值守需要在电脑上逐个会话确认，退出登录后失效。开启后命令可免审批运行，可能访问系统账号可用的文件和网络资源。请仅在信任的会话中开启。

自行部署的用户请先备份数据库，更新 Hub 和网页。启动新版 Hub 前，请将数据库迁移到 v11。

Windows x64 版未签名。Mac 版适用于 Apple 芯片，仅做临时签名，未经 Apple 公证。Linux 提供 x64 和 arm64 两种安装包。
