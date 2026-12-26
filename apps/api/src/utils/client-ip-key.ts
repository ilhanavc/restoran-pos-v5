import { isIPv6 } from 'node:net';

/**
 * Rate-limit key of a client address. An IPv6 customer owns a whole /64 and could
 * take a new address for every try, so the key is the network, not the address.
 */
export function clientIpKey(ip: string | undefined): string {
  if (ip === undefined) return '<no-ip>';
  if (!isIPv6(ip)) return ip;
  // `::ffff:192.0.2.1` is an IPv4 client on a dual-stack socket.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1] !== undefined) return mapped[1];
  const [head = '', tail] = ip.split('::');
  const left = head === '' ? [] : head.split(':');
  // `::` always stands for the zeros up to the 8th group; only the first four matter.
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const width = right.length + (tail?.includes('.') === true ? 1 : 0);
  const groups = tail === undefined ? left : [...left, ...Array.from({ length: 8 - left.length - width }, () => '0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
