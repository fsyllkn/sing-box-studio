# Sing Box Studio

面向 Android arm64 的 sing-box 代理模块，**仅支持 KernelSU Manager 刷入**（安装器校验 KernelSU 环境并拒绝其他管理器），内置 WebUI 与 Zashboard 面板。支持订阅与本地节点导入、策略分组与原位测速、应用白名单分流、内网路由、独立默认兜底与按需运行诊断。

- 当前分支版本：**0.12.0（versionCode 1125，代号「流光」，预发布）**，见 [CHANGELOG.md](CHANGELOG.md) 与 [studio-version.json](studio-version.json)。
- 当前文档面向 `refactor/modular-architecture` 重构开发分支：**该分支构建的安装包不等于 [GitHub Releases](https://github.com/fsyllkn/sing-box-studio/releases) 上的稳定版，也不进入稳定更新通道**；用户已授权将本分支 0.12.0 构建产物以 **Pre-release（非正式版）** 形式发布供尝鲜（见[发布](#发布)），正式稳定版不承诺发布时间，也不提供任何旧版本直链。
- 本仓库是公开源码与构建输入仓库：模板 JSON、sing-box/yq 二进制、Zashboard 面板与 Geo 规则集全部随仓库分发，**事先具备本地 Go 工具链**时 clone 后即可离线独立构建（无 Go 时需先联网安装工具链，见[从源码构建](#从源码构建)）。仓库**不含任何用户数据、节点、订阅或私人配置**。

> **验收边界**：本分支改动已在 Android Termux 隔离环境通过全量前端测试、Go 测试与成包定点核验，并有一轮远端 CI 构建与负责人下载复测（证据见 [docs/r19-acceptance.md](docs/r19-acceptance.md)）；用户已自行刷入初测并反馈与原版基本一致，但该初测不覆盖全部改动——本记录提交前，总览页更新、UI1 样式与 0.12.0 升版等后续改动仅在本地隔离环境验证，对应版本远端构建结果见[发布](#发布)预发布页，真机按压/视觉表现仍待目测。以上均**不构成全面真机验收或生产保证**；按当前验收记录，整体验收未通过。**用户已授权仅本次 0.12.0 预发布（Pre-release、非 Latest，见[发布](#发布)）供尝鲜**，该授权不等于全面真机验收，**禁止将预发布包当稳定版推广或经稳定更新通道分发**；正式稳定版发布需另行授权并通过整体验收，不影响已授权的源码分支同步。

## 目录

- [快速上手](#快速上手)
- [页面导览](#页面导览)
- [配置优先级与节点来源](#配置优先级与节点来源)
- [分组筛选与测速](#分组筛选与测速)
- [应用与网络策略](#应用与网络策略)
- [核心管理](#核心管理)
- [日志与备份](#日志与备份)
- [自启动与升级](#自启动与升级)
- [常见问题与已知限制](#常见问题与已知限制)
- [架构与数据流](#架构与数据流)
- [源码职责与成包路径](#源码职责与成包路径)
- [从源码构建](#从源码构建)
- [测试与验证边界](#测试与验证边界)
- [开发与扩展](#开发与扩展)
- [守护进程边界](#守护进程边界)
- [许可与来源](#许可与来源)
- [发布](#发布)
- [仓库目录](#仓库目录)

## 快速上手

按「全新安装 → 来源 → 分组 → 设置/应用白名单 → 指定应用 → 内网路由 → 校验 → 手动启动」的顺序完成主线：

1. **全新安装**：KernelSU Manager 刷入 ZIP（仅 android/arm64；安装器逐文件校验包内 `FILES.sha256`），激活后打开 WebUI，在**总览**核对模块版本。
2. **来源**：**订阅页**「添加来源或导入配置」——远程订阅、本地节点文件（JSON / YAML / YML / TXT，单个 ≤4 MiB）或单个分享链接，点「保存来源」。主代理与 AI 组的来源在**分组页**设置。
3. **分组**：**分组页**编辑内置策略组（🚀 主代理 / 🤖 AI）的来源与筛选（关键词、正则），或创建自定义策略组；分组卡片上可直接「组测速」。
4. **设置 → 应用白名单**：搜索并勾选需要代理的应用，点「保存白名单」。空名单等于关闭本机应用接管。
5. **指定应用**（可选）：**设置 → 分流规则**，为白名单应用指定单独出站分组（三模式下优先，见[应用与网络策略](#应用与网络策略)）。
6. **内网路由**（可选）：**设置 → 回家与内网**，填写网段（如 `10.0.0.0/24`）并选择出站分组；连接匹配的 Wi-Fi 时直连目标网段，未命中走指定分组。
7. **校验**：各页保存后再检查；规则页有「检查规则」按钮；总览「运行状态」会显示实际加载的模板与节点来源数量。
8. **手动启动**：**总览**打开「核心服务」开关。默认未开启自启动时，设备重启后核心不会自动启动，需再次手动开启（自启动默认关闭，见[自启动与升级](#自启动与升级)）。

> **兜底建议**：顶部下拉框切到「默认模板」，为其配置一套独立可用的**兜底来源（可含多个节点）**、白名单和必要路由——「默认模板」是模板不是单个节点。回退链也支持**用户模板借用兜底节点**：用户节点异常时改用默认来源，总览显示如「运行中 · 内置策略规则 · 兜底节点」。用户配置出错时按[回退链](#配置优先级与节点来源)依次尝试默认节点、默认模板配用户节点或完整默认配置。

**编辑模板 ≠ 切换运行配置；草稿 ≠ 保存 ≠ 应用**：顶部下拉框只选择**要编辑的模板**（用户配置 / 默认模板），不切换正在运行的配置；导航上的橙点表示存在**未保存的草稿**；保存只写入配置，需在总览启动或重启核心后才生效（重启会短暂中断连接）。

## 页面导览

四个一级导航：**总览 / 分组 / 订阅 / 设置**；「设置」内含 8 个子页入口：

| 设置入口 | 内容 |
| --- | --- |
| 应用白名单 | 应用接管清单：搜索、全选/取消全选、禁内网列、保存白名单 |
| 分流规则 | 自定义分流（域名/后缀/关键词/正则/IP 网段/规则集/指定应用） |
| 回家与内网 | 内网路由（网段与 Wi-Fi 匹配；内部页面标识为 home，历史版本叫「回家」） |
| 网络设置 | 全局 IP 策略（仅 IPv4 / IPv4-IPv6 优先）、规则集下载加速 |
| 核心管理 | 核心身份、开机自启开关、核心切换（见[核心管理](#核心管理)） |
| 日志 | 服务日志 / 核心日志（脱敏摘要与原文查看） |
| 历史恢复 | 策略备份的查看与恢复 |
| 关于 | 版本与构建身份信息 |

- **总览**：核心启停与重启、运行状态（实际模板、节点来源及数量）、实时速率、AI 出口联动、热点与 USB 网络共享代理、右上角「核心面板」（Zashboard）。运行状态标题描述**实际运行配置**，不是顶部下拉框选择的编辑草稿；仅运行中、非完整配置且构建记录的策略标记可核实（恰一个 `policy=` 字段）时使用下表四种标题，策略标记缺失时保持原有状态说明：

  | | 用户节点 | 兜底节点 |
  | --- | --- | --- |
  | 内置策略规则 | 运行中 · 内置策略规则 · 用户节点 | 运行中 · 内置策略规则 · 兜底节点 |
  | 用户策略规则 | 运行中 · 用户策略规则 · 用户节点 | 运行中 · 用户策略规则 · 兜底节点 |

  完整 JSON 运行时显示「运行中 · 完整配置」。
- **分组**：内置策略组与自定义策略组的来源筛选、分组卡片、原位延迟测试、运行节点选择、按需运行诊断。
- **订阅**：节点来源管理、完整配置与分文件配置导入、恢复内置模板。

## 配置优先级与节点来源

模板与节点分开读取，用户目录为 `config/`，默认目录为 `defaults/config/`：

1. **模板**：分文件 JSON 优先，其次订阅模板，都没有时用内置基础模板；`config/config.json`（完整配置）校验通过时**优先于以上所有模板**，且**不叠加**用户模板的白名单、规则、分组、内网、规则集下载加速及订阅设置。
2. **节点**：非空 `providers.json` 优先；主清单缺失或为空才读订阅清单，两者不合并，**损坏清单不当作空清单**处理。节点来源与模板选择相互独立。
3. **兜底**：用户配置出错时可依次尝试默认节点、默认模板配用户节点、完整默认配置；默认模板有独立的白名单、规则和内网设置。启动成功不代表用户配置已生效，请在总览确认实际运行配置，到日志查回退原因。

**完整配置导入格式严格按实际支持**：仅接受**单个独立 JSON 文件**（≤4 MiB，经核心校验 JSON、入站、出站及核心兼容性后写入 `config/config.json`）；它不是「任意 JSON 万能导入」，也不提供把模块配置导出为完整 JSON 的能力。**从旧版本迁移个性化设置时，推荐使用分文件配置逐项导入**（`base.json`、`dns.json`、`route.json`、`groups.json`、`include-packages.json`、`home-network.json`、`policy.json`，以及单独写入 `config/` 的 `providers.json`），而不是完整 JSON。

**总览标题的「内置/用户策略规则」**：只有**用户模板**构建且启用了自定义策略——`policy.json` 总开关开启且至少存在一个启用的自定义分组或规则——运行模板才标注「用户策略规则」；订阅来源、内置组筛选调整、应用白名单等改动不改变该标注。「用户节点/兜底节点」区分实际加载的是用户自己的清单/订阅还是默认来源（见上文兜底借用）。

> ⚠️ **Compatible 直连风险**：分组零匹配节点时，核心按原生 Compatible 兼容直连，流量不经代理，可能出现本地解析、直接访问当前网络同地址段设备等风险；Studio **不额外加入 block 节点**，请检查来源与筛选条件。
>
> **初始化阻断**：两边节点均为空时进入初始化模式，代理分组阻断、面板提示先配置兜底；安全检查失败或无可用兜底时可能拒绝启动。这是安全阻断，与 Compatible 直连是两回事。

## 分组筛选与测速

- **筛选与搜索支持正则、`|` 多关键词与 emoji**：分组筛选的包含条件每行一个（任一命中入选），关键词按节点名字面匹配，正则使用 Go 正则；分组页搜索框支持 `|` 分隔多关键词（大小写不敏感子串）、emoji 与完整正则（含锚定；非法正则按候选降级为字面量，超长表达式只按字面量匹配）。
- 卡片上可**原位测延迟**：绿 ≤200、黄 201–399、橙 400–799、红 ≥800 ms；测速不切换节点，延迟只反映测试地址的响应时间，不代表带宽。
- 运行中的节点切换：只有 **Selector 策略组**可手动选择节点，URLTest 等其他类型只读；面板或分组页的实时切换**仅作用于当前运行的配置**，不改模板草稿。
- 「运行诊断」按需展开，一次性读取连接 / 规则 / 规则集 / 节点来源 / 核心五类快照，不后台轮询；**单条连接需点击两次确认后断开**。
- 内置 **Zashboard** 核心面板（总览右上角）；打不开时检查控制器地址、端口与密钥。

## 应用与网络策略

- **指定应用优先**：**用户分文件配置并启用自定义策略时**，在规则/全局/直连三模式下，已接管且**有效指定代理组**的应用，其专属 DNS 与路由优先于普通模式和国内分流——强制 FakeIP（含国内域名走指定组）、仅 IPv4 时 AAAA 空答，广告拒绝优先（完整配置与兜底构建不叠加此策略）。**普通应用保持各模式行为**：规则模式按模板分流；全局模式使用 🚀 主代理、私有地址直连；直连模式绕过代理。指定组零匹配时仍会 Compatible 直连，FakeIP 不消除该风险。
- **应用白名单只决定哪些应用交给核心**，具体出口由规则决定；部分应用共享同一 Android UID，eBPF 无法单独区分，勾选其一会同组接管，核心日志按组号提示。
- **禁内网不是万能防火墙**：「禁内网」列仅对跟随分流或指定代理分组的已保存应用开放（直连与拒绝出站不显示），开启后拒绝其访问局域网地址，需启用自定义策略并重启核心才生效。
- **两类「拒绝」要分开看**：① **有意空答**——仅 IPv4 的 AAAA 空答、HTTPS/SVCB 类型空答是刻意的解析行为，属配置预期，不是故障；② **构建期安全守卫**——用户模板定制了 DNS/路由模板、安全约束无法原样生效时构建被拒，而不是静默半套生效。其中 **DNS 强制相关的安全拒绝以退出码 78 终止启动**，阻止自动改走默认模板兜底；其余网络约束（如路由模板定制时的仅 IPv4 / 禁内网）以退出码 1 拒绝**当前候选**，非 78 失败仍按既有恢复链尝试，恢复后应复核实际运行模板与安全约束。**不承诺所有禁内网拒绝均不回退**，也不承诺永不出现明文解析；区分模块接管解析与应用自行解析，不要把应用自带加密 DNS 误判为模块接管成功。
- **内网路由**（设置 → 回家与内网）：网段每行一个按顺序匹配，Wi-Fi 名称按大小写和空格完整匹配；命中直连目标网段，否则走指定分组，留空始终走指定分组。
- **热点与 USB 网络共享代理**默认关闭，按模板保存；先开系统共享再启动/重启核心，关闭后也需重启生效。
- **AI 出口联动**（总览）：「同步至 AI 节点」把主代理一次性切换到 AI 当前节点；AI 换节点后需再次同步。

## 核心管理

设置 → 核心管理。全程**用户主动**，流程为：**准备 → 检查 → 核对候选完整 SHA256 → 确认切换 → 重新读取状态复核**。

- 候选来源四选一：「下载稳定版」「下载测试版」（仅这两项在点击「准备候选」时联网）、「使用内置快照」「使用上一版本」（本地，不联网）。
- **不自动更新、不自动重试、不盲目回滚**；任何无法核实的回执（如超时）一律提示「结果未知，请重新读取」，先读状态再决定下一步，不以超时判定失败。
- 未知来源的二进制不执行：切换只接受与内置 pin 比对过的可信哈希；「确认切换」前必须核对页面上显示的候选完整 SHA256。
- 三渠道（内置/稳定/测试）版本与哈希在构建时从 `studio-core.sh` 严格提取并注入只读的 `window.StudioCorePins`，WebUI 与安装器快照不会不一致。
- **离线资产是 reF1nd 定制核心**（见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)），构建与 CLI 均校验其版本形态（`…-reF1nd[.N]`）与 android/arm64 平台，**不能替换为官方 sing-box 核心**。

## 日志与备份

- **服务日志**（启动/回退/构建错误）与**核心日志**（脱敏摘要附中文解释）各读取最近 64 KiB；排查问题先看首次失败的文件与行列（生成配置行号不等于原文件行号）。
- **原文查看与导出有范围和隐私风险**：原文未脱敏，可能含地址、账户等敏感信息；仅在内存临时显示，离开日志页或切后台即清除；导出生成本地 txt 会一直保留直到手动删除；长按文字调出的系统选择复制不受脱敏限制。默认复制/导出的是脱敏摘要，且只覆盖已识别的敏感字段。
- **历史恢复的范围有限**：策略备份**不含全部配置**，恢复前请另行备份重要配置；备份位于设备运行目录，包含私人信息，请勿分享。
- **共享与 AI 联动**：共享代理开关按模板保存（用户/默认各自独立）；AI 联动是对**当前运行节点**的一次性切换（「同步至 AI 节点」），不按模板保存。运行配置设置了面板密钥时，实时速率改经 root 桥差分采样。

## 自启动与升级

- **开机自启动默认关闭**，开关在「设置 → 核心管理」；开启后重启设备核心随之启动，再关闭即恢复默认。自启偏好独立存储，升级保留。
- **重构版自身支持免设备重启升级，但免重启 ≠ 零中断**：覆盖安装会停止正在运行的核心，切换/升级期间可能出现短暂中断，中断时长以实测为准，不预设零中断。
- 升级步骤：**先关闭旧页面**（防止旧 WebUI 在升级后继续写入）→ 保留并核对备份 → 刷入 → 重新进入模块核对版本 → **在总览手动启动核心**。
- 覆盖安装会自动备份旧模块与原数据（安装输出列出备份目录），但**不承诺旧版原地升级无损**，重要数据请自行留底；不要求从旧版升级到重构版，全新安装与回退演练见 [docs/r19-acceptance.md](docs/r19-acceptance.md)。

## 常见问题与已知限制

- **保存未生效？** 保存只写入配置，需在总览启动或重启核心后才生效；导航上的橙点说明还有未保存的草稿；顶部下拉框选择的是**编辑目标**，不是正在运行的配置。
- **启动成功 ≠ 用户配置已生效？** 用户配置构建或启动失败时会按[回退链](#配置优先级与节点来源)改用默认来源、默认模板或完整默认配置；请在总览「运行状态」确认实际模板与来源数量，到日志查回退原因。
- **节点连接失败 ≠ 零匹配？** 连接失败只是该节点当时不可达；零匹配指分组筛选没有命中任何节点（核心将按 Compatible 直连），两者表现与排查方向都不同。
- **空白名单 / 共享 UID？** 空白名单关闭本机应用接管，不影响共享网络；部分应用共享同一 Android UID，勾选其一会同组一并接管，核心日志按组号提示。
- **界面疑似显示旧内容？** 先在本地另行记录未保存的修改，不要用疑似旧的页面保存覆盖配置；退出管理器（关闭旧页面）后重新打开再核对；这不一定由缓存引起，需自行确认。
- **日志原文与恢复备份的范围？** 日志原文未脱敏，可能含地址、账户等敏感信息，导出的 txt 会一直保留在存储中直到手动删除；「历史恢复」的策略备份不含全部配置，恢复前请另行备份。
- **emoji 兼容限制（已知，未修复）**：分组与筛选中的 emoji 以**原生 UTF-8 保存时正常**；部分外部工具会把非 BMP 字符转成 `\uXXXX` 代理对转义，个别 yq load 路径可能报 `invalid Unicode character escape`。遇到时先备份，再用原生 UTF-8 重新导出；不声称已修复。

## 架构与数据流

**保留成熟 Shell，按需 Go CLI，无新增常驻服务**：模块的服务、配置装配与生命周期仍由既有 Shell 脚本承担；Go CLI（`scripts/studio`）只被**单次按需执行**——读取状态（version / service / core / autostart status）或写入自启偏好（autostart set）——白名单命令 + 单行 JSON 信封，不新增任何常驻进程或 HTTP 服务。

```
仓库（构建输入，无用户数据）
┌────────────────────────────────────────────────────────────┐
│ build-studio.py ──装配──► 发布 ZIP（固定 android/arm64）    │
│   ├─ templates/（16 个模板 JSON，存在性与可解析性检查）     │
│   ├─ assets/（44 项固定资产，逐文件 SHA-256 校验）           │
│   ├─ test-module-src/ + full-module-src/（模块脚本与页面）   │
│   ├─ src/webui/*（按锚点注入成包页面；root-bridge 原样入包） │
│   └─ build/build-cli.py ──离线交叉编译──► scripts/studio     │
└────────────────────────────────────────────────────────────┘
                  │ KernelSU Manager 刷入（校验 FILES.sha256）
                  ▼
设备模块目录 /data/adb/modules/A_sh_singbox_studio
  webroot/（Studio WebUI）            scripts/（Shell 脚本 + Go CLI）
                  │ service.sh / watcher（cgroup v2 隔离组）
                  ▼
数据目录 /data/adb/sh_singbox_studio
  config/（用户配置与订阅）  bin/sing-box + yq  board/（Zashboard 面板）
  runtime/（装配产物与状态）
```

WebUI 与后端的读写数据流：

```
WebUI（管理器 WebView）
  │ window.ksu.exec（沿用管理器内核桥，不新增 su）
  │ src/webui/root-bridge.js —— 命令白名单、参数白名单、固定超时、单次执行绝不重试
  ├──► scripts/studio（Go CLI，按需单次执行）
  │      version / service status / core status / autostart status | autostart set on|off
  │      （service status 内部只读调用 service-control.sh 的 snapshot 视图，零副作用）
  ├──► scripts/studio-core.sh（核心目录读取 / 准备 / 检查 / 切换）
  └──► 既有 Shell 脚本（shared-settings.sh 共享代理、studio-traffic.sh 速率等）
```

配置生效数据流：WebUI 保存 → Shell 脚本写入 `config/` → `build-yq.sh`（yq）装配、经 DNS/路由哈希守卫与网络策略层 → `runtime/config.json` → sing-box 核心加载。

**正式成包接入与独立组件未接入的区分**：经 `build-studio.py` 注入/入包的是 `src/webui/` 中的 root-bridge、service-state、core-*（目录/视图/流程/动作）、group-gate、group-sources、policy-scope、rules-editor、app-network、node-filter、layout、logs-view、history-view、home-routes 与 subscription-reader/upload/update；而 `src/webui/navigation.js`、`src/webui/lifecycle.js` 与 `src/webui/components/`（service-status、shared、traffic）是**独立的新导航壳与组件体系，尚未接入发布包**——发布包页面的四导航布局由既有页面壳（`test-module-src/webroot/`）直接承载，不依赖这三处源码。不能把「仓库里存在」说成「已进包」，也不能称所有功能都经 Go CLI 或新导航壳运行。

## 源码职责与成包路径

| 源码 / 目录 | 职责 | 成包位置 |
| --- | --- | --- |
| `build-studio.py` | 发布包装配器：模板/资产校验、源码注入、品牌化、pins 提取、构建身份注入 | 不入包 |
| `build/build-cli.py` | Go CLI 离线交叉编译（校验 reF1nd 资产 pin 后 `go build`，android/arm64） | 不入包 |
| `src/backend/` | 按需 Go CLI（仅 Go 标准库；信封 schema=1、固定命令集） | `scripts/studio`（0755） |
| `src/webui/root-bridge.js` | WebUI 白名单 root 桥（读取/共享/自启/核心操作） | `webroot/root-bridge.js`（字节原样） |
| `src/webui/`（注入模块） | 见下「注入明细」 | 注入对应页面脚本头部 |
| `src/webui/navigation.js`、`src/webui/lifecycle.js`、`src/webui/components/` | 新导航壳 / 生命周期调度 / 总览组件 | **未接入**（仅隔离测试驱动） |
| `templates/` | 16 个模板 JSON（7 内置 + 7 兜底 + 2 首启草稿） | `builtin/`、`payload/defaults/config/subscriptions/template/`、`initial/` |
| `assets/` | 44 项固定资产（sing-box、yq、Zashboard、Geo 规则集） | `payload/`（面板构建时打补丁） |
| `test-module-src/`、`full-module-src/` | 模块主体：安装器、服务脚本、WebUI 页面源码 | 渲染品牌化后按原相对路径 |
| `studio-core.sh` / `studio-core-service.sh` / `studio-core-transaction.sh` | 核心目录与用户主动切换（含中断事务保护） | `scripts/` |
| `studio-network.sh` / `studio-modes.sh` / `studio-dns-trial.sh` | 网络策略层与 DNS/路由哈希守卫 | 注入 `scripts/build-yq.sh` |
| `studio-help.html` / `studio-copy.json` | 帮助文案与页面术语替换 | 替换 `webroot/index.html` 帮助区 / 文案 |
| `tests/`、`tools/` | 测试；发布校验 helper 与迁移工具 | 不入包 |

注入明细：`studio.js` ← `core-catalog` / `core-view` / `service-state` / `core-workflow` / `core-actions` / `group-gate` / `group-sources` / `policy-scope` / `rules-editor` / `app-network` / `node-filter`（另有仓库根的 `studio-proxies.js`、`studio-group-picker.js`、`studio-diagnostics.js`）；`whitelist.js` ← `layout` / `logs-view` / `history-view`；`home.js` ← `home-routes`；`subscriptions.js` ← `subscription-reader` / `subscription-upload` / `subscription-update`。

## 从源码构建

真实构建依赖仅 **git、Python 3 与本地 Go**（Go 版本须满足 [src/backend/go.mod](src/backend/go.mod) 声明的 go 1.27.0；后端仅用标准库，`GOPROXY=off GOTOOLCHAIN=local` 下可全程离线，`CGO_ENABLED=0` 与 CI 一致）。Bun 与 happy-dom 21.0.4 **仅是前端测试依赖**，不是构建前提。

```sh
git clone --branch refactor/modular-architecture https://github.com/fsyllkn/sing-box-studio.git
cd sing-box-studio
mkdir ../studio-out                 # 先新建输出目录
GOPROXY=off GOTOOLCHAIN=local CGO_ENABLED=0 STUDIO_OUT_DIR=../studio-out python3 -B build-studio.py
```

- 产物：`SH-Singbox-Studio-0.12.0-arm64-KSU.zip` 与同名 `.zip.sha256`（写到 `STUDIO_OUT_DIR`；**构建拒绝覆盖已有发布文件**）；ZIP 内含逐文件 `FILES.sha256`（安装器刷入时校验）。目标平台固定 android/arm64。
- **可信资产 pins**：44 项资产按 [studio-assets.json](studio-assets.json) 逐文件 SHA-256 校验，不匹配即中止；核心三渠道版本/哈希/体积从 `studio-core.sh` 固定赋值中逐行严格提取（缺失、重复、改写格式一律拒绝构建），内置哈希还必须与资产清单一致，并注入只读的 `window.StudioCorePins`；Go CLI 构建前以 `go version -m`（不执行目标）核验 reF1nd 形态与 android/arm64 平台，并把版本三字段与核心 pin 以 `-X` 注入二进制。
- **构建身份的用途**：`studioBuildId`（`module.prop`）与 `studio-build-id`（`webroot/index.html` meta）是**注入身份条目之前**全部已装配文件（不含 `FILES.sha256`）的逐文件 SHA-256 排序清单摘要；最终 `FILES.sha256` 在其后另行生成（此时已包含身份条目），两者因此不同，也不存在自引用。用于 WebUI 与模块构建一致性守卫——版本或构建不一致时阻止保存共享代理、准备/检查/切换核心等写操作。**构建身份不是签名，也不是授权或发布批准**。
- 也可在 GitHub **Actions → build → Run workflow** 手动触发（[.github/workflows/build.yml](.github/workflows/build.yml)，只读权限、无 secrets、产物为 artifact，不发布）。

## 测试与验证边界

- **前端**（bun + happy-dom 21.0.4）：`bun install --frozen-lockfile` 是**首次联网准备**测试依赖，不是「离线构建依赖已装」的承诺；随后 `bun run test --timeout 20000`。
- **Go**：在 `src/backend/` 下：

```sh
GOPROXY=off GOTOOLCHAIN=local CGO_ENABLED=0 go test -count=1 ./...
GOPROXY=off GOTOOLCHAIN=local CGO_ENABLED=0 go vet ./...
```
- **Python 定点脚本**（已知隔离安全，逐个运行；`TEST_STUDIO_ZIP` 必须指向**实际构建出的 ZIP**，不得照抄占位路径）：

| 脚本 | 平台 / 前置 |
| --- | --- |
| `tests/test_studio_cli.py` | 本地 Go（真实 go build）；成品行为用例需 Android arm64 |
| `tests/test_studio_cli_package.py` | `TEST_STUDIO_ZIP`（未指定则跳过） |
| `tests/test_studio_group_page.py` | 构建包（默认仓库上一级，或 `TEST_STUDIO_ZIP`）+ bun |
| `tests/test_studio_fresh_import.py` | `TEST_STUDIO_ZIP` + Android（/system/bin/sh） |
| `tests/test_studio_autostart_upgrade.py` | `TEST_STUDIO_ZIP`（仅成包偏好片段） |
| `tests/test_studio_autostart_boot.py` | Android（真实 /system/bin/sh 与仓库 yq，其余全假件） |
| `tests/test_studio_core.py` / `tests/test_studio_core_service.py` / `tests/test_studio_core_transaction.py` | 隔离临时目录 + 本地桩，绝不执行真实核心 |
| `tests/test_studio_service_snapshot.py` | 零副作用快照协议 |
| `tests/test_studio_activation_resume.py` / `tests/test_studio_migration_guard.py` / `tests/test_studio_upgrade_guard.py` | 隔离临时目录 |
| `tests/test_subscription_migration.py` | 合成节点，隔离目录 |
| `tests/test_studio_core_status.py` | Android arm64 真机（临时副本，不触正式核心路径） |

- **禁止无差别批量发现**（如 `python3 -m unittest discover tests/`）：测试目录里还有需要在隔离目录**真实启动随包核心**或依赖真实 Android 环境的脚本（如 `tests/test_lifecycle.py`、`tests/test_setup_mode.py`、`tests/test_studio_modes.py`、`tests/test_default_single_provider.py`、`tests/test_studio_link.py`、`tests/test_studio_traffic.py`、`tests/test_studio_proxies.py`、`tests/test_app_whitelist.py` 等），只适合在 Android 测试环境按需逐个运行。
- **已验证与待真机的边界**：隔离测试、构建与模拟 KSU 环境的成包核验均**不能替代**目标设备全新安装、业务配置、手动启动、核心切换与回退的实测；当前状态与证据清单见 [docs/r19-acceptance.md](docs/r19-acceptance.md)。

## 开发与扩展

- **模板**：16 个模板 JSON 均可直接修改；构建只检查文件存在且 JSON 可解析，不锁定内容。`templates/initial/` 的 `policy.json` 与 `home-network.json` 是「回家与内网」预置的**唯一来源**（WebUI 的 `window.studioPresets` 与首启草稿由构建时从这两个文件按文件顺序派生，不会漂移）。修改模板后重新运行构建即可。
- **WebUI**：`src/webui/` 注入模块均为原生无依赖的经典脚本 IIFE（可重复加载且保留首个实例，`Object.freeze` 冻结导出），新增逻辑应遵循同一约定并挂到 `build-studio.py` 的注入锚点（锚点唯一性由构建校验）；新导航壳（navigation/lifecycle/components）接入前只经隔离测试验证，改动时**不得**顺手接入发布包。
- **Go CLI**：仅标准库；新增子命令须保持单行 JSON 信封（schema=1）、固定中文文案、不回显输入，并同步 `src/webui/root-bridge.js` 的白名单与 [tests/](tests/) 对应用例。
- **行为红线**（不得回归）：原 main 行为、版本守卫、分范围保存/跨页草稿、禁内网 FakeIP 与 Compatible 语义、回家引用、日志原文清理/脱敏、离线 reF1nd、免重启升级、锁与回退路径；详见 [docs/refactor-plan.md](docs/refactor-plan.md)。

## 守护进程边界

watcher 与日志读取器运行在独立的 cgroup v2 分组（supervisor），核心的分流路径保持原状；进入隔离分组失败时输出提示，不再静默。

## 许可与来源

- 第三方二进制与素材的版本、上游链接（含 sing-box reF1nd 定制构建的精确提交）见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；各上游 LICENSE 原文附于 [licenses/](licenses/)；Zashboard 原始声明在 [assets/board/THIRD_PARTY_NOTICES.md](assets/board/THIRD_PARTY_NOTICES.md)。
- 源码快照源自原私有仓库 develop/0.8 分支提交 `7750976`（0.11.15 / 1118）；0.11.16 为公开仓库首发版本。
- 纯AI实现，部分功能参考netproxy，源起Tony大佬。

## 发布

- **正式稳定版发布（main 与稳定更新通道）**：由 [.github/workflows/release.yml](.github/workflows/release.yml) 独立执行（串行、`contents: write`）：tag 触发为主，校验 tag 与 [studio-version.json](studio-version.json) 一致且指向已在 main 的提交，构建后上传 ZIP 与 `.sha256`、回读校验，再 fast-forward 回写 [update.json](update.json)（稳定更新通道元数据）；发布附件永不覆盖。发布前 bump `studio-version.json`（相对已发布基线只允许递增）并更新 [CHANGELOG.md](CHANGELOG.md)。**正式发布需另行授权并通过整体验收**；本重构分支未经整体验收，不走该流程，`release.yml`、main 分支与 `update.json` 保持完全不变。
- **本次 0.12.0 预发布（用户已授权，Pre-release / 非正式版 / 非 Latest）**：走与正式发布完全隔离的路径——负责人提交并推送本重构分支后，经既有 [.github/workflows/build.yml](.github/workflows/build.yml) 手动触发远端构建（只读权限、**无发布写权限**，产物为 artifact，不发布）；下载 artifact 并对其**精确 SHA256** 核验通过后，新建 `pre-v0.12.0` 标签（**只指向该已核验提交**，不匹配 `release.yml` 的 `v*` 触发，**正式 v* 发布流程不会运行**），发布为 **Pre-release 且非 Latest**，仅附 ZIP 与 `.sha256` 两个附件；**不覆盖既有附件、不回写 main 与 `update.json`、不进入稳定更新通道**。预发布地址：https://github.com/fsyllkn/sing-box-studio/releases/tag/pre-v0.12.0 ；是否已完成发布及附件哈希请以该页面和对应 Actions 运行记录为准。该预发布供尝鲜与反馈收集，不等于全面真机验收，禁止当稳定版推广；正式稳定版发布仍需另行授权与整体验收。

## 仓库目录

```
build-studio.py                # 构建脚本（读取 templates/ 与 assets/，输出发布 ZIP）
build/build-cli.py             # Go CLI 离线交叉编译（android/arm64）
studio-version.json            # 版本号与 versionCode
studio-assets.json             # 44 项资产的路径与逐文件 SHA-256
CHANGELOG.md / update.json     # 发布说明 / 在线更新元数据（release workflow 回写）
src/
  backend/                     # Go CLI（cmd/studio + internal/{service,core,autostart}）
  webui/                       # 注入模块、root 桥；navigation/lifecycle/components 未接入
studio-*.sh/.js/.html/.yq/.json  # 构建/运行时注入与模块脚本源文件
templates/
  builtin/       # 7 个：内置基础模板
  initial/       # 2 个：首启草稿（回家预置的唯一来源）
  fallback/      # 7 个：独立兜底模板
assets/
  bin/  board/  geo/           # sing-box、yq、Zashboard、Geo 规则集
test-module-src/  full-module-src/   # WebUI 与模块安装器/服务脚本源码
tests/  tools/                 # Python 与 bun 测试；发布校验 helper 与迁移工具
docs/                          # 重构计划与验收记录
```

源码与运行目录是两回事：仓库是**源码与构建输入**，设备上的 `/data/adb/sh_singbox_studio/` 是**运行目录**（配置、订阅、备份等用户数据），两者互不混杂，仓库不公开任何隐私数据。
