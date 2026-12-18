# Symedia Extensions 第三方扩展源

本仓库托管适用于 **Symedia Go（SDK v2 / `v1.0.60.15-go` 及以上）** 的自定义扩展，并配置了 GitHub Actions 自动审计、打包 `.smpkg` 与生成 `index.json` 索引。

---

## 一、如何订阅本扩展源（给朋友用）

1. 打开 Symedia 控制台 → 左侧 **「扩展」** → 切换到 **「扩展市场」**；
2. 点击 **「管理订阅源」** → **「新增订阅源」**，按下方填写：
   - **来源 ID**：`noway2004-extensions`
   - **来源名称**：`Noway2004 扩展源`
   - **索引地址**：
     ```text
     https://raw.githubusercontent.com/noway2004/Symedia-Extensions/main/index.json
     ```
   - **签名地址 / 公钥**：留空即可
3. 保存后点击该订阅源右侧 **「同步」**（如服务器访问 GitHub 需要代理，勾选 **「使用宿主代理」**）；
4. 同步完成后即可在扩展市场中一键在线安装与升级。

---

## 二、已收录扩展

| 扩展名 | ID | 说明 |
| :--- | :--- | :--- |
| **订阅进度日报** | `cn.noway2004.subscribe-digest` | 汇总 Symedia 当前活跃、暂停与缺集订阅进度，支持面板明细查看与每日定时推送通知（纯本地运行，无需外网域名） |

---

## 三、维护与新增扩展（自动构建）

1. 在 `extensions/<扩展ID>/` 下放入扩展源文件（仅允许 `manifest.json`、`main.js` 及可选 `icon.png`）；
2. 本地可选预览构建：
   ```bash
   python scripts/build_index.py
   ```
3. 提交并 `git push` 到 `main` 分支后，GitHub Actions（`.github/workflows/build-index.yml`）会自动：
   - 执行 Symedia SDK v2 静态安全审计与 JS 语法检查；
   - 打包平铺 `.smpkg` 至 `dist/<id>-<version>.smpkg`；
   - 重新计算 `size` 和 `sha256` 并更新根目录 `index.json`。
