/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared fake FFmpeg child-process helpers for media and snapshot-cache tests.
 */
'use strict';

const EventEmitter = require('node:events');

/**
 * @typedef {EventEmitter & {
 *   stdout: EventEmitter,
 *   stderr: EventEmitter,
 *   stdinChunks: Buffer[],
 *   stdin: EventEmitter & { end: (chunk?: Buffer) => void },
 *   kill: () => boolean,
 * }} FakeFfmpegProcess
 */

/**
 * Creates a fake FFmpeg child process driven manually by the test (stdin chunks are kept by reference).
 *
 * @returns {FakeFfmpegProcess} EventEmitter child with stdout, stderr, stdin, and stdinChunks.
 */
function createFakeFfmpegProcess() {
  /** @type {Buffer[]} */
  const stdinChunks = [];
  const stdin = Object.assign(new EventEmitter(), {
    /**
     * @param {Buffer} [chunk] - Optional trailing payload written on close.
     */
    end(chunk) {
      if (chunk) {
        stdinChunks.push(chunk);
      }
    },
  });
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdinChunks,
    stdin,
    kill: () => true,
  });
}

/**
 * Settles a fake FFmpeg child process with optional stdout and stderr output, then emits close.
 *
 * @param {FakeFfmpegProcess} proc - Fake process from createFakeFfmpegProcess().
 * @param {{status: number, stdout?: Buffer, stderr?: Buffer}} outcome - Exit status and captured output.
 */
function finishFakeFfmpegProcess(proc, outcome) {
  if (outcome.stdout) {
    proc.stdout.emit('data', outcome.stdout);
  }
  if (outcome.stderr) {
    proc.stderr.emit('data', outcome.stderr);
  }
  proc.emit('close', outcome.status, null);
}

module.exports = {
  createFakeFfmpegProcess,
  finishFakeFfmpegProcess,
};
