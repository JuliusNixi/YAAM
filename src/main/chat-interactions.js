const engine = require("./engine-service");

function readInteraction(value) {
  return engine.repeatedSync("interaction.request", { value });
}

function readInteractionResponse(payload, interaction) {
  return engine.repeatedSync("interaction.reply", { payload, interaction });
}

function prepareInteractionResponse(payload, { id, kind, questions }) {
  const interaction = { id, kind, questions: questions?.map(({ id, multiSelect }) => ({ id, multiSelect })) };
  return engine.call("interaction.reply", { payload, interaction });
}

module.exports = { readInteraction, readInteractionResponse, prepareInteractionResponse };
