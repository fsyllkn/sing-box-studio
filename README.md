# Sing Box Studio（fsyllkn 公开仓库）

本仓库是 **SH Sing-box Studio 0.11.15（versionCode 1118，代号"流光"）** 的公开源码与构建输入仓库：模板 JSON、sing-box/yq 二进制、Zashboard 面板与 Geo 规则集全部随仓库分发，**clone 后即可独立构建发布包**。仓库不包含任何用户数据、节点、订阅或私人配置；快照源自原私有仓库 develop/0.8 分支提交 `7750976`。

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

- 输出：`SH-Singbox-Studio-0.11.15-arm64-KSU.zip` 与配套 `.sha256`（默认写到仓库上一级目录）。
- 可用 `STUDIO_OUT_DIR=/path/to/dir python3 -B build-studio.py` 指定输出目录（目录需已存在，构建拒绝覆盖已有发布文件）。
- 44 个二进制/面板/Geo 资产全部按 `studio-assets.json` 逐文件 SHA-256 校验，不匹配即中止。
- 也可在 GitHub 页面 **Actions → build → Run workflow** 手动触发构建（仅 `workflow_dispatch`，只读权限，无 secrets），产物以 artifact 形式上传（ZIP + sha256）。

## 在线更新与发布

- 模块 `module.prop` 的 `updateJson` 指向仓库根目录 `update.json`（raw 地址），其中 `zipUrl` 指向 GitHub Release 的发布 ZIP，KernelSU Manager 据此检测更新。
- 发布流程：bump `studio-version.json` 后推送 `v<版本>` tag，release workflow 构建、校验 ZIP 内 `module.prop`、发布 Release 并把 `update.json` 更新回 `main`。
- 首次发布前 `update.json` 的 `zipUrl` 尚不存在，须先打对应 tag 跑通发布后在线更新才生效。

## 目录结构

```
build-studio.py                # 构建脚本（读取 templates/ 与 assets/，输出发布 ZIP）
studio-version.json            # 版本号与 versionCode
studio-assets.json             # 44 个资产的路径与逐文件 SHA-256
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

- 上游版本：Studio 0.11.15 / versionCode 1118。
- 源自原仓库 develop/0.8 分支提交 `7750976`（"Release Studio 0.11.15 with native group selection, rule-set updates and revised navigation"）。
