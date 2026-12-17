const { gzipSync } = require("node:zlib");

const contents = Buffer.from("documento\n");

// Small, uncompressed USTAR members let tests vary one header field at a time.
function tarMember(name, { type = "0", link = "", size = contents.length } = {}) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write("0000644", 100);
  header.write("0000000", 108);
  header.write("0000000", 116);
  header.write(size.toString(8).padStart(11, "0"), 124);
  header.write("00000000000", 136);
  header.fill(0x20, 148, 156);
  header.write(type, 156);
  header.write(link, 157);
  header.write("ustar", 257);
  header.write("00", 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
  return size ? Buffer.concat([header, contents, Buffer.alloc(512 - contents.length)]) : header;
}

const tar = Buffer.concat([tarMember("Report/", {type:"5", size:0}), tarMember("Report/report.txt"), Buffer.alloc(1024)]);
const archives = {
  zip: Buffer.from([0x50, 0x4b, 5, 6, ...Buffer.alloc(18)]),
  // RAR4 (store) and 7z (LZMA), both containing report.txt.
  rar: Buffer.from("526172211a0700cf907300000d000000000000004a107400802a000a0000000a00000003aee061370000000014300a00a48100007265706f72742e747874646f63756d656e746f0a04b07b00000700", "hex"),
  "7z": Buffer.from("N3q8ryccAAPS2HxDFQAAAAAAAABsAAAAAAAAAHRi+OkAMhvIjp7oS8xN1RnaDTr//xt0AAABBAYAAQkVAAcLAQABIwMBAQVdAACAAAwKAAgKAa7gYTcAAAUBERcAcgBlAHAAbwByAHQALgB0AHgAdAAAABQKAQCYakq0w4HdARIKAQCYakq0w4HdARMKAQDaHQu1w4HdARUGAQAggKSBAAA=", "base64"),
  tar, gz: gzipSync(contents), tgz: gzipSync(tar),
};

module.exports = { archives, contents, tarMember };
