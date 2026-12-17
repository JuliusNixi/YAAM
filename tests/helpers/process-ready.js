// A fixture may exit or fail to launch before printing its readiness marker.
// Waiting only for that marker would hide the error and leave cleanup pending.
async function waitForReady(ready, completion, timeoutMs = 10000) {
  let timer;
  try {
    return await Promise.race([
      ready,
      completion.then(result => {
        throw new Error(`Fixture finished before becoming ready: ${JSON.stringify(result)}`);
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Fixture did not become ready within ${timeoutMs} ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { waitForReady };
