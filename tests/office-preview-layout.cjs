// Office frames disable scripting. Read the rendered layout from Chromium,
// including documents that Chromium places in a separate renderer process.
async function officeLayout(win, containing, minWidth = 0, inspectFont = false) {
  const debuggerApi = win.webContents.debugger;
  if (!debuggerApi.isAttached()) debuggerApi.attach();
  const snapshot = async sessionId => {
    const computedStyles = ['color', 'background-color', 'font-family', 'font-size', 'text-align', 'text-decoration-line'];
    const {documents, strings} = await debuggerApi.sendCommand('DOMSnapshot.captureSnapshot', {computedStyles}, sessionId);
    for (const {documentURL, layout, nodes} of documents) {
      if (strings[documentURL] !== 'about:srcdoc') continue;
      const boxes = layout.nodeIndex.map((node, i) => ({
        tag: strings[nodes.nodeName[node]], text: strings[layout.text[i]], bounds: layout.bounds[i],
        styles: Object.fromEntries(computedStyles.map((key,j) => [key, strings[layout.styles[i][j]]])),
      }));
      const index = boxes.findIndex(box => box.text?.includes(containing));
      if (index < 0 || !boxes.some(b => b.tag === 'HTML' && b.bounds[2] >= minWidth)) continue;
      if (inspectFont) {
        const command = (name, args = {}) => debuggerApi.sendCommand(name, args, sessionId);
        await command('DOM.enable');
        await command('CSS.enable');
        await command('DOM.getDocument');
        const parent = nodes.parentIndex[layout.nodeIndex[index]];
        const {nodeIds} = await command('DOM.pushNodesByBackendIdsToFrontend', {backendNodeIds:[nodes.backendNodeId[parent]]});
        boxes[index].fonts = (await command('CSS.getPlatformFontsForNode', {nodeId:nodeIds[0]})).fonts;
      }
      return boxes;
    }
  };
  const inline = await snapshot();
  if (inline) return inline;
  const {targetInfos} = await debuggerApi.sendCommand('Target.getTargets');
  for (const target of targetInfos.filter(t => t.type === 'iframe' && t.url === 'about:srcdoc')) {
    const {sessionId} = await debuggerApi.sendCommand('Target.attachToTarget', {targetId: target.targetId, flatten: true});
    try {
      const boxes = await snapshot(sessionId);
      if (boxes) return boxes;
    } finally { await debuggerApi.sendCommand('Target.detachFromTarget', {sessionId}); }
  }
}

module.exports = {officeLayout};
