function messageEnvelope(value = {}) {
  return require("../main/engine-service").repeatedSync("messaging.envelope", {record: value});
}
module.exports = {messageEnvelope};
