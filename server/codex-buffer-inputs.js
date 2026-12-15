"use strict";

function validateBufferInputs(inputs) {
  for (const input of inputs) {
    if ((input.payload.references || []).some(ref => ["skill", "app"].includes(ref.kind))) {
      throw new Error("Buffered refresh does not restore Skill/App bindings. The original conversation remains current.");
    }
  }
}

module.exports = { validateBufferInputs };
