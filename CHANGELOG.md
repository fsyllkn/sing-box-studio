# 更新日志（Changelog）

本文件记录 Sing Box Studio 公开仓库的每次正式发布。Release 说明直接使用本文件全文（见 `.github/workflows/release.yml` 的 `--notes-file CHANGELOG.md`）。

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
