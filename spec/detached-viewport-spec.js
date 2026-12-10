describe("Viewport tracking across editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element, tracker, extra, visibilityBindings;

  beforeEach(async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("x\n".repeat(300));
    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
    spyOn(editor, "getFirstVisibleScreenRow").and.returnValue(0);
    spyOn(editor, "getLastVisibleScreenRow").and.returnValue(20);
    extra = await lumine.workspace.openEditorWindow({ show: false });
    element = editor.getElement();
    visibilityBindings = [];
    const subscribe = element.onDidChangeVisibility.bind(element);
    spyOn(element, "onDidChangeVisibility").and.callFake((callback) => {
      const subscription = subscribe(callback);
      const dispose = spyOn(subscription, "dispose").and.callThrough();
      visibilityBindings.push({ callback, dispose });
      return subscription;
    });
    const ViewportTracker = require("../lib/viewport-tracker");
    tracker = new ViewportTracker();
    tracker.watchEditor(editor);
  });

  afterEach(async () => {
    tracker.dispose();
    await lumine.workspace.discardEditorWindows();
  });

  it("rebinds visibility and scroll timers to the editor's new window", async () => {
    const target = extra.getDOMWindow();
    const state = tracker.states.get(editor);
    const clear = spyOn(window, "clearTimeout").and.callThrough();
    tracker.scheduleEmit(state);
    const sourceTimer = state.timer;
    expect(sourceTimer).not.toBeNull();
    const stale = jasmine.createSpy("stale after moving");
    tracker.onDidBecomeStale(stale);
    // Simulate the destination already being rendered when did-attach arrives.
    spyOn(element, "isVisible").and.returnValue(true);

    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    expect(clear).toHaveBeenCalledWith(sourceTimer);
    expect(visibilityBindings[0].dispose).toHaveBeenCalledTimes(1);
    expect(visibilityBindings).toHaveSize(2);
    expect(state.ownerWindow).toBe(target);
    expect(state.visible).toBeTrue();
    expect(stale).toHaveBeenCalledTimes(1);
    visibilityBindings[1].callback(true);
    expect(stale).toHaveBeenCalledTimes(1);

    const timer = spyOn(target, "setTimeout").and.callThrough();
    tracker.scheduleEmit(state);
    expect(timer).toHaveBeenCalledTimes(1);
    expect(state.timer).toBe(timer.calls.mostRecent().returnValue);
  });

  it("retires scroll callbacks queued in the source window before transfer", async () => {
    const timer = spyOn(window, "setTimeout").and.callThrough();
    const state = tracker.states.get(editor);
    tracker.scheduleEmit(state);
    const callback = timer.calls.mostRecent().args[0];
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    editor.getLastVisibleScreenRow.and.returnValue(100);
    const stale = jasmine.createSpy("stale viewport");
    tracker.onDidBecomeStale(stale);
    callback();
    expect(stale).not.toHaveBeenCalled();
  });

  it("ignores a retired visibility callback after a round trip back to its window", async () => {
    const originalPane = lumine.workspace.paneForItem(editor);
    const obsolete = visibilityBindings[0];
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.workspace.movePaneItem(editor, { targetPane: originalPane });
    advanceClock(200);
    element.getComponent().didHide();
    expect(tracker.visibleRangeForEditor(editor)).toBeNull();
    const stale = jasmine.createSpy("stale from retired visibility callback");
    tracker.onDidBecomeStale(stale);
    obsolete.callback(true);
    expect(stale).not.toHaveBeenCalled();
    expect(tracker.visibleRangeForEditor(editor)).toBeNull();
  });
});
