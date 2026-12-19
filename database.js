const Database = require('better-sqlite3')
const path = require('path')
const { app } = require('electron')

let db = null

function getDataDir() {
  const fs = require('fs')
  // 优先用 exe 旁边的 data 目录（便携式/多份安装各自一套图库）；
  // 没有的话再用旧版的 userData（%APPDATA%\image-view）。
  const appDir = app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname
  const dataDir = path.join(appDir, 'data')
  const dataDb = path.join(dataDir, 'images.db')
  if (fs.existsSync(dataDb)) {
    return dataDir
  }
  const userData = app.getPath('userData')
  if (fs.existsSync(path.join(userData, 'images.db'))) {
    return userData
  }
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true })
  }
  return dataDir
}

function initDatabase() {
  const dbPath = path.join(getDataDir(), 'images.db')
  console.log('Database path:', dbPath)
  db = new Database(dbPath)
  // 性能和健壮性设置（只改行为，不动已有数据）
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    db.pragma('busy_timeout = 5000')
    db.pragma('foreign_keys = ON')
  } catch (err) {
    console.error('Error setting pragmas:', err)
  }
  
  db.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      parent_id INTEGER,
      date_added TEXT NOT NULL,
      FOREIGN KEY (parent_id) REFERENCES folders(id)
    );
    
    CREATE TABLE IF NOT EXISTS images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      size TEXT,
      size_bytes INTEGER DEFAULT 0,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      date_added TEXT NOT NULL,
      favorite INTEGER DEFAULT 0,
      trashed INTEGER DEFAULT 0,
      trashed_at TEXT,
      view_count INTEGER DEFAULT 0,
      last_viewed TEXT
    );
    
    CREATE TABLE IF NOT EXISTS image_folders (
      image_id INTEGER NOT NULL,
      folder_id INTEGER NOT NULL,
      PRIMARY KEY (image_id, folder_id),
      FOREIGN KEY (image_id) REFERENCES images(id) ON DELETE CASCADE,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
    );
    
    CREATE TABLE IF NOT EXISTS scroll_position (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      scroll_top INTEGER DEFAULT 0,
      current_view TEXT DEFAULT 'all',
      last_image_id INTEGER
    );
    
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    
    CREATE TABLE IF NOT EXISTS temp_favorites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      date_added TEXT NOT NULL
    );
    
    CREATE TABLE IF NOT EXISTS monitored_folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      date_added TEXT NOT NULL
    );
    
    CREATE TABLE IF NOT EXISTS deleted_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      date_deleted TEXT NOT NULL
    );
    
    CREATE INDEX IF NOT EXISTS idx_image_folders_image ON image_folders(image_id);
    CREATE INDEX IF NOT EXISTS idx_image_folders_folder ON image_folders(folder_id);
    CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id);
    CREATE INDEX IF NOT EXISTS idx_images_date_added ON images(date_added);
    CREATE INDEX IF NOT EXISTS idx_images_favorite ON images(favorite);
    CREATE INDEX IF NOT EXISTS idx_images_trashed ON images(trashed);
    CREATE INDEX IF NOT EXISTS idx_images_name ON images(name);
  `)
  
  try {
    const hasScrollPosition = db.prepare('SELECT COUNT(*) as count FROM scroll_position').get()
    if (hasScrollPosition.count === 0) {
      db.prepare('INSERT INTO scroll_position (id, scroll_top, current_view) VALUES (1, 0, ?)').run('all')
    }
  } catch (err) {
    console.error('Error initializing scroll_position:', err)
  }
  
  return db
}

function getDatabase() {
  if (!db) {
    initDatabase()
  }
  return db
}

function closeDatabase() {
  if (db) {
    db.close()
    db = null
  }
}

function imageExists(filePath) {
  const database = getDatabase()
  const row = database.prepare('SELECT id FROM images WHERE path = ?').get(filePath)
  return row !== undefined
}

function addImage(imageData) {
  const database = getDatabase()
  
  if (imageExists(imageData.path)) {
    return null
  }
  
  clearDeletedImage(imageData.path)
  
  const stmt = database.prepare(`
    INSERT INTO images (name, path, size, size_bytes, width, height, date_added, favorite, trashed)
    VALUES (@name, @path, @size, @sizeBytes, @width, @height, @dateAdded, @favorite, @trashed)
  `)
  
  try {
    const result = stmt.run({
      name: imageData.name,
      path: imageData.path,
      size: imageData.size || '0 KB',
      sizeBytes: imageData.sizeBytes || 0,
      width: imageData.width || 0,
      height: imageData.height || 0,
      dateAdded: imageData.dateAdded || new Date().toISOString(),
      favorite: imageData.favorite ? 1 : 0,
      trashed: imageData.trashed ? 1 : 0
    })
    
    if (result.changes > 0) {
      return result.lastInsertRowid
    }
    return null
  } catch (err) {
    console.error('Error adding image:', err)
    return null
  }
}

function getAllImages() {
  const database = getDatabase()
  const rows = database.prepare('SELECT * FROM images ORDER BY date_added DESC').all()
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    path: row.path,
    size: row.size,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    dimensions: `${row.width} x ${row.height}`,
    dateAdded: row.date_added,
    favorite: row.favorite === 1,
    trashed: row.trashed === 1,
    trashedAt: row.trashed_at,
    viewCount: row.view_count,
    lastViewed: row.last_viewed
  }))
}

function updateImage(id, updates) {
  const database = getDatabase()
  const fields = []
  const values = { id }
  
  if (updates.path !== undefined) {
    fields.push('path = @path')
    values.path = updates.path
  }
  if (updates.name !== undefined) {
    fields.push('name = @name')
    values.name = updates.name
  }
  if (updates.favorite !== undefined) {
    fields.push('favorite = @favorite')
    values.favorite = updates.favorite ? 1 : 0
  }
  if (updates.trashed !== undefined) {
    fields.push('trashed = @trashed')
    values.trashed = updates.trashed ? 1 : 0
  }
  if (updates.trashedAt !== undefined) {
    fields.push('trashed_at = @trashedAt')
    values.trashedAt = updates.trashedAt
  }
  if (updates.viewCount !== undefined) {
    fields.push('view_count = @viewCount')
    values.viewCount = updates.viewCount
  }
  if (updates.lastViewed !== undefined) {
    fields.push('last_viewed = @lastViewed')
    values.lastViewed = updates.lastViewed
  }
  if (updates.width !== undefined) {
    fields.push('width = @width')
    values.width = updates.width
  }
  if (updates.height !== undefined) {
    fields.push('height = @height')
    values.height = updates.height
  }
  if (updates.sizeBytes !== undefined) {
    fields.push('size_bytes = @sizeBytes')
    values.sizeBytes = updates.sizeBytes
  }
  
  if (fields.length > 0) {
    database.prepare(`UPDATE images SET ${fields.join(', ')} WHERE id = @id`).run(values)
  }
}

function deleteImage(id) {
  const database = getDatabase()
  try {
    const image = database.prepare('SELECT path FROM images WHERE id = ?').get(id)
    
    if (image) {
      database.prepare('INSERT OR IGNORE INTO deleted_images (path, date_deleted) VALUES (?, ?)').run(image.path, new Date().toISOString())
    }
    
    const result = database.prepare('DELETE FROM images WHERE id = ?').run(id)
    console.log('deleteImage result:', result)
    return result.changes
  } catch (err) {
    console.error('deleteImage error:', err)
    return 0
  }
}

function isImageDeleted(filePath) {
  const database = getDatabase()
  const row = database.prepare('SELECT id FROM deleted_images WHERE path = ?').get(filePath)
  return row !== undefined
}

function clearDeletedImage(filePath) {
  const database = getDatabase()
  database.prepare('DELETE FROM deleted_images WHERE path = ?').run(filePath)
}

function getScrollPosition() {
  const database = getDatabase()
  const row = database.prepare('SELECT * FROM scroll_position WHERE id = 1').get()
  return {
    scrollTop: row.scroll_top,
    currentView: row.current_view,
    lastImageId: row.last_image_id
  }
}

function saveScrollPosition(scrollTop, currentView, lastImageId) {
  const database = getDatabase()
  database.prepare(`
    UPDATE scroll_position 
    SET scroll_top = ?, current_view = ?, last_image_id = ?
    WHERE id = 1
  `).run(scrollTop, currentView, lastImageId || null)
}

function getImageById(id) {
  const database = getDatabase()
  const row = database.prepare('SELECT * FROM images WHERE id = ?').get(id)
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    size: row.size,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    dimensions: `${row.width} x ${row.height}`,
    dateAdded: row.date_added,
    favorite: row.favorite === 1,
    trashed: row.trashed === 1,
    trashedAt: row.trashed_at,
    viewCount: row.view_count,
    lastViewed: row.last_viewed
  }
}

function getSetting(key, defaultValue = null) {
  const database = getDatabase()
  const row = database.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? row.value : defaultValue
}

function setSetting(key, value) {
  const database = getDatabase()
  database.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value)
}

function addTempFavorite(path, name) {
  const database = getDatabase()
  try {
    const stmt = database.prepare('INSERT INTO temp_favorites (path, name, date_added) VALUES (?, ?, ?)')
    stmt.run(path, name, new Date().toISOString())
    return true
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return false
    }
    console.error('Error adding temp favorite:', err)
    return false
  }
}

function removeTempFavorite(path) {
  const database = getDatabase()
  database.prepare('DELETE FROM temp_favorites WHERE path = ?').run(path)
}

function getAllTempFavorites() {
  const database = getDatabase()
  return database.prepare('SELECT * FROM temp_favorites ORDER BY date_added DESC').all()
}

function clearTempFavorites() {
  const database = getDatabase()
  database.prepare('DELETE FROM temp_favorites').run()
}

function isTempFavorite(path) {
  const database = getDatabase()
  const row = database.prepare('SELECT id FROM temp_favorites WHERE path = ?').get(path)
  return row !== undefined
}

function addMonitoredFolder(path, name) {
  const database = getDatabase()
  try {
    const stmt = database.prepare('INSERT INTO monitored_folders (path, name, date_added) VALUES (?, ?, ?)')
    stmt.run(path, name, new Date().toISOString())
    return true
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return false
    }
    console.error('Error adding monitored folder:', err)
    return false
  }
}

function removeMonitoredFolder(path) {
  const database = getDatabase()
  database.prepare('DELETE FROM monitored_folders WHERE path = ?').run(path)
}

function getAllMonitoredFolders() {
  const database = getDatabase()
  const rows = database.prepare('SELECT * FROM monitored_folders ORDER BY name').all()
  return rows.map(row => ({
    id: row.id,
    path: row.path,
    name: row.name,
    dateAdded: row.date_added
  }))
}

function isMonitoredFolder(path) {
  const database = getDatabase()
  const row = database.prepare('SELECT id FROM monitored_folders WHERE path = ?').get(path)
  return row !== undefined
}

function addFolder(folderPath, folderName, parentId = null) {
  const database = getDatabase()
  try {
    const stmt = database.prepare('INSERT INTO folders (path, name, parent_id, date_added) VALUES (?, ?, ?, ?)')
    const result = stmt.run(folderPath, folderName, parentId, new Date().toISOString())
    return result.lastInsertRowid
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      const existing = database.prepare('SELECT id FROM folders WHERE path = ?').get(folderPath)
      return existing ? existing.id : null
    }
    console.error('Error adding folder:', err)
    return null
  }
}

function getFolderByPath(folderPath) {
  const database = getDatabase()
  return database.prepare('SELECT * FROM folders WHERE path = ?').get(folderPath)
}

function getFolderById(folderId) {
  const database = getDatabase()
  return database.prepare('SELECT * FROM folders WHERE id = ?').get(folderId)
}

function getAllFolders() {
  const database = getDatabase()
  return database.prepare('SELECT * FROM folders ORDER BY name').all()
}

function getChildFolders(parentId) {
  const database = getDatabase()
  return database.prepare('SELECT * FROM folders WHERE parent_id = ? ORDER BY name').all(parentId)
}

function getRootFolders() {
  const database = getDatabase()
  return database.prepare('SELECT * FROM folders WHERE parent_id IS NULL ORDER BY name').all()
}

function deleteFolder(folderId) {
  const database = getDatabase()
  database.prepare('DELETE FROM folders WHERE id = ?').run(folderId)
  database.prepare('DELETE FROM image_folders WHERE folder_id = ?').run(folderId)
}

function addImageToFolder(imageId, folderId) {
  const database = getDatabase()
  try {
    database.prepare('INSERT OR IGNORE INTO image_folders (image_id, folder_id) VALUES (?, ?)').run(imageId, folderId)
    return true
  } catch (err) {
    console.error('Error adding image to folder:', err)
    return false
  }
}

function removeImageFromFolder(imageId, folderId) {
  const database = getDatabase()
  database.prepare('DELETE FROM image_folders WHERE image_id = ? AND folder_id = ?').run(imageId, folderId)
}

function getImagesInFolder(folderId) {
  const database = getDatabase()
  const rows = database.prepare(`
    SELECT i.* FROM images i
    JOIN image_folders if ON i.id = if.image_id
    WHERE if.folder_id = ?
  `).all(folderId)
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    path: row.path,
    size: row.size,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    dateAdded: row.date_added,
    favorite: row.favorite === 1,
    trashed: row.trashed === 1,
    trashedAt: row.trashed_at,
    viewCount: row.view_count,
    lastViewed: row.last_viewed
  }))
}

function getFoldersForImage(imageId) {
  const database = getDatabase()
  const rows = database.prepare(`
    SELECT f.* FROM folders f
    JOIN image_folders if ON f.id = if.folder_id
    WHERE if.image_id = ?
  `).all(imageId)
  return rows.map(row => ({
    id: row.id,
    path: row.path,
    name: row.name,
    parentId: row.parent_id,
    dateAdded: row.date_added
  }))
}

function moveImagesBetweenFolders(sourceFolderId, destFolderId) {
  const database = getDatabase()
  
  const rows = database.prepare('SELECT image_id FROM image_folders WHERE folder_id = ?').all(sourceFolderId)
  
  for (const row of rows) {
    database.prepare('DELETE FROM image_folders WHERE image_id = ? AND folder_id = ?').run(row.image_id, sourceFolderId)
    database.prepare('INSERT OR IGNORE INTO image_folders (image_id, folder_id) VALUES (?, ?)').run(row.image_id, destFolderId)
  }
  
  console.log(`Moved ${rows.length} images from folder ${sourceFolderId} to ${destFolderId}`)
  return rows.length
}

function renameFolder(folderId, newName) {
  const database = getDatabase()
  database.prepare('UPDATE folders SET name = ? WHERE id = ?').run(newName, folderId)
  return true
}

function updateFolderParent(folderId, parentId) {
  const database = getDatabase()
  database.prepare('UPDATE folders SET parent_id = ? WHERE id = ?').run(parentId, folderId)
  return true
}

function clearDatabase() {
  const db = getDatabase()
  
  db.exec('DELETE FROM images')
  db.exec('DELETE FROM folders')
  db.exec('DELETE FROM monitored_folders')
  db.exec('DELETE FROM image_folders')
  db.exec('DELETE FROM deleted_images')
  db.exec('DELETE FROM temp_favorites')
  
  return true
}

module.exports = {
  initDatabase,
  getDatabase,
  getDataDir,
  closeDatabase,
  imageExists,
  addImage,
  getAllImages,
  updateImage,
  deleteImage,
  getScrollPosition,
  saveScrollPosition,
  getImageById,
  getSetting,
  setSetting,
  addTempFavorite,
  removeTempFavorite,
  getAllTempFavorites,
  clearTempFavorites,
  isTempFavorite,
  addMonitoredFolder,
  removeMonitoredFolder,
  getAllMonitoredFolders,
  isMonitoredFolder,
  addFolder,
  getFolderByPath,
  getFolderById,
  getAllFolders,
  getChildFolders,
  getRootFolders,
  deleteFolder,
  addImageToFolder,
  removeImageFromFolder,
  getImagesInFolder,
  getFoldersForImage,
  moveImagesBetweenFolders,
  renameFolder,
  updateFolderParent,
  isImageDeleted,
  clearDeletedImage,
  clearDatabase
}
