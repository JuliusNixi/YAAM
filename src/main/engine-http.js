// Local transport for a desktop attached to a separately running YAAM engine.
const http = require("node:http");
const {readFrames} = require("./engine-frames");

function connect(url, token) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.pathname !== "/rpc" ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^[A-Za-z0-9_-]{32,}$/.test(token || "")) {
    throw new Error("Invalid local engine endpoint or credential.");
  }
  const agent = new http.Agent({keepAlive: true, maxSockets: 8, maxFreeSockets: 2});
  function send(id, header, body) {
    return new Promise((resolve, reject) => {
      const request = http.request(endpoint, {method: "POST", agent, headers: {
        Authorization: "Bearer " + token, "Content-Type": "application/x-yaam-frame",
        "Content-Length": Buffer.byteLength(header) + (body?.length || 0),
      }}, response => {
        response.on("error", reject);
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error("Local engine request failed (" + response.statusCode + ")."));
          return;
        }
        let received = false;
        readFrames(response, reply => {
          if (reply.id !== id || received) throw new Error("Unexpected engine response.");
          received = true;
          if (Object.hasOwn(reply, "error")) reject(new Error(reply.error));
          else resolve(reply.result);
        }, reject);
        response.on("end", () => { if (!received) reject(new Error("Execution engine closed.")); });
        response.on("aborted", () => reject(new Error("Execution engine closed.")));
      });
      request.on("error", reject);
      if (body?.length) { request.write(header); request.end(body); }
      else request.end(header);
    });
  }
  const openStream = (service, options, args) => require("./engine-stream").open(endpoint, token, service, options, args);
  return {send, openStream, close: () => agent.destroy()};
}

module.exports = {connect};

// Compatibility for a synchronous Node caller. The credential crosses a private pipe.
if (require.main === module) {
  (async () => {
    const {url, token, method, params} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const client = connect(url, token);
    try {
      const result = await client.send(1, JSON.stringify({id: 1, method, params}) + "\n");
      process.stdout.write(JSON.stringify({result}));
    } finally { client.close(); }
  })().catch(error => { process.stdout.write(JSON.stringify({error: error.message})); });
}
