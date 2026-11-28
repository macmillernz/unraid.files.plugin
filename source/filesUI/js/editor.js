/* filesUI - plain-text editor.
 *
 * Opening a text file (config, YAML, XML, INI, scripts...) swaps the file
 * list for this editor, in the same space, with Save and Discard. It is a
 * plain <textarea> with a line-number gutter: no syntax highlighting, so
 * nothing to download and nothing that can choke on a 50,000-line file.
 *
 * Saving goes to this plugin's own ajax.php (action=save), which writes
 * the file in place so it keeps its owner, mode and the disk it lives on.
 * The modification time read with the file is sent back, and a save is
 * refused if the file changed on disk in between - see ajax.php.
 *
 * Line endings are preserved: a textarea turns every \r\n into \n, so a
 * file that had CRLF endings gets them put back on save.
 */

window.filesUI = window.filesUI || {};

(function (app) {
  'use strict';

  /* Opened by a plain click. Anything else that is text can still be
     opened with Edit from the context menu or selection bar. */
  var EDITABLE = ['txt','text','log','md','markdown','nfo','csv','tsv','json','xml','yml','yaml',
                  'ini','cfg','conf','config','cnf','toml','env','properties','prop','list',
                  'sh','bash','zsh','py','php','js','css','html','htm','sql','service','timer',
                  'plg','page','cron','rules','nginx','tmpl','template','dockerfile','gitignore',
                  'srt','vtt','m3u','m3u8','diff','patch'];

  var root, el = {}, file = null, original = '', crlf = false, indent = '  ';
  var savedScroll = 0, lineCount = 0, saving = false, gutterFrame = 0;

  function build() {
    if (root) return;
    root = document.getElementById('filesUI-root');
    el.panel    = document.getElementById('filesUI-editor');
    el.title    = document.getElementById('filesUI-editor-title');
    el.path     = document.getElementById('filesUI-editor-path');
    el.notice   = document.getElementById('filesUI-editor-notice');
    el.gutter   = document.getElementById('filesUI-editor-gutter');
    el.text     = document.getElementById('filesUI-editor-text');
    el.state    = document.getElementById('filesUI-editor-state');
    el.info     = document.getElementById('filesUI-editor-info');
    el.save     = document.getElementById('filesUI-editor-save');
    el.discard  = document.getElementById('filesUI-editor-discard');
    el.close    = document.getElementById('filesUI-editor-close');

    el.save.addEventListener('click', function () { save(false); });
    el.discard.addEventListener('click', discard);
    el.close.addEventListener('click', function () { api.requestClose(); });

    el.text.addEventListener('input', onInput);
    el.text.addEventListener('scroll', function () { el.gutter.scrollTop = el.text.scrollTop; });
    el.text.addEventListener('keydown', onTextKey);
    ['keyup', 'click', 'select'].forEach(function (type) {
      el.text.addEventListener(type, scheduleInfo);
    });

    // Editor shortcuts live at document level so Ctrl+S and Escape work
    // with focus on the buttons too, not only inside the text.
    document.addEventListener('keydown', function (e) {
      if (!api.isOpen() || !document.getElementById('filesUI-modal-overlay').hidden) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        save(false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        api.requestClose();
      }
    });

    // Leaving the page (reload, another Unraid tab) with unsaved edits.
    window.addEventListener('beforeunload', function (e) {
      if (api.isDirty()) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  /* ---------------------------------------------------------- display */

  function show() {
    var pane = document.getElementById('filesUI-pane');
    savedScroll = pane.scrollTop;
    if (app.preview && app.preview.isOpen()) app.preview.close();
    root.classList.add('is-editing');
    el.panel.setAttribute('aria-hidden', 'false');
  }

  function hide() {
    root.classList.remove('is-editing');
    el.panel.setAttribute('aria-hidden', 'true');
    file = null;
    original = '';
    el.text.value = '';
    el.gutter.textContent = '';
    lineCount = 0;
    // The list was display:none, so put it back where it was and let the
    // virtualised rows redraw for that offset.
    var pane = document.getElementById('filesUI-pane');
    pane.scrollTop = savedScroll;
    pane.dispatchEvent(new Event('scroll'));
  }

  function notice(kind, html) {
    el.notice.className = 'filesUI-editor-notice' + (kind ? ' is-' + kind : '');
    el.notice.innerHTML = html || '';
    el.notice.hidden = !html;
  }

  function updateState() {
    var dirty = api.isDirty();
    el.save.disabled    = !file || !file.writable || !dirty || saving;
    el.discard.disabled = !file || saving;
    el.state.textContent = saving ? 'Saving…' : (dirty ? 'Unsaved changes' : '');
    el.state.classList.toggle('is-dirty', dirty && !saving);
    el.title.textContent = (dirty ? '● ' : '') + (file ? file.name : '');
  }

  /* Line numbers. Rebuilt only when the number of lines changes, which is
     what keeps typing cheap in a large file. */
  function renderGutter() {
    gutterFrame = 0;
    var value = el.text.value, count = 1, i = -1;
    while ((i = value.indexOf('\n', i + 1)) !== -1) count++;
    if (count !== lineCount) {
      lineCount = count;
      var out = new Array(count);
      for (var n = 0; n < count; n++) out[n] = n + 1;
      el.gutter.textContent = out.join('\n');
    }
    el.gutter.scrollTop = el.text.scrollTop;
  }

  var infoFrame = 0;
  function scheduleInfo() {
    if (!infoFrame) infoFrame = requestAnimationFrame(renderInfo);
  }

  function renderInfo() {
    infoFrame = 0;
    if (!file) return;
    var pos = el.text.selectionStart || 0;
    var before = el.text.value.slice(0, pos);
    var line = 1, i = -1;
    while ((i = before.indexOf('\n', i + 1)) !== -1) line++;
    var col = pos - before.lastIndexOf('\n');
    el.info.textContent = 'Ln ' + line + ', Col ' + col
      + '   ·   ' + lineCount + ' lines   ·   ' + (crlf ? 'CRLF' : 'LF') + '   ·   UTF-8';
  }

  function onInput() {
    if (!gutterFrame) gutterFrame = requestAnimationFrame(renderGutter);
    updateState();
    scheduleInfo();
  }

  /* Tab indents rather than leaving the editor - in YAML and Python the
     indentation *is* the content. Shift+Tab still moves focus out, so the
     editor is never a keyboard trap. */
  function onTextKey(e) {
    if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || el.text.readOnly) return;
    e.preventDefault();
    // execCommand keeps the browser's own undo history intact, which
    // assigning to .value would wipe.
    if (!document.execCommand || !document.execCommand('insertText', false, indent)) {
      var start = el.text.selectionStart, end = el.text.selectionEnd;
      el.text.setRangeText(indent, start, end, 'end');
      onInput();
    }
  }

  /* ---------------------------------------------------------- loading */

  function load(entry) {
    file = { path: entry.path, name: entry.name, writable: false, mtime: 0 };
    el.title.textContent = entry.name;
    el.path.textContent = entry.path;
    el.path.title = entry.path;
    el.text.value = '';
    el.text.readOnly = true;
    el.info.textContent = '';
    notice('', '');
    el.gutter.textContent = '';
    lineCount = 0;
    el.text.placeholder = 'Loading…';
    updateState();

    return app.readText(entry.path).then(function (data) {
      if (!file || file.path !== entry.path) return;   // closed or replaced meanwhile
      var content = data.content;
      crlf = content.indexOf('\r\n') !== -1;
      if (crlf) content = content.replace(/\r\n/g, '\n');
      // Indent with whatever the file already uses.
      indent = /^\t/m.test(content) && !/^ {2,}\S/m.test(content) ? '\t' : '  ';

      file.writable = !!data.writable;
      file.mtime = data.mtime;
      original = content;
      el.text.placeholder = '';
      el.text.value = content;
      el.text.readOnly = !file.writable;
      el.text.scrollTop = 0;
      el.text.setSelectionRange(0, 0);
      if (!file.writable) {
        notice('warn', '<i class="fa fa-lock"></i> Read-only - you do not have permission to change this file.');
      }
      renderGutter();
      renderInfo();
      updateState();
      el.text.focus();
    }).catch(function (err) {
      if (!file || file.path !== entry.path) return;
      // Binary, too big or not UTF-8: the preview panel is the right place
      // for it, and it still offers Download.
      hide();
      updateState();
      app.setStatus('Cannot edit ' + entry.name + ': ' + err.message + '.');
      if (app.preview) app.preview.open(entry);
    });
  }

  /* ----------------------------------------------------------- saving */

  function save(force) {
    if (!file || !file.writable || saving || !api.isDirty()) return;
    var target = file;
    var text = el.text.value;
    var body = crlf ? text.replace(/\n/g, '\r\n') : text;

    saving = true;
    updateState();
    notice('', '');

    app.saveText(target.path, body, target.mtime, force).then(function (data) {
      saving = false;
      if (file !== target) return;
      target.mtime = data.mtime;
      original = text;
      updateState();
      el.state.textContent = 'Saved';
      app.setStatus('Saved ' + target.name + '.');
      app.refresh();
    }).catch(function (err) {
      saving = false;
      updateState();
      if (file !== target) return;
      if (err.status === 409) {
        app.modal.open({
          title: 'File changed on disk',
          body: '<p><b>' + app.escapeHtml(target.name) + '</b> was changed by something else after you '
              + 'opened it. Saving now will replace those changes with yours.</p>',
          buttons: [
            { label: 'Cancel' },
            { label: 'Reload from disk', action: function () { load(target); } },
            { label: 'Overwrite', danger: true, action: function () { setTimeout(function () { save(true); }); } }
          ]
        });
        return;
      }
      notice('error', '<i class="fa fa-exclamation-triangle"></i> Not saved: ' + app.escapeHtml(err.message));
    });
  }

  function discard() {
    if (!api.isDirty()) { hide(); return; }
    app.modal.confirm({
      title: 'Discard changes?',
      body: '<p>Your changes to <b>' + app.escapeHtml(file.name) + '</b> will be lost.</p>',
      confirmLabel: 'Discard',
      danger: true,
      onConfirm: function () { hide(); }
    });
  }

  /* -------------------------------------------------------------- api */

  var api = {
    /* Whether a plain click on this entry should open the editor. */
    canEdit: function (entry) {
      if (!entry || entry.dir) return false;
      var ext = (entry.ext || '').toLowerCase();
      // Extensionless files on Unraid are mostly config (go, .env, ...).
      return !ext || EDITABLE.indexOf(ext) !== -1;
    },

    open: function (entry) {
      build();
      if (entry.dir) return Promise.resolve();
      if (file && file.path === entry.path) return Promise.resolve();
      return api.guard(function () {
        show();
        return load(entry);
      });
    },

    isOpen: function () { return !!root && root.classList.contains('is-editing'); },

    isDirty: function () { return !!file && !el.text.readOnly && el.text.value !== original; },

    current: function () { return file; },

    /* Close, asking first if there are unsaved changes. */
    requestClose: function () {
      if (api.isOpen()) discard();
    },

    /* Run `next` once the editor is out of the way: immediately if it is
       closed or has nothing unsaved, otherwise after the user agrees to
       discard. Resolves to whatever `next` returns, or false if the user
       kept editing. */
    guard: function (next) {
      if (!api.isOpen()) return Promise.resolve(next());
      if (!api.isDirty()) { hide(); return Promise.resolve(next()); }
      return new Promise(function (resolve) {
        var settled = false;
        app.modal.open({
          title: 'Discard changes?',
          body: '<p>You have unsaved changes to <b>' + app.escapeHtml(file.name) + '</b>.</p>',
          onClose: function () { if (!settled) { settled = true; resolve(false); } },
          buttons: [
            { label: 'Keep editing' },
            { label: 'Discard', danger: true, action: function () {
                settled = true;
                // Let the modal finish closing before the next step opens
                // anything of its own (another dialog, the preview).
                setTimeout(function () { hide(); resolve(next()); });
              } }
          ]
        });
      });
    }
  };

  app.editor = api;

}(window.filesUI));
