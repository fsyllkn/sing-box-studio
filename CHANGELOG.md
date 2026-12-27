# 更新日志（Changelog）

本文件记录 Sing Box Studio 公开仓库的每次正式发布。Release 说明直接使用本文件全文（见 `.github/workflows/release.yml` 的 `--notes-file CHANGELOG.md`）。

## 0.11.18（流光 · versionCode 1121）

### 功能

- **订阅导入放宽文件类型**：订阅页移除 MIME 过滤，本地文件选择可直接导入 Clash 的 `.yaml` / `.yml` 节点文件。
- **指定分组自动 FakeIP 与分组 DoH**：应用出站被指定到活跃分组后，其 A/AAAA 查询自动经 FakeIP 解析（ipv4_only 下仅 A），其余查询类型经由同一分组出站的 DoH 服务器解析；应用页按分流组装序以首条纯包规则的出站为活跃分组标记「自动 FakeIP」，仅陈述配置预期、非运行时证明，直连/拒绝先命中或未接管的包不误标。
- **独立内网限制开关**：应用页每行新增「限制内网」开关，独立读写 `policy.network.lan_packages`，不创建跟随记录、不改任何出站；旧版 `apps[].lan` 完全兼容，可随时关闭。开关只出现在已接管且首条命中非直连/拒绝的包上。
- **全局 IP 策略与本地边界**：总览提供四个 IP 策略选项——继承模板（默认）、仅 IPv4（ipv4_only）、偏好 IPv4（prefer_ipv4）、偏好 IPv6（prefer_ipv6）。自定义网络策略只治理本机核心已接管的流量，不对其他应用、远端出口或系统层作承诺；分组无匹配节点时保留核心 Compatible 兼容直连行为不变。
- **跨页草稿隔离**：规则、内网限制与全局 IP 策略三页各自只提交本页草稿——总览仅存 IP 策略、恢复继承仅删除该字段；应用保存只带接管名单与内网限制；规则保存不夹带内网草稿，各页草稿互不覆盖。

### 升级建议

- 本版涉及策略存储结构，升级后建议重新读取各页配置确认状态；完整配置与自定义兜底模板下，全局 IP 策略等字段不叠加或受限，以页面提示为准。

## 0.11.17（流光 · versionCode 1120）

### 稳定性

- **Supervisor cgroup 隔离**：watcher 与日志读取器移入独立的 cgroup v2 分组，核心分流路径保持原状不受影响；进入隔离分组失败时输出提示，不再静默。

### 升级建议

- 建议先停止核心，安装本更新后再启动核心，避免运行中升级带来的不确定性。

### 功能

- **分组卡片与原位测速**：分组页改为卡片展示，支持在原位对节点做延迟重测，结果按四档颜色区分。
- **按需连接快照**：连接信息按需获取，支持单条连接经确认后断开，并展示其命中的规则、来源与所属核心。
- Zashboard 核心面板保持不变。

## 0.11.16（流光 · versionCode 1119）

公开仓库 `fsyllkn/sing-box-studio` **首个正式发布**。功能基线为 0.11.15 / versionCode 1118（源自原私有仓库 develop/0.8 分支提交 `7750976` 的公开快照），本版本在其上发布公开仓库首发版本并上线自动发布与在线更新链路。

### 首发

- **公开源码与独立构建**：模板 JSON、sing-box/yq 二进制、Zashboard 面板与 Geo 规则集全部随仓库分发（44 个资产逐文件 SHA-256 固定），`git clone` 后仅用 git + Python 3 即可构建发布 ZIP；另有只读的 `build` workflow 供 CI 构建。仓库不含任何用户数据、节点、订阅或私人配置。
- **自动发布与在线更新链路（本版本新增）**：
  - `release` workflow 由精确的 `v<版本>` tag 触发（或经确认的手动补发），串行执行，`contents: write`，仅依赖 python3 标准库、gh 与 git；
  - 发布前校验：tag 必须等于 `v` + `studio-version.json` 版本、提交必须在 `main` 历史中、版本与 versionCode 相对已发布基线只允许递增（相同内容的重跑允许无操作，永不覆盖任何正式附件）；
  - 构建产物在独立输出目录生成，逐项校验 `.sha256`、ZIP 完整性与 `module.prop`（id / 版本 / 版本码 / 唯一且真实的 raw `update.json` updateJson 地址，不再含 example.com 占位）；
  - 使用 `CHANGELOG.md` 作为 Release 说明发布 ZIP 与 `.sha256`（`gh release create --verify-tag`，不用 `--clobber`），已存在的 Release 仅当附件与本地构建完全一致时才允许重跑；
  - 校验下载附件一致后，基于最新 `main` fast-forward 回写根目录 `update.json`（`version` / `versionCode` / `zipUrl` / `changelog` 指向该 tag 的 raw `CHANGELOG.md`），KernelSU Manager 据此提示在线更新。

### 功能（与 0.11.15 / 1118 一致）

订阅与节点管理、策略分组、分流规则（应用/域名/关键词/正则/IP/规则集）、回家路由、总览页（核心启停、实时流量、面板直链）、Zashboard 核心面板与安全默认，详见 [README.md](README.md)。
