const { contextBridge, ipcRenderer } = require('electron')

/** 主进程创建的确认窗口：只暴露初始化数据与结果回传 */
contextBridge.exposeInMainWorld('confirmBridge', {
  onInit: callback => {
    ipcRenderer.on('confirm:init', (_event, data) => callback(data))
  },
  resolve: choice => ipcRenderer.send('confirm:resolve', choice === true),
  resize: height => ipcRenderer.send('confirm:resize', height),
})
