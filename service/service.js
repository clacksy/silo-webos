/* Phone remote receiver.
 *
 * Lets the Silo iOS and Android apps find this TV on the home network and
 * control it, the way they control Silo's Roku app: the TV announces
 * `_silocast-roku._tcp` with `sec=plain`, and the phone connects over plain
 * TCP and exchanges length-prefixed JSON frames (a big-endian UInt32 length,
 * then the JSON). The protocol is defined in silo-apple's
 * iosApp/iosApp/Control/SiloControlProtocol.swift.
 *
 * The app subscribes to `start` while it is signed in. The service relays
 * the phone's `launch` and `control` messages to the app, and the app sends
 * the player's state back through `state`.
 *
 * Announcing needs com.webos.service.dnssd, which only root may call, so the
 * service has to be elevated by Homebrew Channel first; `start` answers
 * `not_root` until it is.
 */
'use strict';

var Service = require('webos-service');
var net = require('net');
var http = require('http');
var https = require('https');

var SERVICE_ID = 'io.github.clacksy.silotv.service';
var FIRST_PORT = 47821;
var PROTOCOL_VERSION = 2;
var HEARTBEAT_MS = 3000;
var MISSED_HEARTBEATS = 4;
var MAX_FRAME = 1 << 20;

var service = new Service(SERVICE_ID);

var app = null;          // the app's `start` subscription
var server = null;
var port = 0;
var publication = null;  // the dnssd subscription that keeps the announcement up
var keepAlive = null;
var config = {};         // name, deviceId, jfBase, serverId, serverIdentity
var controllers = [];
var lastState = null;

function log(msg) { console.log('[silotv-remote] ' + msg); }

function toApp(event) {
  if (!app) return;
  var reply = { returnValue: true, subscribed: true };
  Object.keys(event).forEach(function (k) { reply[k] = event[k]; });
  try { app.respond(reply); } catch (e) { log('respond failed: ' + e.message); }
}

/* ------------------------- server identity ------------------------- */

function normalizeUrl(url) { return String(url || '').trim().replace(/\/+$/, ''); }

// The phone keys a saved server by base64url of its address.
function serverIdFor(url) {
  return Buffer.from(normalizeUrl(url), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getJson(url) {
  return new Promise(function (resolve) {
    var lib = url.indexOf('https:') === 0 ? https : http;
    var req = lib.get(url, { timeout: 8000, headers: { Accept: 'application/json' } }, function (res) {
      var body = '';
      res.on('data', function (d) { body += d; if (body.length > 65536) req.destroy(); });
      res.on('end', function () {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', function () { req.destroy(); });
    req.on('error', function () { resolve(null); });
  });
}

// The app knows only the Jellyfin-compatible address; the native API (which
// the phone uses) is usually the same host, or the same name without "-jf".
async function resolveIdentity(jfBase) {
  var base = normalizeUrl(jfBase);
  var candidates = [];
  var m = /^(https?:\/\/)([^/]+)(.*)$/.exec(base);
  if (m && /-jf\./.test(m[2])) candidates.push(m[1] + m[2].replace('-jf.', '.') + m[3]);
  candidates.push(base);
  for (var i = 0; i < candidates.length; i++) {
    var doc = await getJson(candidates[i] + '/api/v2/system/identity');
    if (doc && doc.server_id) return { serverId: serverIdFor(candidates[i]), serverIdentity: String(doc.server_id) };
  }
  return { serverId: serverIdFor(base), serverIdentity: null };
}

/* --------------------------- announcing ---------------------------- */

// dnssd splits the TXT string on spaces and cuts a value at its first
// non-ASCII byte, so values are kept to plain ASCII without spaces.
function txtValue(value) {
  return String(value || '').replace(/[^\x21-\x7e]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
}

function txtRecords() {
  var records = [
    'server=' + txtValue(config.serverId),
    'name=' + txtValue(config.name || 'LG TV'),
    'id=' + txtValue(config.deviceId),
    'v=' + PROTOCOL_VERSION,
    'sec=plain',
    'playing=' + (lastState && lastState.contentId && lastState.isPlaying ? 1 : 0)
  ];
  if (config.serverIdentity) records.splice(1, 0, 'serverIdentity=' + txtValue(config.serverIdentity));
  return records.join(' ');
}

function stopPublishing() {
  if (!publication) return;
  try { publication.cancel(); } catch (e) { /* already gone */ }
  publication = null;
}

function publish() {
  stopPublishing();
  if (!port) return;
  var sub = service.subscribe('luna://com.webos.service.dnssd/registerAvahiPublish', {
    subscribe: true,
    contextName: 'silotv',
    services: [{ serviceType: '_silocast-roku._tcp', port: port, txtRecords: txtRecords() }]
  });
  sub.on('response', function (msg) {
    var p = msg.payload || {};
    if (p.returnValue === false) {
      log('publish failed: ' + (p.errorText || 'unknown'));
      toApp({ event: 'error', errorText: 'Could not announce the TV: ' + (p.errorText || 'unknown') });
    }
  });
  publication = sub;
}

/* ---------------------------- framing ------------------------------ */

function send(c, message) {
  if (c.closed) return;
  message.v = PROTOCOL_VERSION;
  var payload = Buffer.from(JSON.stringify(message), 'utf8');
  var header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  c.socket.write(Buffer.concat([header, payload]));
}

function readFrames(c, chunk) {
  c.buffer = Buffer.concat([c.buffer, chunk]);
  while (c.buffer.length >= 4) {
    var length = c.buffer.readUInt32BE(0);
    if (length > MAX_FRAME) { closeController(c, 'unauthorized'); return; }
    if (c.buffer.length < 4 + length) break;
    var payload = c.buffer.slice(4, 4 + length);
    c.buffer = c.buffer.slice(4 + length);
    var message;
    try { message = JSON.parse(payload.toString('utf8')); } catch (e) { closeController(c, null); return; }
    handle(c, message);
  }
}

/* --------------------------- controllers --------------------------- */

function idleState() {
  return {
    contentId: null, sessionId: null, title: 'Ready', subtitle: null,
    isPlaying: false, isLoading: false, isBuffering: false, currentTime: 0, duration: 0,
    audioTracks: [], subtitleTracks: [], selectedAudioTrackId: null, selectedSubtitleTrackId: null,
    qualityOptions: [], activeQualityId: 'original', isQualitySwitching: false, playbackSpeed: 1,
    videoGravity: 'fit', hdrEnabled: false, supportsVideoGravity: false, supportsHDRToggle: false,
    volume: 1, isMuted: false, hasNextEpisode: false, nextEpisodeTitle: null, error: null
  };
}

function authorizedCount() {
  return controllers.filter(function (c) { return c.authorized; }).length;
}

function noteControllers() { toApp({ event: 'controllers', count: authorizedCount() }); }

function closeController(c, reason) {
  if (c.closed) return;
  if (reason !== undefined) {
    var close = { type: 'close' };
    if (reason && c.features.indexOf('close_reason') !== -1) close.close = { reason: reason };
    try { send(c, close); } catch (e) { /* socket gone */ }
  }
  c.closed = true;
  clearInterval(c.heartbeat);
  try { c.socket.end(); } catch (e) { /* ignore */ }
  setTimeout(function () { try { c.socket.destroy(); } catch (e) { /* ignore */ } }, 1000);
  controllers = controllers.filter(function (o) { return o !== c; });
  log('controller closed (' + (c.name || 'unknown') + ')');
  noteControllers();
}

function sameServer(hello) {
  if (config.serverIdentity && hello.serverIdentity) return hello.serverIdentity === config.serverIdentity;
  return !!hello.serverId && hello.serverId === config.serverId;
}

function handleHello(c, hello) {
  if (c.helloDone) return;
  c.features = Array.isArray(hello.features) ? hello.features : [];
  var versions = Array.isArray(hello.supportedVersions) ? hello.supportedVersions : [];
  if (hello.role !== 'phone' || versions.indexOf(PROTOCOL_VERSION) === -1 || !hello.serverId) {
    send(c, { type: 'error', error: { code: 'version_unsupported', message: 'Update Silo on both devices to continue.' } });
    closeController(c, 'unauthorized');
    return;
  }
  c.helloDone = true;
  c.name = hello.deviceName;
  c.deviceId = hello.deviceId;
  c.serverId = hello.serverId;
  c.serverIdentity = hello.serverIdentity || null;

  // The TV couldn't reach the native API to learn its server's identity:
  // take the first phone's, so the generic remote lists the TV from now on.
  if (!config.serverIdentity && c.serverIdentity) {
    config.serverId = c.serverId;
    config.serverIdentity = c.serverIdentity;
    toApp({ event: 'learned', serverId: config.serverId, serverIdentity: config.serverIdentity });
    publish();
  }

  // A newer connection from the same phone replaces its older ones.
  controllers.filter(function (o) { return o !== c && o.deviceId && o.deviceId === c.deviceId; })
    .forEach(function (o) { closeController(o, 'replaced'); });

  c.authorized = sameServer(hello);
  log('hello from ' + c.name + (c.authorized ? '' : ' (other server)'));
  if (!c.authorized) return;
  noteControllers();
  send(c, { type: 'state', state: lastState || idleState() });
}

// This TV already holds its own sign-in, so it accepts the phone's profile
// as it is rather than asking the server for a temporary one.
function handleOffer(c, offer) {
  if (!c.authorized) {
    send(c, { type: 'handoff_cancel', handoffCancel: {
      requestId: offer.requestId, reason: 'server_mismatch',
      message: 'This TV is signed in to a different Silo server.'
    } });
    return;
  }
  send(c, { type: 'handoff_ready', handoffReady: {
    requestId: offer.requestId,
    serverId: offer.serverId,
    profileId: offer.profileId,
    sessionExpiresAt: new Date(Date.now() + 12 * 3600 * 1000).toISOString(),
    reused: true
  } });
}

function handle(c, m) {
  switch (m.type) {
    case 'hello': handleHello(c, m.hello || {}); break;
    case 'handoff_offer': if (c.helloDone) handleOffer(c, m.handoffOffer || {}); break;
    case 'launch':
      if (!c.authorized) {
        send(c, { type: 'error', error: { code: 'unauthorized', message: 'Connect with a matching Silo account first.' } });
        break;
      }
      toApp({ event: 'launch', playback: (m.launch && m.launch.playback) || {}, from: c.name || '' });
      break;
    case 'control':
      if (!c.authorized) break;
      if (m.control && m.control.name) toApp({ event: 'control', command: m.control });
      break;
    case 'ping': send(c, { type: 'pong' }); break;
    case 'pong': c.missed = 0; break;
    case 'close': closeController(c); break;
    default: break; // unknown or not for a receiver: ignored, as Silo's TVs do
  }
}

function accept(socket) {
  var c = {
    socket: socket, buffer: Buffer.alloc(0), features: [], missed: 0,
    helloDone: false, authorized: false, closed: false
  };
  controllers.push(c);
  socket.setNoDelay(true);
  socket.on('data', function (chunk) { readFrames(c, chunk); });
  socket.on('error', function () { closeController(c); });
  socket.on('close', function () { closeController(c); });
  send(c, { type: 'hello', hello: {
    role: 'tv',
    deviceName: config.name || 'LG TV',
    deviceId: config.deviceId || 'silo-webos',
    serverId: config.serverId || null,
    serverName: null,
    supportedVersions: [PROTOCOL_VERSION],
    serverIdentity: config.serverIdentity || null,
    features: ['multi_controller', 'close_reason', 'no_playback_speed']
  } });
  c.heartbeat = setInterval(function () {
    if (++c.missed > MISSED_HEARTBEATS) { closeController(c, 'timeout'); return; }
    send(c, { type: 'ping' });
  }, HEARTBEAT_MS);
  // A peer that never says hello is dropped.
  setTimeout(function () { if (!c.helloDone) closeController(c, 'timeout'); }, 10000);
}

function listen(tryPort) {
  return new Promise(function (resolve, reject) {
    var s = net.createServer(accept);
    s.once('error', function (e) {
      if (e.code === 'EADDRINUSE' && tryPort < FIRST_PORT + 10) resolve(listen(tryPort + 1));
      else reject(e);
    });
    s.listen(tryPort, function () { server = s; port = tryPort; resolve(tryPort); });
  });
}

/* ----------------------------- lifecycle ---------------------------- */

function stopAll() {
  stopPublishing();
  controllers.slice().forEach(function (c) { closeController(c, null); });
  if (server) { try { server.close(); } catch (e) { /* ignore */ } }
  server = null;
  port = 0;
  lastState = null;
  if (keepAlive) {
    try { service.activityManager.complete(keepAlive); } catch (e) { /* ignore */ }
    keepAlive = null;
  }
  log('stopped');
}

service.register('start', function (message) {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    message.respond({ returnValue: false, errorCode: 'not_root', errorText: 'The service needs root (Homebrew Channel elevation).' });
    return;
  }
  var p = message.payload || {};
  if (app && app !== message) {
    try { app.respond({ returnValue: true, subscribed: false, event: 'replaced' }); } catch (e) { /* ignore */ }
  }
  app = message;
  config = { name: p.name, deviceId: p.deviceId, jfBase: p.jfBase, serverId: p.serverId || null, serverIdentity: p.serverIdentity || null };
  if (!keepAlive) {
    service.activityManager.create('silotv-remote', function (activity) { keepAlive = activity; });
  }

  (async function () {
    if (!config.serverIdentity) {
      var found = await resolveIdentity(config.jfBase);
      if (app !== message) return;
      config.serverId = found.serverId;
      config.serverIdentity = found.serverIdentity;
      if (found.serverIdentity) toApp({ event: 'learned', serverId: found.serverId, serverIdentity: found.serverIdentity });
    }
    if (!server) await listen(FIRST_PORT);
    if (app !== message) return;
    publish();
    toApp({ event: 'started', port: port, identified: !!config.serverIdentity });
    log('listening on ' + port);
  })().catch(function (e) {
    toApp({ event: 'error', errorText: e.message });
  });
}, function cancel(message) {
  if (app !== message) return;
  app = null;
  stopAll();
});

service.register('state', function (message) {
  var s = (message.payload || {}).state;
  if (s && typeof s === 'object') {
    var wasPlaying = !!(lastState && lastState.contentId && lastState.isPlaying);
    lastState = s;
    controllers.forEach(function (c) { if (c.authorized) send(c, { type: 'state', state: s }); });
    if (wasPlaying !== !!(s.contentId && s.isPlaying)) publish();
  }
  message.respond({ returnValue: true });
});

service.register('status', function (message) {
  message.respond({
    returnValue: true, root: typeof process.getuid === 'function' && process.getuid() === 0,
    running: !!server, port: port, controllers: authorizedCount(), identified: !!config.serverIdentity
  });
});

// After elevation the process has to restart to come back as root.
service.register('exit', function (message) {
  message.respond({ returnValue: true });
  setTimeout(function () { process.exit(0); }, 200);
});
