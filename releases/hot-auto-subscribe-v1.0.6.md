**减少详情请求并保留最近 500 条处理记录**

- 优先使用宿主 TMDB 详情和分季接口，在同一执行段复用详情。季号证据不足时仍查原详情，避免把多季剧误认作第一季。已明确季号的重复条目提前去重。
- 正式进度每 4 条保存，新增成功立即保存，收尾预留从 6 秒调到 10 秒。保留 08:30 主扫描与原五次断点补跑。宿主写入审计时仍可能超时，检查补跑的最终结果。
- 历史改为分段写入，保留最近 500 条处理记录。兼容旧数组，独立统计最近一次完成的扫描。新历史提交后再替换索引，避免单值大小限制挤掉扫描前段的新增记录。旧版已经丢弃的明细无法还原。
- \`view_history\` 可传 \`page_size: 5\`、\`history_page\` 和 \`highlight_page\`，页码从 1 开始。插件包不包含宿主前端。面板自动加载和宿主表格翻页需界面支持，默认界面仍可手动刷新历史。
- 没有新增权限、改变建单规则或清空审计。回退至 [1.0.5](https://github.com/noway2004/Symedia-Extensions/releases/tag/hot-auto-subscribe-v1.0.5) 时旧版只识别原历史数组，回退前应保存新版历史。

原发布日 2026-12-31 · Symedia SDK v2 · [下载安装包](https://github.com/noway2004/Symedia-Extensions/releases/download/hot-auto-subscribe-v1.0.6/org.symedia.hot-auto-subscribe-1.0.6.smpkg)
