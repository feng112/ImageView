let images = []
let tempFavorites = []
let currentView = 'grid'
let currentNavView = 'all'
let currentFolder = null
let currentSortBy = 'date-desc' // 当前排序方式
let lastFolderView = null
let sidebarVisible = true
let selectedImages = new Set()
let currentPreviewIndex = 0
let previewImageList = [] // 预览用的图片列表，按视觉顺序排列
let fullscreenZoom = 1
let previewZoom = 1
let gridColumnCount = 5
let lastViewedImageId = null
let isRestoringPosition = false
let enteredFullscreenFromPreview = false
let justEnteredFullscreen = false
let folderSelectMode = false
let selectedFolders = new Set()
let lastSelectedFolderPath = null
let draggedFolderPath = null
let imageFolderMap = new Map()
let fullscreenImageOffsetX = 0
let fullscreenImageOffsetY = 0
let isFullscreenDragging = false
let fullscreenRafPending = false
let fullscreenDragStartX = 0
let fullscreenDragStartY = 0
let fullscreenDragStartOffsetX = 0
let fullscreenDragStartOffsetY = 0

let visibleStart = 0
let visibleEnd = 50
const BATCH_SIZE = 50
let isLoadingMore = false

// ---------- 虚拟滚动（只挂载视口附近的卡片）----------
const VIRTUAL_BUFFER_TOP_PX = 1200
const VIRTUAL_BUFFER_BOTTOM_PX = 3600
const PREWARM_AHEAD_PX = 6000
const MOUNT_PER_FRAME = 12
const LIST_ROW_HEIGHT = 100
const LIST_ROW_GAP = 8
let virtualLayout = { items: [], order: [], totalHeight: 0, mode: 'grid' }
const mountedCards = new Map() // index -> card element
let virtualUpdateScheduled = false
const prewarmedPaths = new Set()
const preloadRefs = new Map()
const MAX_PRELOAD_REFS = 60

function rememberPreload(imagePath, img) {
  preloadRefs.set(imagePath, img)
  if (preloadRefs.size > MAX_PRELOAD_REFS) {
    const first = preloadRefs.keys().next().value
    preloadRefs.delete(first)
  }
}

function preloadToMemory(imagePath, thumbPath) {
  try {
    const im = new Image()
    im.decoding = 'async'
    im.src = toFileUrl(thumbPath)
    rememberPreload(imagePath, im)
  } catch (e) { /* ignore */ }
}

// ---- 缩略图异步解析（不走 sendSync，避免滚动时卡主线程）----
async function getThumbPathAsync(imagePath) {
  if (thumbnailCache.has(imagePath)) return thumbnailCache.get(imagePath)
  let p = null
  try { p = await window.electronAPI.getThumbnailPath(imagePath) } catch (e) {}
  if (p) thumbnailCache.set(imagePath, p)
  return p
}

function queueGenerateThumbnail(imagePath) {
  return new Promise((resolve) => {
    thumbnailQueue.push(async () => {
      if (thumbnailCache.has(imagePath)) { resolve(thumbnailCache.get(imagePath)); return }
      let result = null
      try { result = await window.electronAPI.generateThumbnail(imagePath) } catch (e) {}
      if (result) thumbnailCache.set(imagePath, result)
      resolve(result || null)
    })
    processThumbnailQueue()
  })
}

// 提前把滚动前方的缩略图准备好并解码进内存，滚到时直接显示（全异步，不阻塞滚动）
function prewarmThumbnails() {
  const wrapper = document.querySelector('.content-wrapper')
  if (!wrapper) return
  const scrollTop = wrapper.scrollTop
  const viewH = wrapper.clientHeight || 800
  const maxY = scrollTop + viewH + PREWARM_AHEAD_PX
  const minY = scrollTop - VIRTUAL_BUFFER_TOP_PX
  const order = virtualLayout.order
  if (!order.length) return

  let lo = 0, hi = order.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (order[mid].y < minY) lo = mid + 1
    else hi = mid
  }
  let start = lo
  while (start > 0 && order[start - 1].y + order[start - 1].h >= minY) start--

  for (let k = start; k < order.length; k++) {
    const it = order[k]
    if (it.y > maxY) break
    const img = previewImageList[it.index]
    if (!img || isVideo(img.path)) continue
    if (thumbnailCache.has(img.path) || prewarmedPaths.has(img.path)) continue
    prewarmedPaths.add(img.path)

    getThumbPathAsync(img.path).then((p) => {
      if (p) {
        preloadToMemory(img.path, p)
        return
      }
      if (thumbnailCache.has(img.path)) return
      queueGenerateThumbnail(img.path).then((result) => {
        if (result) preloadToMemory(img.path, result)
        else prewarmedPaths.delete(img.path)
      })
    }).catch(() => { prewarmedPaths.delete(img.path) })
  }
}

const videoExtensions = ['mp4', 'webm', 'ogg', 'ogv', 'mov', 'qt', 'avi', 'wmv', 'mkv', 'flv', 'm4v', '3gp', '3g2', 'mpeg', 'mpg', 'mpe', 'ts', 'mts', 'm2ts']

function showConfirmDialog(title, message) {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirm-modal')
    const titleEl = document.getElementById('confirm-modal-title')
    const messageEl = document.getElementById('confirm-modal-message')
    const okBtn = document.getElementById('confirm-modal-ok')
    const cancelBtn = document.getElementById('confirm-modal-cancel')
    
    titleEl.textContent = title
    messageEl.textContent = message
    modal.classList.add('show')
    
    const handleOk = () => {
      modal.classList.remove('show')
      okBtn.removeEventListener('click', handleOk)
      cancelBtn.removeEventListener('click', handleCancel)
      resolve(true)
    }
    
    const handleCancel = () => {
      modal.classList.remove('show')
      okBtn.removeEventListener('click', handleOk)
      cancelBtn.removeEventListener('click', handleCancel)
      resolve(false)
    }
    
    okBtn.addEventListener('click', handleOk)
    cancelBtn.addEventListener('click', handleCancel)
  })
}

function showToast(message, duration = 1500) {
  const container = document.getElementById('toast-container')
  const toast = document.createElement('div')
  toast.className = 'toast'
  toast.textContent = message
  container.appendChild(toast)
  
  setTimeout(() => {
    toast.classList.add('fade-out')
    setTimeout(() => {
      container.removeChild(toast)
    }, 300)
  }, duration)
}

function showThumbnailLocationDialog(currentPath) {
  return new Promise((resolve) => {
    const modal = document.createElement('div')
    modal.className = 'confirm-modal show'
    modal.innerHTML = `
      <div class="confirm-modal-content" style="min-width: 450px;">
        <div class="confirm-modal-header">
          <span class="confirm-modal-title">缩略图缓存位置</span>
        </div>
        <div class="confirm-modal-body">
          <p style="margin-bottom: 12px; color: var(--text-secondary);">当前缓存位置：</p>
          <p style="word-break: break-all; background: var(--bg-dark); padding: 8px 12px; border-radius: 4px; font-size: 12px; margin-bottom: 16px;">${currentPath}</p>
          <p style="font-size: 12px; color: var(--text-muted);">提示：更改缓存位置后，需要重新生成缩略图</p>
        </div>
        <div class="confirm-modal-footer" style="display: flex; gap: 10px; justify-content: flex-end;">
          <button class="action-btn" id="thumbnail-open-btn">打开位置</button>
          <button class="action-btn" id="thumbnail-change-btn">更改位置</button>
          <button class="action-btn" id="thumbnail-close-btn">关闭</button>
        </div>
      </div>
    `
    
    document.body.appendChild(modal)
    
    const openBtn = modal.querySelector('#thumbnail-open-btn')
    const changeBtn = modal.querySelector('#thumbnail-change-btn')
    const closeBtn = modal.querySelector('#thumbnail-close-btn')
    
    openBtn.addEventListener('click', () => {
      document.body.removeChild(modal)
      resolve('open')
    })
    
    changeBtn.addEventListener('click', () => {
      document.body.removeChild(modal)
      resolve('change')
    })
    
    closeBtn.addEventListener('click', () => {
      document.body.removeChild(modal)
      resolve(null)
    })
  })
}

function updateSplashProgress(progress, status) {
  const progressFill = document.getElementById('splash-progress-fill')
  const statusEl = document.getElementById('splash-status')
  
  if (progressFill) {
    progressFill.style.width = `${progress}%`
  }
  if (statusEl) {
    statusEl.textContent = status
  }
}

function hideSplash() {
  const splash = document.getElementById('splash-screen')
  const appContainer = document.getElementById('app-container')
  
  if (splash) {
    splash.classList.add('fade-out')
    setTimeout(() => {
      splash.style.display = 'none'
    }, 300)
  }
  
  if (appContainer) {
    appContainer.style.display = 'flex'
    // 容器显示后再按真实宽度重排一次（初始化时容器是隐藏的）
    requestAnimationFrame(() => {
      try { updateViewMode() } catch (e) {}
    })
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  updateSplashProgress(10, '正在初始化界面...')
  initEventListeners()
  
  updateSplashProgress(20, '正在加载图片数据...')
  
  try {
    await loadImagesFromDB()
    updateSplashProgress(40, '正在检查图片尺寸...')
    
    // 自动修复旧数据中缺失的宽高
    const needsRepair = images.some(img => img.width === 0 || img.height === 0)
    if (needsRepair) {
      const repaired = await window.electronAPI.repairImageDimensions()
      if (repaired > 0) {
        await loadImagesFromDB()
      }
    }
    
    updateSplashProgress(60, '正在加载文件夹结构...')
    
    renderFolderList()
    updateSplashProgress(70, '正在渲染图片...')
    
    renderImages()
    updateImageCount()
    
    updateSplashProgress(80, '正在加载设置...')
    
    await loadTempFavorites()
    await loadSettings()
    
    updateSplashProgress(90, '正在恢复滚动位置...')
    
    await restoreScrollPosition()
    updateTrashCount()
    updateTempFavoritesCount()
    
    updateSplashProgress(100, '加载完成!')
    
    setTimeout(() => {
      hideSplash()
    }, 300)
    
    setTimeout(() => {
      scanFoldersForNewImages()
    }, 2000)
  } catch (err) {
    updateSplashProgress(100, '加载完成!')
    setTimeout(() => {
      hideSplash()
    }, 300)
  }
})

async function loadImagesFromDB() {
  images = await window.electronAPI.dbGetAllImages()
  
  imageFolderMap.clear()
  
  const allFolders = await window.electronAPI.dbGetAllFolders()
  
  for (const folder of allFolders) {
    const folderImages = await window.electronAPI.dbGetImagesInFolder(folder.id)
    for (const img of folderImages) {
      imageFolderMap.set(img.id, folder.path)
    }
  }
}

async function loadTempFavorites() {
  tempFavorites = await window.electronAPI.dbGetAllTempFavorites()
}

function isVideo(filePath) {
  const ext = filePath.split('.').pop().toLowerCase()
  return videoExtensions.includes(ext)
}

function needsBrowserConversion(filePath) {
  const ext = filePath.split('.').pop().toLowerCase()
  const unsupportedExts = ['tif', 'tiff', 'psd', 'raw', 'arw', 'cr2', 'dng', 'nef', 'orf', 'rw2', 'tga', 'targa', 'pcx', 'heic', 'heif', 'avif', 'wbmp', 'xbm']
  return unsupportedExts.includes(ext)
}

async function loadSettings() {
  const savedColumnCount = await window.electronAPI.dbGetSetting('gridColumnCount', '5')
  gridColumnCount = parseInt(savedColumnCount, 10)
}

function initEventListeners() {
  document.getElementById('minimize-btn').addEventListener('click', () => {
    window.electronAPI.minimizeWindow()
  })

  document.getElementById('maximize-btn').addEventListener('click', () => {
    window.electronAPI.maximizeWindow()
  })

  document.getElementById('close-btn').addEventListener('click', async () => {
    await saveScrollPosition()
    window.electronAPI.closeWindow()
  })

  initDragDropListeners()

  document.getElementById('import-btn').addEventListener('click', () => {
    if (currentNavView === 'temp-favorites') {
      exportTempFavorites()
    } else {
      importImages()
    }
  })

  document.getElementById('import-folder-btn').addEventListener('click', () => {
    if (currentNavView === 'temp-favorites') {
      clearTempFavorites()
    } else {
      importFolder()
    }
  })

  document.querySelectorAll('.nav-tab').forEach(item => {
    item.addEventListener('click', async (e) => {
      e.preventDefault()
      await saveScrollPosition()
      document.querySelectorAll('.nav-tab').forEach(i => i.classList.remove('active'))
      item.classList.add('active')
      
      const newView = item.dataset.view
      
      if (currentFolder && currentNavView === 'folder' && newView !== 'folder') {
        lastFolderView = currentFolder
      }
      
      currentNavView = newView
      currentFolder = null
      
      renderFolderList()
      renderImages()
      updateNavigation()
    })
  })

  document.getElementById('back-to-folder').addEventListener('click', () => {
    if (lastFolderView) {
      currentFolder = lastFolderView
      currentNavView = 'folder'
      lastFolderView = null
      renderFolderList()
      renderImages()
      updateNavigation()
    } else {
      currentFolder = null
      currentNavView = 'all'
      const allTab = document.querySelector('.nav-tab[data-view="all"]')
      if (allTab) {
        document.querySelectorAll('.nav-tab').forEach(i => i.classList.remove('active'))
        allTab.classList.add('active')
      }
      renderFolderList()
      renderImages()
      updateNavigation()
    }
  })

  document.querySelectorAll('.view-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'))
      btn.classList.add('active')
      currentView = btn.dataset.view
      updateViewMode()
    })
  })

  const sortSelect = document.getElementById('sort-select')
  if (sortSelect) {
    sortSelect.addEventListener('change', (e) => {
      sortImages(e.target.value)
    })
  }

  initPreviewListeners()
  initFullscreenListeners()
  initTrashListeners()
  initTempFavoriteShortcut()
  initContextMenu()
  initScrollListener()
  initGridZoomListener()
  initSettingsDropdown()
  initFolderSelectMode()
  initGlobalShortcuts()
}

function initSettingsDropdown() {
  const settingsBtn = document.getElementById('settings-btn')
  const settingsMenu = document.getElementById('settings-dropdown-menu')
  const shortcutsMenuItem = document.getElementById('shortcuts-menu-item')
  const shortcutsModal = document.getElementById('shortcuts-modal')
  const shortcutsClose = document.getElementById('shortcuts-close')
  
  if (settingsBtn && settingsMenu) {
    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      settingsMenu.classList.toggle('show')
    })
    
    document.addEventListener('click', (e) => {
      if (!settingsBtn.contains(e.target) && !settingsMenu.contains(e.target)) {
        settingsMenu.classList.remove('show')
      }
    })
  }
  
  if (shortcutsMenuItem) {
    shortcutsMenuItem.addEventListener('click', (e) => {
      e.preventDefault()
      settingsMenu.classList.remove('show')
      if (shortcutsModal) {
        shortcutsModal.classList.add('show')
      }
    })
  }
  
  const clearDatabaseItem = document.getElementById('clear-database-item')
  if (clearDatabaseItem) {
    clearDatabaseItem.addEventListener('click', async (e) => {
      e.preventDefault()
      settingsMenu.classList.remove('show')
      
      const confirmed = await showConfirmDialog('清空数据库', '确定要清空数据库吗？这将删除所有图片记录和文件夹结构。')
      if (confirmed) {
        const doubleConfirmed = await showConfirmDialog('确认操作', '此操作不可恢复，确定要继续吗？')
        if (doubleConfirmed) {
          await window.electronAPI.clearDatabase()
          images = []
          imageFolderMap.clear()
          expandedFolders.clear()
          currentFolder = null
          renderFolderList()
          renderImages()
          updateImageCount()
          showToast('数据库已清空')
        }
      }
    })
  }
  
  const thumbnailLocationItem = document.getElementById('thumbnail-location-item')
  if (thumbnailLocationItem) {
    thumbnailLocationItem.addEventListener('click', async (e) => {
      e.preventDefault()
      settingsMenu.classList.remove('show')
      
      const currentDir = await window.electronAPI.getThumbnailDir()
      const action = await showThumbnailLocationDialog(currentDir)
      
      if (action === 'open') {
        await window.electronAPI.openThumbnailDir()
      } else if (action === 'change') {
        const newPath = await window.electronAPI.selectThumbnailDir()
        if (newPath) {
          await window.electronAPI.setThumbnailDir(newPath)
          thumbnailCache.clear()
          showToast(`缩略图缓存位置已更改为: ${newPath}`)
        }
      }
    })
  }
  
  if (shortcutsClose) {
    shortcutsClose.addEventListener('click', () => {
      if (shortcutsModal) {
        shortcutsModal.classList.remove('show')
      }
    })
  }
  
  if (shortcutsModal) {
    shortcutsModal.addEventListener('click', (e) => {
      if (e.target === shortcutsModal) {
        shortcutsModal.classList.remove('show')
      }
    })
  }
}

function initFolderSelectMode() {
  const selectModeBtn = document.getElementById('folder-select-mode-btn')
  const selectBar = document.getElementById('folder-select-bar')
  const deleteBtn = document.getElementById('folder-delete-selected-btn')
  const cancelBtn = document.getElementById('folder-cancel-select-btn')
  const selectCount = document.getElementById('folder-select-count')
  
  if (selectModeBtn) {
    selectModeBtn.addEventListener('click', () => {
      folderSelectMode = !folderSelectMode
      selectModeBtn.classList.toggle('active', folderSelectMode)
      selectBar.style.display = folderSelectMode ? 'flex' : 'none'
      
      if (!folderSelectMode) {
        selectedFolders.clear()
        updateFolderSelectCount()
      }
      
      renderFolderList()
    })
  }
  
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      if (selectedFolders.size === 0) return
      
      const confirmed = await showConfirmDialog('删除文件夹', `确定要删除选中的 ${selectedFolders.size} 个文件夹记录吗？`)
      if (!confirmed) return
      
      for (const folderPath of selectedFolders) {
        await deleteFolderRecords(folderPath)
      }
      
      selectedFolders.clear()
      folderSelectMode = false
      selectModeBtn.classList.remove('active')
      selectBar.style.display = 'none'
      updateFolderSelectCount()
      renderFolderList()
    })
  }
  
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      selectedFolders.clear()
      folderSelectMode = false
      selectModeBtn.classList.remove('active')
      selectBar.style.display = 'none'
      updateFolderSelectCount()
      renderFolderList()
    })
  }
}

function toggleFolderSelection(folderPath, shiftKey = false) {
  const folderList = document.getElementById('folder-list')
  const allFolderItems = Array.from(folderList.querySelectorAll('.folder-item[data-folder]'))
  
  if (shiftKey && lastSelectedFolderPath) {
    const lastIndex = allFolderItems.findIndex(item => item.dataset.folder === lastSelectedFolderPath)
    const currentIndex = allFolderItems.findIndex(item => item.dataset.folder === folderPath)
    
    if (lastIndex !== -1 && currentIndex !== -1) {
      const start = Math.min(lastIndex, currentIndex)
      const end = Math.max(lastIndex, currentIndex)
      
      for (let i = start; i <= end; i++) {
        const path = allFolderItems[i].dataset.folder
        selectedFolders.add(path)
      }
    }
  } else {
    if (selectedFolders.has(folderPath)) {
      selectedFolders.delete(folderPath)
    } else {
      selectedFolders.add(folderPath)
    }
    lastSelectedFolderPath = folderPath
  }
  
  updateFolderSelectCount()
  
  allFolderItems.forEach(item => {
    const path = item.dataset.folder
    const isSelected = selectedFolders.has(path)
    item.classList.toggle('selected', isSelected)
    const checkbox = item.querySelector('.folder-checkbox')
    if (checkbox) {
      checkbox.classList.toggle('checked', isSelected)
      checkbox.innerHTML = isSelected ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>' : ''
    }
  })
}

function updateFolderSelectCount() {
  const selectCount = document.getElementById('folder-select-count')
  if (selectCount) {
    selectCount.textContent = `已选择 ${selectedFolders.size} 个`
  }
}

function initGridZoomListener() {
  const contentWrapper = document.querySelector('.content-wrapper')
  contentWrapper.addEventListener('wheel', (e) => {
    if (e.ctrlKey) {
      e.preventDefault()
      if (e.deltaY < 0) {
        adjustGridColumn(-1)
      } else {
        adjustGridColumn(1)
      }
    }
  })

  // 窗口大小变化时重新布局
  let resizeTimer = null
  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      updateViewMode()
    }, 200)
  })

  // 点击空白区域取消选中
  contentWrapper.addEventListener('click', (e) => {
    if (!e.target.closest('.image-card')) {
      clearSelection()
    }
  })

  // 点击侧边栏/标题栏取消选中
  document.querySelector('.sidebar').addEventListener('click', () => clearSelection())
  document.querySelector('.title-bar').addEventListener('click', (e) => {
    if (!e.target.closest('button')) clearSelection()
  })
}

function adjustGridColumn(delta) {
  gridColumnCount = Math.max(1, Math.min(10, gridColumnCount + delta))
  window.electronAPI.dbSetSetting('gridColumnCount', gridColumnCount.toString())
  updateViewMode()
}

function updateGridColumnWidth() {
  // 瀑布流布局不再需要 CSS 变量，宽度由 JS 计算
}

// 瀑布流布局：计算每张卡片的绝对位置
const MASONRY_GAP = 16
let masonryColumns = []

function layoutMasonry() {
  const grid = document.getElementById('image-grid')
  if (!grid) return
  if (currentView === 'list') return
  
  const gridWidth = grid.clientWidth
  if (gridWidth <= 0) return
  
  // 计算每列宽度
  const totalGap = (gridColumnCount - 1) * MASONRY_GAP
  const cardWidth = (gridWidth - totalGap) / gridColumnCount
  
  // 初始化列高度数组
  masonryColumns = new Array(gridColumnCount).fill(0)
  
  const cards = grid.querySelectorAll('.image-card')
  
  cards.forEach((card) => {
    // 先设置宽度，让浏览器计算高度
    card.style.width = `${cardWidth}px`
  })
  
  // 强制回流以获取正确的 offsetHeight
  grid.offsetHeight
  
  cards.forEach((card) => {
    // 找到最短的列
    const minHeight = Math.min(...masonryColumns)
    const colIndex = masonryColumns.indexOf(minHeight)
    
    // 计算位置
    const left = colIndex * (cardWidth + MASONRY_GAP)
    const top = masonryColumns[colIndex]
    
    card.style.left = `${left}px`
    card.style.top = `${top}px`
    
    // 获取卡片实际高度
    const cardHeight = card.offsetHeight
    masonryColumns[colIndex] += cardHeight + MASONRY_GAP
  })
  
  // 设置网格容器高度
  const maxHeight = Math.max(...masonryColumns)
  grid.style.height = `${maxHeight}px`
  
  // 定位 loader 到底部
  const loader = document.getElementById('load-more-loader')
  if (loader) {
    loader.style.position = 'absolute'
    loader.style.top = `${maxHeight + MASONRY_GAP}px`
    loader.style.left = '0'
    loader.style.width = '100%'
    grid.style.height = `${maxHeight + 60}px`
  }
}

// 监听图片加载完成后重新布局
function setupMasonryRelayout() {
  // 宽度/高度已由数据（宽高比）预先算好，图片加载完不需要再全量重排
}

// 在 DOMContentLoaded 后初始化瀑布流
document.addEventListener('DOMContentLoaded', () => {
  setupMasonryRelayout()
})

function initScrollListener() {
  const contentWrapper = document.querySelector('.content-wrapper')
  const debouncedSave = debounce(saveScrollPosition, 500)
  contentWrapper.addEventListener('scroll', () => {
    if (!isRestoringPosition) {
      debouncedSave()
    }
    scheduleVirtualUpdate()
  })
}

function initContextMenu() {
  const grid = document.getElementById('image-grid')
  
  grid.addEventListener('contextmenu', async (e) => {
    const card = e.target.closest('.image-card')
    if (card) {
      e.preventDefault()
      const imageId = parseFloat(card.dataset.id)
      const image = images.find(img => img.id === imageId)
      if (image) {
        if (selectedImages.size > 1 && selectedImages.has(imageId)) {
          const paths = Array.from(selectedImages).map(id => {
            const img = images.find(i => i.id === id)
            return img ? img.path : null
          }).filter(Boolean)
          await window.electronAPI.showContextMenu(paths)
        } else {
          await window.electronAPI.showContextMenu(image.path)
        }
      }
    }
  })
}

function initPreviewListeners() {
  const previewModal = document.getElementById('preview-modal')
  const fullscreenModal = document.getElementById('fullscreen-modal')
  const previewImage = document.getElementById('preview-image')
  const previewContent = document.querySelector('.preview-content')
  const previewContainer = document.querySelector('.preview-image-container')
  
  const previewClose = document.getElementById('preview-close')
  const previewPrev = document.getElementById('preview-prev')
  const previewNext = document.getElementById('preview-next')
  const previewFullscreen = document.getElementById('preview-fullscreen')
  const previewDelete = document.getElementById('preview-delete')
  const previewFavorite = document.getElementById('preview-favorite')
  const previewVideo = document.getElementById('preview-video')
  if (previewVideo) {
    releaseVideoFocus(previewVideo)
    // 点过进度条后焦点在 video/controls 上，空格被控件自己吃掉；在捕获阶段拦下来统一处理
    previewVideo.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault()
        e.stopPropagation()
        toggleVideoPlayback()
      }
    }, true)
  }
  
  if (previewClose) previewClose.addEventListener('click', (e) => { e.stopPropagation(); closePreview() })
  if (previewPrev) previewPrev.addEventListener('click', (e) => { e.stopPropagation(); navigatePreview(-1) })
  if (previewNext) previewNext.addEventListener('click', (e) => { e.stopPropagation(); navigatePreview(1) })
  if (previewFullscreen) previewFullscreen.addEventListener('click', (e) => { e.stopPropagation(); openFullscreenFromPreview() })
  if (previewDelete) previewDelete.addEventListener('click', (e) => { e.stopPropagation(); moveToTrashFromPreview() })
  if (previewFavorite) previewFavorite.addEventListener('click', (e) => { e.stopPropagation(); togglePreviewFavorite() })

  if (previewContent) {
    let isDragging = false
    let previewRafPending = false
    let dragStartX = 0
    let dragStartY = 0
    let imageOffsetX = 0
    let imageOffsetY = 0
    let dragStartOffsetX = 0
    let dragStartOffsetY = 0
    
    previewContent.addEventListener('click', (e) => {
      if (isDragging) return
      // 放大状态下不响应点击切换图片
      if (previewZoom > 1) return
      // 点视频区域（含控件/进度条）或按钮时，不触发左右切换
      if (e.target && e.target.closest && (e.target.closest('video') || e.target.closest('button'))) return
      const rect = previewContent.getBoundingClientRect()
      const clickX = e.clientX - rect.left
      const width = rect.width
      
      if (clickX < width / 3) {
        navigatePreview(-1)
      } else if (clickX > width * 2 / 3) {
        navigatePreview(1)
      }
    })

    previewContent.addEventListener('mousedown', (e) => {
      if (e.button === 0 && previewZoom > 1) {
        isDragging = true
        dragStartX = e.clientX
        dragStartY = e.clientY
        dragStartOffsetX = imageOffsetX
        dragStartOffsetY = imageOffsetY
        previewImage.style.cursor = 'grabbing'
        e.preventDefault()
      }
    })

    document.addEventListener('mousemove', (e) => {
      if (isDragging) {
        const dx = e.clientX - dragStartX
        const dy = e.clientY - dragStartY
        imageOffsetX = dragStartOffsetX + dx / previewZoom
        imageOffsetY = dragStartOffsetY + dy / previewZoom
        if (!previewRafPending) {
          previewRafPending = true
          requestAnimationFrame(() => {
            previewImage.style.transform = `scale(${previewZoom}) translate3d(${imageOffsetX}px, ${imageOffsetY}px, 0)`
            previewRafPending = false
          })
        }
      }
    })

    document.addEventListener('mouseup', () => {
      if (isDragging) {
        isDragging = false
        previewImage.style.cursor = 'grab'
      }
    })

    previewContent.addEventListener('wheel', (e) => {
      e.preventDefault()
      const delta = e.deltaY > 0 ? -0.1 : 0.1
      const oldZoom = previewZoom
      const newZoom = Math.max(1, Math.min(5, previewZoom + delta))
      
      if (newZoom === 1) {
        previewZoom = 1
        imageOffsetX = 0
        imageOffsetY = 0
        previewImage.style.transform = 'scale(1)'
        previewImage.style.cursor = 'default'
      } else {
        // 以鼠标位置为中心缩放：保持鼠标指向的图片点不变
        const rect = previewImage.getBoundingClientRect()
        const centerX = rect.left + rect.width / 2
        const centerY = rect.top + rect.height / 2
        const mouseX = e.clientX - centerX
        const mouseY = e.clientY - centerY
        
        // 当前鼠标指向的图片坐标（translate前的偏移）
        const imgX = mouseX / oldZoom - imageOffsetX
        const imgY = mouseY / oldZoom - imageOffsetY
        
        // 缩放后保持同一图片点在鼠标下
        imageOffsetX = mouseX / newZoom - imgX
        imageOffsetY = mouseY / newZoom - imgY
        
        previewZoom = newZoom
        previewImage.style.transform = `scale(${previewZoom}) translate3d(${imageOffsetX}px, ${imageOffsetY}px, 0)`
        previewImage.style.cursor = 'grab'
      }
    })
  }

  if (previewModal) {
    previewModal.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        e.preventDefault()
      }
    })
  }

  if (previewImage) {
    previewImage.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault()
      }
    })

    previewImage.addEventListener('wheel', (e) => {
      if (e.ctrlKey) {
        e.preventDefault()
        if (e.deltaY < 0) {
          zoomPreview(0.2)
        } else {
          zoomPreview(-0.2)
        }
      }
    })
  }

  if (previewContent) {
    previewContent.addEventListener('contextmenu', async (e) => {
      e.preventDefault()
      const image = previewImageList[currentPreviewIndex]
      if (image) {
        await window.electronAPI.showContextMenu(image.path)
      }
    })
  }

  document.addEventListener('keydown', (e) => {
    if (!previewModal.classList.contains('show')) return
    if (fullscreenModal.classList.contains('show')) return
    
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault()
      togglePreviewFavorite()
      return
    }
    
    if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault()
      toggleTempFavoriteFromPreview()
      return
    }
    
    switch (e.key) {
      case 'ArrowLeft':
        navigatePreview(-1)
        break
      case 'ArrowRight':
        navigatePreview(1)
        break
      case 'Escape':
        closePreview()
        break
      case ' ':
        e.preventDefault()
        toggleVideoPlayback()
        break
      case '+':
      case '=':
        zoomPreview(0.2)
        break
      case '-':
        zoomPreview(-0.2)
        break
      case '0':
        resetPreviewZoom()
        break
      case 'f':
      case 'F':
        if (!e.ctrlKey) {
          e.preventDefault()
          openFullscreenFromPreview()
        }
        break
    }
  })
}

function initFullscreenListeners() {
  const fullscreenModal = document.getElementById('fullscreen-modal')
  const fullscreenImage = document.getElementById('fullscreen-image')
  const fullscreenVideo = document.getElementById('fullscreen-video')
  if (fullscreenVideo) {
    releaseVideoFocus(fullscreenVideo)
    fullscreenVideo.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault()
        e.stopPropagation()
        toggleVideoPlayback()
      }
    }, true)
  }
  
  document.getElementById('fullscreen-close').addEventListener('click', (e) => { e.stopPropagation(); closeFullscreen() })
  document.getElementById('fullscreen-prev').addEventListener('click', (e) => { e.stopPropagation(); navigateFullscreen(-1) })
  document.getElementById('fullscreen-next').addEventListener('click', (e) => { e.stopPropagation(); navigateFullscreen(1) })
  document.getElementById('fullscreen-zoom-in').addEventListener('click', (e) => { e.stopPropagation(); zoomFullscreen(0.2) })
  document.getElementById('fullscreen-zoom-out').addEventListener('click', (e) => { e.stopPropagation(); zoomFullscreen(-0.2) })
  document.getElementById('fullscreen-zoom-reset').addEventListener('click', (e) => { e.stopPropagation(); resetFullscreenZoom() })
  
  const fullscreenFavorite = document.getElementById('fullscreen-favorite')
  if (fullscreenFavorite) {
    fullscreenFavorite.addEventListener('click', (e) => { e.stopPropagation(); toggleFullscreenFavorite() })
  }

  fullscreenModal.addEventListener('click', (e) => {
    if (isFullscreenDragging) return
    // 放大状态下不响应点击切换图片
    if (fullscreenZoom > 1) return
    if (e.target === fullscreenModal || e.target === fullscreenImage || e.target.id === 'fullscreen-image') {
      const rect = fullscreenModal.getBoundingClientRect()
      const clickX = e.clientX - rect.left
      const width = rect.width
      
      if (clickX < width / 3) {
        navigateFullscreen(-1)
      } else if (clickX > width * 2 / 3) {
        navigateFullscreen(1)
      }
    }
  })

  fullscreenModal.addEventListener('dragover', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })

  fullscreenModal.addEventListener('drop', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })

  fullscreenImage.addEventListener('dragstart', (e) => {
    e.preventDefault()
  })

  fullscreenModal.addEventListener('mousedown', (e) => {
    if (e.button === 0 && fullscreenZoom > 1) {
      isFullscreenDragging = true
      fullscreenDragStartX = e.clientX
      fullscreenDragStartY = e.clientY
      fullscreenDragStartOffsetX = fullscreenImageOffsetX
      fullscreenDragStartOffsetY = fullscreenImageOffsetY
      fullscreenImage.style.cursor = 'grabbing'
      e.preventDefault()
    }
    if (e.button === 1) {
      e.preventDefault()
    }
  })

  document.addEventListener('mousemove', (e) => {
    if (isFullscreenDragging && fullscreenZoom > 1) {
      const dx = e.clientX - fullscreenDragStartX
      const dy = e.clientY - fullscreenDragStartY
      fullscreenImageOffsetX = fullscreenDragStartOffsetX + dx / fullscreenZoom
      fullscreenImageOffsetY = fullscreenDragStartOffsetY + dy / fullscreenZoom
      if (!fullscreenRafPending) {
        fullscreenRafPending = true
        requestAnimationFrame(() => {
          fullscreenImage.style.transform = `scale(${fullscreenZoom}) translate3d(${fullscreenImageOffsetX}px, ${fullscreenImageOffsetY}px, 0)`
          fullscreenRafPending = false
        })
      }
    }
  })

  document.addEventListener('mouseup', () => {
    if (isFullscreenDragging) {
      isFullscreenDragging = false
      fullscreenImage.style.cursor = 'grab'
    }
  })

  fullscreenModal.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      e.preventDefault()
    }
  })

  fullscreenModal.addEventListener('wheel', (e) => {
    e.preventDefault()
    const delta = e.deltaY > 0 ? -0.1 : 0.1
    const oldZoom = fullscreenZoom
    const newZoom = Math.max(0.5, Math.min(5, fullscreenZoom + delta))
    
    const img = document.getElementById('fullscreen-image')
    if (img) {
      // 以鼠标位置为中心缩放
      const rect = img.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2
      const mouseX = e.clientX - centerX
      const mouseY = e.clientY - centerY
      
      const imgX = mouseX / oldZoom - (fullscreenImageOffsetX || 0)
      const imgY = mouseY / oldZoom - (fullscreenImageOffsetY || 0)
      
      fullscreenImageOffsetX = mouseX / newZoom - imgX
      fullscreenImageOffsetY = mouseY / newZoom - imgY
      fullscreenZoom = newZoom
      
      img.style.transform = `scale(${fullscreenZoom}) translate3d(${fullscreenImageOffsetX}px, ${fullscreenImageOffsetY}px, 0)`
    }
  })

  fullscreenModal.addEventListener('contextmenu', async (e) => {
    e.preventDefault()
    const image = previewImageList[currentPreviewIndex]
    if (image) {
      await window.electronAPI.showContextMenu(image.path)
    }
  })

  document.addEventListener('keydown', (e) => {
    if (!fullscreenModal.classList.contains('show')) return
    if (justEnteredFullscreen) return
    
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault()
      togglePreviewFavorite()
      return
    }
    
    if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault()
      toggleTempFavoriteFromPreview()
      return
    }
    
    switch (e.key) {
      case 'ArrowLeft':
        navigateFullscreen(-1)
        break
      case 'ArrowRight':
        navigateFullscreen(1)
        break
      case 'Escape':
        closeFullscreen()
        break
      case ' ':
        e.preventDefault()
        toggleVideoPlayback()
        break
      case '+':
      case '=':
        zoomFullscreen(0.2)
        break
      case '-':
        zoomFullscreen(-0.2)
        break
      case '0':
        resetFullscreenZoom()
        break
    }
  })

  fullscreenImage.addEventListener('wheel', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const delta = e.deltaY > 0 ? -0.1 : 0.1
    const oldZoom = fullscreenZoom
    const newZoom = Math.max(0.5, Math.min(5, fullscreenZoom + delta))
    
    const img = document.getElementById('fullscreen-image')
    if (img) {
      const rect = img.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2
      const mouseX = e.clientX - centerX
      const mouseY = e.clientY - centerY
      
      const imgX = mouseX / oldZoom - (fullscreenImageOffsetX || 0)
      const imgY = mouseY / oldZoom - (fullscreenImageOffsetY || 0)
      
      fullscreenImageOffsetX = mouseX / newZoom - imgX
      fullscreenImageOffsetY = mouseY / newZoom - imgY
      fullscreenZoom = newZoom
      
      img.style.transform = `scale(${fullscreenZoom}) translate3d(${fullscreenImageOffsetX}px, ${fullscreenImageOffsetY}px, 0)`
    }
  })

  let edgeNavTimeout = null
  const edgeNavLeft = document.getElementById('fullscreen-edge-left')
  const edgeNavRight = document.getElementById('fullscreen-edge-right')

  fullscreenModal.addEventListener('mousemove', (e) => {
    const rect = fullscreenModal.getBoundingClientRect()
    const x = e.clientX - rect.left
    const width = rect.width
    const edgeSize = 100

    if (x < edgeSize) {
      if (edgeNavLeft) {
        edgeNavLeft.style.opacity = '1'
        edgeNavLeft.style.pointerEvents = 'auto'
      }
      if (edgeNavRight) {
        edgeNavRight.style.opacity = '0'
        edgeNavRight.style.pointerEvents = 'none'
      }
    } else if (x > width - edgeSize) {
      if (edgeNavRight) {
        edgeNavRight.style.opacity = '1'
        edgeNavRight.style.pointerEvents = 'auto'
      }
      if (edgeNavLeft) {
        edgeNavLeft.style.opacity = '0'
        edgeNavLeft.style.pointerEvents = 'none'
      }
    } else {
      if (edgeNavLeft) {
        edgeNavLeft.style.opacity = '0'
        edgeNavLeft.style.pointerEvents = 'none'
      }
      if (edgeNavRight) {
        edgeNavRight.style.opacity = '0'
        edgeNavRight.style.pointerEvents = 'none'
      }
    }
  })

  fullscreenModal.addEventListener('mouseleave', () => {
    if (edgeNavLeft) {
      edgeNavLeft.style.opacity = '0'
      edgeNavLeft.style.pointerEvents = 'none'
    }
    if (edgeNavRight) {
      edgeNavRight.style.opacity = '0'
      edgeNavRight.style.pointerEvents = 'none'
    }
  })

  if (edgeNavLeft) {
    edgeNavLeft.addEventListener('click', () => navigateFullscreen(-1))
  }
  if (edgeNavRight) {
    edgeNavRight.addEventListener('click', () => navigateFullscreen(1))
  }
}

function initTrashListeners() {
  document.getElementById('empty-trash-btn').addEventListener('click', emptyTrash)
  document.getElementById('restore-all-btn').addEventListener('click', restoreAllFromTrash)
  document.getElementById('clear-temp-favorites-btn').addEventListener('click', clearTempFavorites)
  document.getElementById('export-temp-favorites-btn').addEventListener('click', exportTempFavorites)
}

function initGlobalShortcuts() {
  document.addEventListener('keydown', (e) => {
    const previewModal = document.getElementById('preview-modal')
    const fullscreenModal = document.getElementById('fullscreen-modal')
    
    if (previewModal.classList.contains('show') || fullscreenModal.classList.contains('show')) return
    
    if (selectedImages.size > 0) {
      if (e.ctrlKey && (e.key === 'c' || e.key === 'C')) {
        e.preventDefault()
        copySelectedImages()
        return
      }
      
      if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault()
        toggleSelectedImagesFavorite()
        return
      }
      
      if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault()
        addSelectedImagesToTempFavorites()
        return
      }
      
      if (e.key === 'Delete') {
        e.preventDefault()
        moveSelectedImagesToTrash()
        return
      }
      
      if (e.key === 'Escape') {
        e.preventDefault()
        clearSelection()
        return
      }
    }
  })
}

async function copySelectedImages() {
  const selectedArray = Array.from(selectedImages)
  const paths = []
  
  for (const imageId of selectedArray) {
    const image = images.find(img => img.id === imageId)
    if (image) {
      paths.push(image.path)
    }
  }
  
  if (paths.length > 0) {
    const result = await window.electronAPI.copyImages(paths)
    if (result && result.success) {
      if (paths.length === 1) {
        showToast('已复制图片到剪贴板')
      } else {
        showToast(`已复制 ${paths.length} 张图片文件，可在文件管理器中粘贴`)
      }
    }
  }
}

function toggleSelectedImagesFavorite() {
  const selectedArray = Array.from(selectedImages)
  let favoriteCount = 0
  
  for (const imageId of selectedArray) {
    const image = images.find(img => img.id === imageId)
    if (image) {
      image.favorite = !image.favorite
      window.electronAPI.dbUpdateImage(imageId, { favorite: image.favorite })
      if (image.favorite) favoriteCount++
    }
  }
  
  renderImages()
  showToast(`已更新 ${selectedArray.length} 张图片的收藏状态`)
}

async function addSelectedImagesToTempFavorites() {
  const selectedArray = Array.from(selectedImages)
  let addedCount = 0
  
  for (const imageId of selectedArray) {
    const image = images.find(img => img.id === imageId)
    if (image) {
      const success = await window.electronAPI.dbAddTempFavorite(image.path, image.name)
      if (success) addedCount++
    }
  }
  
  await loadTempFavorites()
  updateTempFavoritesCount()
  showToast(`已添加 ${addedCount} 张图片到临时收藏`)
}

async function moveSelectedImagesToTrash() {
  const selectedArray = Array.from(selectedImages)
  
  for (const imageId of selectedArray) {
    const image = images.find(img => img.id === imageId)
    if (image) {
      image.trashed = true
      image.trashedAt = new Date().toISOString()
      await window.electronAPI.dbUpdateImage(imageId, {
        trashed: true,
        trashedAt: image.trashedAt
      })
    }
  }
  
  clearSelection()
  renderImages()
  updateTrashCount()
  showToast(`已移动 ${selectedArray.length} 张图片到回收站`)
}

function clearSelection() {
  selectedImages.clear()
  lastSelectedIndex = -1
  document.querySelectorAll('.image-card.selected').forEach(c => {
    c.classList.remove('selected')
    c.classList.remove('multi-selected')
  })
}

function updateNavigation() {
  const backBtn = document.getElementById('back-to-folder')
  
  document.querySelectorAll('.nav-tab').forEach(tab => tab.classList.remove('active'))
  
  if (currentNavView === 'folder') {
    const folderTab = document.querySelector('.nav-tab[data-view="folder"]')
    if (folderTab) folderTab.classList.add('active')
  }
  
  if (backBtn) {
    const shouldShowBack = lastFolderView || (currentNavView === 'folder' && currentFolder)
    backBtn.style.display = shouldShowBack ? 'flex' : 'none'
  }
}

function initDragDropListeners() {
  const appContainer = document.querySelector('.app-container')
  
  appContainer.addEventListener('dragover', async (e) => {
    if (draggedFolderPath) return
    e.preventDefault()
    e.stopPropagation()
    
    const items = e.dataTransfer.items
    let hasFolder = false
    
    for (const item of items) {
      if (item.kind === 'file') {
        const entry = item.webkitGetAsEntry && item.webkitGetAsEntry()
        if (entry && entry.isDirectory) {
          hasFolder = true
          break
        }
      }
    }
    
    if (hasFolder) {
      appContainer.classList.add('drag-over')
    } else {
      appContainer.classList.remove('drag-over')
    }
  })
  
  appContainer.addEventListener('dragleave', (e) => {
    if (draggedFolderPath) return
    e.preventDefault()
    e.stopPropagation()
    appContainer.classList.remove('drag-over')
  })
  
  appContainer.addEventListener('drop', async (e) => {
    if (draggedFolderPath) {
      return
    }
    e.preventDefault()
    e.stopPropagation()
    appContainer.classList.remove('drag-over')
    
    const files = e.dataTransfer.files
    if (files.length === 0) return
    
    let addedCount = 0
    
    for (const file of files) {
      const filePath = file.path
      
      const pathType = await window.electronAPI.checkPathType(filePath)
      
      if (pathType === 'directory') {
        const folderName = filePath.split(/[\\/]/).pop()
        await window.electronAPI.addMonitoredFolder(filePath, folderName)
        
        const rootFolderId = await window.electronAPI.dbAddFolder(filePath, folderName, null)
        
        // 先添加子文件夹（确保 parent_id 正确），再添加图片
        if (rootFolderId) {
          await addSubFolders(filePath, rootFolderId)
        }
        
        const folderImages = await window.electronAPI.getImagesFromFolder(filePath)
        for (const imgPath of folderImages) {
          if (await addImage(imgPath)) {
            addedCount++
          }
        }
      }
    }
    
    if (addedCount > 0) {
      await loadImagesFromDB()
      renderFolderList()
      renderImages()
      updateImageCount()
    }
  })
}

function initTempFavoriteShortcut() {
}

function debounce(func, wait) {
  let timeout
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout)
      func(...args)
    }
    clearTimeout(timeout)
    timeout = setTimeout(later, wait)
  }
}

async function importImages() {
  const filePaths = await window.electronAPI.selectImages()
  if (filePaths && filePaths.length > 0) {
    let addedCount = 0
    for (const filePath of filePaths) {
      if (await addImage(filePath)) {
        addedCount++
      }
    }
    await loadImagesFromDB()
    renderFolderList()
    renderImages()
    updateImageCount()
  }
}

async function importFolder() {
  const folderPaths = await window.electronAPI.selectFolder()
  if (folderPaths && folderPaths.length > 0) {
    const progressModal = document.getElementById('import-progress-modal')
    const progressCount = document.getElementById('import-progress-count')
    const progressFill = document.getElementById('import-progress-fill')
    const progressStatus = document.getElementById('import-progress-status')
    
    progressModal.classList.add('show')
    
    let totalAddedCount = 0
    
    for (let f = 0; f < folderPaths.length; f++) {
      const folderPath = folderPaths[f]
      progressStatus.textContent = `正在扫描文件夹 (${f + 1}/${folderPaths.length}): ${folderPath.split(/[\\/]/).pop()}`
      progressCount.textContent = '0 / 0'
      progressFill.style.width = '0%'
      
      const folderName = folderPath.split(/[\\/]/).pop()
      await window.electronAPI.addMonitoredFolder(folderPath, folderName)
      
      progressStatus.textContent = `正在创建文件夹结构 (${f + 1}/${folderPaths.length})...`
      const rootFolderId = await window.electronAPI.dbAddFolder(folderPath, folderName, null)
      
      if (rootFolderId) {
        await addSubFolders(folderPath, rootFolderId)
      }
      
      progressStatus.textContent = `正在获取图片列表 (${f + 1}/${folderPaths.length})...`
      const filePaths = await window.electronAPI.getImagesFromFolder(folderPath)
      
      if (filePaths && filePaths.length > 0) {
        let addedCount = 0
        const total = filePaths.length
        
        for (let i = 0; i < filePaths.length; i++) {
          const filePath = filePaths[i]
          progressStatus.textContent = `正在导入: ${filePath.split(/[\\/]/).pop()}`
          progressCount.textContent = `${i + 1} / ${total}`
          progressFill.style.width = `${((i + 1) / total) * 100}%`
          
          if (await addImage(filePath)) {
            addedCount++
          }
        }
        
        totalAddedCount += addedCount
      }
    }
    
    progressStatus.textContent = '正在刷新界面...'
    
    await loadImagesFromDB()
    renderFolderList()
    renderImages()
    updateImageCount()
    
    progressModal.classList.remove('show')
    showToast(`导入完成，共添加 ${totalAddedCount} 张图片`)
  }
}

async function addSubFolders(parentPath, parentId) {
  try {
    const subFolders = await window.electronAPI.getSubFolders(parentPath)
    
    for (const subFolder of subFolders) {
      const hasMediaFiles = await window.electronAPI.hasMediaFiles(subFolder.path)
      
      if (hasMediaFiles) {
        const folderId = await window.electronAPI.dbAddFolder(subFolder.path, subFolder.name, parentId)
        await addSubFolders(subFolder.path, folderId)
      }
    }
  } catch (err) {
    // Error adding subfolders
  }
}

const expandedFolders = new Set()

async function renderFolderList() {
  const folderList = document.getElementById('folder-list')
  const dbFolders = await window.electronAPI.dbGetAllFolders()
  
  if (dbFolders.length === 0) {
    folderList.innerHTML = '<div class="folder-empty">暂无文件夹</div>'
    return
  }
  
  const folderMap = new Map()
  dbFolders.forEach(f => {
    folderMap.set(f.id, { ...f, children: [] })
  })
  
  const rootFolders = []
  dbFolders.forEach(f => {
    if (f.parent_id) {
      const parent = folderMap.get(f.parent_id)
      if (parent) {
        parent.children.push(folderMap.get(f.id))
      } else {
        rootFolders.push(folderMap.get(f.id))
      }
    } else {
      rootFolders.push(folderMap.get(f.id))
    }
  })
  
  const totalCount = images.filter(img => !img.trashed).length
  let html = `
    <div class="folder-item ${currentFolder === null ? 'active' : ''}" data-folder="">
      <span class="folder-name">全部图片</span>
      <span class="folder-count">${totalCount}</span>
    </div>
  `
  
  function renderFolder(folder, depth) {
    const hasChildren = folder.children && folder.children.length > 0
    const isExpanded = expandedFolders.has(folder.id)
    const isActive = currentFolder === folder.path ? 'active' : ''
    const indent = depth * 16
    
    let result = `
      <div class="folder-item ${isActive}" data-folder="${folder.path}" data-folder-id="${folder.id}" style="padding-left: ${12 + indent}px">
        <span class="folder-name">${folder.name}</span>
        ${hasChildren ? `<span class="folder-expand ${isExpanded ? 'expanded' : ''}" data-folder-id="${folder.id}"><svg width="10" height="10" viewBox="0 0 10 10"><path d="${isExpanded ? 'M2 3L5 7L8 3' : 'M3 2L7 5L3 8'}" fill="currentColor"/></svg></span>` : ''}
      </div>
    `
    
    if (hasChildren) {
      result += `<div class="folder-children" data-parent-id="${folder.id}" style="display: ${isExpanded ? 'block' : 'none'};">`
      folder.children.sort((a, b) => a.name.localeCompare(b.name)).forEach(child => {
        result += renderFolder(child, depth + 1)
      })
      result += `</div>`
    }
    
    return result
  }
  
  rootFolders.sort((a, b) => a.name.localeCompare(b.name)).forEach(folder => {
    html += renderFolder(folder, 0)
  })
  
  folderList.innerHTML = html
  
  folderList.querySelectorAll('.folder-expand').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const folderId = parseInt(btn.dataset.folderId)
      const childContainer = folderList.querySelector(`.folder-children[data-parent-id="${folderId}"]`)
      
      if (childContainer) {
        const isHidden = childContainer.style.display === 'none'
        childContainer.style.display = isHidden ? 'block' : 'none'
        btn.classList.toggle('expanded', isHidden)
        
        if (isHidden) {
          expandedFolders.add(folderId)
        } else {
          expandedFolders.delete(folderId)
        }
      }
    })
  })
  
  folderList.querySelectorAll('.folder-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('.folder-expand')) return
      
      const folderPath = item.dataset.folder
      currentFolder = folderPath || null
      currentNavView = 'folder'
      renderFolderList()
      renderImages()
      updateImageCount()
      updateBackButton()
      updateNavHighlight()
    })
    
    item.addEventListener('contextmenu', async (e) => {
      e.preventDefault()
      const folderPath = item.dataset.folder
      const folderId = item.dataset.folderId
      
      if (folderPath && folderId) {
        const action = await window.electronAPI.showFolderContextMenu(folderPath)
        if (action === 'delete') {
          await deleteFolderRecords(folderPath, parseInt(folderId))
        }
      }
    })
  })
}

async function addImage(filePath) {
  const imageName = filePath.split(/[\\/]/).pop()
  
  // 读取图片宽高
  let width = 0, height = 0
  try {
    const metadata = await window.electronAPI.getImageMetadata(filePath)
    width = metadata.width || 0
    height = metadata.height || 0
  } catch (e) {}
  
  const id = await window.electronAPI.dbAddImage({
    name: imageName,
    path: filePath,
    size: '0 KB',
    sizeBytes: 0,
    width: width,
    height: height,
    dateAdded: new Date().toISOString(),
    favorite: false,
    trashed: false
  })
  
  if (id && typeof id === 'number' && id > 0) {
    const folderPath = getImageFolder(filePath)
    const folderName = folderPath.split(/[\\/]/).pop()
    
    let folderData = await window.electronAPI.dbGetFolderByPath(folderPath)
    
    if (!folderData) {
      // 查找父目录对应的文件夹记录，以设置正确的 parent_id
      let parentId = null
      const parentPath = folderPath.split(/[\\/]/).slice(0, -1).join(folderPath.includes('\\') ? '\\' : '/')
      if (parentPath && parentPath !== folderPath) {
        const parentFolder = await window.electronAPI.dbGetFolderByPath(parentPath)
        if (parentFolder) {
          parentId = parentFolder.id
        }
      }
      const folderId = await window.electronAPI.dbAddFolder(folderPath, folderName, parentId)
      if (folderId) {
        await window.electronAPI.dbAddImageToFolder(id, folderId)
      }
    } else {
      // 如果文件夹存在但 parent_id 为空，尝试补全
      if (!folderData.parent_id) {
        const parentPath = folderPath.split(/[\\/]/).slice(0, -1).join(folderPath.includes('\\') ? '\\' : '/')
        if (parentPath && parentPath !== folderPath) {
          const parentFolder = await window.electronAPI.dbGetFolderByPath(parentPath)
          if (parentFolder) {
            await window.electronAPI.dbUpdateFolderParent(folderData.id, parentFolder.id)
          }
        }
      }
      await window.electronAPI.dbAddImageToFolder(id, folderData.id)
    }
    
    return true
  }
  
  return false
}

function refreshPreviewImageList() {
  let filtered = images
  
  switch (currentNavView) {
    case 'all':
      previewImageList = filtered.filter(img => !img.trashed)
      break
    case 'recent':
      previewImageList = filtered.filter(img => !img.trashed).slice(-20)
      break
    case 'favorites':
      previewImageList = filtered.filter(img => !img.trashed && img.favorite)
      break
    case 'temp-favorites':
      previewImageList = tempFavorites.map(tf => {
        const img = images.find(i => i.path === tf.path)
        if (img) return img
        return {
          id: tf.id,
          name: tf.name,
          path: tf.path,
          size: '0 KB',
          sizeBytes: 0,
          width: 0,
          height: 0,
          dimensions: '0 x 0',
          dateAdded: tf.date_added,
          favorite: false,
          trashed: false,
          isTempFavorite: true
        }
      })
      break
    case 'folder':
      if (currentFolder) {
        const normalizedCurrentFolder = currentFolder.replace(/\\/g, '/')
        filtered = filtered.filter(img => {
          const folderPath = imageFolderMap.get(img.id)
          if (folderPath) {
            const normalizedFolderPath = folderPath.replace(/\\/g, '/')
            return normalizedFolderPath === normalizedCurrentFolder || normalizedFolderPath.startsWith(normalizedCurrentFolder + '/')
          }
          const imgFolder = getImageFolder(img.path)
          const normalizedImgFolder = imgFolder.replace(/\\/g, '/')
          return normalizedImgFolder === normalizedCurrentFolder || normalizedImgFolder.startsWith(normalizedCurrentFolder + '/')
        })
        previewImageList = filtered.filter(img => !img.trashed)
      } else {
        previewImageList = filtered.filter(img => !img.trashed)
      }
      break
    case 'trash':
      previewImageList = filtered.filter(img => img.trashed)
      break
    default:
      previewImageList = filtered.filter(img => !img.trashed)
  }
  
  // 统一排序：确保视觉顺序与索引一致
  sortPreviewImageList()
}

function sortPreviewImageList() {
  const [field, order] = currentSortBy.split('-')
  
  previewImageList.sort((a, b) => {
    let comparison = 0
    
    switch (field) {
      case 'date':
        comparison = new Date(a.dateAdded) - new Date(b.dateAdded)
        break
      case 'name':
        // 先按文件夹排序，再按文件名排序，确保同文件夹的图片连续
        const folderA = imageFolderMap.get(a.id) || getImageFolder(a.path)
        const folderB = imageFolderMap.get(b.id) || getImageFolder(b.path)
        const folderCmp = folderA.localeCompare(folderB)
        if (folderCmp !== 0) return folderCmp
        comparison = a.name.localeCompare(b.name)
        break
      case 'size':
        comparison = a.sizeBytes - b.sizeBytes
        break
      default:
        // 默认按文件夹+文件名排序
        const fA = imageFolderMap.get(a.id) || getImageFolder(a.path)
        const fB = imageFolderMap.get(b.id) || getImageFolder(b.path)
        const fCmp = fA.localeCompare(fB)
        if (fCmp !== 0) return fCmp
        comparison = a.name.localeCompare(b.name)
    }
    
    return order === 'asc' ? comparison : -comparison
  })
}

function getImageFolder(filePath) {
  const separator = filePath.includes('\\') ? '\\' : '/'
  const parts = filePath.split(/[\\/]/)
  if (parts.length > 1) {
    return parts.slice(0, -1).join(separator)
  }
  return filePath
}

async function deleteFolderRecords(folderPath, folderId) {
  const normalizedFolderPath = folderPath.replace(/\\/g, '/')
  
  const imagesInFolder = images.filter(img => {
    const normalizedPath = img.path.replace(/\\/g, '/')
    return normalizedPath.startsWith(normalizedFolderPath + '/')
  })
  
  // 收集该文件夹下所有图片所在的源目录，删除对应的缩略图缓存
  const sourceDirs = new Set()
  for (const img of imagesInFolder) {
    const lastSlash = Math.max(img.path.lastIndexOf('/'), img.path.lastIndexOf('\\'))
    const dir = lastSlash >= 0 ? img.path.substring(0, lastSlash) : img.path
    sourceDirs.add(dir)
    thumbnailCache.delete(img.path)
  }
  for (const dir of sourceDirs) {
    await window.electronAPI.deleteThumbnailsForFolder(dir)
  }
  
  if (imagesInFolder.length === 0) {
    const monitoredFolders = await window.electronAPI.getAllMonitoredFolders()
    const monitoredFolder = monitoredFolders.find(f => f.path === folderPath)
    
    if (monitoredFolder) {
      await window.electronAPI.removeMonitoredFolder(folderPath)
    }
    
    if (folderId) {
      await deleteFolderAndChildren(folderId)
    }
    
    await loadImagesFromDB()
    renderFolderList()
    renderImages()
    updateImageCount()
    return
  }
  
  let deletedCount = 0
  for (const image of imagesInFolder) {
    const result = await window.electronAPI.dbDeleteImage(image.id)
    if (result && result > 0) {
      deletedCount++
    }
  }
  
  if (folderId) {
    await deleteFolderAndChildren(folderId)
  }
  
  const monitoredFolders = await window.electronAPI.getAllMonitoredFolders()
  const monitoredFolder = monitoredFolders.find(f => f.path === folderPath)
  if (monitoredFolder) {
    await window.electronAPI.removeMonitoredFolder(folderPath)
  }
  
  await loadImagesFromDB()
  renderFolderList()
  renderImages()
  updateImageCount()
}

async function deleteFolderAndChildren(folderId) {
  const childFolders = await window.electronAPI.dbGetChildFolders(folderId)
  
  for (const child of childFolders) {
    await deleteFolderAndChildren(child.id)
  }
  
  await window.electronAPI.dbDeleteFolder(folderId)
}

async function showMergeFolderDialog(sourceFolder) {
  const destFolders = await window.electronAPI.selectFolder()
  if (destFolders && destFolders.length > 0) {
    await mergeFolder(sourceFolder, destFolders[0])
  }
}

async function renameFolderDialog(folderPath) {
  const folderData = await window.electronAPI.dbGetFolderByPath(folderPath)
  
  if (!folderData) {
    const currentName = folderPath.split(/[\\/]/).pop()
    const newName = prompt('请输入新的文件夹名称:', currentName)
    
    if (newName && newName !== currentName) {
      const separator = folderPath.includes('\\') ? '\\' : '/'
      const parentPath = folderPath.split(/[\\/]/).slice(0, -1).join(separator)
      const newPath = parentPath + separator + newName
      
      const folderId = await window.electronAPI.dbAddFolder(folderPath, currentName, null)
      if (folderId) {
        const normalizedPath = folderPath.replace(/\\/g, '/')
        const imagesInFolder = images.filter(img => {
          const normalizedImgPath = img.path.replace(/\\/g, '/')
          return normalizedImgPath.startsWith(normalizedPath + '/')
        })
        
        for (const img of imagesInFolder) {
          await window.electronAPI.dbAddImageToFolder(img.id, folderId)
        }
        
        await window.electronAPI.dbRenameFolder(folderId, newName)
      }
    }
  } else {
    const newName = prompt('请输入新的文件夹名称:', folderData.name)
    
    if (newName && newName !== folderData.name) {
      await window.electronAPI.dbRenameFolder(folderData.id, newName)
    }
  }
  
  await loadImagesFromDB()
  await renderFolderList()
}

async function mergeFolder(sourceFolder, destFolder) {
  const normalizedSource = sourceFolder.replace(/\\/g, '/')
  
  const imagesInSource = images.filter(img => {
    const normalizedPath = img.path.replace(/\\/g, '/')
    return normalizedPath.startsWith(normalizedSource + '/')
  })
  
  if (imagesInSource.length === 0) {
    showConfirmDialog('提示', '源文件夹中没有找到图片')
    return
  }
  
  let destFolderData = await window.electronAPI.dbGetFolderByPath(destFolder)
  
  if (!destFolderData) {
    const folderName = destFolder.split(/[\\/]/).pop()
    const destFolderId = await window.electronAPI.dbAddFolder(destFolder, folderName, null)
    
    if (!destFolderId) {
      showConfirmDialog('错误', '无法创建目标文件夹记录')
      return
    }
    
    destFolderData = { id: destFolderId }
  }
  
  for (const img of imagesInSource) {
    await window.electronAPI.dbAddImageToFolder(img.id, destFolderData.id)
  }
  
  const allFolders = await window.electronAPI.dbGetAllFolders()
  for (const folder of allFolders) {
    const normalizedFolderPath = folder.path.replace(/\\/g, '/')
    if (normalizedFolderPath.startsWith(normalizedSource + '/')) {
      await window.electronAPI.dbDeleteFolder(folder.id)
    }
  }
  
  const sourceFolderData = await window.electronAPI.dbGetFolderByPath(sourceFolder)
  if (sourceFolderData) {
    await window.electronAPI.dbDeleteFolder(sourceFolderData.id)
  }
  
  await loadImagesFromDB()
  renderFolderList()
  renderImages()
  updateImageCount()
}

function toggleSidebar(show) {
  sidebarVisible = show
  const sidebar = document.getElementById('sidebar')
  const sidebarCollapsed = document.getElementById('sidebar-collapsed')
  
  if (show) {
    sidebar.style.display = 'flex'
    sidebarCollapsed.style.display = 'none'
  } else {
    sidebar.style.display = 'none'
    sidebarCollapsed.style.display = 'flex'
  }
  
  // 侧边栏切换后重新布局
  setTimeout(() => {
    layoutMasonry()
  }, 50)
}

function getCardAspectRatio(image) {
  if (image && image.width > 0 && image.height > 0) return image.height / image.width
  return 0.75
}

// 一次性算好所有卡片的坐标（高度由数据库里的宽高比直接推算，不用等 DOM 回流）
function computeVirtualLayout() {
  const grid = document.getElementById('image-grid')
  const n = previewImageList.length
  const gridWidth = (grid && grid.clientWidth) || 800
  const items = new Array(n)
  let totalHeight = 0
  let order

  if (currentView === 'list') {
    const step = LIST_ROW_HEIGHT + LIST_ROW_GAP
    for (let i = 0; i < n; i++) {
      items[i] = { index: i, x: 0, y: i * step, w: gridWidth, h: LIST_ROW_HEIGHT }
    }
    totalHeight = n > 0 ? n * step - LIST_ROW_GAP : 0
    order = items
  } else {
    const gap = MASONRY_GAP
    const cols = Math.max(1, Math.min(10, gridColumnCount))
    const cardWidth = Math.max(40, (gridWidth - (cols - 1) * gap) / cols)
    const colHeights = new Array(cols).fill(0)
    for (let i = 0; i < n; i++) {
      const h = Math.max(1, Math.round(cardWidth * getCardAspectRatio(previewImageList[i])))
      let col = 0
      for (let c = 1; c < cols; c++) {
        if (colHeights[c] < colHeights[col]) col = c
      }
      items[i] = { index: i, x: Math.round(col * (cardWidth + gap)), y: Math.round(colHeights[col]), w: Math.round(cardWidth), h }
      colHeights[col] = colHeights[col] + h + gap
    }
    totalHeight = n > 0 ? Math.ceil(Math.max(...colHeights) - gap) : 0
    order = items.slice().sort((a, b) => a.y - b.y)
  }

  virtualLayout = { items, order, totalHeight, mode: currentView }
  if (grid) {
    grid.classList.toggle('list-view', currentView === 'list')
    grid.style.height = totalHeight + 'px'
  }
}

function clearMountedCards() {
  for (const card of mountedCards.values()) {
    try { thumbnailObserver.unobserve(card) } catch (e) {}
    if (card.parentNode) card.parentNode.removeChild(card)
  }
  mountedCards.clear()
}

function positionCard(card, it) {
  card.style.left = it.x + 'px'
  card.style.top = it.y + 'px'
  card.style.width = it.w + 'px'
  if (virtualLayout.mode === 'list') card.style.height = it.h + 'px'
  else card.style.height = ''
}

function mountVirtualCard(idx) {
  const it = virtualLayout.items[idx]
  const image = previewImageList[idx]
  if (!it || !image) return
  const grid = document.getElementById('image-grid')
  if (!grid) return
  const card = createImageCard(image, idx)
  positionCard(card, it)
  grid.appendChild(card)
  mountedCards.set(idx, card)
  try { thumbnailObserver.unobserve(card) } catch (e) {}
  if (!isVideo(image.path)) {
    card.dataset.thumbLoaded = '1'
    loadThumbnailForCard(card, image.path)
  }
}

function updateVirtualWindow(force = false) {
  const grid = document.getElementById('image-grid')
  const wrapper = document.querySelector('.content-wrapper')
  if (!grid || !wrapper) return
  const n = previewImageList.length
  if (n === 0) {
    clearMountedCards()
    return
  }
  if (!virtualLayout.order.length) computeVirtualLayout()

  const scrollTop = wrapper.scrollTop
  const viewH = wrapper.clientHeight || 800
  const top = scrollTop - VIRTUAL_BUFFER_TOP_PX
  const bottom = scrollTop + viewH + VIRTUAL_BUFFER_BOTTOM_PX

  const order = virtualLayout.order
  let lo = 0, hi = order.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (order[mid].y < top) lo = mid + 1
    else hi = mid
  }
  let start = lo
  while (start > 0 && order[start - 1].y + order[start - 1].h >= top) start--

  const wanted = new Set()
  for (let k = start; k < order.length; k++) {
    const it = order[k]
    if (it.y > bottom) break
    wanted.add(it.index)
  }

  for (const [idx, card] of Array.from(mountedCards)) {
    if (!wanted.has(idx)) {
      try { thumbnailObserver.unobserve(card) } catch (e) {}
      card.remove()
      mountedCards.delete(idx)
    }
  }

  // 还没挂载的：先挂视口里的，再挂缓冲区的；每帧限量，避免快速滚动掉帧
  const missing = []
  for (const idx of wanted) {
    if (!mountedCards.has(idx)) missing.push(idx)
  }
  if (missing.length) {
    const viewTop = scrollTop
    const viewBottom = scrollTop + viewH
    const distToView = (idx) => {
      const it = virtualLayout.items[idx]
      if (!it) return 1e9
      if (it.y + it.h < viewTop) return viewTop - (it.y + it.h)
      if (it.y > viewBottom) return it.y - viewBottom
      return 0
    }
    missing.sort((a, b) => distToView(a) - distToView(b))
    const limit = Math.min(missing.length, force ? MOUNT_PER_FRAME * 2 : MOUNT_PER_FRAME)
    for (let i = 0; i < limit; i++) mountVirtualCard(missing[i])
    if (missing.length > limit) scheduleVirtualUpdate()
  }

  prewarmThumbnails()
}

function scheduleVirtualUpdate() {
  if (virtualUpdateScheduled) return
  virtualUpdateScheduled = true
  requestAnimationFrame(() => {
    virtualUpdateScheduled = false
    updateVirtualWindow()
  })
}

function scrollToItemIndex(index, block = 'center') {
  const wrapper = document.querySelector('.content-wrapper')
  const it = virtualLayout.items[index]
  if (!wrapper || !it) return
  const viewH = wrapper.clientHeight || 800
  const targetTop = block === 'center' ? it.y + it.h / 2 - viewH / 2 : it.y - 8
  wrapper.scrollTop = Math.max(0, targetTop)
  updateVirtualWindow(true)
}

function renderImages() {
  refreshPreviewImageList()

  const grid = document.getElementById('image-grid')
  const emptyState = document.getElementById('empty-state')
  const trashBar = document.getElementById('trash-bar')
  const tempFavoritesHeader = document.getElementById('temp-favorites-header')

  clearMountedCards()
  computeVirtualLayout()

  if (previewImageList.length === 0) {
    emptyState.classList.add('show')
  } else {
    emptyState.classList.remove('show')
    updateVirtualWindow(true)
  }

  if (currentNavView === 'trash') {
    trashBar.style.display = 'block'
    document.getElementById('trash-bar-count').textContent = previewImageList.length
    tempFavoritesHeader.classList.remove('show')
    updateNavActions(false)
  } else if (currentNavView === 'temp-favorites') {
    tempFavoritesHeader.classList.add('show')
    document.getElementById('temp-favorites-header-count').textContent = previewImageList.length
    trashBar.style.display = 'none'
    updateNavActions(true)
  } else {
    trashBar.style.display = 'none'
    tempFavoritesHeader.classList.remove('show')
    updateNavActions(false)
  }

  updateImageCount()
}

function loadMoreImages() {
  // 虚拟滚动后不再需要分批加载
}

function updateNavActions(isTempFavorites) {
  const importBtn = document.getElementById('import-btn')
  const importFolderBtn = document.getElementById('import-folder-btn')
  
  if (isTempFavorites) {
    importBtn.innerHTML = `
      <span class="action-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" />
          <polyline points="7,11 12,16 17,11" />
          <line x1="12" y1="16" x2="12" y2="4" />
        </svg>
      </span>
      <span class="action-text">导出文件</span>
    `
    importBtn.classList.add('primary')
    importFolderBtn.innerHTML = `
      <span class="action-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 7h16" />
          <path d="M10 11v6" />
          <path d="M14 11v6" />
          <path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12" />
          <path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3" />
        </svg>
      </span>
      <span class="action-text">清空收藏夹</span>
    `
    importFolderBtn.classList.remove('primary')
  } else {
    importBtn.innerHTML = `
      <span class="action-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" />
          <polyline points="7,9 12,4 17,9" />
          <line x1="12" y1="4" x2="12" y2="16" />
        </svg>
      </span>
      <span class="action-text">导入图片</span>
    `
    importBtn.classList.add('primary')
    importFolderBtn.innerHTML = `
      <span class="action-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 19a2 2 0 0 1 -2 2h-16a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2h7l2 3h7a2 2 0 0 1 2 2v6z" />
        </svg>
      </span>
      <span class="action-text">导入文件夹</span>
    `
    importFolderBtn.classList.remove('primary')
  }
}

const thumbnailCache = new Map()
const imageCache = new Map()
const MAX_CACHE_SIZE = 100

function getCachedImage(path) {
  if (imageCache.has(path)) {
    return imageCache.get(path)
  }
  return null
}

function setCachedImage(path, element) {
  if (imageCache.size >= MAX_CACHE_SIZE) {
    const firstKey = imageCache.keys().next().value
    imageCache.delete(firstKey)
  }
  imageCache.set(path, element)
}

function createImageCard(image, index) {
  const card = document.createElement('div')
  card.className = 'image-card'
  if (image.favorite) card.classList.add('favorited')
  if (image.trashed) card.classList.add('trashed')
  if (image.isTempFavorite) card.classList.add('temp-favorite')
  if (selectedImages.has(image.id)) card.classList.add('selected')
  card.dataset.id = image.id
  card.dataset.path = image.path
  card.dataset.index = index

  const isVideoFile = isVideo(image.path)
  
  // 根据宽高比计算占位符高度，避免布局跳动
  let placeholderStyle = 'width: 100%; padding-bottom: 75%; background: var(--bg-card); position: relative;'
  let imgStyle = 'width: 100%; height: 100%; position: absolute; top: 0; left: 0; object-fit: cover; display: none;'
  if (image.width && image.height && image.width > 0) {
    const aspectRatio = image.height / image.width
    const paddingBottom = (aspectRatio * 100).toFixed(2)
    placeholderStyle = `width: 100%; padding-bottom: ${paddingBottom}%; background: var(--bg-card); position: relative;`
  }
  
  let mediaHtml = ''
  if (isVideoFile) {
    // 视频使用占位符保持布局稳定，视频直接显示
    mediaHtml = `
      <div class="image-placeholder" style="${placeholderStyle}">
        <video src="${toFileUrl(image.path)}" muted preload="metadata" style="width: 100%; height: 100%; position: absolute; top: 0; left: 0; object-fit: cover;"></video>
      </div>
    `
  } else {
    mediaHtml = `
      <div class="image-placeholder" style="${placeholderStyle}">
        <span style="position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); color: var(--text-muted);">加载中...</span>
        <img src="" alt="${image.name}" style="${imgStyle}" data-src="${toFileUrl(image.path)}">
      </div>
    `
  }

  if (image.trashed) {
    card.innerHTML = `
      ${mediaHtml}
      <div class="trashed-overlay">
        <span class="trashed-badge">已删除</span>
      </div>
      <button class="restore-btn" title="恢复">↩</button>
      <button class="delete-permanent-btn" title="永久删除">✕</button>
    `
    
    card.querySelector('.restore-btn').addEventListener('click', (e) => {
      e.stopPropagation()
      restoreImage(image.id)
    })
    
    card.querySelector('.delete-permanent-btn').addEventListener('click', (e) => {
      e.stopPropagation()
      deletePermanently(image.id)
    })
    
    card.addEventListener('click', (e) => {
      handleImageClick(e, image, index, card)
    })
    
    card.addEventListener('dblclick', (e) => {
      e.stopPropagation()
      openPreview(index)
    })
  } else if (image.isTempFavorite) {
    card.innerHTML = `
      ${mediaHtml}
      <div class="overlay">
        <span class="image-name">${image.name}</span>
        <span class="image-size">${image.size}</span>
      </div>
      <span class="temp-favorite-badge">📌</span>
      <button class="remove-temp-favorite-btn" title="移除临时收藏">✕</button>
    `

    card.querySelector('.remove-temp-favorite-btn').addEventListener('click', (e) => {
      e.stopPropagation()
      removeTempFavorite(image.path)
    })

    card.addEventListener('click', (e) => {
      if (!e.target.classList.contains('remove-temp-favorite-btn')) {
        handleImageClick(e, image, index, card)
      }
    })
    
    card.addEventListener('dblclick', (e) => {
      if (!e.target.classList.contains('remove-temp-favorite-btn')) {
        openPreview(index)
      }
    })
  } else {
    card.innerHTML = `
      ${mediaHtml}
      <div class="overlay">
        <span class="image-name">${image.name}</span>
        <span class="image-size">${image.size}</span>
      </div>
      <button class="favorite-badge${image.favorite ? ' favorited' : ''}" title="收藏">
        <svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
      </button>
    `

    card.addEventListener('click', (e) => {
      if (e.target.closest('.favorite-badge')) {
        toggleFavorite(image.id)
      } else {
        handleImageClick(e, image, index, card)
      }
    })
    
    card.addEventListener('dblclick', (e) => {
      if (!e.target.closest('.favorite-badge')) {
        openPreview(index)
      }
    })
  }
  
  if (!isVideoFile) {
    thumbnailObserver.observe(card)
  }

  return card
}

// IntersectionObserver 实现真正的懒加载
const thumbnailObserver = new IntersectionObserver((entries) => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      const card = entry.target
      const imagePath = card.dataset.path
      if (imagePath && !card.dataset.thumbLoaded) {
        card.dataset.thumbLoaded = '1'
        thumbnailObserver.unobserve(card)
        loadThumbnailForCard(card, imagePath)
      }
    }
  })
}, {
  root: document.querySelector('.content-wrapper'),
  rootMargin: '800px',
  threshold: 0
})

let lastSelectedIndex = -1

function handleImageClick(e, image, index, card) {
  if (e.ctrlKey) {
    if (selectedImages.has(image.id)) {
      selectedImages.delete(image.id)
      card.classList.remove('selected')
      card.classList.remove('multi-selected')
    } else {
      selectedImages.add(image.id)
      card.classList.add('selected')
      card.classList.add('multi-selected')
    }
    lastSelectedIndex = index
  } else {
    selectedImages.clear()
    document.querySelectorAll('.image-card.selected').forEach(c => {
      c.classList.remove('selected')
      c.classList.remove('multi-selected')
    })
    selectedImages.add(image.id)
    card.classList.add('selected')
    lastSelectedIndex = index
  }
}

// 缩略图生成并发控制
let thumbnailGeneratingCount = 0
const MAX_CONCURRENT_THUMBNAILS = 6
const thumbnailQueue = []

function processThumbnailQueue() {
  while (thumbnailGeneratingCount < MAX_CONCURRENT_THUMBNAILS && thumbnailQueue.length > 0) {
    const task = thumbnailQueue.shift()
    thumbnailGeneratingCount++
    task().finally(() => {
      thumbnailGeneratingCount--
      processThumbnailQueue()
    })
  }
}

function toFileUrl(filePath) {
  // 将 Windows 路径转换为正确的 file:// URL
  const normalized = filePath.replace(/\\/g, '/')
  if (normalized.startsWith('/')) {
    return `file://${normalized}`
  }
  return `file:///${normalized}`
}

// 预加载缩略图路径到缓存（使用同步IPC，批量预填充缓存）
function preloadThumbnailPaths(start, end) {
  for (let i = start; i < end; i++) {
    const img = previewImageList[i]
    if (!img || isVideo(img.path)) continue
    if (thumbnailCache.has(img.path)) continue
    
    const path = window.electronAPI.getThumbnailPathSync(img.path)
    if (path) thumbnailCache.set(img.path, path)
  }
}

async function loadThumbnailForCard(card, imagePath) {
  const img = card.querySelector('img[data-src]')
  const placeholder = card.querySelector('.image-placeholder')
  
  // 视频不需要加载缩略图，直接返回
  if (!img) return
  img.decoding = 'async'
  
  // 优先从缓存获取；没有就异步查（不用 sendSync，避免快速滚动卡主线程）
  let thumbnailPath = thumbnailCache.get(imagePath)
  if (!thumbnailPath) {
    thumbnailPath = await getThumbPathAsync(imagePath)
  }
  
  // 还没有缩略图文件 → 进生成队列（有限并发）
  if (!thumbnailPath) {
    thumbnailPath = await queueGenerateThumbnail(imagePath)
  }
  
  // 设置图片加载错误回退
  img.onerror = () => {
    if (img.src !== toFileUrl(imagePath)) {
      img.src = toFileUrl(imagePath)
    }
  }
  
  if (thumbnailPath) {
    img.src = toFileUrl(thumbnailPath)
  } else {
    img.src = toFileUrl(imagePath)
  }
  
  img.style.display = 'block'
  const loadingText = placeholder ? placeholder.querySelector('span') : null
  if (loadingText) {
    loadingText.style.display = 'none'
  }
}

async function toggleFavorite(imageId) {
  const image = images.find(img => img.id === imageId)
  if (image) {
    image.favorite = !image.favorite
    await window.electronAPI.dbUpdateImage(imageId, { favorite: image.favorite })
    renderImages()
    showToast(image.favorite ? '已添加到收藏' : '已取消收藏')
  }
}

async function togglePreviewFavorite() {
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    if (image.isTempFavorite) {
      let realImage = images.find(img => img.path === image.path)
      if (!realImage) {
        const added = await addImage(image.path)
        if (added) {
          await loadImagesFromDB()
          realImage = images.find(img => img.path === image.path)
        }
      }
      if (realImage) {
        await toggleFavorite(realImage.id)
        updatePreviewContent()
      }
      return
    }
    await toggleFavorite(image.id)
    updatePreviewContent()
  }
}

async function moveToTrash(imageId) {
  const image = images.find(img => img.id === imageId)
  if (image) {
    image.trashed = true
    image.trashedAt = new Date().toISOString()
    await window.electronAPI.dbUpdateImage(imageId, { 
      trashed: true, 
      trashedAt: image.trashedAt 
    })
    renderImages()
    updateTrashCount()
  }
}

async function restoreImage(imageId) {
  const image = images.find(img => img.id === imageId)
  if (image) {
    image.trashed = false
    image.trashedAt = null
    await window.electronAPI.dbUpdateImage(imageId, { 
      trashed: false, 
      trashedAt: null 
    })
    renderImages()
    updateTrashCount()
  }
}

async function deletePermanently(imageId) {
  const image = images.find(img => img.id === imageId)
  if (image) {
    await window.electronAPI.dbDeleteImage(imageId)
    images = images.filter(img => img.id !== imageId)
    renderImages()
    updateTrashCount()
  }
}

async function emptyTrash() {
  const trashedImages = images.filter(img => img.trashed)
  
  for (const image of trashedImages) {
    try {
      const result = await window.electronAPI.deleteFile(image.path)
      if (result.success) {
        await window.electronAPI.dbDeleteImage(image.id)
      }
    } catch (e) {
      // 如果删除文件失败，仍然从数据库中删除记录
      await window.electronAPI.dbDeleteImage(image.id)
    }
  }
  
  images = images.filter(img => !img.trashed)
  renderImages()
  updateTrashCount()
  showToast('已清空回收站')
}

async function restoreAllFromTrash() {
  const trashedImages = images.filter(img => img.trashed)
  for (const image of trashedImages) {
    image.trashed = false
    image.trashedAt = null
    await window.electronAPI.dbUpdateImage(image.id, { 
      trashed: false, 
      trashedAt: null 
    })
  }
  renderImages()
  updateTrashCount()
}

async function toggleTempFavoriteFromPreview() {
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    const isTempFav = await window.electronAPI.dbIsTempFavorite(image.path)
    if (isTempFav) {
      await removeTempFavorite(image.path)
    } else {
      await addTempFavorite(image.path, image.name)
    }
  }
}

async function addTempFavorite(path, name) {
  const success = await window.electronAPI.dbAddTempFavorite(path, name)
  if (success) {
    await loadTempFavorites()
    updateTempFavoritesCount()
    showToast('已添加到临时收藏')
  }
  return success
}

async function removeTempFavorite(path) {
  const success = await window.electronAPI.dbRemoveTempFavorite(path)
  await loadTempFavorites()
  updateTempFavoritesCount()
  showToast('已从临时收藏移除')
  if (currentNavView === 'temp-favorites') {
    renderImages()
  }
  return success
}

async function clearTempFavorites() {
  await window.electronAPI.dbClearTempFavorites()
  await loadTempFavorites()
  updateTempFavoritesCount()
  renderImages()
}

async function exportTempFavorites() {
  if (tempFavorites.length === 0) {
    return
  }
  
  const files = tempFavorites.map(tf => ({
    path: tf.path,
    name: tf.name
  }))
  
  const result = await window.electronAPI.exportTempFavorites(files)
  
  if (result.success) {
    showToast(`导出成功: ${result.successCount} 个文件`)
  }
}

function updateTempFavoritesCount() {
  const count = tempFavorites.length
  const badge = document.getElementById('temp-favorites-count')
  
  if (count > 0) {
    badge.textContent = count
    badge.style.display = 'block'
  } else {
    badge.style.display = 'none'
  }
}

function openPreview(index) {
  currentPreviewIndex = index
  previewZoom = 1
  updatePreviewContent()
  document.getElementById('preview-modal').classList.add('show')
}

function preloadPreviewImages(currentIndex, range) {
  setTimeout(() => {
    const start = Math.max(0, currentIndex - range)
    const end = Math.min(previewImageList.length, currentIndex + range + 1)
    
    let loaded = 0
    const maxConcurrent = 2
    
    for (let i = start; i < end && loaded < maxConcurrent; i++) {
      const img = previewImageList[i]
      if (img && !isVideo(img.path) && !imageCache.has(img.path)) {
        const imgElement = new Image()
        imgElement.onload = () => {
          setCachedImage(img.path, imgElement)
        }
        imgElement.src = toFileUrl(img.path)
        loaded++
      }
    }
  }, 100)
}

function closePreview() {
  const previewVideo = document.getElementById('preview-video')
  previewVideo.pause()
  previewVideo.src = ''
  document.getElementById('preview-modal').classList.remove('show')
  scrollToLastViewedImage()
}

function scrollToLastViewedImage() {
  let idx = -1
  if (currentPreviewIndex >= 0 && currentPreviewIndex < previewImageList.length) idx = currentPreviewIndex
  if (idx < 0 && lastViewedImageId) idx = previewImageList.findIndex(img => img.id === lastViewedImageId)
  if (idx >= 0) {
    isRestoringPosition = true
    scrollToItemIndex(idx, 'center')
    setTimeout(() => {
      isRestoringPosition = false
    }, 100)
  }
}

function zoomPreview(delta) {
  const oldZoom = previewZoom
  previewZoom = Math.max(0.5, Math.min(5, previewZoom + delta))
  if (previewZoom === 1) {
    imageOffsetX = 0
    imageOffsetY = 0
  }
  document.getElementById('preview-image').style.transform = `scale(${previewZoom}) translate3d(${imageOffsetX}px, ${imageOffsetY}px, 0)`
}

function resetPreviewZoom() {
  previewZoom = 1
  imageOffsetX = 0
  imageOffsetY = 0
  document.getElementById('preview-image').style.transform = 'scale(1)'
}

// 点视频控件（进度条等）后焦点会留在控件上：出现黄框，空格也被控件吃掉
// 点完把焦点移回页面，让 document 的空格快捷键生效
function releaseVideoFocus(video) {
  const release = () => {
    try {
      if (document.activeElement === video) video.blur()
    } catch (e) {}
  }
  // 原生控件在 shadow DOM 内，点控件时 click/pointerup 不会冒泡到 video；
  // 但控件拿到焦点时 video 会收到 focus 事件 → 等焦点落定后立即把焦点还给页面
  // （不这样：控件留黄框 + 空格被控件吃掉）
  video.addEventListener('focus', () => setTimeout(release, 0), true)
  video.addEventListener('click', () => {
    release()
    requestAnimationFrame(release)
  })
  video.addEventListener('pointerup', () => setTimeout(release, 0))
}

function toggleVideoPlayback() {
  const previewVideo = document.getElementById('preview-video')
  const fullscreenVideo = document.getElementById('fullscreen-video')
  
  const previewModal = document.getElementById('preview-modal')
  const fullscreenModal = document.getElementById('fullscreen-modal')
  
  let video = null
  
  if (fullscreenModal.classList.contains('show') && fullscreenVideo.style.display !== 'none' && fullscreenVideo.src) {
    video = fullscreenVideo
  } else if (previewModal.classList.contains('show') && previewVideo.style.display !== 'none' && previewVideo.src) {
    video = previewVideo
  }
  
  if (video) {
    if (video.paused) {
      video.play().catch(() => {})
    } else {
      video.pause()
    }
  }
}

function preloadImages(images, startIndex, count) {
  const promises = []
  for (let i = startIndex; i < Math.min(startIndex + count, images.length); i++) {
    const img = images[i]
    if (img && !isVideo(img.path) && !imageCache.has(img.path)) {
      const promise = new Promise((resolve) => {
        const imgElement = new Image()
        imgElement.onload = () => {
          setCachedImage(img.path, imgElement)
          resolve()
        }
        imgElement.onerror = resolve
        imgElement.src = toFileUrl(img.path)
      })
      promises.push(promise)
    }
  }
  return Promise.all(promises)
}

async function updatePreviewContent() {
  const image = previewImageList[currentPreviewIndex]
  if (!image) return
  
  previewZoom = 1
  imageOffsetX = 0
  imageOffsetY = 0
  const previewImage = document.getElementById('preview-image')
  const previewVideo = document.getElementById('preview-video')
  const previewContainer = document.querySelector('.preview-image-container')
  
  const isVideoFile = isVideo(image.path)
  
  if (isVideoFile) {
    previewImage.style.display = 'none'
    previewVideo.style.display = 'block'
    previewVideo.src = toFileUrl(image.path)
    previewVideo.volume = 0.5
    previewVideo.play().catch(() => {})
  } else {
    previewVideo.pause()
    previewVideo.style.display = 'none'
    previewVideo.src = ''
    previewImage.style.display = 'block'
    previewImage.style.transform = 'scale(1) translateZ(0)'
    previewImage.style.willChange = 'transform'
    previewImage.style.opacity = '0'
    previewImage.style.filter = 'blur(10px)'
    previewImage.style.transition = 'opacity 0.3s ease, filter 0.3s ease'
    
    const needsConversion = needsBrowserConversion(image.path)
    const thumbnailPath = thumbnailCache.get(image.path)
    const sizeInMB = (image.size_bytes || 0) / (1024 * 1024)
    const isLargeImage = sizeInMB > 5
    
    if (needsConversion) {
      // 浏览器不支持的格式，用sharp转换后的JPEG显示
      const convertedPath = await window.electronAPI.convertForPreview(image.path)
      if (convertedPath) {
        previewImage.src = toFileUrl(convertedPath)
        previewImage.onload = () => {
          previewImage.style.opacity = '1'
          previewImage.style.filter = 'blur(0)'
        }
        previewImage.onerror = () => {
          previewImage.style.opacity = '1'
          previewImage.style.filter = 'blur(0)'
        }
      } else {
        previewImage.style.opacity = '1'
        previewImage.style.filter = 'blur(0)'
      }
    } else if (isLargeImage && thumbnailPath) {
      previewImage.src = toFileUrl(thumbnailPath)
      previewImage.style.opacity = '1'
      previewImage.style.filter = 'blur(5px)'
      
      const tempImg = new Image()
      tempImg.onload = () => {
        previewImage.src = toFileUrl(image.path)
        previewImage.style.filter = 'blur(0)'
      }
      tempImg.onerror = () => {
        previewImage.style.filter = 'blur(0)'
      }
      tempImg.src = toFileUrl(image.path)
    } else {
      previewImage.src = toFileUrl(image.path)
      previewImage.onload = () => {
        previewImage.style.opacity = '1'
        previewImage.style.filter = 'blur(0)'
      }
      previewImage.onerror = () => {
        previewImage.style.opacity = '1'
        previewImage.style.filter = 'blur(0)'
      }
    }
  }
  
  document.getElementById('preview-filename').textContent = image.name || ''
  const dimensions = image.width && image.height ? `${image.width} x ${image.height}` : '0 x 0'
  document.getElementById('preview-meta').textContent = `${dimensions} | ${image.size || '0 KB'}`
  
  let actualImage = image
  if (image.isTempFavorite) {
    actualImage = images.find(img => img.path === image.path) || image
  }
  
  const previewFavorite = document.getElementById('preview-favorite')
  if (previewFavorite) {
    if (actualImage.favorite) {
      previewFavorite.classList.add('favorited')
    } else {
      previewFavorite.classList.remove('favorited')
    }
  }
  
  requestIdleCallback(() => {
    updatePreviewThumbnails()
  })
  
  lastViewedImageId = image.id
}

function togglePreviewFavorite() {
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    let actualImage = image
    if (image.isTempFavorite) {
      actualImage = images.find(img => img.path === image.path)
    }
    
    if (actualImage) {
      actualImage.favorite = !actualImage.favorite
      window.electronAPI.dbUpdateImage(actualImage.id, { favorite: actualImage.favorite })
      
      const previewFavorite = document.getElementById('preview-favorite')
      if (previewFavorite) {
        if (actualImage.favorite) {
          previewFavorite.classList.add('favorited')
          showToast('已添加到收藏')
        } else {
          previewFavorite.classList.remove('favorited')
          showToast('已取消收藏')
        }
      }
      
      renderImages()
    }
  }
}

function updatePreviewThumbnails() {
  const container = document.getElementById('preview-thumbnails')
  if (!container) return
  
  // 只显示当前图片前后各5张，减少加载量
  const range = 5
  const start = Math.max(0, currentPreviewIndex - range)
  const end = Math.min(previewImageList.length, currentPreviewIndex + range + 1)
  
  // 清空旧缩略图，避免残留其他文件夹的图片
  container.innerHTML = ''
  
  for (let i = start; i < end; i++) {
    const image = previewImageList[i]
    
    const thumbnail = document.createElement('div')
    thumbnail.className = `thumbnail-item ${i === currentPreviewIndex ? 'active' : ''}`
    thumbnail.dataset.index = i
    
    const isVideoFile = isVideo(image.path)
    if (isVideoFile) {
      thumbnail.innerHTML = `<div style="width:100%;height:100%;background:var(--bg-card);display:flex;align-items:center;justify-content:center;font-size:18px;">🎬</div>`
    } else {
      // 使用同步IPC获取缩略图路径，避免异步延迟
      let thumbSrc = toFileUrl(image.path)
      const cachedThumb = thumbnailCache.get(image.path)
      if (cachedThumb) {
        thumbSrc = toFileUrl(cachedThumb)
      } else {
        const syncPath = window.electronAPI.getThumbnailPathSync(image.path)
        if (syncPath) {
          thumbnailCache.set(image.path, syncPath)
          thumbSrc = toFileUrl(syncPath)
        }
      }
      thumbnail.innerHTML = `<img src="${thumbSrc}" alt="" draggable="false">`
    }
    
    thumbnail.addEventListener('click', (e) => {
      e.stopPropagation()
      currentPreviewIndex = i
      updatePreviewContent()
    })
    
    container.appendChild(thumbnail)
  }
  
  // 自动滚动到当前活跃的缩略图
  requestAnimationFrame(() => {
    const activeThumb = container.querySelector('.thumbnail-item.active')
    if (activeThumb) {
      const containerRect = container.getBoundingClientRect()
      const thumbRect = activeThumb.getBoundingClientRect()
      const offset = thumbRect.left - containerRect.left - (containerRect.width / 2) + (thumbRect.width / 2)
      container.scrollBy({ left: offset, behavior: 'smooth' })
    }
  })
}

function navigatePreview(direction) {
  currentPreviewIndex += direction
  
  if (currentPreviewIndex < 0) {
    currentPreviewIndex = previewImageList.length - 1
  } else if (currentPreviewIndex >= previewImageList.length) {
    currentPreviewIndex = 0
  }
  
  updatePreviewContent()
}

function openFullscreenFromPreview() {
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    const previewVideo = document.getElementById('preview-video')
    if (previewVideo) {
      previewVideo.pause()
    }
    
    enteredFullscreenFromPreview = true
    justEnteredFullscreen = true
    openFullscreen(image, currentPreviewIndex)
    setTimeout(() => {
      justEnteredFullscreen = false
    }, 100)
  }
}

function openFullscreen(image, index) {
  const modal = document.getElementById('fullscreen-modal')
  const img = document.getElementById('fullscreen-image')
  const video = document.getElementById('fullscreen-video')
  const controls = document.getElementById('fullscreen-controls')
  
  modal.classList.add('show')
  window.electronAPI.enterFullscreen()
  
  const isVideoFile = isVideo(image.path)
  
  if (isVideoFile) {
    img.style.display = 'none'
    video.style.display = 'block'
    video.src = toFileUrl(image.path)
    video.volume = 0.5
    video.play().catch(() => {})
    controls.style.display = 'none'
  } else {
    img.style.display = 'block'
    video.style.display = 'none'
    video.src = ''
    fullscreenZoom = 1
    img.style.transform = 'scale(1)'
    controls.style.display = 'flex'
    
    if (needsBrowserConversion(image.path)) {
      window.electronAPI.convertForPreview(image.path).then(convertedPath => {
        img.src = convertedPath ? toFileUrl(convertedPath) : ''
      })
    } else {
      img.src = toFileUrl(image.path)
    }
    
    requestIdleCallback(() => {
      preloadFullscreenImages(index + 1, 3)
    })
  }
}

function preloadFullscreenImages(startIndex, count) {
  for (let i = startIndex; i < Math.min(startIndex + count, previewImageList.length); i++) {
    const img = previewImageList[i]
    if (!isVideo(img.path)) {
      const imgElement = new Image()
      imgElement.src = toFileUrl(img.path)
    }
  }
}

function closeFullscreen() {
  const modal = document.getElementById('fullscreen-modal')
  const video = document.getElementById('fullscreen-video')
  
  video.pause()
  video.src = ''
  modal.classList.remove('show')
  window.electronAPI.exitFullscreen()
  
  if (enteredFullscreenFromPreview) {
    enteredFullscreenFromPreview = false
    updatePreviewContent()
  } else {
    scrollToLastViewedImage()
  }
}

function closeFullscreenToMain() {
  enteredFullscreenFromPreview = false
  const modal = document.getElementById('fullscreen-modal')
  const video = document.getElementById('fullscreen-video')
  
  video.pause()
  video.src = ''
  modal.classList.remove('show')
  window.electronAPI.exitFullscreen()
  scrollToLastViewedImage()
}

function navigateFullscreen(direction) {
  currentPreviewIndex += direction
  
  if (currentPreviewIndex < 0) {
    currentPreviewIndex = previewImageList.length - 1
  } else if (currentPreviewIndex >= previewImageList.length) {
    currentPreviewIndex = 0
  }
  
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    const img = document.getElementById('fullscreen-image')
    const video = document.getElementById('fullscreen-video')
    const controls = document.getElementById('fullscreen-controls')
    const isVideoFile = isVideo(image.path)
    
    video.pause()
    
    const previewVideo = document.getElementById('preview-video')
    if (previewVideo) {
      previewVideo.pause()
    }
    
    if (isVideoFile) {
      img.style.display = 'none'
      video.style.display = 'block'
      video.src = toFileUrl(image.path)
      video.volume = 0.5
      video.play().catch(() => {})
      controls.style.display = 'none'
    } else {
      img.style.display = 'block'
      video.style.display = 'none'
      video.src = ''
      video.pause()
      // 淡入效果
      img.style.opacity = '0'
      img.style.transition = 'opacity 0.2s ease'
      
      if (needsBrowserConversion(image.path)) {
        window.electronAPI.convertForPreview(image.path).then(convertedPath => {
          img.src = convertedPath ? toFileUrl(convertedPath) : ''
          img.onload = () => { img.style.opacity = '1' }
          img.onerror = () => { img.style.opacity = '1' }
        })
      } else {
        img.src = toFileUrl(image.path)
        img.onload = () => { img.style.opacity = '1' }
        img.onerror = () => { img.style.opacity = '1' }
      }
      
      fullscreenZoom = 1
      fullscreenImageOffsetX = 0
      fullscreenImageOffsetY = 0
      img.style.transform = 'scale(1)'
      controls.style.display = 'flex'
    }
    
    updateFullscreenFavoriteButton(image)
    
    lastViewedImageId = image.id
  }
}

function updateFullscreenFavoriteButton(image) {
  const fullscreenFavorite = document.getElementById('fullscreen-favorite')
  if (fullscreenFavorite && image) {
    if (image.favorite) {
      fullscreenFavorite.classList.add('favorited')
    } else {
      fullscreenFavorite.classList.remove('favorited')
    }
  }
}

function toggleFullscreenFavorite() {
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    image.favorite = !image.favorite
    window.electronAPI.dbUpdateImage(image.id, { favorite: image.favorite })
    
    updateFullscreenFavoriteButton(image)
    
    const previewFavorite = document.getElementById('preview-favorite')
    if (previewFavorite) {
      if (image.favorite) {
        previewFavorite.classList.add('favorited')
      } else {
        previewFavorite.classList.remove('favorited')
      }
    }
    
    renderImages()
    showToast(image.favorite ? '已添加到收藏' : '已取消收藏')
  }
}

function zoomFullscreen(delta) {
  fullscreenZoom = Math.max(0.5, Math.min(5, fullscreenZoom + delta))
  const img = document.getElementById('fullscreen-image')
  if (img) {
    img.style.transform = `scale(${fullscreenZoom}) translate(${fullscreenImageOffsetX || 0}px, ${fullscreenImageOffsetY || 0}px)`
  }
}

function resetFullscreenZoom() {
  fullscreenZoom = 1
  fullscreenImageOffsetX = 0
  fullscreenImageOffsetY = 0
  const img = document.getElementById('fullscreen-image')
  if (img) {
    img.style.transform = 'scale(1)'
  }
}

function moveToTrashFromPreview() {
  const image = previewImageList[currentPreviewIndex]
  if (image) {
    moveToTrash(image.id)
    closePreview()
  }
}

async function scanFoldersForNewImages() {
  const monitoredFolders = await window.electronAPI.getAllMonitoredFolders()
  
  if (monitoredFolders.length === 0) {
    return
  }
  
  const progressBar = document.getElementById('scan-progress-bar')
  const progressText = document.getElementById('scan-progress-text')
  const progressFill = document.getElementById('scan-progress-fill')
  
  progressBar.style.display = 'block'
  
  // 先清理磁盘上不存在的文件夹和图片
  progressText.textContent = '正在检查文件是否存在...'
  try {
    const cleanup = await window.electronAPI.cleanupMissingPaths()
    if (cleanup.removedFolders > 0 || cleanup.removedImages > 0) {
      await loadImagesFromDB()
    }
  } catch (e) {}
  
  let newImagesFound = 0
  const totalFolders = monitoredFolders.length
  
  for (let i = 0; i < monitoredFolders.length; i++) {
    const folder = monitoredFolders[i]
    progressText.textContent = `正在扫描: ${folder.name} (${i + 1}/${totalFolders})`
    
    try {
      const folderData = await window.electronAPI.dbGetFolderByPath(folder.path)
      if (folderData) {
        await addSubFolders(folder.path, folderData.id)
      }
      
      const newFiles = await window.electronAPI.scanFolderForNewImages(folder.path)
      
      for (const filePath of newFiles) {
        const fileName = filePath.split(/[\\/]/).pop()
        
        const stats = await window.electronAPI.getFileStats(filePath)
        if (!stats) continue
        
        const sizeInMB = (stats.size / (1024 * 1024)).toFixed(2)
        
        // 读取图片宽高
        let imgWidth = 0, imgHeight = 0
        try {
          const meta = await window.electronAPI.getImageMetadata(filePath)
          imgWidth = meta.width || 0
          imgHeight = meta.height || 0
        } catch (e) {}
        
        const imageData = {
          path: filePath,
          name: fileName,
          size: `${sizeInMB} MB`,
          sizeBytes: stats.size,
          width: imgWidth,
          height: imgHeight,
          date: stats.mtime,
          favorite: false,
          trashed: false
        }
        
        const added = await window.electronAPI.dbAddImage(imageData)
        if (added) {
          newImagesFound++
        }
      }
    } catch (e) {
      // Error scanning folder
    }
    
    const progress = ((i + 1) / totalFolders) * 100
    progressFill.style.width = `${progress}%`
    
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  
  progressText.textContent = `扫描完成，发现 ${newImagesFound} 张新图片`
  progressFill.style.width = '100%'
  
  if (newImagesFound > 0) {
    await loadImagesFromDB()
    renderFolderList()
    renderImages()
    updateImageCount()
  } else {
    renderFolderList()
  }
  
  setTimeout(() => {
    progressBar.style.display = 'none'
    progressFill.style.width = '0%'
  }, 2000)
}

function filterImages(searchTerm) {
  const term = searchTerm.toLowerCase()
  const cards = document.querySelectorAll('.image-card')
  
  cards.forEach(card => {
    const name = card.querySelector('.image-name')?.textContent.toLowerCase() || ''
    if (name.includes(term)) {
      card.style.display = ''
    } else {
      card.style.display = 'none'
    }
  })
}

function sortImages(sortBy) {
  currentSortBy = sortBy
  renderImages()
}

async function refreshImages() {
  await loadImagesFromDB()
  renderFolderList()
  renderImages()
}

function updateImageCount() {
  let text = `${previewImageList.length} 张图片`
  
  if (currentNavView === 'trash') {
    text = `回收站: ${previewImageList.length} 张图片`
  } else if (currentNavView === 'temp-favorites') {
    text = `临时收藏: ${previewImageList.length} 个文件`
  } else if (currentNavView === 'favorites') {
    text = `收藏: ${previewImageList.length} 张图片`
  } else if (currentNavView === 'recent') {
    text = `最近: ${previewImageList.length} 张图片`
  }
  
  const countEl = document.getElementById('image-count')
  if (countEl) countEl.textContent = text
}

function updateTrashCount() {
  const trashedCount = images.filter(img => img.trashed).length
  const badge = document.getElementById('trash-count')
  
  if (trashedCount > 0) {
    badge.textContent = trashedCount
    badge.style.display = 'block'
  } else {
    badge.style.display = 'none'
  }
}

function updateViewMode() {
  const grid = document.getElementById('image-grid')
  if (!grid) return
  const modeChanged = virtualLayout.mode !== currentView
  computeVirtualLayout()
  if (modeChanged) {
    clearMountedCards()
  } else {
    for (const [idx, card] of Array.from(mountedCards)) {
      const it = virtualLayout.items[idx]
      if (!it) {
        card.remove()
        mountedCards.delete(idx)
        continue
      }
      positionCard(card, it)
    }
  }
  updateVirtualWindow(true)
}

async function saveScrollPosition() {
  const contentWrapper = document.querySelector('.content-wrapper')
  const scrollTop = contentWrapper.scrollTop
  let lastImageId = null
  const order = virtualLayout.order || []
  for (let k = 0; k < order.length; k++) {
    const it = order[k]
    if (it.y + it.h > scrollTop) {
      const img = previewImageList[it.index]
      if (img) lastImageId = img.id
      break
    }
  }
  await window.electronAPI.dbSaveScrollPosition(scrollTop, currentNavView, lastImageId)
}

async function restoreScrollPosition() {
  const position = await window.electronAPI.dbGetScrollPosition()
  if (position && position.currentView === currentNavView) {
    isRestoringPosition = true
    const contentWrapper = document.querySelector('.content-wrapper')
    let handled = false
    if (position.lastImageId) {
      const idx = previewImageList.findIndex(img => String(img.id) === String(position.lastImageId))
      if (idx >= 0) {
        const it = virtualLayout.items[idx]
        if (it) {
          contentWrapper.scrollTop = Math.max(0, it.y - 8)
          handled = true
        }
      }
    }
    if (!handled && position.scrollTop) {
      contentWrapper.scrollTop = position.scrollTop
    }
    updateVirtualWindow(true)
    setTimeout(() => {
      isRestoringPosition = false
    }, 100)
  }
}

