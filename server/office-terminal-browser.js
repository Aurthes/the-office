"use strict";
const { createHmac, timingSafeEqual } = require("node:crypto");

const TERMINAL_BROWSER_HEADER = "x-office-terminal-browser";
const terminalBrowserProof = token => createHmac("sha256", token).update("office-local-terminal-browser-v1").digest("base64url");

function isTerminalBrowser(proof, token) {
  if (typeof proof !== "string" || proof.length !== 43) return false;
  const given = Buffer.from(proof);
  const expected = Buffer.from(terminalBrowserProof(token));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

module.exports = { TERMINAL_BROWSER_HEADER, terminalBrowserProof, isTerminalBrowser };
