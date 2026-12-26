'use strict';

const { Menu } = require('electron');

// Native context menu entries for plain-text inputs (the search bar and other editable fields).
function buildEditContextMenuTemplate(params = {}) {
  const flags = params.editFlags || {};

  return [
    { role: 'undo', label: 'Undo', enabled: Boolean(flags.canUndo) },
    { role: 'redo', label: 'Redo', enabled: Boolean(flags.canRedo) },
    { type: 'separator' },
    { role: 'cut', label: 'Cut', enabled: Boolean(flags.canCut) },
    { role: 'copy', label: 'Copy', enabled: Boolean(flags.canCopy) },
    { role: 'paste', label: 'Paste', enabled: Boolean(flags.canPaste) },
    { role: 'delete', label: 'Delete', enabled: Boolean(flags.canDelete) },
    { type: 'separator' },
    { role: 'selectAll', label: 'Select All', enabled: Boolean(flags.canSelectAll) },
  ];
}

// Rich editors (the naming template builders) handle their own right-click actions.
function isPlainTextEditable(params) {
  return Boolean(params?.isEditable) && !params?.editFlags?.canEditRichly;
}

// Shows the native edit context menu for plain-text editable fields.
function attachEditContextMenu(webContents, { window } = {}) {
  if (!webContents || typeof webContents.on !== 'function') {
    return null;
  }

  const onContextMenu = (_event, params) => {
    if (!isPlainTextEditable(params)) {
      return;
    }

    const menu = Menu.buildFromTemplate(buildEditContextMenuTemplate(params));
    menu.popup(window && !window.isDestroyed() ? { window } : {});
  };

  webContents.on('context-menu', onContextMenu);
  return () => webContents.removeListener('context-menu', onContextMenu);
}

module.exports = {
  buildEditContextMenuTemplate,
  isPlainTextEditable,
  attachEditContextMenu,
};
