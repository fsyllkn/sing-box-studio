# 构建资产（assets/）

`build-studio.py` 默认从本目录读取发布资产，并逐一校验 SHA-256；资产缺失或 hash 不匹配时构建中止，不会生成发布包。

## 需放入的目录结构

```text
assets/
├── builtin/          # 内置模板 JSON（原 .sh-test-builtin-v1/*.json）
│   └── *.json        # 整体合并 hash 必须匹配 build-studio.py 内的校验值
├── data/
│   ├── bin/          # sing-box、yq 二进制（arm64）
│   └── board/        # zashboard 面板资产（含 assets/ 子目录等）
└── geo/              # GeoIP/Geosite 等规则资产
```

## 清单与 hash

- `data/bin/`、`data/board/`、`geo/` 的逐文件清单与期望 SHA-256 以仓库根目录 `studio-assets.json` 为准（键名即相对路径：`bin/...` → `assets/data/bin/...`，`board/...` → `assets/data/board/...`，`geo/<name>` → `assets/geo/<name>`）。
- `builtin/*.json` 不在 `studio-assets.json` 中，按文件名排序合并后做整体 hash 校验，校验值写在 `build-studio.py` 的 `templates()` 内；模板有任何增删改都会使校验失败，须同步更新校验值。

## 本地验证

资产放入后，在仓库根目录执行：

```bash
python3 -B build-studio.py
```

成功后在上级目录（或 `STUDIO_OUT_DIR` 指定目录）生成 `SH-Singbox-Studio-<版本>-arm64-KSU.zip` 及 `.sha256`；构建拒绝覆盖已有发布文件。

本地旧布局可通过环境变量覆盖默认路径：`STUDIO_BUILTIN_DIR`、`STUDIO_DATA_DIR`、`STUDIO_GEO_DIR`。

## 体积提示

- 二进制与面板资产体积较大，注意 GitHub 单文件 100 MB 上限与仓库体积增长；每次更新二进制都会在 Git 历史中留一份副本。
- 如需 Git LFS：当前 workflow 未启用。采用 LFS 时须同步修改 `.github/workflows/release.yml` 的 checkout 步骤加 `lfs: true`，否则 Actions 拿到的只是 LFS 指针文件，hash 校验会失败。
