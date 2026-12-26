# Sing Box Studio

面向 Android arm64 的 sing-box 代理模块，**仅支持 KernelSU Manager 刷入**（安装器校验 KernelSU 环境并拒绝其他管理器），内置 WebUI 与 Zashboard 面板。特点：订阅与本地节点导入、策略分组与原位测速、应用白名单分流、回家/内网路由、独立默认兜底、按需运行诊断。

- 当前版本：**0.11.17（versionCode 1120，代号「流光」）**，见 [CHANGELOG.md](CHANGELOG.md)。
- 下载：[GitHub Releases 最新版](https://github.com/fsyllkn/sing-box-studio/releases/latest)，直链 [SH-Singbox-Studio-0.11.17-arm64-KSU.zip](https://github.com/fsyllkn/sing-box-studio/releases/download/v0.11.17/SH-Singbox-Studio-0.11.17-arm64-KSU.zip)（Release 附带 `.sha256`）。
- 本仓库是公开源码与构建输入仓库：模板 JSON、sing-box/yq 二进制、Zashboard 面板与 Geo 规则集全部随仓库分发，clone 后即可独立构建。仓库**不含任何用户数据、节点、订阅或私人配置**。

## 快速上手

1. KernelSU Manager 刷入 ZIP，激活后到 WebUI → 总览。
2. **订阅页**「添加来源或导入配置」：添加远程订阅、本地节点文件或单个分享链接，点「保存来源」。
3. **应用页**搜索并勾选需要代理的应用，点「保存白名单」。
4. **总览**打开「核心服务」开关，在「运行状态」确认实际加载的模板与节点来源数量。
5. **分组页**展开主代理组选择节点，再展开「运行诊断」查看连接是否按预期命中规则与出口。

保存即写入配置，启动或重启核心后才生效（重启会短暂中断连接）；导航上的橙点表示存在**未保存的草稿**。设备重启后核心不会自动启动，需到总览手动开启。

## 页面导览

- **总览**：核心启停与重启、运行状态（实际模板、节点来源）、实时速率、热点与 USB 网络共享代理、AI 出口联动、右上角「核心面板」。
- **分组**：内置策略组（主代理 / AI 的来源与筛选在此设置）与自定义策略组、分组卡片、原位延迟测试、运行节点选择、按需运行诊断。
- **规则**：自定义分流（域名/关键词/正则/IP/规则集/指定应用）、规则集下载加速、内网路由（网段与 Wi-Fi 匹配，命中直连，否则走指定分组）。
- **应用**：应用白名单，搜索、全选/取消全选、保存白名单；只决定哪些应用交给核心，具体出口由规则决定。
- **订阅**：管理节点来源、完整配置与分文件配置导入、恢复内置模板。
- **日志**：服务日志（启动/回退/构建错误）与核心日志（脱敏摘要），排查问题先看这里。

### 编辑目标与运行配置

顶部下拉框选择**要编辑的模板**（用户配置 / 默认模板），不会切换正在运行的配置。保存后需在总览启动或重启核心才生效。

### 分组、测速与诊断

- 分组页可创建自定义策略组（关键词/正则筛选来源与节点名），也可编辑内置主代理 / AI 组的来源与筛选；分组以卡片展示。
- 卡片上可**原位测延迟**：结果以数值显示并按四档颜色区分——绿 ≤200、黄 201–399、橙 400–799、红 ≥800 ms（界限互不重叠），点延迟数字即可重测；测速不会切换节点，延迟只反映测试地址的响应时间，不代表带宽。
- 运行中的节点切换：只有 **Selector 策略组**可手动选择节点，URLTest 等其他类型只读；面板或分组页的实时切换**仅作用于当前运行的配置**，不改模板草稿。
- 「运行诊断」按需展开，一次性读取连接 / 规则 / 规则集 / 节点来源 / 核心快照，不后台轮询；支持搜索与按分组筛选，**单条连接需点击两次确认后断开**。
- 内置 **Zashboard** 核心面板（总览右上角），可在面板中切换节点；打不开时检查控制器地址、端口与密钥。

### AI 联动与网络共享

- 「同步至 AI 节点」（总览）把主代理一次性切换到 AI 当前节点；AI 换节点后需再次同步。
- 「热点与 USB 网络共享代理」默认关闭，按模板保存；先开系统共享再启动/重启核心，关闭后也需重启生效。

## 配置优先级与兜底

模板与节点分开读取，用户目录为 `config/`，默认目录为 `defaults/config/`：

1. **模板**：分文件 JSON 优先，其次订阅模板，都没有时用内置基础模板；`config/config.json`（完整配置）校验通过时优先于以上模板，且**不叠加**用户模板的白名单、规则、分组、内网、下载加速及订阅设置。
2. **节点**：非空 `providers.json` 优先；主清单缺失或为空才读订阅清单，两者不合并，**损坏清单不当作空清单**处理。
3. **兜底**：用户配置出错时可依次尝试默认节点、默认模板配用户节点、完整默认配置；默认模板有独立的白名单、规则和内网设置。启动成功不代表用户配置已生效，请在总览确认并在日志查原因。

> ⚠️ **Compatible 直连风险**：分组无匹配节点时，核心按 Compatible 兼容直连，流量不经代理，可能直接访问当前网络中的同地址段设备。请检查来源与筛选条件。
>
> **初始化阻断**：两边节点均为空时进入初始化模式，代理分组阻断、面板提示先配置兜底；安全检查失败或无可用兜底时可能拒绝启动。这是安全阻断，与 Compatible 直连是两回事。

## 升级

- **升级会停止正在运行的核心**：建议先停核心，安装后再启动。
- 覆盖安装前会自动备份旧模块与原数据（安装输出列出备份目录）；不承诺无损升级，重要数据请自行留底。
- 升级或开机后核心均需在 **WebUI → 总览手动启动**，模块不会自动开启核心。

## 常见问题

- **启动后连不上？** 总览「运行状态」确认实际模板与来源数量（已加载不代表节点可用），再到日志页看首次失败的文件与行列。
- **改了设置没生效？** 保存已写入配置，但需在总览启动或重启核心才生效；导航上的橙点说明还有未保存的草稿。
- **勾选一个应用带动了别的应用？** 部分应用共享同一 Android UID，eBPF 无法单独区分，核心日志会按组号提示。
- **分组流量没走代理？** 该组可能无匹配节点而落入了 Compatible 直连，检查来源与筛选条件。
- **策略备份在哪？** `/data/adb/sh_singbox_studio/policy-backups/`，包含私人信息，请勿分享。

## 维护者指南

### 构建

真实构建依赖仅 **git 与 Python 3**（bun 仅用于可选的前端测试）：

```sh
git clone https://github.com/fsyllkn/sing-box-studio.git
cd sing-box-studio
python3 -B build-studio.py          # -B 避免生成 __pycache__
```

- 输出 `SH-Singbox-Studio-0.11.17-arm64-KSU.zip` 与 `.sha256`（默认写到仓库上一级；`STUDIO_OUT_DIR` 可指定输出目录，构建拒绝覆盖已有发布文件）。
- 44 个二进制/面板/Geo 资产按 `studio-assets.json` 逐文件 SHA-256 校验，不匹配即中止。
- 也可在 GitHub **Actions → build → Run workflow** 手动触发（只读权限，无 secrets，产物为 artifact）。

### 测试

- Python：`tests/test_*.py` 与 `tests/studio_archive.py`。
- 前端（bun + happy-dom）：`bun test ./tests/test_home_ui.js ./tests/test_whitelist_ui.js ./tests/test_studio_traffic_ui.js ./tests/test_studio_proxies_ui.js`。

### 发布约束

- 发布前（先提交到 `main`）：在 [CHANGELOG.md](CHANGELOG.md) 写入版本说明，bump `studio-version.json`（`version`/`versionCode` 相对已发布基线**只允许递增**，重跑相同版本无副作用）。
- 发布由 `.github/workflows/release.yml` 执行（串行、`contents: write`）：
  1. **tag 触发（常规）**：推送精确的 `v<版本>` tag；workflow 校验 tag 等于 `v` + 版本、指向的提交已在 `main` 历史中。
  2. **手动触发（仅补发/重跑）**：从 `main` 分支 dispatch，输入已存在、版本一致且指向当前 HEAD 的 tag 作为确认；不会创建 tag。
- 流程：版本/tag/递增校验（永不覆盖任何正式附件）→ 独立目录构建 ZIP → 校验 `.sha256`、ZIP 完整性与 `module.prop` → `gh release create --verify-tag --notes-file CHANGELOG.md` 上传 ZIP 与 `.sha256` → 下载回读校验 → 基于最新 `main` fast-forward 回写 `update.json`（`zipUrl` 指向该 Release ZIP，KernelSU Manager 据此检测更新，手动发布前勿改 `update.json`）。校验逻辑在 `tools/release.py`，离线单测见 `tests/test_release.py`。

### 模板维护

- 16 个模板 JSON 均可直接修改；构建只检查文件存在且 JSON 可解析，不锁定内容。
- `templates/initial/` 的 `policy.json` 与 `home-network.json` 是「回家」预置的**唯一来源**：WebUI 的 `window.studioPresets` 与首启草稿由构建时按文件顺序从这两个文件派生，不会漂移。
- 修改模板后重新运行 `python3 -B build-studio.py` 即生成含新模板的发布包。

### 目录结构

```
build-studio.py                # 构建脚本（读取 templates/ 与 assets/，输出发布 ZIP）
studio-version.json            # 版本号与 versionCode
studio-assets.json             # 44 个资产的路径与逐文件 SHA-256
CHANGELOG.md / update.json     # 发布说明 / 在线更新元数据（release workflow 回写）
studio-*.sh/.js/.html/.yq/.json  # 构建/运行时注入的 Studio 源文件
templates/
  builtin/       # 7 个：内置基础模板
  initial/       # 2 个：首启草稿（回家预置的唯一来源）
  fallback/      # 7 个：独立兜底模板（不依赖远程规则集与回家分组）
assets/
  bin/  board/  geo/           # sing-box、yq、Zashboard、Geo 规则集
test-module-src/  full-module-src/   # WebUI 与模块安装器/服务脚本源码
tests/  tools/                 # Python 与 bun 测试；发布校验 helper 与迁移工具
```

源码与运行目录是两回事：仓库是**源码与构建输入**，设备上的 `/data/adb/sh_singbox_studio/` 是**运行目录**（配置、订阅、备份等用户数据），两者互不混杂，仓库不公开任何隐私数据。

### 守护进程边界

watcher 与日志读取器运行在独立的 cgroup v2 分组（supervisor），核心的分流路径保持原状；进入隔离分组失败时输出提示，不再静默。

### 许可与来源

- 第三方二进制与素材的版本、上游链接（含 sing-box reF1nd 定制构建的精确提交）见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 各上游 LICENSE 原文附于 [licenses/](licenses/)；Zashboard 原始声明在 [assets/board/THIRD_PARTY_NOTICES.md](assets/board/THIRD_PARTY_NOTICES.md)。
- 源码快照源自原私有仓库 develop/0.8 分支提交 `7750976`（0.11.15 / 1118）；0.11.16 为公开仓库首发版本。

## 下一步计划（待评估）

以下为设想，尚未实现，也不承诺排期：

- WebUI 界面排版优化（如移动端信息密度与可读性）。
- 页面内说明文案精简（如帮助折叠的分层展示）。
