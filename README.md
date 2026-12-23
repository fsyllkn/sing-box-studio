# Sing Box Studio（fsyllkn 公开源码快照）

本仓库是 **SH Sing-box Studio 0.11.15（versionCode 1118，代号“流光”）** 的独立公开源码快照，仅含构建脚本、模块源码与测试，不携带任何私人配置、节点、订阅或历史数据。快照来源于原私有仓库 develop/0.8 分支的提交 `7750976`，并以单一全新初始提交发布（不含旧历史）。

## 功能简介

Sing Box Studio 是面向 Android arm64 的 sing-box 代理模块，**仅限 KernelSU Manager 刷入使用**（安装器明确校验 KernelSU 环境并拒绝其他管理器），内置 WebUI，主要能力：

- **订阅与节点管理**：远程订阅与本地节点导入（Clash YAML、分享链接、sing-box JSON），独立订阅页模板，备用来源与缓存管理。
- **策略分组**：自定义 Selector 分组（关键词/正则匹配来源与节点名），运行时节点选择器与“刷新运行节点”。
- **分流规则**：按应用包名、域名、关键词、正则、IP 网段与规则集分流；应用白名单；规则集拉取加速镜像（仅改写 GitHub Release/Raw SRS 地址）。
- **回家路由 / Home LAN**：可停用的家庭局域网与远程家庭网络预置路由。
- **总览页**：核心启停、实时流量与面板直链、热点与 USB 共享代理开关、启动与规则修复耗时展示。
- **核心面板**：内置 zashboard 面板（二进制资产不随源码发布，见下文）。
- **安全默认**：默认模板不含节点；初始化模式下未配置兜底时代理分组阻断；核心日志轮转与脱敏错误输出。

> ⚠️ **Compatible 直连风险**：分组启动时优先沿用有效选择，否则选取首个匹配节点；**无匹配节点时核心按 Compatible 兼容直连，流量不经代理，可能直接访问当前网络中的同地址段设备**。上线前请检查来源与筛选条件，或在初始化模式确认兜底配置后再启用。

## 构建说明（重要）

发布 ZIP 由 `build-studio.py` 生成，需要 **git、Python 3、bun**（bun 仅用于前端测试）。

- 构建资产放在仓库内 `assets/`（清单与目录结构见 `assets/README.md`），`build-studio.py` 逐一做 **SHA-256 hash 校验**，任何不匹配即中止构建：
  - 内置模板：`assets/builtin/*.json`（frozen JSON 模板，**整体合并 hash 校验，校验值写在 `build-studio.py` 内**）；
  - 核心与面板：`assets/data/` 下的 `bin/`、`board/`（**逐文件期望 hash 见 `studio-assets.json`**）；
  - Geo 资产：`assets/geo/`（逐文件期望 hash 同样见 `studio-assets.json`）。
- 本地旧布局可用环境变量覆盖：`STUDIO_BUILTIN_DIR`、`STUDIO_DATA_DIR`、`STUDIO_GEO_DIR`。
- **放入 `assets/` 资产后可构建**；资产未放入或 hash 不匹配时构建会失败，不会生成发布包。
- 构建命令（在仓库根目录执行）：`python3 -B build-studio.py`（`-B` 避免生成 `__pycache__`）。输出目录可用 `STUDIO_OUT_DIR` 指定。
- 输出物为 `SH-Singbox-Studio-<版本>-arm64-KSU.zip` 及配套 `.sha256`，构建拒绝覆盖已存在的发布文件。

## 在线更新与发布

- 模块 `module.prop` 的 `updateJson` 指向仓库根目录 `update.json`（raw 地址），其中 `zipUrl` 指向 GitHub Release 的发布 ZIP。
- 推送 `v<版本>` tag（须与 `studio-version.json` 一致）后，`.github/workflows/release.yml` 自动构建、校验 ZIP 内 `module.prop`、发布 Release 并把 `update.json` 更新回 `main`。
- 首次发布前 `update.json` 的 `zipUrl` 尚不存在，须先打对应 tag 跑通发布后在线更新才生效。

## 测试

- Python 测试：`tests/test_*.py` 与 `tests/studio_archive.py`（构建与打包校验）。
- 前端测试（bun + happy-dom）：`bun test ./tests/test_home_ui.js ./tests/test_whitelist_ui.js ./tests/test_studio_traffic_ui.js ./tests/test_studio_proxies_ui.js`。

## 来源

- 上游版本：Studio 0.11.15 / versionCode 1118。
- 源自原仓库 develop/0.8 分支提交 `7750976`（"Release Studio 0.11.15 with native group selection, rule-set updates and revised navigation"）。
- `tools/migrate-subscriptions.py` 为旧数据一次性迁移工具（plan/apply/rollback），维护用途，非模块运行依赖。
