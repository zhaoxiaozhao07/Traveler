# Traveler 项目 Monorepo 迁移与目录初始化执行手册

> **给 AI 编程助手的执行指令：** 本手册用于将当前位于 `Traveler/Traveler-backend/.git` 的独立后端仓库，**无损保留完整提交历史**地迁移至主目录 `Traveler/.git` 统一管理，并初始化标准 Monorepo 目录结构与根级 `.gitignore`。请严格按以下步骤顺序执行并完成每一步的验收检查。

---

## 1. 目标目录架构

迁移完成后，`Traveler/` 主目录必须呈现如下结构：

```text
Traveler/                               # 主代码仓库根目录 (.git 位于此处)
├── .gitignore                          # 根级统一忽略规则
├── docs/                               # 存放后端/前端架构与开发规格书
├── Traveler-backend/                   # 现有 Python 后端 (保留完整 Git 历史与 .venv/.env)
├── Traveler-web/                       # [待创建] Web 前端工程目录
├── Traveler-android/                   # [未来预留] 原生安卓端
└── Traveler-tools/                     # [未来预留] 独立角色卡转写工具
```

---

## 2. 迁移前安全检查（必须先执行）

1. **检查工作区是否干净：** 进入 `Traveler/Traveler-backend`，执行 `git status`。
   * 若存在未提交的代码修改，请先询问用户是否执行 `git add -A && git commit -m "chore: save work before monorepo migration"`，确保工作区干净后再继续。
2. **确认运行时数据目录位置：** 检查 `MainWorkSpace/`（或 `workspace/`，内含 SQLite `app.db` 及角色卡各自的隐式 `.git` 仓库）是否位于 `Traveler-backend/` 内。
   * 若存在，**严禁将其纳入主仓库 Git 跟踪**，后续迁移时将其作为未跟踪目录移出或保留在 `.gitignore` 忽略路径中。

---

## 3. 无损迁移执行步骤（Bash / Linux / macOS / WSL2）

请依次执行以下命令（假设当前工作目录在 `Traveler/` 的父目录或已进入 `Traveler/Traveler-backend`）：

```bash
# 1. 进入现有后端目录
cd Traveler/Traveler-backend

# 2. 将所有受 Git 跟踪的文件移入临时子目录，并重命名为 Traveler-backend
mkdir _tmp_backend
git ls-tree -z --name-only HEAD | xargs -0 -I{} git mv "{}" _tmp_backend/
git mv _tmp_backend Traveler-backend
git commit -m "chore: restructure repository into monorepo under Traveler-backend/"

# 3. 退回主目录 Traveler/，将 .git 提升至根目录并归位代码目录
cd ..
mv Traveler-backend/.git ./
mv Traveler-backend _old_backend
mv _old_backend/Traveler-backend ./Traveler-backend
```

### 3.1 迁移未跟踪的本地文件（关键）

检查 `_old_backend/` 中残留的未跟踪文件（如 `.venv/`、`.env`、本地配置、IDE 目录等）：

```bash
ls -la _old_backend
```

* 将属于后端运行环境的本地文件（例如 `.venv`、`.env` 等）移回 `Traveler-backend/`：

  ```bash
  # 按实际存在的文件执行移动，示例：
  [ -d _old_backend/.venv ] && mv _old_backend/.venv Traveler-backend/
  [ -f _old_backend/.env ] && mv _old_backend/.env Traveler-backend/
  ```
* 若 `_old_backend/` 中存在运行时数据目录（如 `MainWorkSpace` 或 `workspace`），建议移至 `Traveler/workspace/`（并在下一步根 `.gitignore` 中忽略）或移至 `Traveler/` 外部。
* 确认 `_old_backend/` 中已无需要保留的文件后，删除 `_old_backend/`：

  ```bash
  rm -rf _old_backend
  ```

---

## 4. 初始化根目录配置与文档目录

在 `Traveler/` 根目录下创建 `docs/` 目录与统一的 `.gitignore` 文件：

```bash
mkdir -p docs
```

写入 `Traveler/.gitignore`（如 `Traveler-backend/.gitignore` 有特有规则可保留，但以下基础规则必须在根目录生效）：

```gitignore
# Python / Backend
.venv/
__pycache__/
*.pyc
*.pyo
.pytest_cache/
.ruff_cache/
.env
.env.*

# Node / Web
node_modules/
Traveler-web/dist/
*.local

# Runtime Workspace (严禁跟踪，防止与角色卡隐式 .git 仓库冲突)
workspace/
MainWorkSpace/
*.db
*.db-wal
*.db-shm

# OS / IDE
.DS_Store
Thumbs.db
.vscode/
.idea/
```

提交初始化变更：

```bash
git add .gitignore
git commit -m "chore: add root gitignore for Traveler monorepo"
```

---

## 5. 迁移验收检查清单

执行以下命令并向用户汇报结果，全部通过即迁移完成：

1. `git rev-parse --show-toplevel` 输出应指向 `.../Traveler`。
2. `git log --oneline -n 5` 应能完整看到原有 `Traveler-backend` 的历史提交记录。
3. `git status` 工作区应干净，且**不会**出现 `.venv/`、`node_modules/` 或 `workspace/` 等未忽略文件。
4. 在 `Traveler-backend/` 下验证后端环境仍可正常启动（例如 `uv run pytest` 或检查 Python 依赖正常）。