const { contextBridge, ipcRenderer, webUtils } = require('electron');
const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
contextBridge.exposeInMainWorld('FF', {
  init: call('init'), addPaths: call('add-paths'), pickFiles: call('pick-files'), pickFolder: call('pick-folder'),
  pickOutDir: call('pick-outdir'), preview: call('preview'), start: call('start'), cancel: call('cancel'),
  saveSettings: call('save-settings'), detect: call('detect'), reveal: call('reveal'), openLog: call('open-log'), about: call('about'), openData: call('open-data'), openUrl: call('open-url'), openFfDir: call('open-ffdir'), undo: call('undo'), compare: call('compare'), compareClose: call('compare-close'), comparePlay: call('compare-play'), ffCheck: call('ff-check'), ffUpgrade: call('ff-upgrade'), ffPage: call('ff-page'), watch: call('watch'),
  pathOf: (f) => webUtils.getPathForFile(f),
  on: (ch, fn) => ipcRenderer.on(ch, (_e, d) => fn(d)),
});
