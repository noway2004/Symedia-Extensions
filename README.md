# Symedia Extensions 第三方扩展源

![累计安装下载](https://img.shields.io/github/downloads/noway2004/Symedia-Extensions/total?label=%E7%B4%AF%E8%AE%A1%E5%AE%89%E8%A3%85%E4%B8%8B%E8%BD%BD&color=007AFF)
![最新发布](https://img.shields.io/github/downloads/noway2004/Symedia-Extensions/packages/total?label=Releases%20%E4%B8%8B%E8%BD%BD&color=2EA043)

本仓库托管适用于 **Symedia Go（SDK v2 / `v1.0.60.15-go` 及以上）** 的实用扩展，通过 GitHub Actions 自动执行静态安全审计、打包 `.smpkg` 并发布到 **GitHub Releases**（自带精准下载/安装统计）与 `index.json` 订阅源。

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

## 二、已收录扩展与安装统计

<!-- STATS_START -->
| 扩展名 | ID | 最新版本 | 累计安装/下载 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| **热播自动订阅** | `org.symedia.hot-auto-subscribe` | `1.0.5` | **5** 次 | 每天 08:30 扫描六个平台的热播榜，按季检查 Emby 库存。分段保存进度，最晚 10:45 再次检查断点，最多自动补跑五次。 |
| **MoviePilot 订阅同步** | `org.symedia.mp-subscribe-sync` | `2.1.3` | **6** 次 | MoviePilot 与 Symedia 双向订阅互通（电影+剧集，只增不删），通过自建服务端点通用适配任意公网/内网 MoviePilot 实例，支持 Emby 查重、缺集续订、新建同步已入库集数与总集数自动纠偏。 |
<!-- STATS_END -->

> 统计数据来自 GitHub Releases 原生资产下载计数（顶部徽标实时更新，表格每天自动刷新，也可在 [Releases 页面](https://github.com/noway2004/Symedia-Extensions/releases/tag/packages) 查看每个版本的实时安装次数）。

---

## 三、热播自动订阅 1.0.5

每天北京时间 **08:30** 开始扫描。**08:45、09:30、09:45、10:30、10:45** 只续扫未完成的任务，正常完成后跳过其余补跑。使用自定义定时时，请把主扫描安排在这五个保留时间之外。手动同步不受时间限制。

查看[更新说明、升级验证和回退步骤](CHANGELOG.md)。后续每次功能或配置变更均在此文件登记。

## 四、MoviePilot 订阅同步 2.1.4

本版在总集数纠偏前检查订阅归属。手工创建、由其他扩展管理或归属不明的订阅会在出现集数差异时列为「待核对」。慢任务分段执行，预览与正式同步使用独立断点。默认仍为每小时整点双向同步。详见[更新与回退说明](CHANGELOG.md)。

1. 在线安装 **「MoviePilot 订阅同步」** 后，在 **「权限审批」** 中：
   - 点击 **「一键全选非高危声明项」**；
   - 在 **「自建服务端点 → MoviePilot 服务」** 填入你自己的 MoviePilot 地址（例如同机内网 `http://127.0.0.1:3000` / 局域网 `http://192.168.x.x:3000` / 公网自定义端口 `https://mp.example.com:9999`），勾选 `GET`、`POST` 与对应风险确认；
   - 勾选托管凭据 **`mp_api_token`**，以及你自己的通知渠道、订阅目标与 Emby 服务器，点击 **「批准并保存」** 并开启扩展开关；
2. 进入面板填写 **MoviePilot API Token** 并保存，在治理面板点击 **「测试连接」** 确认连通；
3. 定时周期可在治理面板 **「定时调度」** 中自由修改 Cron（默认每小时整点同步）；建议先点 **「预览同步」** 核对清单后再正式同步。

---

## 五、维护与新增扩展（自动构建）

1. 在 `extensions/<扩展ID>/` 下放入或更新扩展源文件（发新版本请递增 `manifest.json` 的 `version`，历史版本资产下载计数会自动保留累计）；
2. 推送到 `main` 分支后，GitHub Actions 会自动审计打包、上传新 `.smpkg` 至 GitHub Release `packages`、更新 `index.json` 并刷新安装统计。
