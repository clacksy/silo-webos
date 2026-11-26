/* Silo content IDs <-> the item IDs its Jellyfin-compatible API uses.
 *
 * Silo's own apps (and so the phone remote) name titles by content ID, such as
 * "movie-tmdb-603" or "episode-tvdb-367506-1-3". The Jellyfin side packs that
 * into a UUID: a kind byte (2 = item) and then the packed content ID, zero
 * padded. Older numeric content IDs are a big-endian number in the last eight
 * bytes. A port of silo-server's internal/contentid/binary.go Pack and Unpack
 * and internal/jellycompat/idcodec.go, which are the source of truth.
 */
(function () {
  'use strict';

  var ITEM = 2;
  var PROVIDER_CODES = { tmdb: 1, imdb: 2, tvdb: 3 };
  var PROVIDERS = { 1: 'tmdb', 2: 'imdb', 3: 'tvdb' };
  var TAGS = { movie: 0xC0, series: 0xC1, season: 0xC2, episode: 0xC3 };
  var KINDS = { 0xC0: ['movie', 0], 0xC1: ['series', 0], 0xC2: ['season', 1], 0xC3: ['episode', 2] };
  var TAG_LOCAL = 0xC4;
  var LOCAL_HASH_BYTES = 14;

  function pushUvarint(out, n) {
    while (n >= 128) {
      out.push((n % 128) | 128);
      n = Math.floor(n / 128);
    }
    out.push(n);
  }

  function readUvarint(bytes, at) {
    var value = 0, scale = 1;
    for (var i = at; i < bytes.length && i < at + 8; i++) {
      value += (bytes[i] & 127) * scale;
      if (bytes[i] < 128) return { value: value, next: i + 1 };
      scale *= 128;
    }
    return null;
  }

  function safeNumber(digits) {
    var n = Number(digits);
    return /^[0-9]+$/.test(digits) && n <= Number.MAX_SAFE_INTEGER ? n : null;
  }

  // Pack: the content ID's bytes, or null when it isn't packable.
  function pack(contentId) {
    var id = String(contentId || '').trim();
    var bytes, i;
    if (id.indexOf('local-') === 0) {
      var hex = id.slice(6);
      if (!/^[0-9a-f]+$/i.test(hex) || hex.length !== LOCAL_HASH_BYTES * 2) return null;
      bytes = [TAG_LOCAL];
      for (i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
      return bytes;
    }
    var parts = id.split('-');
    var tag = TAGS[parts[0]];
    var wantParts = { movie: 3, series: 3, season: 4, episode: 5 }[parts[0]];
    if (tag === undefined || parts.length !== wantParts) return null;
    var provider = parts[1];
    var code = PROVIDER_CODES[provider];
    if (!code) return null;
    var raw = parts[2].trim();
    var digits;
    if (provider === 'imdb') {
      raw = raw.toLowerCase();
      if (!/^tt[0-9]+$/.test(raw)) return null;
      digits = raw.slice(2);
    } else {
      if (!/^[0-9]+$/.test(raw)) return null;
      digits = raw;
    }
    var value = safeNumber(digits);
    if (value === null) return null;
    bytes = [tag, code];
    pushUvarint(bytes, digits.length);
    pushUvarint(bytes, value);
    for (i = 3; i < parts.length; i++) {
      var n = safeNumber(parts[i]);
      if (n === null) return null;
      pushUvarint(bytes, n);
    }
    return bytes;
  }

  function unpack(bytes) {
    if (!bytes.length) return null;
    var tag = bytes[0];
    var i;
    if (tag === TAG_LOCAL) {
      if (bytes.length !== 1 + LOCAL_HASH_BYTES) return null;
      var hex = '';
      for (i = 1; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      return 'local-' + hex;
    }
    var kind = KINDS[tag];
    var provider = PROVIDERS[bytes[1]];
    if (!kind || !provider) return null;
    var count = readUvarint(bytes, 2);
    if (!count || count.value === 0 || count.value > 64) return null;
    var value = readUvarint(bytes, count.next);
    if (!value) return null;
    var digits = String(value.value);
    while (digits.length < count.value) digits = '0' + digits;
    var out = kind[0] + '-' + provider + '-' + (provider === 'imdb' ? 'tt' : '') + digits;
    var at = value.next;
    for (i = 0; i < kind[1]; i++) {
      var n = readUvarint(bytes, at);
      if (!n) return null;
      out += '-' + n.value;
      at = n.next;
    }
    return out;
  }

  function toUuid(bytes) {
    var hex = '';
    for (var i = 0; i < 16; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' +
      hex.slice(16, 20) + '-' + hex.slice(20);
  }

  // The Jellyfin item ID for a Silo content ID, or null when it can't be
  // worked out here (the server then holds an opaque mapping).
  function itemId(contentId) {
    var id = String(contentId || '').trim();
    var bytes = [ITEM, 0, 0, 0, 0, 0, 0, 0];
    if (/^[0-9]+$/.test(id)) {
      var n = safeNumber(id);
      if (n === null) return null;
      var hi = Math.floor(n / 4294967296), lo = n % 4294967296;
      [24, 16, 8, 0].forEach(function (s) { bytes.push((hi / Math.pow(2, s)) & 255); });
      [24, 16, 8, 0].forEach(function (s) { bytes.push((lo / Math.pow(2, s)) & 255); });
      return toUuid(bytes);
    }
    var packed = pack(id);
    if (!packed || packed.length > 15) return null;
    bytes = [ITEM].concat(packed);
    while (bytes.length < 16) bytes.push(0);
    return toUuid(bytes);
  }

  // The Silo content ID behind a Jellyfin item ID, or null.
  function contentId(jellyfinId) {
    var hex = String(jellyfinId || '').replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) return null;
    var bytes = [];
    for (var i = 0; i < 32; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
    if (bytes[0] !== ITEM) return null;
    if (bytes[1] === 0) {
      var n = 0;
      for (i = 8; i < 16; i++) n = n * 256 + bytes[i];
      return n ? String(n) : null;
    }
    var id = unpack(bytes.slice(1));
    // Reject a UUID the packer couldn't have made, as the server does.
    return id && itemId(id) === toUuid(bytes) ? id : null;
  }

  window.SiloIds = { itemId: itemId, contentId: contentId };
})();
