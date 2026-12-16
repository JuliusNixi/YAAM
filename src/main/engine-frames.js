// A JSON header followed by an optional length-prefixed text payload. Binary
// payloads avoid JSON quoting and parsing of every line of an editor document.
function readFrames(stream, received, failed) {
  let headers = [], reply, size = 0, body, used = 0;
  stream.on("data", chunk => {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (!reply) {
          const end = chunk.indexOf(10, offset);
          if (end < 0) {
            headers.push(chunk.subarray(offset));
            return;
          }
          const last = chunk.subarray(offset, end);
          const header = headers.length ? Buffer.concat([...headers, last]) : last;
          headers = [];
          reply = JSON.parse(header.toString("utf8"));
          offset = end + 1;
          size = reply.bodyBytes ?? 0;
          if (!Number.isSafeInteger(size) || size < 0 || size > (reply.bodyEncoding === "json" ? 512 : 100) * 1024 * 1024) throw Error("Invalid engine frame.");
          if (size) body = reply.bodyEncoding === "json" ? Buffer.allocUnsafeSlow(size) : Buffer.allocUnsafe(size);
          used = 0;
        }
        if (size) {
          const copied = chunk.copy(body, used, offset, offset + Math.min(size - used, chunk.length - offset));
          used += copied;
          offset += copied;
          if (used < size) return;
        }
        if (reply.bodyEncoding === "json") reply.result = body;
        else if (reply.bodyEncoding === "bytes") reply.result.bytes = body;
        else if (reply.bodyEncoding) reply.result.content = size ? body.toString(reply.bodyEncoding) : "";
        received(reply);
        reply = body = null;
      }
    } catch (error) { failed(error); }
  });
}

module.exports = {readFrames};
