'use strict';
// Development self test: drives the real window end to end. Enabled only by FRAMEFORGE_SELFTEST=<json file>.
const fs = require('fs'), path = require('path');
module.exports = async function (win, app, hooks = {}) {
  const cfg = JSON.parse(fs.readFileSync(process.env.FRAMEFORGE_SELFTEST, 'utf8'));
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => fs.writeFileSync(path.join(cfg.outDir, name + '.png'), (await win.webContents.capturePage()).toPNG());
  const result = { steps: [] };
  try {
    while (!(await js('window.__ready === true && window.__test.S.caps.ready'))) await sleep(200);
    for (const step of cfg.steps) {
      if (step.size) { win.setSize(step.size[0], step.size[1]); await sleep(500); }
      if (step.pre) await js(step.pre);
      if (step.set) await js(`window.__test.set(${JSON.stringify(step.set)})`);
      if (step.add) await js(`window.__test.addPaths(${JSON.stringify(step.add)})`);
      if (step.fakeInstall) hooks.fakeInstall(step.fakeInstall[0], step.fakeInstall[1]);
      if (step.js) await js(step.js);
      if (step.copy) fs.copyFileSync(step.copy[0], step.copy[1]);
      if (step.waitJs) { const t0 = Date.now(); while (!(await js(step.waitJs)) && Date.now() - t0 < 120000) await sleep(300); }
      if (step.closeAfter) { // close the window while converting (as the user would), then let the app quit by itself
        await js('window.__test.start()');
        await sleep(step.closeAfter);
        result.steps.push({ name: step.name, closedWhile: await js('window.__test.S.items.map(i => i.state)') });
        fs.writeFileSync(path.join(cfg.outDir, 'result.json'), JSON.stringify(result, null, 1));
        win.destroy();
        return;
      }
      if (step.start) {
        await js('window.__test.start()');
        if (step.shotDuring) { await sleep(step.shotDuring); await shot(step.name + '-during'); }
        while (await js('window.__test.S.running')) await sleep(200);
      }
      await sleep(400);
      if (step.name) await shot(step.name);
      result.steps.push({ name: step.name, items: await js('window.__test.S.items.map(i => ({name:i.name,state:i.state,label:i.label,msg:i.msg||i.error,outPath:i.outPath,outSize:i.outSize,quality:i.quality,kept:i.kept,auto:i.auto,secondPass:i.secondPass,smart:i.smart,placeNote:i.placeNote,fellBack:i.fellBack,notes:i.notes}))'),
        caps: await js('JSON.stringify(window.__test.S.caps)'), undo: await js('window.__test.S.undoCount || 0'), cmd: await js('document.querySelector("#cmd").textContent'), summary: await js('document.querySelector("#summary").textContent'), chips: await js('document.querySelector("#chips").textContent') });
    }
  } catch (e) { result.error = String(e && e.stack || e); }
  fs.writeFileSync(path.join(cfg.outDir, 'result.json'), JSON.stringify(result, null, 1));
  app.exit(0);
};
