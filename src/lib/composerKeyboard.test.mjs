import assert from "node:assert/strict";
import test from "node:test";
import { autocompleteConfirmation, isCompositionKey } from "./composerKeyboard.ts";

const press = (key, modifiers = {}) => ({
  key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...modifiers,
});

test("pending file results consume confirmation without accepting stale or missing candidates", () => {
  for (const [selected, lookup] of [["mention", { loading: true, retained: true }], [undefined, { loading: true }]]) {
    assert.equal(autocompleteConfirmation(press("Enter"), selected, lookup), "wait");
    assert.equal(autocompleteConfirmation(press("Tab"), selected, lookup), "wait");
    assert.equal(autocompleteConfirmation(press("Enter", { shiftKey: true }), selected, lookup), undefined);
    assert.equal(autocompleteConfirmation(press("Tab", { shiftKey: true }), selected, lookup), undefined);
    assert.equal(autocompleteConfirmation(press("Enter"), selected, lookup, "ctrl_enter"), undefined);
    for (const mod of ["ctrlKey", "metaKey"]) {
      assert.equal(autocompleteConfirmation(press("Enter", { [mod]: true }), selected, lookup, "ctrl_enter"), "wait");
    }
  }
});

test("current file and conversation candidates remain usable while files refresh", () => {
  for (const key of ["Enter", "Tab"]) {
    assert.equal(autocompleteConfirmation(press(key), "mention", { loading: true }), "accept");
    assert.equal(autocompleteConfirmation(press(key), "conversation", { loading: true, retained: true }), "accept");
    assert.equal(autocompleteConfirmation(press(key), "slash", undefined), "accept");
    assert.equal(autocompleteConfirmation(press(key), undefined, { loading: false }), undefined);
    assert.equal(autocompleteConfirmation(press(key), undefined, undefined), undefined);
  }
});

test("composition bypasses composer and global keyboard shortcuts", () => {
  for (const key of ["Enter", "ArrowUp", "ArrowDown", "Backspace", "Delete", "Tab", "Escape"]) {
    const plain = { key, isComposing: false, keyCode: 0 };
    assert.equal(isCompositionKey(plain, true), true, key);
    assert.equal(isCompositionKey({ ...plain, isComposing: true }), true, key);
    assert.equal(isCompositionKey({ ...plain, keyCode: 229 }), true, key);
    assert.equal(isCompositionKey(plain, false), false, key);
  }
});
