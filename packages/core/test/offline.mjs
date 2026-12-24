// Loaded before every test file (see the "test" scripts): nothing under test may reach the network, so a test
// run can't deploy contracts or send testnet transactions, on a fresh clone or anywhere else.
import net from "node:net";

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const local = typeof o === "string" || (typeof o === "object" && o?.path);
  const host = (typeof o === "object" ? o?.host : args[1]) ?? "localhost";
  if (local || ["localhost", "127.0.0.1", "::1"].includes(host)) return connect.apply(this, args);
  throw new Error(`tests run offline: refused a connection to ${host}`);
};
