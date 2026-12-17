import assert from "node:assert/strict";
import test from "node:test";
import { isCompositionKey } from "./composerKeyboard.ts";

test("composition bypasses composer and global keyboard shortcuts", () => {
  for (const key of ["Enter", "ArrowUp", "ArrowDown", "Backspace", "Delete", "Tab", "Escape"]) {
    const plain = { key, isComposing: false, keyCode: 0 };
    assert.equal(isCompositionKey(plain, true), true, key);
    assert.equal(isCompositionKey({ ...plain, isComposing: true }), true, key);
    assert.equal(isCompositionKey({ ...plain, keyCode: 229 }), true, key);
    assert.equal(isCompositionKey(plain, false), false, key);
  }
});
