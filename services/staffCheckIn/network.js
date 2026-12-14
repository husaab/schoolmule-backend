// services/staffCheckIn/network.js
//
// "Is this tap coming from the school's network?" The server can't see a
// Wi-Fi name; it sees the address the request came from (req.ip, the real
// one: middleware/realClientIp.js). Everyone on the school Wi-Fi shares the
// school's public address, so a school saves that address once, from a
// device on its Wi-Fi, and every tap is compared against it.
//
// A network is kept as a key: an IPv4 address exactly, or an IPv6 /64 (the
// first four groups), because each phone on an IPv6 network picks its own
// address inside the network's /64 and changes it every day. Pure.

const net = require('net');

/** The address as a plain IPv4 or lowercase IPv6, or null when it isn't one. */
function normalizeIp(raw) {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim().toLowerCase();
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  return net.isIP(ip) ? ip : null;
}

/** The eight 16-bit groups of an IPv6 address, as numbers. */
function groups6(ip) {
  let text = ip;
  // An IPv4 tail (::1.2.3.4) is two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const part = (s) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const h = part(head);
  const t = tail === undefined ? [] : part(tail);
  return [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
}

const familyOf = (ip) => (net.isIPv4(ip) ? 'v4' : 'v6');

/**
 * The key a network is saved and matched by: the IPv4 address itself, or the
 * IPv6 /64 written as "2607:fea8:1:2::/64". Null when the address isn't one.
 */
function keyOf(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return null;
  if (net.isIPv4(ip)) return ip;
  return `${groups6(ip).slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

const inV4 = (ip, base, bits) => {
  const n = (s) => s.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
  const size = 2 ** (32 - bits);
  return Math.floor(n(ip) / size) === Math.floor(n(base) / size);
};

const PRIVATE_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

/**
 * Could this be a school's address on the internet? Never a private, shared
 * (carrier-grade NAT), loopback or link-local one: saving one would mean a
 * proxy is hiding the real address, and everyone would match.
 */
function isPublic(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (net.isIPv4(ip)) return !PRIVATE_V4.some(([base, bits]) => inV4(ip, base, bits));
  const g = groups6(ip);
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0] & 0xfe00) === 0xfc00) return false; // unique local
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  return true;
}

/** The saved network (from `networks`, each with network_key) this address is on, or null. */
function matchNetwork(raw, networks) {
  const key = keyOf(raw);
  if (!key) return null;
  return networks.find((n) => n.network_key === key) ?? null;
}

module.exports = { normalizeIp, keyOf, familyOf, isPublic, matchNetwork };
