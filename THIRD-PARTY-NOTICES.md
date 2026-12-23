# 第三方组件声明 / Third-Party Notices

本仓库发布 Sing Box Studio 模块，其中包含以下第三方组件。本仓库不包含任何用户数据、节点、订阅地址或个人配置。各上游 LICENSE 原文已附入 [`licenses/`](licenses/) 目录。

| 组件 | 本仓库内的位置 | 版本 | 上游项目 | 许可证 |
| --- | --- | --- | --- | --- |
| sing-box（代理核心，Android arm64） | `assets/bin/sing-box` | 基于 [reF1nd/sing-box](https://github.com/reF1nd/sing-box) 定制构建；二进制内嵌构建元数据实证 `vcs.revision=78ea0ce9257bd3bedd4d1185d6cc4723f04096b4`、`vcs.modified=false`、`vcs.time=2026-10-09T13:51:02Z` | [reF1nd/sing-box](https://github.com/reF1nd/sing-box)（[SagerNet/sing-box](https://github.com/SagerNet/sing-box) 的分支） | [GPL-3.0-or-later，附加名称使用限制条款](licenses/sing-box-reF1nd-78ea0ce9-LICENSE.txt) |
| yq（JSON/YAML 处理器，Android arm64） | `assets/bin/yq` | v4.49.2（`--version` 实测） | [mikefarah/yq](https://github.com/mikefarah/yq) | [MIT](licenses/yq-v4.49.2-LICENSE.txt) |
| zashboard（WebUI 核心面板） | `assets/board/` | 构建产物（上游仓库已于 2026-12-02 归档，转为只读） | [Zephyruso/zashboard](https://github.com/Zephyruso/zashboard) | [MIT](licenses/zashboard-LICENSE.txt) |
| 规则集二进制 `dustin.ads / dustin.ai / dustin.cn / dustin.cnip / dustin.google-cn / dustin.networktest / dustin.private / dustin.proxy / dustin.telegramip` | `assets/geo/` | 每日构建产物，以 `studio-assets.json` 内 SHA-256 固定；`templates/builtin/route.json` 的上游地址为 `DustinWin/ruleset_geodata` 的 `sing-box-ruleset` release | [DustinWin/ruleset_geodata](https://github.com/DustinWin/ruleset_geodata) | [GPL-3.0](licenses/ruleset_geodata-DustinWin-LICENSE.txt) |
| 规则集二进制 `telegram-domains.srs` | `assets/geo/telegram-domains.srs` | 同上；`templates/builtin/route.json` 的上游地址为 `yyhhyyyyyy/sing-box-ruleset` 的 `non_ip/telegram.srs` | [yyhhyyyyyy/sing-box-ruleset](https://github.com/yyhhyyyyyy/sing-box-ruleset) | 上游仓库未声明许可证 |

## sing-box 源码定位

`assets/bin/sing-box` 对应的源码（构建自 reF1nd/sing-box 分支，未含本地修改）：

- 提交：<https://github.com/reF1nd/sing-box/commit/78ea0ce9257bd3bedd4d1185d6cc4723f04096b4>（"Add HTTP/3 congestion control selection for MASQUE and HTTP proxies"，2026-10-09）
- 源码树：<https://github.com/reF1nd/sing-box/tree/78ea0ce9257bd3bedd4d1185d6cc4723f04096b4>
- 源码归档：<https://github.com/reF1nd/sing-box/archive/78ea0ce9257bd3bedd4d1185d6cc4723f04096b4.tar.gz>
- 构建说明：<https://github.com/reF1nd/sing-box/blob/78ea0ce9257bd3bedd4d1185d6cc4723f04096b4/docs/installation/build-from-source.zh.md>

## 面板内嵌素材声明

`assets/board/` 内的面板资源还包含以下素材，完整声明以随附的 [`assets/board/THIRD_PARTY_NOTICES.md`](assets/board/THIRD_PARTY_NOTICES.md)（来自 zashboard 构建产物）为准：

- **地球贴图**：源自 [Solar System Scope](https://www.solarsystemscope.com/textures/)（CC BY 4.0），经缩放/合成修改后随面板分发。
- **DB-IP City Lite**：面板可在用户明确请求时按需下载，不随本仓库分发。

## 修改说明

- `assets/board/` 中的面板资源在构建时会被 `build-studio.py` 打补丁以适配 Studio 的运行时节点选择与模式显示；补丁仅出现在生成的发布 ZIP 中，本仓库内的文件保持上游原始内容。
