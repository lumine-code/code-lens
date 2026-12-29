const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const trackFetch = require("./track-fetch");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { isDeepStrictEqual } = require("node:util");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

const lensAt = (row, title, extra = {}) => ({
  range: [
    [row, 0],
    [row, 1],
  ],
  ...(title == null ? {} : { title }),
  ...extra,
});

describe("code-lens", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let latestFetch, mainModule, manager, editor, disposables;

  beforeEach(async (t) => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);
    disposables = new CompositeDisposable();
    lumine.notifications.clear();

    editor = await lumine.workspace.open(path.join(os.tmpdir(), "code-lens-example.js"));
    editor.setText("function one() {}\nfunction two() {}\nfunction three() {}\n");

    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    lumine.config.set("code-lens.enabled", true);
    latestFetch = trackFetch(t, manager, editor);
  });

  afterEach(async (t) => {
    try {
      disposables.dispose();
    } finally {
      t.mock.timers.reset();
      try {
        await lumine.packages.deactivatePackage("code-lens");
      } finally {
        for (const open of lumine.workspace.getTextEditors()) open.destroy();
      }
    }
  });

  // A provider following the code-lens.provider contract: `grammarScopes` is a
  // getter, `codeLenses` answers for the whole buffer, and `resolveCodeLens`
  // only exists when the provider can complete a placeholder.
  function addProvider({ codeLenses, resolveCodeLens, priority, preserveMarkerOnReuse } = {}) {
    const emitter = new Emitter();
    const provider = {
      get grammarScopes() {
        return [editor.getGrammar().scopeName];
      },
      priority,
      preserveMarkerOnReuse,
      codeLenses,
      onDidInvalidate: (fn) => emitter.on("invalidate", fn),
      invalidate: (event) => emitter.emit("invalidate", event),
    };
    if (resolveCodeLens) provider.resolveCodeLens = resolveCodeLens;
    disposables.add(mainModule.consumeCodeLens(provider));
    return provider;
  }

  const rowItems = () => editor.getElement().querySelectorAll(".code-lens");
  const textsByRow = () =>
    [...rowItems()].map((item) => [...item.children].map((a) => a.textContent));

  it("clears lenses and suspends providers for None until a grammar is selected", async (t) => {
    const grammar = editor.getGrammar();
    const codeLenses = t.mock.fn(globalThis.mockResult.value([lensAt(0, "reference")]));
    addProvider({ codeLenses });
    await latestFetch();
    assert.equal(rowItems().length, 1);
    const calls = codeLenses.mock.callCount();
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "code-lens:refresh"), false);
    await latestFetch();
    manager.fetchEditor(editor);
    await latestFetch();
    assert.equal(rowItems().length, 0);
    assert.equal(codeLenses.mock.callCount(), calls);
    editor.setGrammar(grammar);
    await latestFetch();
    assert.ok(codeLenses.mock.callCount() > calls);
    assert.equal(rowItems().length, 1);
  });

  it("retires an older edit debounce before resuming the same grammar", async (t) => {
    const grammar = editor.getGrammar();
    const codeLenses = t.mock.fn(globalThis.mockResult.value([lensAt(0, "reference")]));
    addProvider({ codeLenses });
    await latestFetch();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    manager.scheduleFetch(manager.states.get(editor));
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    await latestFetch();
    const resumed = codeLenses.mock.callCount();
    t.mock.timers.tick(1001);
    await nextTurn();
    assert.equal(codeLenses.mock.callCount(), resumed);
    assert.equal(rowItems().length, 1);
  });

  it("renders lenses as block decorations grouped per row", async () => {
    addProvider({
      codeLenses: async () => [
        lensAt(0, "3 references", { execute() {} }),
        lensAt(0, "run test", { execute() {} }),
        lensAt(2, "1 reference", { execute() {} }),
      ],
    });
    await latestFetch();

    assert.equal(rowItems().length, 2);
    assert.ok(textsByRow().some((item) => isDeepStrictEqual(item, ["3 references", "run test"])));
    assert.ok(textsByRow().some((item) => isDeepStrictEqual(item, ["1 reference"])));

    const state = manager.states.get(editor);
    assert.deepEqual([...state.rows.keys()].sort(), [0, 2]);
    assert.equal(state.rows.get(0).decoration.getProperties().type, "block");
    assert.equal(state.rows.get(0).decoration.getProperties().position, "before");
  });

  it("stacks the lenses of several providers on one row, highest priority first", async () => {
    addProvider({ priority: 1, codeLenses: async () => [lensAt(0, "from low")] });
    addProvider({ priority: 5, codeLenses: async () => [lensAt(0, "from high")] });
    await latestFetch();

    assert.deepEqual(textsByRow(), [["from high", "from low"]]);
  });

  it("shows a placeholder for an unresolved lens and resolves it on viewport entry", async (t) => {
    const row = 180;
    const stopped = Promise.withResolvers();
    disposables.add(editor.onDidStopChanging(stopped.resolve));
    editor.setText("const value = 1;\n".repeat(220));
    editor.setScrollTopRow(0);
    await waitForFrames(
      () =>
        manager.tracker.visibleRangeForEditor(editor) && editor.getFirstVisibleScreenRow() === 0,
      { description: "the editor's initial viewport" },
    );
    // Let the edit's own stopped-changing event settle before testing the scroll timer.
    await stopped.promise;

    assert.ok(manager.tracker.visibleRangeForEditor(editor)[1] < row);

    const resolveCodeLens = t.mock.fn(async (lens) => ({
      ...lens,
      title: "Resolved",
      execute() {},
    }));
    addProvider({ codeLenses: async () => [lensAt(row, null, { data: 7 })], resolveCodeLens });
    await latestFetch();

    const entry = manager.states.get(editor).rows.get(row);
    assert.equal(entry.item.children[0].textContent, "…");
    assert.equal(resolveCodeLens.mock.callCount(), 0);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    editor.setScrollTopRow(row - 2);
    await waitForFrames(
      () => {
        const [first, last] = editor.getVisibleRowRange();
        return first <= row && row <= last;
      },
      { description: "the lens row to be visible" },
    );
    assert.equal(resolveCodeLens.mock.callCount(), 0);
    t.mock.timers.tick(151);
    await waitForFrames(() => entry.item.children[0].textContent === "Resolved", {
      description: "the resolved lens label",
    });
    assert.equal(resolveCodeLens.mock.callCount(), 1);
    const [resolvedLens, resolvedEditor] = resolveCodeLens.mock.calls[0].arguments;
    assert.equal(resolvedLens?.data, 7);
    assert.equal(resolvedEditor, editor);
    assert.equal(entry.item.children[0].textContent, "Resolved");

    editor.setScrollTopRow(row - 3);
    t.mock.timers.tick(151);
    await nextTurn();
    assert.equal(resolveCodeLens.mock.callCount(), 1);
  });

  it("resolves only the moved placeholders in the viewport without polling distant markers", async (t) => {
    editor.setText("symbol\n".repeat(220));
    t.mock.method(manager.tracker, "visibleRangeForEditor", () => null);
    const resolveCodeLens = t.mock.fn(async (lens) => ({ ...lens, title: "L" + lens.data }));
    addProvider({
      codeLenses: () => [lensAt(40, null, { data: 40 }), lensAt(180, null, { data: 180 })],
      resolveCodeLens,
    });
    await latestFetch();
    const rows = manager.states.get(editor).rows;
    const target = rows.get(40);
    editor.getBuffer().insert([0, 0], "prefix\nprefix\n");
    assert.equal(target.marker.getStartBufferPosition().row, 42);
    const distant = t.mock.method(rows.get(180).marker, "getStartBufferPosition");
    manager.resolveVisible(editor, [40, 40]);
    manager.resolveVisible(editor, [42, 42]);
    manager.resolveVisible(editor, [42, 42]);
    assert.equal(distant.mock.callCount(), 0);
    await waitForFrames(() => target.item.textContent === "L40");
    assert.equal(resolveCodeLens.mock.callCount(), 1);
    assert.equal(rows.get(180).item.textContent, "…");
    manager.resolveVisible(editor, [181, 182]);
    await waitForFrames(() => rows.get(180).item.textContent === "L180");
    assert.equal(resolveCodeLens.mock.callCount(), 2);
  });

  it("preserves text nodes and updates the label and tooltip independently", async () => {
    let source = lensAt(0, "One", { tooltip: "Original" });
    const provider = addProvider({ codeLenses: () => [source] });
    await latestFetch();
    const row = manager.states.get(editor).rows.get(0);
    const anchor = row.item.firstChild;
    const text = anchor.firstChild;
    source = lensAt(0, "One", { tooltip: "Changed", execute() {} });
    provider.invalidate({ editor });
    await latestFetch();
    assert.equal(row.item.firstChild, anchor);
    assert.equal(anchor.firstChild, text);
    assert.equal(anchor.title, "Changed");
    assert.equal(anchor.classList.contains("code-lens-inert"), false);
    source = lensAt(0, "Two");
    provider.invalidate({ editor });
    await latestFetch();
    assert.equal(anchor.textContent, "Two");
    assert.equal(anchor.hasAttribute("title"), false);
    assert.equal(anchor.classList.contains("code-lens-inert"), true);
  });

  it("keeps a replayed row anchored through edits and undo, then accepts a fresh position", async (t) => {
    const execute = t.mock.fn();
    let lens = lensAt(1, "References", { execute });
    const provider = addProvider({ codeLenses: () => [lens], preserveMarkerOnReuse: true });
    await latestFetch();
    const rows = manager.states.get(editor).rows;
    const { marker, item, decoration } = rows.get(1);
    const anchor = item.firstChild;
    const check = async (row) => {
      provider.invalidate({ editor });
      await latestFetch();
      const current = rows.get(1);
      assert.ok(current.marker === marker, "Keep the original marker");
      assert.ok(current.decoration === decoration, "Keep the original block decoration");
      assert.ok(current.item === item && item.firstChild === anchor, "Keep the anchor DOM");
      assert.equal(marker.getStartBufferPosition().row, row);
    };
    editor.getBuffer().insert([0, 0], "prefix\nprefix\n");
    await check(3);
    anchor.click();
    await nextTurn();
    assert.equal(execute.mock.callCount(), 1);
    editor.undo();
    await check(1);
    editor.redo();
    await check(3);
    lens = lensAt(1, "References");
    await check(1);
    anchor.click();
    await nextTurn();
    assert.equal(execute.mock.callCount(), 1);
  });

  it("retries a replayed placeholder at its live position", async (t) => {
    t.mock.method(manager.tracker, "visibleRangeForEditor", () => null);
    const lens = lensAt(1, null);
    let attempts = 0;
    const provider = addProvider({
      codeLenses: () => [lens],
      preserveMarkerOnReuse: true,
      resolveCodeLens: () => (++attempts === 1 ? null : { ...lens, title: "Recovered" }),
    });
    await latestFetch();
    const entry = manager.states.get(editor).rows.get(1);
    manager.resolveVisible(editor, [1, 1]);
    await nextTurn();
    assert.equal(attempts, 1);
    editor.getBuffer().insert([0, 0], "prefix\nprefix\n");
    provider.invalidate({ editor });
    await latestFetch();
    manager.resolveVisible(editor, [1, 1]);
    await nextTurn();
    assert.equal(attempts, 1);
    manager.resolveVisible(editor, [3, 3]);
    await nextTurn();
    assert.equal(attempts, 2);
    assert.equal(entry.item.textContent, "Recovered");
  });

  it("uses the reported row unless every provider sharing the marker opts in", async () => {
    const lens = lensAt(1, "References");
    const other = lensAt(1, "Run");
    const provider = addProvider({ codeLenses: () => [lens] });
    await latestFetch();
    const { marker } = manager.states.get(editor).rows.get(1);
    const refresh = async (expected) => {
      editor.getBuffer().insert([0, 0], "prefix\n");
      assert.equal(marker.getStartBufferPosition().row, 2);
      provider.invalidate({ editor });
      await latestFetch();
      assert.equal(marker.getStartBufferPosition().row, expected);
    };
    await refresh(1);
    addProvider({ codeLenses: () => [other], preserveMarkerOnReuse: true });
    await latestFetch();
    await refresh(1);
    provider.preserveMarkerOnReuse = true;
    await refresh(2);
  });

  it("uses the reported row when a fresh link joins or a different registration replays the lens", async () => {
    const lens = lensAt(1, "References");
    let first = [lens];
    let second = [];
    const provider = addProvider({ codeLenses: () => first, preserveMarkerOnReuse: true });
    addProvider({ codeLenses: () => second, preserveMarkerOnReuse: true });
    await latestFetch();
    const { marker } = manager.states.get(editor).rows.get(1);
    const refresh = async () => {
      editor.getBuffer().insert([0, 0], "prefix\n");
      assert.equal(marker.getStartBufferPosition().row, 2);
      provider.invalidate({ editor });
      await latestFetch();
      assert.equal(marker.getStartBufferPosition().row, 1);
    };
    first = [];
    second = [lens];
    await refresh();
    first = [lensAt(1, "Run")];
    await refresh();
  });

  it("publishes one update per batch and releases only its own markers", async () => {
    editor.setText("symbol\n".repeat(160));
    const otherMarker = editor.markBufferRange([
      [0, 0],
      [0, 0],
    ]);
    const state = manager.states.get(editor);
    const list = Array.from({ length: 128 }, (_, row) => lensAt(row, "References " + row));
    const updates = [];
    disposables.add(editor.onDidUpdateDecorations(() => updates.push(state.rows.size)));
    const lease = mainModule.consumeCodeLens({ codeLenses: () => list });
    disposables.add(lease);
    await latestFetch();
    assert.equal(state.rows.size, list.length);
    assert.deepEqual(updates, [list.length]);
    const entries = [...state.rows.values()];
    updates.length = 0;
    lease.dispose();
    await latestFetch();
    assert.deepEqual(updates, [0]);
    assert.equal(state.rows.size, 0);
    assert.equal(
      entries.every(({ marker }) => marker.isDestroyed()),
      true,
    );
    assert.equal(
      editor
        .getDecorations({ type: "block" })
        .filter((d) => d.getProperties().item?.classList.contains("code-lens")).length,
      0,
    );
    assert.equal(otherMarker.isDestroyed(), false);
    otherMarker.destroy();
  });

  it("tries a repeated placeholder once until its provider publishes a fresh result", async (t) => {
    t.mock.method(manager.tracker, "visibleRangeForEditor", () => null);
    const placeholder = lensAt(0, null);
    const refresh = Promise.withResolvers();
    const attempted = Promise.withResolvers();
    let pending = false;
    const resolveCodeLens = t.mock.fn(() => {
      if (!pending) {
        attempted.resolve();
        throw new Error("resolution unavailable");
      }
      return { ...placeholder, title: "Recovered" };
    });
    addProvider({
      codeLenses: () => (pending ? refresh.promise : [placeholder, placeholder]),
      resolveCodeLens,
    });
    const companion = mainModule.consumeCodeLens({ codeLenses: () => [lensAt(0, "Other")] });
    disposables.add(companion);
    await latestFetch();
    manager.resolveVisible(editor, [0, 100]);
    manager.resolveVisible(editor, [0, 100]);
    await attempted.promise;
    pending = true;
    companion.dispose();
    const fetching = latestFetch();
    manager.resolveVisible(editor, [0, 100]);
    await nextTurn();
    assert.equal(resolveCodeLens.mock.callCount(), 1);
    refresh.resolve([placeholder]);
    await fetching;
    manager.resolveVisible(editor, [0, 100]);
    const entry = manager.states.get(editor).rows.get(0);
    await waitForFrames(() => entry.item.textContent === "Recovered");
    assert.equal(resolveCodeLens.mock.callCount(), 2);
  });

  it("drops a titleless lens from a provider that cannot resolve it", async () => {
    addProvider({ codeLenses: async () => [lensAt(0, null), lensAt(1, "kept")] });
    await latestFetch();

    assert.deepEqual(textsByRow(), [["kept"]]);
  });

  it("refreshes in place on invalidation, keeping the marker and item of a surviving row", async () => {
    let lenses = [lensAt(0, "2 references"), lensAt(2, "old row")];
    const provider = addProvider({ codeLenses: async () => lenses });
    await latestFetch();

    const state = manager.states.get(editor);
    const survivor = state.rows.get(0);
    const removed = state.rows.get(2);

    lenses = [lensAt(0, "3 references"), lensAt(1, "new row")];
    provider.invalidate({ editor });
    await latestFetch();

    assert.equal(state.rows.get(0), survivor);
    assert.equal(state.rows.get(0).marker.isDestroyed(), false);
    assert.equal(state.rows.get(0).decoration, survivor.decoration);
    assert.equal(state.rows.get(0).item.children[0].textContent, "3 references");
    assert.equal(removed.marker.isDestroyed(), true);
    assert.deepEqual([...state.rows.keys()].sort(), [0, 1]);
  });

  it("runs the lens on click, and does nothing for a lens with nothing to run", async (t) => {
    const execute = t.mock.fn();
    addProvider({
      codeLenses: async () => [lensAt(0, "run test", { execute }), lensAt(1, "a label")],
    });
    await latestFetch();

    const click = (node) =>
      node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    click(editor.getElement().querySelector(".code-lens a"));
    await conditionPromise(() => execute.mock.callCount() > 0, "lens execution");
    assert.equal(execute.mock.callCount(), 1);

    const label = manager.states.get(editor).rows.get(1).item.children[0];
    assert.equal(label.classList.contains("code-lens-inert"), true);
    click(label);
    await nextTurn();
    assert.equal(execute.mock.callCount(), 1);
  });

  it("reports a failing lens command in one persistent error notification", async () => {
    addProvider({
      codeLenses: async () => [
        lensAt(0, "boom", {
          execute() {
            throw new Error("no can do");
          },
        }),
      ],
    });
    await latestFetch();

    editor
      .getElement()
      .querySelector(".code-lens a")
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await conditionPromise(
      () => lumine.notifications.getNotifications().length > 0,
      "the failed command notification",
    );

    const notifications = lumine.notifications.getNotifications();
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].getType(), "error");
    assert.equal(notifications[0].isPersistent(), true);
    assert.equal(notifications[0].getOptions().detail, "no can do");
  });

  it("asks no provider and renders nothing while the setting is off", async (t) => {
    lumine.config.set("code-lens.enabled", false);
    const codeLenses = t.mock.fn(globalThis.mockResult.resolve([lensAt(0, "hidden")]));
    addProvider({ codeLenses });
    await latestFetch();

    assert.equal(codeLenses.mock.callCount(), 0);
    assert.equal(manager.states.get(editor).rows.size, 0);

    // Turning it back on fetches without waiting for an edit.
    lumine.config.set("code-lens.enabled", true);
    await latestFetch();
    assert.ok(codeLenses.mock.callCount() > 0);
    assert.deepEqual(textsByRow(), [["hidden"]]);
  });

  it("reacts immediately when a scoped-only override changes", async () => {
    addProvider({ codeLenses: async () => [lensAt(0, "visible")] });
    await latestFetch();
    assert.deepEqual(textsByRow(), [["visible"]]);

    const rootScope = editor.getRootScopeDescriptor().getScopesArray()[0];
    lumine.config.set("code-lens.enabled", false, { scopeSelector: `.${rootScope}` });
    await latestFetch();
    assert.equal(manager.states.get(editor).rows.size, 0);
  });

  it("keeps the other providers rendering when one throws", async () => {
    addProvider({
      priority: 5,
      codeLenses: async () => {
        throw new Error("provider is broken");
      },
    });
    addProvider({ priority: 1, codeLenses: async () => [lensAt(0, "still here")] });
    await latestFetch();

    assert.deepEqual(textsByRow(), [["still here"]]);
  });

  it("drops everything a provider rendered once it is disposed", async () => {
    const subscription = mainModule.consumeCodeLens({
      codeLenses: async () => [lensAt(0, "temporary")],
    });
    await latestFetch();
    assert.equal(rowItems().length, 1);

    subscription.dispose();
    await latestFetch();
    assert.equal(rowItems().length, 0);
  });
});
