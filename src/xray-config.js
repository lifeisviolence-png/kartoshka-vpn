import { FALLBACK_PROVIDER, RU_PROVIDER } from './dns-providers.js';
// Xray-core v26.10.31, proxy-only. Node.outbound remains in the app's legacy shape.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINGERPRINTS = new Set(['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', '360', 'qq', 'random', 'randomized', 'unsafe']);
const SS_METHODS = new Set(['aes-128-gcm', 'aes-256-gcm', 'chacha20-poly1305', 'chacha20-ietf-poly1305', 'xchacha20-poly1305', 'xchacha20-ietf-poly1305', '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305']);
const EXTRA_KEYS = new Set(['headers', 'xPaddingBytes', 'xPaddingObfsMode', 'xPaddingKey', 'xPaddingHeader', 'xPaddingPlacement', 'xPaddingMethod', 'uplinkHTTPMethod', 'sessionIDPlacement', 'sessionIDKey', 'sessionIDTable', 'sessionIDLength', 'seqPlacement', 'seqKey', 'uplinkDataPlacement', 'uplinkDataKey', 'uplinkChunkSize', 'noGRPCHeader', 'noSSEHeader', 'scMaxEachPostBytes', 'scMinPostsIntervalMs', 'scMaxBufferedPosts', 'scStreamUpServerSecs', 'serverMaxHeaderBytes', 'xmux', 'downloadSettings', 'h2Params']);
function fail(message) { const error = new Error(message); error.code = 'config.error'; error.message = message; throw error; }
function failCode(code, params = {}) { const error = new Error(code); error.code = code; error.params = params; throw error; }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function string(value, message) { if (typeof value !== 'string' || !value.trim()) fail(message); return value; }
function cleanHost(host) { return typeof host === 'string' && host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host; }
function checkPort(port) { if (!Number.isInteger(port) || port < 1 || port > 65535) failCode('config.badPort'); }
function checkId(value) { if (typeof value !== 'string' || !UUID.test(value)) failCode('config.badUuid'); }
function checkExtra(value) {
  if (!object(value)) fail('XHTTP extra должен быть JSON-объектом');
  for (const key of Object.keys(value)) if (!EXTRA_KEYS.has(key)) failCode('config.xhttpExtra', { key });
  if (value.headers !== undefined && (!object(value.headers) || Object.entries(value.headers).some(([k,v]) => k.toLowerCase() === 'host' || typeof v !== 'string'))) failCode('config.xhttpHeaders');
  if (value.xmux !== undefined) {
    if (!object(value.xmux)) failCode('config.xhttpXmux');
    const allowed = ['maxConcurrency', 'maxConnections', 'cMaxReuseTimes', 'hMaxRequestTimes', 'hMaxReusableSecs', 'hKeepAlivePeriod'];
    for (const [key, item] of Object.entries(value.xmux)) {
      if (!allowed.includes(key) || !((Number.isInteger(item) && item >= 0) || (typeof item === 'string' && /^\d+(?:-\d+)?$/.test(item)))) failCode('config.xhttpXmux');
    }
  }
  // A separate download stream contains another full Xray configuration; refuse it
  // rather than silently accepting unknown or incompatible nested parameters.
  if (value.downloadSettings !== undefined) failCode('config.xhttpDownload');
  if (value.h2Params !== undefined) failCode('config.xhttpH2');
  for (const key of ['xPaddingObfsMode', 'noGRPCHeader', 'noSSEHeader']) if (value[key] !== undefined && typeof value[key] !== 'boolean') failCode('config.xhttpExtra', { key });
  for (const key of ['xPaddingKey', 'xPaddingHeader', 'xPaddingPlacement', 'xPaddingMethod', 'uplinkHTTPMethod', 'sessionIDPlacement', 'sessionIDKey', 'sessionIDTable', 'seqPlacement', 'seqKey', 'uplinkDataPlacement', 'uplinkDataKey']) if (value[key] !== undefined && typeof value[key] !== 'string') failCode('config.xhttpExtra', { key });
  for (const key of ['xPaddingBytes', 'sessionIDLength', 'uplinkChunkSize', 'scMaxEachPostBytes', 'scMinPostsIntervalMs', 'scStreamUpServerSecs']) {
    const item = value[key];
    if (item !== undefined && !(Number.isInteger(item) || (typeof item === 'string' && /^-?\d+(?:-\d+)?$/.test(item)))) failCode('config.xhttpExtra', { key });
  }
  for (const key of ['scMaxBufferedPosts', 'serverMaxHeaderBytes']) if (value[key] !== undefined && !Number.isInteger(value[key])) failCode('config.xhttpExtra', { key });
}
// Providers export either colon-separated hex (Chrome style) or bare 64 hex.
const PIN = /^(?:(?:[0-9a-f]{2}:){31}[0-9a-f]{2}|[0-9a-f]{64})$/i;
// Panels export the same XHTTP tuning either in camelCase (Xray) or in the
// snake_case spelling used by some subscription generators. Both mean one field.
const EXTRA_ALIASES = {
  x_padding_bytes: 'xPaddingBytes', x_padding_key: 'xPaddingKey', x_padding_header: 'xPaddingHeader',
  x_padding_placement: 'xPaddingPlacement', x_padding_method: 'xPaddingMethod', x_padding_obfs_mode: 'xPaddingObfsMode',
  uplink_http_method: 'uplinkHTTPMethod', session_id_placement: 'sessionIDPlacement', session_id_key: 'sessionIDKey',
  session_id_table: 'sessionIDTable', session_id_length: 'sessionIDLength', seq_placement: 'seqPlacement', seq_key: 'seqKey',
  uplink_data_placement: 'uplinkDataPlacement', uplink_data_key: 'uplinkDataKey', uplink_chunk_size: 'uplinkChunkSize',
  sc_max_each_post_bytes: 'scMaxEachPostBytes', sc_min_posts_interval_ms: 'scMinPostsIntervalMs',
  sc_stream_up_server_secs: 'scStreamUpServerSecs', sc_max_buffered_posts: 'scMaxBufferedPosts',
  server_max_header_bytes: 'serverMaxHeaderBytes', no_grpc_header: 'noGRPCHeader', no_sse_header: 'noSSEHeader',
  download_settings: 'downloadSettings', h2_params: 'h2Params'
};
function normalizeExtra(extra) {
  for (const [from, to] of Object.entries(EXTRA_ALIASES)) {
    if (extra[from] !== undefined && extra[to] === undefined) extra[to] = extra[from];
    if (from !== to) delete extra[from];
  }
  return extra;
}
function streamFor(outbound, options = {}) {
  const t = outbound.transport;
  if (t !== undefined && t !== null && !object(t)) failCode('config.transport');
  const type = t?.type || 'tcp';
  if (type === 'http' || type === 'h2') failCode('config.legacyTransport');
  if (!['tcp', 'raw', 'ws', 'websocket', 'grpc', 'xhttp', 'httpupgrade'].includes(type)) failCode('config.transport');
  const keysByType = { tcp:['type'], raw:['type'], ws:['type','path','headers'], websocket:['type','path','headers'], grpc:['type','service_name','authority','multi_mode'], xhttp:['type','host','path','mode','extra','extraFromQuery','extraJson'], httpupgrade:['type','host','path'] };
  if (t && Object.keys(t).some(key => !keysByType[type].includes(key))) failCode('config.transportParams');
  const network = ({ tcp: 'raw', raw: 'raw', ws: 'ws', websocket: 'ws', grpc: 'grpc', xhttp: 'xhttp', httpupgrade: 'httpupgrade' })[type];
  const stream = { network };
  if (network === 'xhttp') {
    // 3x-ui, Marzban and Happ put the XHTTP mode inside `extra`, while Xray
    // expects it next to host/path. Lift it out instead of rejecting the node.
    // The XHTTP setting can fall back to the 0.9.2 contract: only extra=JSON.
    let extra;
    if (options.xhttpQuery === false) {
      extra = t.extraJson !== undefined ? normalizeExtra({ ...t.extraJson })
        : t.extra === undefined ? undefined : Object.fromEntries(Object.entries(t.extra).filter(([key]) => !(key in (t.extraFromQuery || {}))));
      if (extra) normalizeExtra(extra);
    } else {
      extra = t.extra === undefined ? undefined : normalizeExtra({ ...t.extra });
    }
    const extraMode = extra && extra.mode !== undefined ? String(extra.mode) : undefined;
    if (extra) delete extra.mode;
    const mode = t.mode !== undefined ? t.mode : extraMode;
    if (mode !== undefined && !['auto', 'packet-up', 'stream-up', 'stream-one'].includes(mode)) failCode('config.xhttpMode');
    if (t.path !== undefined && (typeof t.path !== 'string' || !t.path.startsWith('/'))) failCode('config.xhttpPath');
    if (t.host !== undefined && typeof t.host !== 'string') failCode('config.xhttpHost');
    stream.xhttpSettings = { ...(t.host !== undefined ? { host: t.host } : {}), ...(t.path !== undefined ? { path: t.path } : {}), ...(mode !== undefined ? { mode } : {}) };
    if (extra !== undefined && Object.keys(extra).length) { checkExtra(extra); stream.xhttpSettings.extra = extra; }
  } else if (network === 'ws') {
    if (t.path !== undefined && (typeof t.path !== 'string' || !t.path.startsWith('/'))) failCode('config.wsPath');
    if (t.headers !== undefined && (!object(t.headers) || Object.values(t.headers).some(v => typeof v !== 'string'))) failCode('config.wsHeaders');
    stream.wsSettings = { path: t.path || '/', ...(t.headers ? { headers: t.headers } : {}) };
  } else if (network === 'grpc') {
    if (t.service_name !== undefined && typeof t.service_name !== 'string') failCode('config.grpcService');
    if (t.authority !== undefined && typeof t.authority !== 'string') failCode('config.grpcAuthority');
    if (t.multi_mode !== undefined && typeof t.multi_mode !== 'boolean') failCode('config.grpcMode');
    stream.grpcSettings = { serviceName: t.service_name || '', ...(t.authority ? { authority: t.authority } : {}), ...(t.multi_mode !== undefined ? { multiMode: t.multi_mode } : {}) };
  } else if (network === 'httpupgrade') {
    if (t.path !== undefined && (typeof t.path !== 'string' || !t.path.startsWith('/'))) failCode('config.httpupgradePath');
    if (t.host !== undefined && typeof t.host !== 'string') failCode('config.httpupgradeHost');
    stream.httpupgradeSettings = { path: t.path || '/', ...(t.host ? { host: t.host } : {}) };
  }
  const tls = outbound.tls;
  if (tls !== undefined && tls !== null && !object(tls)) failCode('config.tls');
  if (tls && tls.enabled !== false) {
    const tlsKeys = ['enabled', 'server_name', 'utls', 'reality', 'insecure', 'trust_on_first_use', 'alpn', 'pinned_peer_cert_sha256', 'ech_config_list'];
    if (Object.keys(tls).some(key => !tlsKeys.includes(key))) failCode('config.tlsParams');
    if (tls.utls && (!object(tls.utls) || Object.keys(tls.utls).some(key => !['enabled','fingerprint'].includes(key)))) failCode('config.utls');
    if (tls.reality && (!object(tls.reality) || Object.keys(tls.reality).some(key => !['enabled','public_key','short_id','spider_x','mldsa65_verify'].includes(key)))) failCode('config.realityParams');
    const pin = tls.pinned_peer_cert_sha256;
    if (pin !== undefined && (typeof pin !== 'string' || !PIN.test(pin))) failCode('config.badPin');
    // Xray 26 removed allowInsecure. The node is still usable: the client pins
    // the certificate it saw on the first successful handshake (TOFU).
    if (!pin && (tls.insecure || tls.trust_on_first_use)) failCode('config.needsCertificatePin');
    const fp = tls.utls?.fingerprint;
    if (fp && !FINGERPRINTS.has(fp)) failCode('config.fingerprint');
    if (tls.reality?.enabled) {
      if (!['raw', 'xhttp', 'grpc'].includes(network)) failCode('config.realityTransport');
      if (fp === 'unsafe') failCode('config.realityFingerprint');
      const key = string(tls.reality.public_key, 'Для REALITY необходим public key');
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) failCode('config.realityKey');
      const sid = tls.reality.short_id || '';
      if (!/^(?:[0-9a-f]{2}){0,8}$/i.test(sid)) failCode('config.realityShortId');
      stream.security = 'reality';
      stream.realitySettings = { serverName: string(tls.server_name, 'Для REALITY необходим SNI'), fingerprint: fp || 'chrome', password: key, shortId: sid, ...(tls.reality.spider_x ? { spiderX: tls.reality.spider_x } : {}), ...(tls.reality.mldsa65_verify ? { mldsa65Verify: tls.reality.mldsa65_verify } : {}) };
    } else {
      stream.security = 'tls';
      stream.tlsSettings = { ...(tls.server_name ? { serverName: tls.server_name } : {}), ...(fp ? { fingerprint: fp } : {}), ...(tls.alpn ? { alpn: tls.alpn } : {}), ...(pin ? { pinnedPeerCertSha256: pin } : {}), ...(tls.ech_config_list ? { echConfigList: tls.ech_config_list } : {}) };
      if (tls.alpn && (!Array.isArray(tls.alpn) || tls.alpn.some(v => typeof v !== 'string' || !v))) failCode('config.alpn');
    }
  } else stream.security = 'none';
  return stream;
}

// Also used at import time, so malformed links do not become apparently usable nodes.
export function toXrayOutbound(node, options = {}) {
  if (!object(node) || !object(node.outbound)) failCode('config.noOutbound');
  if (node.unsupported || node.supported === false) failCode(node.code || 'config.unsupportedNode', { name: node.name });
  const o = node.outbound;
  const protocol = String(o.type || '').toLowerCase();
  if (!['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2'].includes(protocol)) failCode('config.protocol');
  const common = ['type','tag','server','server_port','tls','transport'];
  const specific = { vless:['uuid','flow','encryption','packet_encoding'], vmess:['uuid','security','alter_id'], trojan:['password'], shadowsocks:['method','password'], hysteria2:['password','obfs','up','down','congestion'] };
  if (Object.keys(o).some(key => !common.includes(key) && !specific[protocol].includes(key))) failCode('config.nodeParams');
  const address = cleanHost(string(o.server, 'Не указан адрес сервера'));
  if (/\s|[\/@?#]/.test(address)) failCode('config.badAddress');
  const port = Number(o.server_port);
  checkPort(port);
  let settings;
  if (protocol === 'vless') {
    checkId(o.uuid);
    if (o.encryption && o.encryption !== 'none') failCode('config.vlessEncryption');
    if (o.flow && !['xtls-rprx-vision', 'xtls-rprx-vision-udp443'].includes(o.flow)) failCode('config.vlessFlow');
    if (o.packet_encoding && !['xudp', 'packetaddr', 'none'].includes(o.packet_encoding)) failCode('config.packetEncoding');
    if (o.packet_encoding === 'packetaddr') failCode('config.packetAddr');
    settings = { address, port, id: o.uuid, encryption: 'none', ...(o.flow ? { flow: o.flow } : {}) };
  } else if (protocol === 'vmess') {
    checkId(o.uuid);
    if (!['auto', 'aes-128-gcm', 'chacha20-poly1305'].includes(o.security || 'auto')) failCode('config.vmessSecurity');
    if (o.alter_id && Number(o.alter_id) !== 0) failCode('config.vmessAlterId');
    settings = { address, port, id: o.uuid, security: o.security || 'auto' };
  } else if (protocol === 'trojan') settings = { address, port, password: string(o.password, 'Для Trojan необходим пароль') };
  else if (protocol === 'shadowsocks') {
    if (!SS_METHODS.has(o.method)) failCode('config.ssMethod');
    settings = { address, port, method: o.method, password: string(o.password, 'Для Shadowsocks необходим пароль') };
  } else settings = { version: 2, address, port };
  let stream;
  if (protocol === 'hysteria2') {
    if (o.transport) failCode('config.hy2Transport');
    stream = streamFor({ ...o, transport: undefined }, options);
    if (stream.security !== 'tls') failCode('config.hy2Tls');
    stream.network = 'hysteria';
    stream.hysteriaSettings = { version: 2, auth: typeof o.password === 'string' ? o.password : '' };
    // Bandwidth and congestion are optional: absent means the core default.
    if (typeof o.up === 'string' && o.up) stream.hysteriaSettings.up = o.up;
    if (typeof o.down === 'string' && o.down) stream.hysteriaSettings.down = o.down;
    if (typeof o.congestion === 'string' && o.congestion) stream.hysteriaSettings.congestion = o.congestion;
    if (o.obfs) {
      if (o.obfs.type !== 'salamander' || !o.obfs.password) failCode('config.hy2Obfs');
      stream.finalmask = { udp: [{ type: 'salamander', settings: { password: o.obfs.password } }] };
    }
  } else stream = streamFor(o, options);
  if (protocol === 'vless' && o.flow && (stream.network !== 'raw' || !['tls', 'reality'].includes(stream.security))) failCode('config.visionTransport');
  const result = { tag: 'proxy', protocol: protocol === 'hysteria2' ? 'hysteria' : protocol, settings, streamSettings: stream };
  if (o.packet_encoding === 'xudp') result.mux = { enabled: true, concurrency: -1, xudpConcurrency: 8 };
  return result;
}

// Built-in split routing, used when the provider does not ship its own rules.
// Only "keep local and Russian traffic direct" is assumed; everything else goes
// through the server, which is the behaviour users expect from a VPN.
const DEFAULT_DIRECT = {
  domains: ['domain:ru', 'domain:xn--p1ai', 'geosite:category-ru', 'geosite:private', 'domain:localhost'],
  ips: ['geoip:ru', 'geoip:private', '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10']
};
// Android has no geosite.dat/geoip.dat next to libXray: the in-process core
// resolves those files relative to /system/bin and fails the whole config.
// Keep only matchers that are built into the core; desktop keeps the full set.
function directLists(geodata) {
  const keep = (value) => geodata || !/^(geosite|geoip):/.test(value);
  return {
    domains: DEFAULT_DIRECT.domains.filter(keep),
    ips: DEFAULT_DIRECT.ips.filter(keep)
  };
}

// DNS modes, measured in docs/perf.md:
//   system  — no dns block, exactly 0.9.0: the core never resolves a name on its
//             own, so IP rules cannot match a domain destination;
//   builtin — the core resolves through DoH and keeps the answers, so IP rules
//             work and the provider domain never reaches the local resolver.
export const DNS_MODES = ['system', 'builtin'];
// DoH only: no plain UDP servers, so a provider cannot read or rewrite names.
// .ru goes to the Russian resolver, everything else to the fallback resolver.
export const DOH_SERVERS = {
  ru: RU_PROVIDER.ipUrl,
  fallback: FALLBACK_PROVIDER.ipUrl
};
export const DNS_INBOUND_TAG = 'dns-query';
// Android TUN settings. 1500 is the Ethernet/Android default and the value
// proven in phase 0; the TUN test does not fragment TCP. The range is bounded
// so a bad caller cannot create an unusable interface.
export const ANDROID_TUN_NAME = 'kpv0';
export const ANDROID_TUN_MTU = 1500;
export const ANDROID_TUN_MTU_MIN = 1280;
export const ANDROID_TUN_MTU_MAX = 1500;
function builtinDns(geodata) {
  return {
    tag: DNS_INBOUND_TAG,
    servers: [
      { address: DOH_SERVERS.ru, domains: ['domain:ru', ...(geodata ? ['geosite:category-ru'] : [])], skipFallback: true },
      { address: DOH_SERVERS.fallback }
    ],
    queryStrategy: 'UseIPv4',
    disableCache: false
  };
}

export function buildXrayConfig(nodes, selectedId, routeMode, routingProfile = null, options = {}) {
  if (!['all', 'auto', 'split'].includes(routeMode)) failCode('config.routeMode');
  if (!Array.isArray(nodes)) failCode('config.nodes');
  const geodata = options.geodata !== false;
  const selected = nodes.find(node => node?.id === selectedId);
  if (!selected) failCode('config.noSelection');
  const profileRules = routeMode !== 'all' && Array.isArray(routingProfile?.rules) ? routingProfile.rules : null;
  const rules = [];
  let needsDirect = false, needsBlock = false;
  if (profileRules?.length) {
    for (const rule of profileRules) {
      const entry = {
        type: 'field',
        outboundTag: rule.target === 'proxy' ? 'proxy' : rule.target,
        ...(rule.domains?.length ? { domain: rule.domains } : {}),
        ...(rule.ips?.length ? { ip: rule.ips } : {}),
        ...(rule.sources?.length ? { source: rule.sources } : {}),
        ...(rule.ports ? { port: rule.ports } : {}),
        ...(rule.network ? { network: rule.network } : {}),
        ...(rule.domainStrategy ? { domainStrategy: rule.domainStrategy } : {}),
        ...(rule.domainMatcher ? { domainMatcher: rule.domainMatcher } : {})
      };
      if (rule.target === 'direct') needsDirect = true;
      if (rule.target === 'block') needsBlock = true;
      if (rule.target !== 'proxy') rules.push(entry);
    }
  } else if (routeMode !== 'all') {
    needsDirect = true;
    const direct = directLists(geodata);
    rules.push({ type: 'field', domain: direct.domains, outboundTag: 'direct' });
    rules.push({ type: 'field', ip: direct.ips, outboundTag: 'direct' });
  }
  const dnsMode = DNS_MODES.includes(options.dns) ? options.dns : 'system';
  // Android always needs the DNS module: the TUN captures UDP/53, so a config
  // without it would leak or blackhole names. `forceDns` makes the module and
  // its proxy rule exist even when there are no routing rules ("all" mode).
  const forceDns = options.forceDns === true;
  // Tuning is opt-in: each switch was measured on the stand (docs/perf.md) and
  // none of them improved the median by the required 10 %, so all default off.
  const perf = options.perf && typeof options.perf === 'object' ? options.perf : {};
  const sniffing = perf.sniffing === true;
  const sockopt = {
    ...(perf.preferIPv4 === true ? { domainStrategy: 'UseIPv4' } : {}),
    ...(perf.tcpFastOpen === true ? { tcpFastOpen: true, tcpKeepAliveIdle: 45 } : {})
  };
  // Without rules nothing needs an address, so the core must not resolve names
  // on the client: that is both a delay and a leak to the local resolver.
  const domainStrategy = rules.length ? 'IPIfNonMatch' : 'AsIs';
  // Auto mode puts several nodes into one configuration and lets the core pick
  // the one with the lowest probe latency; a dead node drops out of the pool.
  const pool = Array.isArray(options.auto) ? options.auto.filter((item) => item && item.id && !item.unsupported).slice(0, 8) : [];
  const balanced = pool.length > 1;
  const outbounds = balanced
    ? pool.map((item, index) => ({ ...toXrayOutbound(item, options), tag: `proxy-${index + 1}` }))
    : [toXrayOutbound(selected, options)];
  if (Object.keys(sockopt).length) {
    for (const outbound of outbounds) {
      if (outbound.tag === 'direct' || outbound.tag === 'block') continue;
      outbound.streamSettings = { ...(outbound.streamSettings || {}), sockopt: { ...(outbound.streamSettings?.sockopt || {}), ...sockopt } };
    }
  }
  if (needsDirect) outbounds.push({ tag: 'direct', protocol: 'freedom' });
  if (needsBlock) outbounds.push({ tag: 'block', protocol: 'blackhole' });
  // TUN carries raw IP packets, so a DNS query from an Android app is just
  // UDP/TCP to port 53. It must be handed to the built-in DNS module instead of
  // being forwarded as a plain DNS packet; the DNS module then applies its DoH
  // servers and the `dns-query` proxy rule below. Without this outbound the
  // built-in DNS is never used by TUN traffic.
  if (dnsMode === 'builtin' && (rules.length || forceDns)) {
    outbounds.push({ tag: 'dns-out', protocol: 'dns' });
  }
  // Built-in DNS must not leak to the provider: match its internal queries by tag
  // (documented for Xray 26.10.31) and send them through the same proxy outbound.
  if (dnsMode === 'builtin' && (rules.length || forceDns)) {
    rules.unshift({ type: 'field', inboundTag: [DNS_INBOUND_TAG], outboundTag: 'proxy' });
  }
  if (balanced) {
    for (const rule of rules) {
      if (rule.outboundTag === 'proxy') { delete rule.outboundTag; rule.balancerTag = 'auto'; }
    }
    rules.push({ type: 'field', network: 'tcp,udp', balancerTag: 'auto' });
  }
  return {
    log: { loglevel: 'warning' },
    inbounds: [
      { tag: 'http-in', listen: '127.0.0.1', port: 2080, protocol: 'http', settings: { allowTransparent: false }, ...(sniffing ? { sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true } } : {}) },
      { tag: 'socks-in', listen: '127.0.0.1', port: 2081, protocol: 'socks', settings: { auth: 'noauth', udp: true, ip: '127.0.0.1' }, ...(sniffing ? { sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true } } : {}) }
    ],
    outbounds,
    ...(rules.length ? { routing: { domainStrategy, ...(balanced ? { balancers: [{ tag: 'auto', selector: ['proxy-'], strategy: { type: 'leastPing' } }] } : {}), rules } } : {}),
    ...(rules.length && dnsMode === 'builtin' ? { dns: builtinDns(geodata) } : {}),
    ...(balanced ? { observatory: { subjectSelector: ['proxy-'], probeUrl: 'https://www.gstatic.com/generate_204', probeInterval: '30s', enableConcurrency: true } } : {})
  };
}

/**
 * Android configuration: one TUN inbound instead of the desktop HTTP/SOCKS
 * listeners. The service adds its own health-check HTTP inbound on a Unix-domain
 * socket at runtime; the application opens no TCP listener and has no
 * user-facing proxy port.
 */
export function buildAndroidXrayConfig(nodes, selectedId, routeMode, routingProfile = null, options = {}) {
  const mtu = options.mtu === undefined ? ANDROID_TUN_MTU : Number(options.mtu);
  if (!Number.isInteger(mtu) || mtu < ANDROID_TUN_MTU_MIN || mtu > ANDROID_TUN_MTU_MAX) {
    failCode('config.androidMtu', { min: ANDROID_TUN_MTU_MIN, max: ANDROID_TUN_MTU_MAX });
  }
  const config = buildXrayConfig(nodes, selectedId, routeMode, routingProfile, {
    ...options,
    // The Android APK does not ship geoip.dat/geosite.dat.
    geodata: false,
    // Android never falls back to plain DNS: the TUN captures UDP/53 and the
    // built-in DoH module answers it through the proxy outbound.
    dns: 'builtin',
    forceDns: true
  });
  const sniffing = options.sniffing !== false;
  config.inbounds = [{
    tag: 'tun-in',
    protocol: 'tun',
    settings: { name: ANDROID_TUN_NAME, mtu },
    ...(sniffing ? { sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true } } : {})
  }];
  // Android's resolver sends queries to the DNS server configured on the TUN.
  // Catch every port-53 packet entering the TUN and let the built-in DNS module
  // answer it through the proxy. The rule is first so no domain/IP rule can
  // send a DNS packet around the DoH path.
  if (config.routing?.rules) {
    config.routing.rules.unshift({ type: 'field', inboundTag: ['tun-in'], port: '53', outboundTag: 'dns-out' });
  }
  // No access log in production: destinations and credentials must not land in
  // app-private files. The service adds the fd through `env.xray.tun.fd`.
  if (config.log) delete config.log.access;
  return config;
}
