import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  ColumnSchema,
  DuplicateInfo,
  FindMatchesRequest,
  FindMatchesResult,
  GetDuplicatesRequest,
  IpcApi,
  MemLoadState,
  JoinFilesRequest,
  OpenFileResult,
  PageRequest,
  PageResult,
  TableStats,
} from '@shared/types'

const api: IpcApi = {
  openFile: (filePath, opts) =>
    ipcRenderer.invoke('mztad:openFile', filePath, opts) as Promise<OpenFileResult>,
  getPage: (req: PageRequest) => ipcRenderer.invoke('mztad:getPage', req) as Promise<PageResult>,
  cancel: (queryId) => ipcRenderer.invoke('mztad:cancel', queryId) as Promise<void>,
  runSql: (sql) =>
    ipcRenderer.invoke('mztad:runSql', sql) as Promise<{ columns: ColumnSchema[]; rows: Record<string, unknown>[] }>,
  runSqlAsView: (baseTableId, sql) =>
    ipcRenderer.invoke('mztad:runSqlAsView', baseTableId, sql) as Promise<OpenFileResult>,
  resetToBase: (baseTableId) =>
    ipcRenderer.invoke('mztad:resetToBase', baseTableId) as Promise<OpenFileResult>,
  closeTable: (tableId) => ipcRenderer.invoke('mztad:closeTable', tableId) as Promise<void>,
  findMatches: (req: FindMatchesRequest) =>
    ipcRenderer.invoke('mztad:findMatches', req) as Promise<FindMatchesResult>,
  getDuplicates: (req: GetDuplicatesRequest) =>
    ipcRenderer.invoke('mztad:getDuplicates', req) as Promise<DuplicateInfo>,
  joinFiles: (req: JoinFilesRequest) =>
    ipcRenderer.invoke('mztad:joinFiles', req) as Promise<OpenFileResult>,
  getStats: (tableId) => ipcRenderer.invoke('mztad:getStats', tableId) as Promise<TableStats>,
  pickDataFile: () => ipcRenderer.invoke('mztad:pickDataFile') as Promise<string | null>,
  getRecents: () => ipcRenderer.invoke('mztad:getRecents') as Promise<string[]>,
  clearRecents: () => ipcRenderer.invoke('mztad:clearRecents') as Promise<void>,
  onOpenFile: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, p: string) => cb(p)
    ipcRenderer.on('mztad:open-file', listener)
    return () => ipcRenderer.removeListener('mztad:open-file', listener)
  },
  onFileChanged: (cb) => {
    const listener = () => cb()
    ipcRenderer.on('mztad:file-changed', listener)
    return () => ipcRenderer.removeListener('mztad:file-changed', listener)
  },
  onMemLoad: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, tableId: string, state: MemLoadState) =>
      cb(tableId, state)
    ipcRenderer.on('mztad:mem-load', listener)
    return () => ipcRenderer.removeListener('mztad:mem-load', listener)
  },
  pathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return undefined
    }
  },
}

contextBridge.exposeInMainWorld('api', api)
