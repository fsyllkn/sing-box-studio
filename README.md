# Sing Box Studio（fsyllkn 公开仓库）

本仓库是 **SH Sing-box Studio（当前版本 0.11.17，versionCode 1120，代号"流光"）** 的公开源码与构建输入仓库：模板 JSON、sing-box/yq 二进制、Zashboard 面板与 Geo 规则集全部随仓库分发，**clone 后即可独立构建发布包**。仓库不包含任何用户数据、节点、订阅或私人配置；源码快照源自原私有仓库 develop/0.8 分支提交 `7750976`（0.11.15 / versionCode 1118），0.11.16 是公开仓库的首发版本，见 [CHANGELOG.md](CHANGELOG.md)。

## 功能简介

Sing Box Studio 是面向 Android arm64 的 sing-box 代理模块，**仅限 KernelSU Manager 刷入使用**（安装器明确校验 KernelSU 环境并拒绝其他管理器），内置 WebUI，主要能力：

- **订阅与节点管理**：远程订阅与本地节点导入（Clash YAML、分享链接、sing-box JSON），独立订阅页模板，备用来源与缓存管理。
- **策略分组**：自定义 Selector 分组（关键词/正则匹配来源与节点名），运行时节点选择器与"刷新运行节点"。
- **分流规则**：按应用包名、域名、关键词、正则、IP 网段与规则集分流；应用白名单；规则集拉取加速镜像（仅改写 GitHub Release/Raw SRS 地址）。
- **回家路由 / Home LAN**：可停用的家庭局域网与远程家庭网络预置路由。
- **总览页**：核心启停、实时流量与面板直链、热点与 USB 共享代理开关、启动与规则修复耗时展示。
- **核心面板**：内置 Zashboard 面板。
- **安全默认**：默认模板不含节点；初始化模式下未配置兜底时代理分组阻断；核心日志轮转与脱敏错误输出。

> ⚠️ **Compatible 直连风险**：分组启动时优先沿用有效选择，否则选取首个匹配节点；**无匹配节点时核心按 Compatible 兼容直连，流量不经代理，可能直接访问当前网络中的同地址段设备**。上线前请检查来源与筛选条件，或在初始化模式确认兜底配置后再启用。

## 构建

真实构建依赖仅两项：**git 与 Python 3**（`build-studio.py` 使用 Python 标准库与 `git ls-files`；bun 仅用于可选的前端测试）。

```sh
git clone https://github.com/fsyllkn/sing-box-studio.git
cd sing-box-studio
python3 -B build-studio.py          # -B 避免生成 __pycache__
```

- 输出：`SH-Singbox-Studio-0.11.17-arm64-KSU.zip` 与配套 `.sha256`（默认写到仓库上一级目录）。
- 可用 `STUDIO_OUT_DIR=/path/to/dir python3 -B build-studio.py` 指定输出目录（目录需已存在，构建拒绝覆盖已有发布文件）。
- 44 个二进制/面板/Geo 资产全部按 `studio-assets.json` 逐文件 SHA-256 校验，不匹配即中止。
- 也可在 GitHub 页面 **Actions → build → Run workflow** 手动触发构建（仅 `workflow_dispatch`，只读权限，无 secrets），产物以 artifact 形式上传（ZIP + sha256）。

## 在线更新与发布

- 模块 `module.prop` 的 `updateJson` 指向仓库根目录 `update.json`（raw 地址），其中 `zipUrl` 指向 GitHub Release 的发布 ZIP，KernelSU Manager 据此检测更新；`update.json` 由发布 workflow 自动回写，手动发布前请勿修改。
- 发布前操作（先提交到 `main`）：在 [CHANGELOG.md](CHANGELOG.md) 写入本版本说明，bump `studio-version.json`（`version` 与 `versionCode` 相对已发布基线**只允许递增**，重跑相同版本无副作用）。
- 发布由 `.github/workflows/release.yml` 执行（`concurrency` 串行、`contents: write`，仅依赖 python3 标准库、gh 与 git），两种触发方式：
  1. **tag 触发（常规）**：推送精确的 `v<版本>` tag（如 `v0.11.17`）。workflow 校验 tag 必须等于 `v` + `studio-version.json` 的 `version`，且 tag 指向的提交已在 `main` 历史中，否则中止；
  2. **手动触发（仅补发/重跑）**：只能从 `main` 分支 `workflow_dispatch`，输入**已存在**且与当前版本一致、并指向当前 `main` HEAD 的 tag 作为明确确认；workflow 用 `git ls-remote` 校验 tag 存在且 SHA 一致，**不会创建 tag**。
- workflow 流程：版本/tag/递增校验（相同内容的重跑允许无操作，**永不覆盖任何正式附件**）→ 在独立输出目录（`STUDIO_OUT_DIR`）构建 ZIP → 校验 `.sha256`、ZIP 完整性与 `module.prop`（id / 版本 / 版本码 / 唯一真实 raw updateJson，禁止 example.com）→ `gh release create --verify-tag --notes-file CHANGELOG.md` 上传 ZIP 与 `.sha256`（不用 `--clobber`）→ 下载回读校验两个附件一致 → 基于最新 `main` fast-forward 回写 `update.json`（`version` / `versionCode` / `zipUrl` / `changelog` 指向该 tag 的 raw `CHANGELOG.md`，无强推）。
- 已存在的 Release 仅当两个附件（ZIP 与 `.sha256`）与本地构建完全一致时才允许重跑，否则中止；校验逻辑在 `tools/release.py`，离线单测见 `tests/test_release.py`。

## 目录结构

```
build-studio.py                # 构建脚本（读取 templates/ 与 assets/，输出发布 ZIP）
studio-version.json            # 版本号与 versionCode
studio-assets.json             # 44 个资产的路径与逐文件 SHA-256
CHANGELOG.md                   # 发布说明（release workflow 的 --notes-file）
update.json                    # 在线更新元数据（release workflow 自动回写）
studio-*.sh/.js/.html/.yq/.json  # 构建/运行时注入的 Studio 源文件
templates/
  builtin/       # 7 个：默认模板（含 FakeIP 与私网/CN DNS 例外）
  initial/       # 2 个：首启策略/回家草稿（home 预设的唯一来源）
  fallback/      # 7 个：独立兜底模板（不依赖远程规则集与回家分组）
assets/
  bin/           # sing-box、yq（Android arm64，仅此两个可执行）
  board/         # Zashboard 面板原始文件（未打补丁；补丁只写入发布 ZIP）
  geo/           # 11 个 Geo/SRS 规则集（.srs 二进制）
test-module-src/  full-module-src/   # 模块安装器与服务脚本源码
tests/                            # Python 与 bun 测试
tools/migrate-subscriptions.py   # 旧数据一次性迁移工具（维护用途）
tools/release.py                 # 发布 workflow 的版本/tag/附件校验 helper
```

## 模板说明

- 16 个模板 JSON 均可直接修改，构建只检查文件存在且 JSON 可解析，不锁定模板内容。
- `templates/initial/` 中的 `policy.json` 与 `home-network.json` 是「回家」预设的**唯一来源**：WebUI 的 `window.studioPresets` 常量与首启草稿均由构建时按文件顺序从这两个文件派生，二者不会漂移（字段顺序即文件内顺序，`group` 在前 `route` 在后）。
- 修改模板后重新运行 `python3 -B build-studio.py` 即生成含新模板的发布包。

## 测试

- Python 测试：`tests/test_*.py` 与 `tests/studio_archive.py`（构建与打包校验）。
- 前端测试（bun + happy-dom）：`bun test ./tests/test_home_ui.js ./tests/test_whitelist_ui.js ./tests/test_studio_traffic_ui.js ./tests/test_studio_proxies_ui.js`。

## 第三方组件与许可

本仓库包含的第三方二进制与素材的版本、上游链接（含 sing-box reF1nd 定制构建的精确提交、源码树、归档与构建说明链接）及面板内嵌素材声明，见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；各上游 LICENSE 原文附于 [licenses/](licenses/)；Zashboard 面板的原始第三方声明保留在 [assets/board/THIRD_PARTY_NOTICES.md](assets/board/THIRD_PARTY_NOTICES.md)。

## 来源

- 当前发布版本：Studio 0.11.17 / versionCode 1120（见 [CHANGELOG.md](CHANGELOG.md)）。
- 公开仓库首发版本：Studio 0.11.16 / versionCode 1119。
- 功能快照版本：Studio 0.11.15 / versionCode 1118。
- 源自原仓库 develop/0.8 分支提交 `7750976`（"Release Studio 0.11.15 with native group selection, rule-set updates and revised navigation"）。
