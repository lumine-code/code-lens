const { CompositeDisposable, EditorViewport } = require("lumine");
const ProviderRegistry = require("./provider-registry");

// Extra settle time on top of the buffer's own stopped-changing delay: lens
// positions are anchored markers, so refetching lazily is fine.
const FETCH_DEBOUNCE_MS = 1000;

const PLACEHOLDER = "…";

// A provider may return a Range or a bare point-pair array, and only the start
// row places the lens.
const startRow = (range) => {
  if (!range) return null;
  const start = Array.isArray(range) ? range[0] : range.start;
  if (!start) return null;
  const row = Array.isArray(start) ? start[0] : start.row;
  return Number.isInteger(row) && row >= 0 ? row : null;
};

// A titleless lens is a placeholder waiting to be resolved, so one from a
// provider that cannot resolve it would read "…" for good.
const isRenderable = ({ lens, provider }) =>
  !!lens && (lens.title != null || typeof provider.resolveCodeLens === "function");

// All links in a row share one marker. A cached lens can still name its
// pre-edit row, but a new link or registration supplies a fresh position.
function replaysRow(previous, next) {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const item = next[i];
    if (
      !item.preserveMarkerOnReuse ||
      item.record !== previous[i].record ||
      item.lens !== previous[i].lens
    )
      return false;
  }
  return true;
}

// Renders the registered providers' lenses as block decorations above the rows
// they annotate. Unresolved lenses show a placeholder and resolve lazily when
// their row scrolls into view. The gate is the scoped config code-lens.enabled
// — on by default, so it can be switched off per language.
module.exports = class CodeLensManager {
  constructor() {
    this.disposed = false;
    this.registry = new ProviderRegistry();
    this.tracker = new EditorViewport({
      isEnabled: (editor) => editor.getGrammar() !== lumine.grammars.nullGrammar,
    });
    this.states = new Map();
    this.subscriptions = new CompositeDisposable(
      lumine.workspace.observeTextEditors((editor) => this.watchEditor(editor)),
      this.registry.onDidChange(() => this.fetchAll()),
      this.registry.onDidInvalidate(({ editor }) =>
        editor ? this.fetchEditor(editor) : this.fetchAll(),
      ),
      this.tracker.onDidBecomeStale(({ editor, range }) => this.resolveVisible(editor, range)),
      lumine.config.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("code-lens.enabled")) this.fetchAll();
      }),
      lumine.commands.add("lumine-workspace", {
        "code-lens:toggle": {
          description: "Show or hide the lens links above your code.",
          checked: () => Boolean(lumine.config.get("code-lens.enabled")),
          didDispatch: (event) => this.toggle(event),
        },
      }),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "code-lens:refresh": {
          description: "Ask the providers for this file's lenses again.",
          isAvailable: (event) => {
            const editor = this.editorForEvent(event);
            return Boolean(editor && editor.getGrammar?.() !== lumine.grammars.nullGrammar);
          },
          didDispatch: (event) => this.refresh(event),
        },
      }),
    );
  }

  editorForEvent(event) {
    const direct = lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false });
    if (direct) return direct;
    const context = event?.context;
    if (context)
      return (
        context.embeddedEditor ??
        context.editor ??
        context.window?.getEditorContainer?.()?.getActiveEmbeddedTextEditor?.() ??
        null
      );
    return (
      lumine.workspace.getActiveEmbeddedTextEditor() ??
      lumine.workspace.getActiveTextEditor() ??
      null
    );
  }

  // The global value, which is what the settings page shows. A language with an
  // override of its own keeps it, and says so rather than appearing to ignore
  // the command.
  toggle(event) {
    const next = !lumine.config.get("code-lens.enabled");
    lumine.config.set("code-lens.enabled", next);
    const editor = this.editorForEvent(event);
    if (!editor) return;
    const scoped = lumine.config.get("code-lens.enabled", {
      scope: editor.getRootScopeDescriptor(),
    });
    if (scoped === next) return;
    lumine.notifications.addWarning(`Code lenses stay ${scoped ? "on" : "off"} for this language`, {
      description:
        "This language has a setting of its own, which wins over the one just changed. Change it on the Code Lens settings page.",
    });
  }

  refresh(event) {
    const editor = event
      ? lumine.workspace.getTextEditorForElement(event.target, { includeMini: false })
      : this.editorForEvent();
    if (editor) this.fetchEditor(editor);
  }

  watchEditor(editor) {
    if (this.disposed || this.states.has(editor) || editor.isMini?.() || editor.isDestroyed())
      return;
    const state = {
      editor,
      rows: new Map(),
      layer: null,
      pending: new Map(),
      timer: null,
      generation: 0,
      subscriptions: new CompositeDisposable(),
    };
    this.states.set(editor, state);
    this.tracker.watchEditor(editor, () => this.detachEditor(editor));
    state.subscriptions.add(
      editor.onDidStopChanging(() => this.scheduleFetch(state)),
      // A grammar change swaps which providers serve the editor.
      editor.onDidChangeGrammar(() => this.fetch(state)),
      // Save As and renaming change the provider's document identity even
      // when the grammar and text stay the same.
      editor.onDidChangePath(() => {
        this.clear(state);
        this.fetch(state);
      }),
    );
    this.fetch(state);
  }

  detachEditor(editor) {
    const state = this.states.get(editor);
    if (!state) return;
    this.states.delete(editor);
    if (state.timer) clearTimeout(state.timer);
    state.generation++;
    try {
      this.tracker.unwatchEditor(editor);
    } finally {
      state.subscriptions.dispose();
      this.clear(state);
    }
  }

  enabledFor(editor) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return false;
    return !!lumine.config.get("code-lens.enabled", {
      scope: editor.getRootScopeDescriptor(),
    });
  }

  scheduleFetch(state) {
    if (this.disposed || this.states.get(state.editor) !== state) return;
    if (state.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      this.fetch(state);
    }, FETCH_DEBOUNCE_MS);
  }

  fetchAll() {
    for (const state of this.states.values()) this.fetch(state);
  }

  fetchEditor(editor) {
    const state = this.states.get(editor);
    if (state) this.fetch(state);
  }

  async fetch(state) {
    const { editor } = state;
    if (this.disposed || this.states.get(editor) !== state || editor.isDestroyed()) return;
    // An immediate grammar/config refresh supersedes any earlier edit debounce.
    // In particular, a timer from before None must not requery after resuming.
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    const generation = ++state.generation;
    const owns = () =>
      !this.disposed &&
      this.states.get(editor) === state &&
      state.generation === generation &&
      !editor.isDestroyed();
    // Nothing is asked while the feature is off, so an expensive provider costs
    // nothing until someone wants it.
    const enabled = this.enabledFor(editor);
    if (!owns()) return;
    if (!enabled) return this.clear(state);
    const providers = this.registry.getAllRegistrationsForEditor(editor);
    if (!owns()) return;
    if (!providers.length) return this.clear(state);
    if (state.rows.size) {
      editor.batchDecorations(() => this.withdrawMissing(state, new Set(providers), owns));
      if (!owns()) return;
    }
    const collected = await Promise.all(
      providers.map(async (record) => {
        if (!owns() || !this.registry.isRegistered(record)) return [];
        const { provider } = record;
        try {
          const lenses = await provider.codeLenses(editor);
          if (!owns() || !this.registry.isRegistered(record)) return [];
          const preserveMarkerOnReuse = provider.preserveMarkerOnReuse === true;
          return (lenses || []).map((lens) => ({ lens, provider, record, preserveMarkerOnReuse }));
        } catch {
          // One provider failing is not the others' problem.
          return [];
        }
      }),
    );
    if (!owns()) return;
    const items = collected
      .flat()
      .filter((item) => this.registry.isRegistered(item.record) && isRenderable(item));
    if (!owns()) return;
    if (!items.length) return this.clear(state);
    editor.batchDecorations(() => this.render(state, items));
  }

  withdrawMissing(state, available, owns) {
    for (const [row, entry] of state.rows) {
      const current = entry.items.filter((item) => available.has(item.record));
      if (current.length === entry.items.length) continue;
      if (current.length) {
        entry.items = current;
        // Withdrawal can remove the last placeholder. It must not re-arm
        // a request that was already attempted by the surviving provider.
        if (!this.renderRowItem(entry)) state.pending.delete(entry.marker);
      } else {
        entry.retired = true;
        state.rows.delete(row);
        state.pending.delete(entry.marker);
        entry.marker.destroy();
      }
      if (!owns()) return;
    }
  }

  // Refresh in place: block-decoration insertion has no scroll anchoring, so
  // destroying and recreating an item whose row survives would make the
  // viewport jump. Surviving rows keep their marker, decoration, and item;
  // only their anchors are updated.
  render(state, items) {
    const generation = state.generation;
    const owns = () =>
      !this.disposed &&
      this.states.get(state.editor) === state &&
      state.generation === generation &&
      !state.editor.isDestroyed();
    if (!owns()) return;
    const byRow = new Map();
    for (const item of items) {
      const row = startRow(item.lens.range);
      if (!owns()) return;
      if (row == null) continue;
      let group = byRow.get(row);
      if (!group) byRow.set(row, (group = []));
      group.push(item);
    }
    for (const [row, entry] of state.rows) {
      if (byRow.has(row)) continue;
      entry.retired = true;
      state.rows.delete(row);
      state.pending.delete(entry.marker);
      entry.marker.destroy();
      if (!owns()) return;
    }
    for (const [row, group] of byRow) {
      let entry = state.rows.get(row);
      if (!entry) {
        entry = this.createRowEntry(state, row);
        if (!owns()) {
          entry.retired = true;
          entry.marker.destroy();
          return;
        }
        state.rows.set(row, entry);
      } else if (
        !replaysRow(entry.items, group) &&
        entry.marker.getStartBufferPosition().row !== row
      ) {
        // The marker drifted with edits since the last fetch; the freshly
        // fetched row is authoritative.
        entry.marker.setBufferRange([
          [row, 0],
          [row, 0],
        ]);
      }
      if (!owns() || entry.retired) return;
      entry.items = group;
      const pending = this.renderRowItem(entry);
      if (!owns() || entry.retired) return;
      if (pending) state.pending.set(entry.marker, entry);
      else state.pending.delete(entry.marker);
    }
    // A fetch can finish after the viewport's visibility notification. Resolve
    // rows that are already on screen without waiting for another scroll.
    const visibleRange = this.tracker.visibleRangeForEditor(state.editor);
    if (owns() && visibleRange) this.resolveVisible(state.editor, visibleRange);
  }

  createRowEntry(state, row) {
    // Block decorations tolerate empty ranges (only text decorations skip
    // them), so the marker sits collapsed at the start of the row.
    state.layer ??= state.editor.addMarkerLayer();
    const marker = state.layer.markBufferRange(
      [
        [row, 0],
        [row, 0],
      ],
      { invalidate: "touch" },
    );
    const item = document.createElement("div");
    item.className = "code-lens";
    const entry = { marker, item, state, retired: false, items: [] };
    item.addEventListener("click", (event) => this.didClick(entry, event));
    entry.decoration = state.editor.decorateMarker(marker, {
      type: "block",
      position: "before",
      order: 0,
      item,
    });
    return entry;
  }

  renderRowItem(entry) {
    const { item, items } = entry;
    let pending = false;
    while (item.childNodes.length > items.length) item.lastChild.remove();
    items.forEach(({ lens }, index) => {
      let anchor = item.childNodes[index];
      if (!anchor) {
        anchor = document.createElement("a");
        item.appendChild(anchor);
      }
      if (this.renderAnchor(anchor, lens)) pending = true;
    });
    return pending;
  }

  renderAnchor(anchor, lens) {
    const { title, tooltip } = lens;
    const label = title ?? PLACEHOLDER;
    if (anchor.textContent !== label) anchor.textContent = label;
    if (tooltip) {
      if (anchor.title !== tooltip) anchor.title = tooltip;
    } else if (anchor.hasAttribute("title")) anchor.removeAttribute("title");
    // A lens with nothing to run is a label, not a link.
    anchor.classList.toggle("code-lens-inert", typeof lens.execute !== "function");
    return title == null;
  }

  didClick(entry, event) {
    if (this.disposed || entry.retired || this.states.get(entry.state.editor) !== entry.state)
      return;
    const anchor = event.target.closest("a");
    if (!anchor || !entry.item.contains(anchor)) return;
    const index = Array.prototype.indexOf.call(entry.item.childNodes, anchor);
    const rowItem = entry.items[index];
    const lens = rowItem?.lens;
    if (!this.registry.isRegistered(rowItem?.record)) return;
    if (typeof lens?.execute !== "function") return;
    event.preventDefault();
    // Through a promise so a provider that throws synchronously is reported the
    // same way as one that rejects.
    Promise.resolve()
      .then(() => {
        if (
          !this.disposed &&
          !entry.retired &&
          this.registry.isRegistered(rowItem.record) &&
          entry.items[index] === rowItem
        )
          return lens.execute();
      })
      .catch((error) =>
        lumine.notifications.addError("Code lens command failed", {
          detail: error.message,
          persistent: true,
        }),
      );
  }

  // Lazily resolve placeholder lenses whose rows entered the viewport.
  resolveVisible(editor, [firstRow, lastRow]) {
    const state = this.states.get(editor);
    if (this.disposed || !state?.pending.size) return;
    const generation = state.generation;
    // The marker index follows edits. A row number kept from the last
    // provider response can be stale by the next scroll event.
    // A broad range (for example a large fold) can include nearly every
    // marker. Avoid collecting and sorting them when fewer lenses are waiting.
    const indexed = lastRow - firstRow < state.pending.size;
    const markers = indexed
      ? state.layer.findMarkers({
          startsInBufferRange: [
            [firstRow, 0],
            [lastRow, Infinity],
          ],
        })
      : state.pending.keys();
    for (const marker of markers) {
      const entry = state.pending.get(marker);
      if (!entry || entry.retired) continue;
      if (!indexed) {
        const row = marker.getStartBufferPosition().row;
        if (row < firstRow || row > lastRow) continue;
      }
      // Dequeue before invoking the provider. A failed lookup waits for
      // the next fetch, and duplicate references on a row share an attempt.
      state.pending.delete(marker);
      const attempted = entry.items.length > 1 ? new Set() : null;
      entry.items.forEach((item, index) => {
        const { lens, provider, record } = item;
        if (!this.registry.isRegistered(record)) return;
        if (lens.title != null || attempted?.has(lens)) return;
        if (typeof provider.resolveCodeLens !== "function") return;
        attempted?.add(lens);
        Promise.resolve()
          .then(() => {
            if (
              !this.disposed &&
              !entry.retired &&
              state.generation === generation &&
              this.registry.isRegistered(record)
            )
              return provider.resolveCodeLens(lens, editor);
          })
          .then((resolved) => {
            // A refetch may have replaced the row's lenses meanwhile.
            if (
              this.disposed ||
              entry.retired ||
              state.generation !== generation ||
              !this.registry.isRegistered(record) ||
              !resolved?.title ||
              entry.items[index]?.lens !== lens
            )
              return;
            item.lens = resolved;
            const anchor = entry.item.childNodes[index];
            if (anchor) this.renderAnchor(anchor, resolved);
          })
          .catch(() => {});
      });
    }
  }

  clear(state) {
    for (const entry of state.rows.values()) entry.retired = true;
    const layer = state.layer;
    state.layer = null;
    state.rows.clear();
    state.pending.clear();
    if (layer && !state.editor.isDestroyed()) state.editor.batchDecorations(() => layer.destroy());
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const editor of [...this.states.keys()]) this.detachEditor(editor);
    this.subscriptions.dispose();
    this.tracker.dispose();
    this.registry.dispose();
  }
};
