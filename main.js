const { app, BrowserWindow, ipcMain, dialog, Menu, shell, screen } = require('electron')
const path = require('path')
const fs = require('fs')
const db = require('./database')
const sharp = require('sharp')

let mainWindow
let thumbnailDir = null

const crypto = require('crypto')
const THUMB_MAX = 2048
const PREVIEW_MAX = 2400
const THUMB_QUALITY = 82
const THUMB_CONCURRENCY = 6
const createdDirs = new Set()

function ensureDir(dir) {
  if (!dir || createdDirs.has(dir)) return
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  createdDirs.add(dir)
}

function getThumbnailDir() {
  if (!thumbnailDir) {
    const savedPath = db.getSetting('thumbnailDir')
    if (savedPath && fs.existsSync(savedPath)) {
      thumbnailDir = savedPath
    } else {
      thumbnailDir = path.join(db.getDataDir(), 'thumbnails')
    }
    ensureDir(thumbnailDir)
  }
  return thumbnailDir
}

function setThumbnailDir(newPath) {
  ensureDir(newPath)
  thumbnailDir = newPath
  createdDirs.clear()
  createdDirs.add(newPath)
  db.setSetting('thumbnailDir', newPath)
  return newPath
}

function fileStamp(imagePath) {
  try {
    const st = fs.statSync(imagePath)
    return st.size + '-' + Math.round(st.mtimeMs)
  } catch (e) {
    return null
  }
}

// 缩略图/预览缓存路径：按源文件夹分目录；文件名带 size+mtime 指纹，源文件变了会自动换新图
// 兼容旧版 md5(路径).jpg 命名：源文件没变就继续用旧图，不重新生成
function getThumbPaths(imagePath) {
  const dir = path.dirname(imagePath)
  const folderHash = crypto.createHash('md5').update(dir).digest('hex')
  const subDir = path.join(getThumbnailDir(), folderHash)
  const base = crypto.createHash('md5').update(imagePath).digest('hex')
  const legacyPath = path.join(subDir, base + '.jpg')
  const fp = fileStamp(imagePath)
  let newPath = null
  let previewPath = null
  let v1Path = null
  if (fp) {
    v1Path = path.join(subDir, crypto.createHash('md5').update(imagePath + '|' + fp).digest('hex') + '.webp')
    const h = crypto.createHash('md5').update(imagePath + '|' + fp + '|t' + THUMB_MAX).digest('hex')
    newPath = path.join(subDir, h + '.webp')
    previewPath = path.join(subDir, 'p_' + crypto.createHash('md5').update(imagePath + '|' + fp + '|preview').digest('hex') + '.jpg')
  }
  return { subDir, legacyPath, newPath, previewPath, v1Path }
}

function getThumbnailPath(imagePath) {
  // 这里不 mkdir：批量探测路径时避免同步建目录
  const { legacyPath, newPath } = getThumbPaths(imagePath)
  if (newPath && fs.existsSync(newPath)) return newPath
  if (fs.existsSync(legacyPath)) {
    try {
      const src = fs.statSync(imagePath)
      const thumb = fs.statSync(legacyPath)
      if (thumb.mtimeMs >= src.mtimeMs) return legacyPath
    } catch (e) { /* ignore */ }
  }
  return newPath || legacyPath
}

async function generateThumbnail(imagePath, force = false) {
  if (!force) {
    const existing = getThumbnailPath(imagePath)
    if (existing && fs.existsSync(existing)) return existing
  }

  const { subDir, newPath, legacyPath, v1Path } = getThumbPaths(imagePath)
  if (!newPath) return null
  try {
    ensureDir(subDir)
    await sharp(imagePath)
      .rotate()
      .resize(THUMB_MAX, THUMB_MAX, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: THUMB_QUALITY })
      .toFile(newPath)
    // 成功生成新尺寸后清掉旧版缩略图
    for (const oldPath of [legacyPath, v1Path]) {
      if (oldPath && oldPath !== newPath) {
        try { if (fs.existsSync(oldPath)) await fs.promises.unlink(oldPath) } catch (e) {}
      }
    }
    return newPath
  } catch (err) {
    return null
  }
}

function isVideoPath(p) {
  const ext = path.extname(p).slice(1).toLowerCase()
  return ['mp4', 'webm', 'ogg', 'ogv', 'mov', 'qt', 'avi', 'wmv', 'mkv', 'flv', 'm4v', '3gp', '3g2', 'mpeg', 'mpg', 'mpe', 'ts', 'mts', 'm2ts'].includes(ext)
}

// 启动后后台补齐缺失的宽高（不阻塞界面，不动已有数据）
async function repairMissingDimensions() {
  try {
    const list = db.getAllImages().filter(im => (!im.width || !im.height) && !isVideoPath(im.path))
    if (!list.length) return 0
    let idx = 0
    let fixed = 0
    const worker = async () => {
      while (true) {
        const i = idx++
        if (i >= list.length) break
        const im = list[i]
        try {
          const meta = await sharp(im.path).metadata()
          if (meta.width && meta.height) {
            db.updateImage(im.id, { width: meta.width, height: meta.height })
            fixed++
          }
        } catch (e) { /* skip unreadable */ }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker))
    return fixed
  } catch (e) {
    return 0
  }
}

// 清理孤儿缩略图：只删“不在数据库里的图片对应”的缓存文件，且文件超过 24 小时才会删
async function gcOrphanThumbnails() {
  try {
    const root = getThumbnailDir()
    if (!fs.existsSync(root)) return 0
    const keep = new Set()
    for (const im of db.getAllImages()) {
      const { legacyPath, newPath, previewPath } = getThumbPaths(im.path)
      keep.add(path.normalize(legacyPath))
      if (newPath) keep.add(path.normalize(newPath))
      if (previewPath) keep.add(path.normalize(previewPath))
    }
    const now = Date.now()
    let removed = 0
    async function walk(dir) {
      let entries
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch (e) {
        return
      }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          await walk(full)
          continue
        }
        if (!keep.has(path.normalize(full))) {
          try {
            const st = await fs.promises.stat(full)
            if (now - st.mtimeMs > 24 * 3600 * 1000) {
              await fs.promises.unlink(full)
              removed++
            }
          } catch (e2) { /* ignore */ }
        }
      }
    }
    await walk(root)
    return removed
  } catch (e) {
    return 0
  }
}

// 后台补齐当前尺寸（2K）的缩略图，顺手清掉旧版缩略图（一次转几个，不抢界面）
async function migrateLegacyThumbnails() {
  try {
    const images = db.getAllImages().filter(im => !isVideoPath(im.path))
    let idx = 0
    let converted = 0
    const worker = async () => {
      while (true) {
        const i = idx++
        if (i >= images.length) break
        const im = images[i]
        const { legacyPath, newPath, v1Path } = getThumbPaths(im.path)
        if (!newPath) continue
        if (fs.existsSync(newPath)) {
          for (const oldPath of [legacyPath, v1Path]) {
            if (oldPath && fs.existsSync(oldPath)) {
              try { await fs.promises.unlink(oldPath) } catch (e) {}
            }
          }
          continue
        }
        const out = await generateThumbnail(im.path, true)
        if (out === newPath) converted++
      }
    }
    await Promise.all(Array.from({ length: 2 }, worker))
    return converted
  } catch (e) {
    return 0
  }
}

function scheduleBackgroundMaintenance() {
  setTimeout(() => { repairMissingDimensions().catch(() => {}) }, 4000)
  setTimeout(() => { migrateLegacyThumbnails().catch(() => {}) }, 15000)
  setTimeout(() => { gcOrphanThumbnails().catch(() => {}) }, 90000)
}

function loadWindowBounds() {
  try {
    const raw = db.getSetting('windowBounds')
    if (!raw) return null
    const b = JSON.parse(raw)
    if (!b || ![b.x, b.y, b.width, b.height].every(v => Number.isFinite(v))) return null
    if (b.width < 400 || b.height < 300) return null
    const visible = screen.getAllDisplays().some(d => {
      const a = d.workArea
      const overlapW = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x)
      const overlapH = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y)
      return overlapW > 80 && overlapH > 60
    })
    return visible ? b : null
  } catch (e) {
    return null
  }
}

function createWindow() {
  const display = screen.getPrimaryDisplay()
  const workArea = display.workArea
  const scaleFactor = display.scaleFactor || 1
  // 先看有没有用户手动调整后保存的窗口大小；没有就用默认 2400x1600 物理像素（按缩放换算成 DIP）
  const saved = loadWindowBounds()
  let winW, winH, posX, posY
  if (saved) {
    winW = saved.width
    winH = saved.height
    posX = saved.x
    posY = saved.y
  } else {
    winW = Math.min(Math.round(2400 / scaleFactor), workArea.width)
    winH = Math.min(Math.round(1600 / scaleFactor), workArea.height)
    posX = Math.round(workArea.x + Math.max(0, (workArea.width - winW) / 2))
    posY = Math.round(workArea.y + Math.max(0, (workArea.height - winH) / 2))
  }
  mainWindow = new BrowserWindow({
    x: posX,
    y: posY,
    width: winW,
    height: winH,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#000000'
  })

  mainWindow.loadFile('index.html')
  if (saved && saved.maximized) {
    mainWindow.maximize()
  }

  // 记录用户手动调整的窗口大小/位置/最大化状态
  let boundsTimer = null
  const persistBounds = () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return
      const maximized = mainWindow.isMaximized()
      const b = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds()
      db.setSetting('windowBounds', JSON.stringify({
        x: b.x, y: b.y, width: b.width, height: b.height, maximized
      }))
    } catch (e) { /* ignore */ }
  }
  const schedulePersist = () => {
    if (boundsTimer) clearTimeout(boundsTimer)
    boundsTimer = setTimeout(() => { boundsTimer = null; persistBounds() }, 400)
  }
  mainWindow.on('resize', schedulePersist)
  mainWindow.on('move', schedulePersist)
  mainWindow.on('maximize', schedulePersist)
  mainWindow.on('unmaximize', schedulePersist)
  mainWindow.on('close', () => {
    if (boundsTimer) clearTimeout(boundsTimer)
    boundsTimer = null
    persistBounds()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

app.whenReady().then(() => {
  db.initDatabase()
  createWindow()
  scheduleBackgroundMaintenance()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  db.closeDatabase()
  app.quit()
})

app.on('before-quit', () => {
  if (mainWindow && mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false)
  }
})

ipcMain.on('window-minimize', () => {
  mainWindow?.minimize()
})

ipcMain.on('window-maximize', () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow?.maximize()
  }
})

ipcMain.on('window-close', () => {
  if (mainWindow) {
    if (mainWindow.isFullScreen()) {
      mainWindow.once('leave-full-screen', () => {
        mainWindow.close()
      })
      mainWindow.setFullScreen(false)
    } else {
      mainWindow.close()
    }
  }
})

ipcMain.handle('select-images', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Images & Videos', extensions: [
        'jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'jfi',
        'png', 'gif', 'bmp', 'dib',
        'webp', 'svg', 'svgz',
        'ico', 'cur',
        'tif', 'tiff',
        'heic', 'heif',
        'avif',
        'psd',
        'raw', 'arw', 'cr2', 'dng', 'nef', 'orf', 'rw2',
        'tga', 'targa',
        'wbmp',
        'xbm',
        'pcx',
        'mp4', 'webm', 'ogg', 'ogv',
        'mov', 'qt',
        'avi',
        'wmv',
        'mkv',
        'flv',
        'm4v',
        '3gp', '3g2',
        'mpeg', 'mpg', 'mpe',
        'ts',
        'mts', 'm2ts'
      ] }
    ]
  })
  return result.filePaths
})

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'multiSelections']
  })
  return result.filePaths
})

ipcMain.on('enter-fullscreen', () => {
  mainWindow?.setFullScreen(true)
})

ipcMain.on('exit-fullscreen', () => {
  mainWindow?.setFullScreen(false)
})

ipcMain.handle('get-images-from-folder', async (event, folderPath) => {
  const allExtensions = new Set([
    'jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'jfi',
    'png', 'gif', 'bmp', 'dib', 'webp', 'svg', 'svgz',
    'ico', 'cur', 'tif', 'tiff', 'heic', 'heif', 'avif',
    'psd', 'raw', 'arw', 'cr2', 'dng', 'nef', 'orf', 'rw2',
    'tga', 'targa', 'wbmp', 'xbm', 'pcx',
    'mp4', 'webm', 'ogg', 'ogv', 'mov', 'qt', 'avi',
    'wmv', 'mkv', 'flv', 'm4v', '3gp', '3g2',
    'mpeg', 'mpg', 'mpe', 'ts', 'mts', 'm2ts'
  ])
  const images = []
  let scanned = 0
  async function scanDirectory(dir) {
    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await scanDirectory(fullPath)
      } else if (entry.isFile()) {
        scanned++
        const ext = entry.name.split('.').pop().toLowerCase()
        if (allExtensions.has(ext)) images.push(fullPath)
      }
      if (scanned % 300 === 0) {
        try { event.sender.send('folder-scan-progress', { folder: dir, scanned, found: images.length }) } catch (e) {}
      }
    }
  }
  await scanDirectory(folderPath)
  return images
})

ipcMain.handle('db-get-all-images', () => {
  return db.getAllImages()
})

ipcMain.handle('clear-database', () => {
  return db.clearDatabase()
})

ipcMain.handle('generate-thumbnail', async (event, imagePath) => {
  return await generateThumbnail(imagePath)
})

ipcMain.handle('get-image-metadata', async (event, imagePath) => {
  try {
    const metadata = await sharp(imagePath).metadata()
    return {
      width: metadata.width || 0,
      height: metadata.height || 0,
      size: metadata.size || 0
    }
  } catch (err) {
    return { width: 0, height: 0, size: 0 }
  }
})

ipcMain.handle('repair-image-dimensions', async () => {
  const images = db.getAllImages()
  let repaired = 0
  for (const image of images) {
    if (image.width === 0 || image.height === 0) {
      try {
        if (fs.existsSync(image.path)) {
          const metadata = await sharp(image.path).metadata()
          if (metadata.width && metadata.height) {
            db.updateImage(image.id, { width: metadata.width, height: metadata.height })
            repaired++
          }
        }
      } catch (err) {
        // skip unreadable files
      }
    }
  }
  return repaired
})

ipcMain.handle('cleanup-missing-paths', async () => {
  let removedFolders = 0
  let removedImages = 0

  // 清理磁盘上不存在的文件夹
  const folders = db.getAllFolders()
  for (const folder of folders) {
    if (!fs.existsSync(folder.path)) {
      db.deleteFolder(folder.id)
      removedFolders++
    }
  }

  // 清理磁盘上不存在的图片
  const images = db.getAllImages()
  for (const image of images) {
    if (!fs.existsSync(image.path)) {
      db.deleteImage(image.id)
      removedImages++
    }
  }

  return { removedFolders, removedImages }
})

ipcMain.handle('get-thumbnail-path', (event, imagePath) => {
  const thumbnailPath = getThumbnailPath(imagePath)
  return fs.existsSync(thumbnailPath) ? thumbnailPath : null
})

ipcMain.on('get-thumbnail-path-sync', (event, imagePath) => {
  const thumbnailPath = getThumbnailPath(imagePath)
  event.returnValue = fs.existsSync(thumbnailPath) ? thumbnailPath : null
})

ipcMain.handle('generate-thumbnails-batch', async (event, imagePaths) => {
  const total = imagePaths.length
  const results = new Array(total)
  let next = 0
  let done = 0
  const worker = async () => {
    while (true) {
      const i = next++
      if (i >= total) break
      const thumbnailPath = await generateThumbnail(imagePaths[i])
      results[i] = { original: imagePaths[i], thumbnail: thumbnailPath }
      done++
      if (done % 5 === 0 || done === total) {
        try { event.sender.send('thumbnail-progress', { done, total }) } catch (e) {}
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(THUMB_CONCURRENCY, Math.max(1, total)) }, worker))
  return results
})

ipcMain.handle('gc-thumbnails', async () => gcOrphanThumbnails())

ipcMain.handle('get-thumbnail-dir', () => {
  return getThumbnailDir()
})

// 将浏览器不支持的格式（如TIFF）转为JPEG供预览显示
const browserUnsupportedExts = new Set(['tif', 'tiff', 'psd', 'raw', 'arw', 'cr2', 'dng', 'nef', 'orf', 'rw2', 'tga', 'targa', 'pcx', 'heic', 'heif', 'wbmp', 'xbm'])

ipcMain.handle('convert-for-preview', async (event, imagePath) => {
  const ext = path.extname(imagePath).slice(1).toLowerCase()
  if (!browserUnsupportedExts.has(ext)) {
    return null
  }

  const { subDir, previewPath } = getThumbPaths(imagePath)
  if (previewPath && fs.existsSync(previewPath)) return previewPath
  if (previewPath) {
    try {
      ensureDir(subDir)
      await sharp(imagePath)
        .rotate()
        .resize(PREVIEW_MAX, PREVIEW_MAX, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 88 })
        .toFile(previewPath)
      return previewPath
    } catch (err) { /* fall through to legacy thumbnail */ }
  }
  const thumb = getThumbnailPath(imagePath)
  return fs.existsSync(thumb) ? thumb : null
})

ipcMain.handle('set-thumbnail-dir', (event, newPath) => {
  return setThumbnailDir(newPath)
})

ipcMain.handle('open-thumbnail-dir', () => {
  const dir = getThumbnailDir()
  shell.openPath(dir)
  return dir
})

ipcMain.handle('delete-thumbnails-for-folder', (event, folderPath) => {
  // 根据文件夹路径计算 hash，删除对应的缩略图子目录
  const crypto = require('crypto')
  const folderHash = crypto.createHash('md5').update(folderPath).digest('hex')
  const subDir = path.join(getThumbnailDir(), folderHash)
  
  if (fs.existsSync(subDir)) {
    try {
      fs.rmSync(subDir, { recursive: true, force: true })
      return true
    } catch (err) {
      return false
    }
  }
  return true
})

ipcMain.handle('select-thumbnail-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择缩略图缓存位置',
    defaultPath: getThumbnailDir(),
    properties: ['openDirectory', 'createDirectory']
  })
  
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0]
  }
  return null
})

ipcMain.handle('db-add-image', (event, imageData) => {
  return db.addImage(imageData)
})

ipcMain.handle('db-add-folder', (event, folderPath, folderName, parentId) => {
  return db.addFolder(folderPath, folderName, parentId)
})

ipcMain.handle('get-sub-folders', async (event, parentPath) => {
  const subFolders = []
  try {
    const entries = await fs.promises.readdir(parentPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        subFolders.push({ path: path.join(parentPath, entry.name), name: entry.name })
      }
    }
  } catch (err) {
    console.error('Error reading subfolders:', err)
  }
  return subFolders
})

ipcMain.handle('has-media-files', async (event, folderPath) => {
  const allExtensions = new Set([
    'jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'jfi',
    'png', 'gif', 'bmp', 'dib', 'webp', 'svg', 'svgz',
    'ico', 'cur', 'tif', 'tiff', 'heic', 'heif', 'avif',
    'psd', 'raw', 'arw', 'cr2', 'dng', 'nef', 'orf', 'rw2',
    'tga', 'targa', 'wbmp', 'xbm', 'pcx',
    'mp4', 'webm', 'ogg', 'ogv', 'mov', 'qt', 'avi',
    'wmv', 'mkv', 'flv', 'm4v', '3gp', '3g2',
    'mpeg', 'mpg', 'mpe', 'ts', 'mts', 'm2ts'
  ])
  async function checkDirectory(dir) {
    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      return false
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (await checkDirectory(fullPath)) return true
      } else if (entry.isFile()) {
        const ext = entry.name.split('.').pop().toLowerCase()
        if (allExtensions.has(ext)) return true
      }
    }
    return false
  }
  return await checkDirectory(folderPath)
})

ipcMain.handle('db-update-image', (event, id, updates) => {
  return db.updateImage(id, updates)
})

ipcMain.handle('db-delete-image', (event, id) => {
  return db.deleteImage(id)
})

ipcMain.handle('db-get-scroll-position', () => {
  return db.getScrollPosition()
})

ipcMain.handle('db-save-scroll-position', (event, scrollTop, currentView, lastImageId) => {
  return db.saveScrollPosition(scrollTop, currentView, lastImageId)
})

ipcMain.handle('db-get-image-by-id', (event, id) => {
  return db.getImageById(id)
})

ipcMain.handle('db-get-setting', (event, key, defaultValue) => {
  return db.getSetting(key, defaultValue)
})

ipcMain.handle('db-set-setting', (event, key, value) => {
  return db.setSetting(key, value)
})

ipcMain.handle('db-add-temp-favorite', (event, path, name) => {
  return db.addTempFavorite(path, name)
})

ipcMain.handle('db-remove-temp-favorite', (event, path) => {
  return db.removeTempFavorite(path)
})

ipcMain.handle('db-get-all-temp-favorites', () => {
  return db.getAllTempFavorites()
})

ipcMain.handle('db-clear-temp-favorites', () => {
  return db.clearTempFavorites()
})

ipcMain.handle('delete-file', async (event, filePath) => {
  try {
    if (fs.existsSync(filePath)) {
      await shell.trashItem(filePath)
      return { success: true }
    }
    return { success: false, error: 'File not found' }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle('db-is-temp-favorite', (event, path) => {
  return db.isTempFavorite(path)
})

ipcMain.handle('show-context-menu', (event, imagePaths) => {
  const paths = Array.isArray(imagePaths) ? imagePaths : [imagePaths]
  const isMultiple = paths.length > 1
  
  const template = [
    {
      label: '打开图片位置',
      click: () => {
        shell.showItemInFolder(paths[0])
      }
    },
    { type: 'separator' },
    {
      label: isMultiple ? `复制 ${paths.length} 张图片` : '复制图片',
      click: async () => {
        const { clipboard, nativeImage } = require('electron')
        if (isMultiple) {
          const images = []
          for (const p of paths) {
            try {
              const img = nativeImage.createFromPath(p)
              if (!img.isEmpty()) {
                images.push(img)
              }
            } catch (e) {}
          }
          if (images.length > 0) {
            clipboard.writeImage(images[0])
          }
        } else {
          const img = nativeImage.createFromPath(paths[0])
          if (!img.isEmpty()) {
            clipboard.writeImage(img)
          }
        }
      }
    },
    {
      label: isMultiple ? `复制 ${paths.length} 个路径` : '复制图片路径',
      click: () => {
        const { clipboard } = require('electron')
        clipboard.writeText(paths.join('\n'))
      }
    }
  ]
  
  const menu = Menu.buildFromTemplate(template)
  menu.popup(BrowserWindow.fromWebContents(event.sender))
})

ipcMain.handle('copy-images', async (event, paths) => {
  try {
    const { clipboard, nativeImage } = require('electron')
    
    if (!paths || paths.length === 0) {
      return { success: false }
    }
    
    const fs = require('fs')
    const validPaths = paths.filter(p => fs.existsSync(p))
    
    if (validPaths.length === 0) {
      return { success: false }
    }
    
    if (validPaths.length === 1) {
      const img = nativeImage.createFromPath(validPaths[0])
      if (!img.isEmpty()) {
        clipboard.writeImage(img)
        return { success: true, count: 1 }
      }
    }
    
    // 对于多张图片，使用 PowerShell 复制文件到剪贴板
    const { exec } = require('child_process')
    const path = require('path')
    
    const filesArg = validPaths.map(p => `'${p.replace(/'/g, "''")}'`).join(', ')
    const psCommand = `Set-Clipboard -Path ${filesArg}`
    
    return new Promise((resolve) => {
      exec(`powershell -NoProfile -Command "${psCommand}"`, (error) => {
        if (error) {
          console.error('PowerShell copy error:', error)
          // 如果 PowerShell 失败，尝试复制第一张图片
          const img = nativeImage.createFromPath(validPaths[0])
          if (!img.isEmpty()) {
            clipboard.writeImage(img)
            resolve({ success: true, count: 1, fallback: true })
          } else {
            resolve({ success: false, error: error.message })
          }
        } else {
          resolve({ success: true, count: validPaths.length })
        }
      })
    })
  } catch (error) {
    console.error('Copy error:', error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('open-file-location', (event, filePath) => {
  shell.showItemInFolder(filePath)
})

ipcMain.handle('export-temp-favorites', async (event, files) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择导出位置',
    properties: ['openDirectory']
  })
  
  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, message: '取消选择' }
  }
  
  const destFolder = result.filePaths[0]
  let successCount = 0
  let failCount = 0
  
  for (const file of files) {
    try {
      const fileName = path.basename(file.path)
      const destPath = path.join(destFolder, fileName)
      
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(file.path, destPath)
        successCount++
      } else {
        const ext = path.extname(fileName)
        const baseName = path.basename(fileName, ext)
        let counter = 1
        let newDestPath
        
        do {
          newDestPath = path.join(destFolder, `${baseName}_${counter}${ext}`)
          counter++
        } while (fs.existsSync(newDestPath))
        
        fs.copyFileSync(file.path, newDestPath)
        successCount++
      }
    } catch (err) {
      console.error(`Failed to copy ${file.path}:`, err)
      failCount++
    }
  }
  
  return { 
    success: true, 
    successCount, 
    failCount,
    destFolder 
  }
})

ipcMain.handle('show-folder-context-menu', async (event, folderPath) => {
  return new Promise((resolve) => {
    const template = [
      {
        label: '删除文件夹记录',
        click: () => resolve('delete')
      },
      {
        label: '合并到其他文件夹',
        click: () => resolve('merge')
      }
    ]
    
    const menu = Menu.buildFromTemplate(template)
    menu.on('menu-will-close', () => {
      setTimeout(() => resolve(null), 100)
    })
    const win = BrowserWindow.fromWebContents(event.sender)
    menu.popup(win)
  })
})

ipcMain.handle('check-path-type', (event, filePath) => {
  try {
    const stats = fs.statSync(filePath)
    return stats.isDirectory() ? 'directory' : 'file'
  } catch (err) {
    return null
  }
})

ipcMain.handle('get-all-folders', async () => {
  const images = db.getAllImages()
  const folders = new Set()
  
  images.forEach(img => {
    const dir = path.dirname(img.path)
    folders.add(dir)
  })
  
  return Array.from(folders)
})

ipcMain.handle('scan-folder-for-new-images', async (event, folderPath) => {
  const allExtensions = new Set([
    'jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'jfi',
    'png', 'gif', 'bmp', 'dib', 'webp', 'svg', 'svgz',
    'ico', 'cur', 'tif', 'tiff', 'heic', 'heif', 'avif',
    'psd', 'raw', 'arw', 'cr2', 'dng', 'nef', 'orf', 'rw2',
    'tga', 'targa', 'wbmp', 'xbm', 'pcx',
    'mp4', 'webm', 'ogg', 'ogv', 'mov', 'qt', 'avi',
    'wmv', 'mkv', 'flv', 'm4v', '3gp', '3g2',
    'mpeg', 'mpg', 'mpe', 'ts', 'mts', 'm2ts'
  ])
  const allImages = db.getAllImages()
  const existingPaths = new Set(allImages.map(img => img.path))
  const newFiles = []
  async function scanDirectory(dir) {
    let entries
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await scanDirectory(fullPath)
      } else if (entry.isFile()) {
        const ext = path.extname(fullPath).slice(1).toLowerCase()
        if (allExtensions.has(ext) && !existingPaths.has(fullPath) && !db.isImageDeleted(fullPath)) {
          newFiles.push(fullPath)
        }
      }
    }
  }
  await scanDirectory(folderPath)
  return newFiles
})

ipcMain.handle('calculate-file-hash', async (event, filePath) => {
  const crypto = require('crypto')
  return new Promise((resolve) => {
    try {
      const hash = crypto.createHash('md5')
      const stream = fs.createReadStream(filePath)
      
      stream.on('data', (data) => {
        hash.update(data)
      })
      
      stream.on('end', () => {
        resolve(hash.digest('hex'))
      })
      
      stream.on('error', () => {
        resolve(null)
      })
    } catch (e) {
      resolve(null)
    }
  })
})

ipcMain.handle('get-file-stats', (event, filePath) => {
  try {
    const stats = fs.statSync(filePath)
    return {
      size: stats.size,
      mtime: stats.mtime.toISOString()
    }
  } catch (e) {
    return null
  }
})

ipcMain.handle('add-monitored-folder', (event, folderPath, folderName) => {
  return db.addMonitoredFolder(folderPath, folderName)
})

ipcMain.handle('remove-monitored-folder', (event, folderPath) => {
  db.removeMonitoredFolder(folderPath)
  return true
})

ipcMain.handle('get-all-monitored-folders', async () => {
  return db.getAllMonitoredFolders()
})

ipcMain.handle('is-monitored-folder', (event, folderPath) => {
  return db.isMonitoredFolder(folderPath)
})

ipcMain.handle('db-get-folder-by-path', (event, folderPath) => {
  return db.getFolderByPath(folderPath)
})

ipcMain.handle('db-get-folder-by-id', (event, folderId) => {
  return db.getFolderById(folderId)
})

ipcMain.handle('db-get-all-folders', () => {
  return db.getAllFolders()
})

ipcMain.handle('db-get-child-folders', (event, parentId) => {
  return db.getChildFolders(parentId)
})

ipcMain.handle('db-get-root-folders', () => {
  return db.getRootFolders()
})

ipcMain.handle('db-delete-folder', (event, folderId) => {
  db.deleteFolder(folderId)
  return true
})

ipcMain.handle('db-add-image-to-folder', (event, imageId, folderId) => {
  return db.addImageToFolder(imageId, folderId)
})

ipcMain.handle('db-remove-image-from-folder', (event, imageId, folderId) => {
  db.removeImageFromFolder(imageId, folderId)
  return true
})

ipcMain.handle('db-get-images-in-folder', (event, folderId) => {
  return db.getImagesInFolder(folderId)
})

ipcMain.handle('db-get-folders-for-image', (event, imageId) => {
  return db.getFoldersForImage(imageId)
})

ipcMain.handle('db-move-images-between-folders', (event, sourceFolderId, destFolderId) => {
  db.moveImagesBetweenFolders(sourceFolderId, destFolderId)
  return true
})

ipcMain.handle('db-rename-folder', (event, folderId, newName) => {
  return db.renameFolder(folderId, newName)
})

ipcMain.handle('db-update-folder-parent', (event, folderId, parentId) => {
  return db.updateFolderParent(folderId, parentId)
})
