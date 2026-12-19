# 图片管理器（Image Manager）

一个本地图片/视频管理工具（Windows，Electron + SQLite + sharp）。
支持文件夹浏览、收藏/临时收藏/回收站、2K 缩略图、虚拟滚动瀑布流、快速滚动预加载、全屏预览与缩放、视频播放、拖拽导入、窗口大小记忆等。

## 环境要求

- Windows 10/11 x64
- [Node.js](https://nodejs.org/) 18 及以上（建议 20 / 22 LTS）
- Git
- 可选（仅当原生模块没有预编译二进制、需要从源码编译时）：Python 3 + Visual Studio Build Tools（C++ 桌面生成工具）

## 快速开始

```powershell
git clone https://github.com/feng112/ImageView.git
cd ImageView
npm install
npx electron-rebuild -f -w better-sqlite3
npm start
```

> `better-sqlite3` 是原生模块，需要按 Electron 的 ABI 重新编译；`npm run build` 打包时 electron-builder 会自动重建。
> `sharp` 在 Windows 上有预编译包，一般无需额外配置。

## 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm start` | 开发方式运行 |
| `npm run dev` | 开发方式运行（带 `--dev`） |
| `npm run build` | 用 electron-builder 打包 Windows 版本 |
| `npm run build:portable` | 打包便携版 exe |
| `npm run build:installer` | 打包 NSIS 安装版 |

打包产物输出到 `dist/`。

## 数据存放

- 图库数据库 `images.db` 和缩略图缓存 `thumbnails/` 在程序旁边的 `data/` 目录
- 如果 exe 旁边已有 `data/images.db` 会优先使用；否则回退到 `%APPDATA%\image-view`
- 数据库是 SQLite（WAL 模式），首次运行自动创建，**不需要单独安装 SQLite**
- 数据不会进仓库，`.gitignore` 已忽略 `data/`、`node_modules/`、`dist/`、`build/`、`*.bak*`

## 目录结构

| 文件 | 说明 |
| --- | --- |
| `main.js` | 主进程：窗口、IPC、缩略图生成、文件夹扫描、窗口大小记忆等 |
| `renderer.js` | 前端逻辑：虚拟滚动网格/列表、预览、全屏、视频、拖拽、选择、快捷键等 |
| `index.html` | 页面结构 |
| `styles.css` | 全部样式 |
| `database.js` | SQLite 数据库封装（表结构、索引、设置） |
| `preload.js` | 渲染进程与主进程之间的 IPC 桥 |
| `package.json` | 依赖与 electron-builder 打包配置 |

## 说明

- `.npmrc` 已配置 npmmirror 与 electron 镜像，国内安装较快
- 打包配置（electron-builder）只针对 Windows x64
- 仓库只含源码；`node_modules`、`dist`、`build`、数据目录均不会提交
