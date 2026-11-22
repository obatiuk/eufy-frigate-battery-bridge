// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Null-object renderer of the hidden "none" card theme: the sleep screen shows with no status overlay.
 */
'use strict';

/** Paints nothing. */
class NoneCardRenderer {
  constructor() {
    this.needsHud = false;
  }

  /** Leaves the canvas untouched. */
  draw() {}
}

module.exports = {NoneCardRenderer};
