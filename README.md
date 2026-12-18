# Symedia Extensions 第三方扩展源

本仓库托管适用于 **Symedia Go（SDK v2 / `v1.0.60.15-go` 及以上）** 的实用扩展，已配置 GitHub Actions 自动审计、打包 `.smpkg` 与生成 `index.json` 索引。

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

## 二、已收录扩展

| 扩展名 | ID | 版本 | 说明 |
| :--- | :--- | :---: | :--- |
| **热播自动订阅** | `org.symedia.hot-auto-subscribe` | `1.0.1` | 每天从豆瓣、腾讯、优酷、爱奇艺、芒果、日番与 BangumiTV 六大平台筛选热播电影与剧集，按季检查 Emby 库存并自动订阅缺集 |
| **MoviePilot 订阅同步** | `org.symedia.mp-subscribe-sync` | `2.0.1` | MoviePilot 与 Symedia 双向订阅互通（电影 + 剧集，只增不删），支持通过「自建服务端点」适配任意公网自定义端口或内网直连 MoviePilot，支持 Emby 查重、缺集续订与总集数纠偏 |

---

## 三、MoviePilot 订阅同步配置要点

1. 在线安装 **「MoviePilot 订阅同步」** 后，在 **「权限审批」** 中：
   - 点击 **「一键全选非高危声明项」**；
   - 在 **「自建服务端点 → MoviePilot 服务」** 填入你自己的 MoviePilot 地址（例如同机内网 `http://127.0.0.1:3000` / 局域网 `http://192.168.x.x:3000` / 公网自定义端口 `https://mp.example.com:9999`），勾选 `GET`、`POST` 与对应风险确认；
   - 勾选托管凭据 **`mp_api_token`**，以及你自己的通知渠道、订阅目标与 Emby 服务器，点击 **「批准并保存」** 并开启扩展开关；
2. 进入面板填写 **MoviePilot API Token** 并保存，在治理面板点击 **「测试连接」** 确认连通；
3. 定时周期可在治理面板 **「定时调度」** 中自由修改 Cron（默认每小时整点同步）；建议先点 **「预览同步」** 核对清单后再正式同步。

---

## 四、维护与新增扩展（自动构建）

1. 在 `extensions/<扩展ID>/` 下放入扩展源文件（仅允许 `manifest.json`、`main.js` 及可选 `icon.png`）；
2. 推送到 `main` 分支后，GitHub Actions（`.github/workflows/build-index.yml`）会自动执行静态审计、打包 `dist/<id>-<version>.smpkg` 并更新根目录 `index.json`。
