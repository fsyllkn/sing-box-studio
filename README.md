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

发布 ZIP 由 `build-studio.py` 生成，需要 **git、Python 3、bun**（bun 仅用于前端测试）。但请注意：

- `build-studio.py` 会从**仓库外部**读取未随源码发布的资源，并逐一做 **SHA-256 hash 校验**，任何不匹配即中止构建：
  - 内置模板：`../.sh-test-builtin-v1/`（frozen JSON 模板，**整体合并 hash 校验，校验值写在 `build-studio.py` 内**）；
  - 核心与面板：`../singbox-template-ksu-20261212/data/` 下的 `bin/`、`board/`（**逐文件期望 hash 见 `studio-assets.json`**）；
  - Geo 资产：`output/studio-geo/`（逐文件期望 hash 同样见 `studio-assets.json`）。
- 因此**模板 JSON、sing-box/yq 二进制、zashboard 面板与 GeoIP/Geosite 资产均不在本仓库内，仅 clone 本仓库无法直接构建发布包**。`studio-assets.json` 公开了外部核心/面板/Geo 资产的期望 hash，可用于自行获取并核对同版本资产；内置模板的版本校验则以 `build-studio.py` 内的整体 hash 为准。
- 构建命令（在仓库根目录执行）：`python3 -B build-studio.py`（`-B` 避免生成 `__pycache__`）。
- 输出物为 `SH-Singbox-Studio-<版本>-arm64-KSU.zip` 及配套 `.sha256`，构建拒绝覆盖已存在的发布文件。

## 测试

- Python 测试：`tests/test_*.py` 与 `tests/studio_archive.py`（构建与打包校验）。
- 前端测试（bun + happy-dom）：`bun test ./tests/test_home_ui.js ./tests/test_whitelist_ui.js ./tests/test_studio_traffic_ui.js ./tests/test_studio_proxies_ui.js`。

## 来源

- 上游版本：Studio 0.11.15 / versionCode 1118。
- 源自原仓库 develop/0.8 分支提交 `7750976`（"Release Studio 0.11.15 with native group selection, rule-set updates and revised navigation"）。
- `tools/migrate-subscriptions.py` 为旧数据一次性迁移工具（plan/apply/rollback），维护用途，非模块运行依赖。
