# Symedia Extensions 第三方扩展源

![累计安装下载](https://img.shields.io/github/downloads/noway2004/Symedia-Extensions/total?label=%E7%B4%AF%E8%AE%A1%E5%AE%89%E8%A3%85%E4%B8%8B%E8%BD%BD&color=007AFF)
[![查看发布版本](https://img.shields.io/badge/GitHub-Releases-2EA043)](https://github.com/noway2004/Symedia-Extensions/releases)

适用于 **Symedia Go（SDK v2 / `v1.0.60.15-go` 及以上）**。每个插件的每次更新都有独立的发布页。点击下方版本号查看更新说明，或通过原订阅源在线安装。

---

## 一、如何订阅本扩展源

1. 打开 Symedia 控制台 → 左侧 **「扩展」** → 切换到 **「扩展市场」**；
2. 点击 **「管理订阅源」** → **「新增订阅源」**，填写：
   - **来源 ID**：`noway2004-extensions`
   - **来源名称**：`Noway2004 扩展源`
   - **索引地址**：
     ```text
     https://raw.githubusercontent.com/noway2004/Symedia-Extensions/main/index.json
     ```
   - **签名地址 / 公钥**：留空即可
3. 保存后点击 **「同步」**（访问 GitHub 需代理时勾选 **「使用宿主代理」**），即可一键在线安装与更新。

---

## 二、下载与更新

<!-- STATS_START -->
| 扩展 | 最新版本与说明 | 安装包 | 累计下载 |
| :--- | :--- | :--- | ---: |
| **热播自动订阅** | [v1.0.6](https://github.com/noway2004/Symedia-Extensions/releases/tag/hot-auto-subscribe-v1.0.6) | [下载 .smpkg](https://github.com/noway2004/Symedia-Extensions/releases/download/hot-auto-subscribe-v1.0.6/org.symedia.hot-auto-subscribe-1.0.6.smpkg) | 14 |
| **MoviePilot 订阅同步** | [v2.1.5](https://github.com/noway2004/Symedia-Extensions/releases/tag/mp-subscribe-sync-v2.1.5) | [下载 .smpkg](https://github.com/noway2004/Symedia-Extensions/releases/download/mp-subscribe-sync-v2.1.5/org.symedia.mp-subscribe-sync-2.1.5.smpkg) | 19 |
<!-- STATS_END -->

查看[所有版本](https://github.com/noway2004/Symedia-Extensions/releases) · [更新记录](CHANGELOG.md)

下载次数每天汇总 GitHub Releases 的安装包下载记录，包含历史链接的下载量，可能包含重复下载。

---

## 三、热播自动订阅

[1.0.6](releases/hot-auto-subscribe-v1.0.6.md) 优先复用宿主剧集详情，分段保留最近 500 条处理记录，支持每页 5 条的历史查询。宿主界面控件需另行适配。

每天北京时间 **08:30** 开始扫描。**08:45、09:30、09:45、10:30、10:45** 只续扫未完成的任务，正常完成后跳过其余补跑。使用自定义定时时，请把主扫描安排在这五个保留时间之外。手动同步不受时间限制。

查看[更新说明、升级验证和回退步骤](CHANGELOG.md)。后续每次功能或配置变更均在此文件登记。

## 四、MoviePilot 订阅同步

已有剧集优先核对总集数。待定剧集默认只参与已有订阅的上调，是否建单仍由 MP 状态选项决定。自动集数落后时可参考连续下载记录。仅更新可确认归属的同季订阅，续跑时重新核对两侧数据。默认每小时整点双向同步。齐集跳过的洗版剧集单独显示，可通过「查看上次结果」恢复。详见[更新与回退说明](releases/mp-subscribe-sync-v2.1.6.md)。

1. 在线安装 **「MoviePilot 订阅同步」** 后，在 **「权限审批」** 中：
   - 点击 **「一键全选非高危声明项」**；
   - 在 **「自建服务端点 → MoviePilot 服务」** 填入你自己的 MoviePilot 地址（例如同机内网 `http://127.0.0.1:3000` / 局域网 `http://192.168.x.x:3000` / 公网自定义端口 `https://mp.example.com:9999`），勾选 `GET`、`POST` 与对应风险确认；
   - 勾选托管凭据 **`mp_api_token`**，以及你自己的通知渠道、订阅目标与 Emby 服务器，点击 **「批准并保存」** 并开启扩展开关；
2. 进入面板填写 **MoviePilot API Token** 并保存，在治理面板点击 **「测试连接」** 确认连通；
3. 定时周期可在治理面板 **「定时调度」** 中自由修改 Cron（默认每小时整点同步）；建议先点 **「预览同步」** 核对清单后再正式同步。

---

## 五、维护与新增扩展（自动构建）

1. 更新 `extensions/<扩展ID>/` 内的源码，递增 `manifest.json` 的版本号。
2. 在 `releases/<插件短名>-v<版本号>.md` 写本次说明，短名去掉 `org.symedia.` 前缀。示例见 [MoviePilot 订阅同步 v2.1.4](releases/mp-subscribe-sync-v2.1.4.md)。同步记录到 [CHANGELOG.md](CHANGELOG.md)。
3. 推送到 `main` 后，GitHub Actions 运行测试、审计和打包，为新版本创建独立标签和发布页。确认安装包的 SHA-256 后更新订阅索引和首页。已发布的同版本安装包不会被覆盖。
