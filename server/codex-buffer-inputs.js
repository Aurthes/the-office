"use strict";
const fs = require("node:fs/promises");

function validateBufferInputs(inputs) {
  for (const input of inputs) {
    if ((input.payload.references || []).some(ref => ["skill", "app"].includes(ref.kind))) {
      throw new Error("Buffered refresh does not restore Skill/App bindings. The original conversation remains current.");
    }
  }
}

// Reuse the normal composer and signed upload resolver. Raw model history has
// a different image shape from turn/start; only its in-memory wire form changes.
async function bufferHistoryItems(controls, id, inputs, { operationId, context }) {
  const items = [];
  for (const input of inputs) {
    const payload = input.payload;
    const prepared = await controls.prepareInput(id, payload.message, payload.attachments || [], payload.references || []);
    const content = [];
    for (const part of prepared) {
      if (part.type === "text") content.push({ type: "input_text", text: part.text });
      else if (part.type === "localImage") {
        const bytes = await fs.readFile(part.path);
        const mime = bytes[0] === 137 ? "image/png" : bytes[0] === 255 ? "image/jpeg" : bytes.toString("ascii", 0, 3) === "GIF" ? "image/gif" : "image/webp";
        content.push({ type: "input_image", image_url: `data:${mime};base64,${bytes.toString("base64")}` });
      } else throw new Error("Buffered refresh cannot restore this specialized input binding.");
    }
    content.push({ type: "input_text", text: "<office_message_identity>" + JSON.stringify({ dispatchUID: input.dispatchId,
      messages: [{ uid: input.uid, sourceKind: input.sourceKind, ...(input.senderId ? { senderId: input.senderId } : {}) }],
    }) + "</office_message_identity>" });
    items.push({ type: "message", role: "user", content });
  }
  if (items.length) items.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text:
    "These are retained original messages, in their original order. Continue the selected question without making an internal continuation a new question. Original provenance: " +
    JSON.stringify({ operationId, context, messages: inputs.map(({ uid, source, context, turnId, nativeThreadId }) => ({ uid, source, context, turnId, nativeThreadId })) }),
  }] });
  return items;
}
module.exports = { validateBufferInputs, bufferHistoryItems };
