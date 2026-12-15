"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");

function officeDataPath(env = process.env) {
  return path.resolve(
    env.CLAW3D_OFFICE_DATA_DIR ||
      path.join(env.CLAW3D_DATA_DIR || path.join(os.homedir(), ".local/share/claw3d"), "office-runtime"),
  );
}

function privateDirectory(root, create) {
  const dir = path.join(root, "credentials");
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error("Office credentials must be a private directory owned by the Gateway user.");
  return dir;
}

function readDeepSeekKey(root, override) {
  if (override?.trim()) return override.trim();
  let fd;
  try {
    const file = path.join(privateDirectory(root, false), "deepseek.key");
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 4096)
      throw new Error("DeepSeek key must be a private file owned by the Gateway user.");
    const value = fs.readFileSync(fd, "utf8").trim();
    if (!value || /[\s\x00-\x1f]/.test(value)) throw new Error("Invalid DeepSeek key file.");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function importDeepSeekKey(root, key) {
  const dir = privateDirectory(root, true);
  const file = path.join(dir, "deepseek.key");
  const existing = readDeepSeekKey(root);
  if (existing === key) return false;
  if (existing !== undefined) throw new Error("A different Office DeepSeek key already exists. No changes made.");
  // Publish the complete file without replacing a concurrently created key.
  const temp = path.join(dir, randomUUID() + ".tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, key);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temp, file);
  } finally {
    fs.unlinkSync(temp);
  }
  return true;
}

module.exports = { officeDataPath, readDeepSeekKey, importDeepSeekKey };
