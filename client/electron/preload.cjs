const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', {
  platform: process.platform,
  syncSettings: settings => ipcRenderer.send('settings:sync', settings),
  appInfo: () => ipcRenderer.invoke('app:info'),
  credentials: {
    // targets：{ db?: {host,port,user}, ssh?: {host,port,user} }，密码会绑定到这些目标上
    set: (id, password, sshPassword, targets) => ipcRenderer.invoke('credential:set', id, password, sshPassword, targets),
    has: (id, targets) => ipcRenderer.invoke('credential:has', id, targets),
    clear: id => ipcRenderer.invoke('credential:clear', id),
    clearAll: () => ipcRenderer.invoke('credential:clear-all'),
  },
  db: {
    test: (profile, password, sshPassword) => ipcRenderer.invoke('db:test', profile, password, sshPassword),
    connect: (id, profile, password, sshPassword) => ipcRenderer.invoke('db:connect', id, profile, password, sshPassword),
    disconnect: id => ipcRenderer.invoke('db:disconnect', id),
    start: payload => ipcRenderer.invoke('db:query-start', payload),
    cancel: requestId => ipcRenderer.invoke('db:query-cancel', requestId),
    transaction: (id, action) => ipcRenderer.invoke('db:transaction', id, action),
    objects: (id, database, options) => ipcRenderer.invoke('db:objects', id, database, options),
    redisKeyMeta: (id, database, key) => ipcRenderer.invoke('db:redis-key-meta', id, database, key),
    redisKeyValue: (id, database, key) => ipcRenderer.invoke('db:redis-key-value', id, database, key),
    redisKeyAction: (id, database, key, action, value) => ipcRenderer.invoke('db:redis-key-action', id, database, key, action, value),
    redisSelect: (id, database) => ipcRenderer.invoke('db:redis-select', id, database),
    redisStreamStart: payload => ipcRenderer.invoke('db:redis-stream-start', payload),
    redisStreamStop: streamId => ipcRenderer.invoke('db:redis-stream-stop', streamId),
    onRedisStream: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('db:redis-stream', listener)
      return () => ipcRenderer.removeListener('db:redis-stream', listener)
    },
    tableMeta: (id, database, table) => ipcRenderer.invoke('db:table-meta', id, database, table),
    tablePage: payload => ipcRenderer.invoke('db:table-page', payload),
    tableExport: payload => ipcRenderer.invoke('db:table-export', payload),
    onExportProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('db:export-progress', listener)
      return () => ipcRenderer.removeListener('db:export-progress', listener)
    },
    tableStructure: (id, database, table) => ipcRenderer.invoke('db:table-structure', id, database, table),
    tableDesignPreview: payload => ipcRenderer.invoke('db:table-design-preview', payload),
    tableDesignApply: payload => ipcRenderer.invoke('db:table-design-apply', payload),
    sqliteDesignPreview: payload => ipcRenderer.invoke('sqlite:table-design-preview', payload),
    sqliteDesignApply: payload => ipcRenderer.invoke('sqlite:table-design-apply', payload),
    tableCommit: payload => ipcRenderer.invoke('db:table-commit', payload),
    databases: id => ipcRenderer.invoke('db:databases', id),
    characterSets: id => ipcRenderer.invoke('db:character-sets', id),
    tableAction: (id, payload) => ipcRenderer.invoke('db:table-action', id, payload),
    dropDatabase: (id, database) => ipcRenderer.invoke('db:drop-database', id, database),
    databaseCharsetPreview: (id, payload) => ipcRenderer.invoke('db:database-charset-preview', id, payload),
    databaseCharsetApply: (id, payload) => ipcRenderer.invoke('db:database-charset-apply', id, payload),
    objectDefinition: (id, payload) => ipcRenderer.invoke('db:object-definition', id, payload),
    createView: (id, payload) => ipcRenderer.invoke('db:create-view', id, payload),
    objectApply: (id, payload) => ipcRenderer.invoke('db:object-apply', id, payload),
    createObject: (id, payload) => ipcRenderer.invoke('db:object-create', id, payload),
    objectDrop: (id, payload) => ipcRenderer.invoke('db:object-drop', id, payload),
    tableConvertCharsetPreview: (id, payload) => ipcRenderer.invoke('db:table-convert-charset-preview', id, payload),
    tableConvertCharsetApply: (id, payload) => ipcRenderer.invoke('db:table-convert-charset-apply', id, payload),
    onConvertProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('db:convert-progress', listener)
      return () => ipcRenderer.removeListener('db:convert-progress', listener)
    },
    onDesignProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('db:design-progress', listener)
      return () => ipcRenderer.removeListener('db:design-progress', listener)
    },
    onStream: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('db:stream', listener)
      return () => ipcRenderer.removeListener('db:stream', listener)
    },
  },
  csv: {
    pick: payload => ipcRenderer.invoke('csv:pick', payload),
    preview: payload => ipcRenderer.invoke('csv:preview', payload),
    release: token => ipcRenderer.invoke('csv:release', token),
    importTable: payload => ipcRenderer.invoke('db:table-import', payload),
    onImportProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('db:import-progress', listener)
      return () => ipcRenderer.removeListener('db:import-progress', listener)
    },
  },
  update: {
    check: url => ipcRenderer.invoke('update:check', url),
    download: payload => ipcRenderer.invoke('update:download', payload),
    launch: filePath => ipcRenderer.invoke('update:launch', filePath),
    showInFolder: filePath => ipcRenderer.invoke('update:show-file', filePath),
    onProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('update:progress', listener)
      return () => ipcRenderer.removeListener('update:progress', listener)
    },
  },
  ai: {    chat: payload => ipcRenderer.invoke('ai:chat', payload),
    cancel: requestId => ipcRenderer.invoke('ai:cancel', requestId),
    approveWrite: proposalId => ipcRenderer.invoke('ai:write-approve', proposalId),
    rejectWrite: proposalId => ipcRenderer.invoke('ai:write-reject', proposalId),
    hasKey: () => ipcRenderer.invoke('ai:key-has'),
    setKey: key => ipcRenderer.invoke('ai:key-set', key),
    clearKey: () => ipcRenderer.invoke('ai:key-clear'),
    test: () => ipcRenderer.invoke('ai:test'),
    configGet: () => ipcRenderer.invoke('ai:config-get'),
    configSave: payload => ipcRenderer.invoke('ai:config-save', payload),
    onStream: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('ai:stream', listener)
      return () => ipcRenderer.removeListener('ai:stream', listener)
    },
  },
  http: {
    request: payload => ipcRenderer.invoke('http:request', payload),
    cancel: id => ipcRenderer.invoke('http:cancel', id),
  },
  ops: {
    test: payload => ipcRenderer.invoke('ops:test', payload),
    connect: payload => ipcRenderer.invoke('ops:connect', payload),
    write: (id, data) => ipcRenderer.invoke('ops:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.invoke('ops:resize', id, cols, rows),
    disconnect: id => ipcRenderer.invoke('ops:disconnect', id),
    overview: id => ipcRenderer.invoke('ops:overview', id),
    sftpHome: id => ipcRenderer.invoke('ops:sftp-home', id),
    sftpList: (id, remotePath) => ipcRenderer.invoke('ops:sftp-list', id, remotePath),
    sftpDownload: (id, remotePath) => ipcRenderer.invoke('ops:sftp-download', id, remotePath),
    sftpUpload: (id, remoteDir) => ipcRenderer.invoke('ops:sftp-upload', id, remoteDir),
    sftpMkdir: (id, remotePath) => ipcRenderer.invoke('ops:sftp-mkdir', id, remotePath),
    sftpRemove: (id, remotePath, isDir) => ipcRenderer.invoke('ops:sftp-remove', id, remotePath, isDir),
    sftpCancel: id => ipcRenderer.invoke('ops:sftp-cancel', id),
    exportConnections: payload => ipcRenderer.invoke('ops:export-connections', payload),
    importConnections: () => ipcRenderer.invoke('ops:import-connections'),
    pickKey: () => ipcRenderer.invoke('ops:pick-key'),
    hostKeyInspect: payload => ipcRenderer.invoke('ops:host-key-inspect', payload),
    hostKeyTrust: payload => ipcRenderer.invoke('ops:host-key-trust', payload),
    hostKeyForget: payload => ipcRenderer.invoke('ops:host-key-forget', payload),
    auditQuery: filter => ipcRenderer.invoke('ops:audit-query', filter),
    auditExport: filter => ipcRenderer.invoke('ops:audit-export', filter),
    auditClear: () => ipcRenderer.invoke('ops:audit-clear'),
    auditRecord: payload => ipcRenderer.invoke('ops:audit-record', payload),
    onTransferProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('ops:transfer-progress', listener)
      return () => ipcRenderer.removeListener('ops:transfer-progress', listener)
    },
    onStream: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('ops:stream', listener)
      return () => ipcRenderer.removeListener('ops:stream', listener)
    },
  },
  capture: {
    info: () => ipcRenderer.invoke('capture:info'),
    start: payload => ipcRenderer.invoke('capture:start', payload),
    stop: () => ipcRenderer.invoke('capture:stop'),
    list: () => ipcRenderer.invoke('capture:list'),
    clear: () => ipcRenderer.invoke('capture:clear'),
    certInfo: () => ipcRenderer.invoke('capture:cert-info'),
    certInstall: () => ipcRenderer.invoke('capture:cert-install'),
    certExport: () => ipcRenderer.invoke('capture:cert-export'),
    certUninstall: () => ipcRenderer.invoke('capture:cert-uninstall'),
    certRegenerate: () => ipcRenderer.invoke('capture:cert-regenerate'),
    onEvent: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('capture:event', listener)
      return () => ipcRenderer.removeListener('capture:event', listener)
    },
  },
  loadtest: {
    start: payload => ipcRenderer.invoke('loadtest:start', payload),
    stop: () => ipcRenderer.invoke('loadtest:stop'),
    state: () => ipcRenderer.invoke('loadtest:state'),
    onEvent: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('loadtest:event', listener)
      return () => ipcRenderer.removeListener('loadtest:event', listener)
    },
  },
  config: {
    load: () => ipcRenderer.invoke('config:load'),
    save: list => ipcRenderer.invoke('config:save', list),
  },
  apiStore: {
    load: () => ipcRenderer.invoke('api-store:load'),
    save: data => ipcRenderer.invoke('api-store:save', data),
  },
  apiGlobals: {
    load: () => ipcRenderer.invoke('api-globals:load'),
    save: data => ipcRenderer.invoke('api-globals:save', data),
  },
  apiCookies: {
    list: () => ipcRenderer.invoke('cookies:list'),
    remove: id => ipcRenderer.invoke('cookies:remove', id),
    clear: domain => ipcRenderer.invoke('cookies:clear', domain),
  },
  sessions: {
    list: () => ipcRenderer.invoke('sessions:list'),
    save: session => ipcRenderer.invoke('sessions:save', session),
    remove: id => ipcRenderer.invoke('sessions:remove', id),
  },
  tasks: {
    cancel: taskId => ipcRenderer.invoke('task:cancel', taskId),
  },
  files: {
    openSql: () => ipcRenderer.invoke('sql:open'),
    saveSql: payload => ipcRenderer.invoke('sql:save', payload),
    saveText: payload => ipcRenderer.invoke('file:save-text', payload),
    openText: () => ipcRenderer.invoke('file:open-text'),
    pickUpload: () => ipcRenderer.invoke('file:pick-upload'),
    releaseUpload: token => ipcRenderer.invoke('file:release-upload', token),
  },
  pickSshKey: () => ipcRenderer.invoke('ssh:pick-key'),
  pickSqliteFile: () => ipcRenderer.invoke('sqlite:pick-file'),
  createSqliteFile: () => ipcRenderer.invoke('sqlite:create-file'),
  exporter: {
    // payload.format: 'csv' | 'json' | 'xlsx'
    start: payload => ipcRenderer.invoke('export:start', payload),
    chunk: (token, rows) => ipcRenderer.invoke('export:chunk', token, rows),
    end: token => ipcRenderer.invoke('export:end', token),
    cancel: token => ipcRenderer.invoke('export:cancel', token),
  },
})
