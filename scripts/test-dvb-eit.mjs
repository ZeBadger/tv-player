/**
 * test-dvb-eit.mjs
 *
 * Quick test: connect to a raw HDHomeRun MPEG-TS stream, extract DVB EIT
 * now/next (table_id 0x4E), and print the result.
 *
 * Usage:
 *   node scripts/test-dvb-eit.mjs [hdhr-host] [channel-number]
 *
 * Defaults: host=192.168.0.49, channel=first in lineup
 *
 * No external dependencies — uses only Node built-ins.
 */

import http from 'http';

const HDHR_HOST = process.argv[2] ?? '192.168.0.49';
const TARGET_CHANNEL = process.argv[3] ?? null;  // e.g. "1" for BBC ONE

const EIT_PID = 0x12;             // DVB EIT PID is always 0x0012
const TABLE_EIT_PF = 0x4E;        // EIT present/following (now/next) for this TS
const TS_PACKET_SIZE = 188;
const SYNC_BYTE = 0x47;
const TIMEOUT_MS = 15_000;        // give up after 15 s

// ─── Fetch lineup ─────────────────────────────────────────────────────────────

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString()));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function fetchLineup() {
  const raw = await httpGet(`http://${HDHR_HOST}/lineup.json`);
  return JSON.parse(raw);
}

// ─── DVB time helpers ─────────────────────────────────────────────────────────

function parseMJD(hi, lo) {
  const mjd = (hi << 8) | lo;
  if (mjd === 0xFFFF) return null;
  // ETSI EN 300 468 annex C
  const yp = Math.trunc((mjd - 15078.2) / 365.25);
  const mp = Math.trunc((mjd - 14956.1 - Math.trunc(yp * 365.25)) / 30.6001);
  const d  = mjd - 14956 - Math.trunc(yp * 365.25) - Math.trunc(mp * 30.6001);
  const k  = (mp === 14 || mp === 15) ? 1 : 0;
  const y  = yp + k + 1900;
  const m  = mp - 1 - k * 12;
  return new Date(Date.UTC(y, m - 1, d));
}

function bcdByte(b) { return ((b >> 4) & 0xF) * 10 + (b & 0xF); }

function parseDvbTime(buf, offset) {
  const date = parseMJD(buf[offset], buf[offset + 1]);
  if (!date) return null;
  const h = bcdByte(buf[offset + 2]);
  const m = bcdByte(buf[offset + 3]);
  const s = bcdByte(buf[offset + 4]);
  return new Date(date.getTime() + (h * 3600 + m * 60 + s) * 1000);
}

function parseDvbDuration(buf, offset) {
  const h = bcdByte(buf[offset]);
  const m = bcdByte(buf[offset + 1]);
  const s = bcdByte(buf[offset + 2]);
  return h * 3600 + m * 60 + s;
}

// ─── DVB string decoder ───────────────────────────────────────────────────────
// Very minimal: handles plain ASCII/Latin-1 and skips charset prefix bytes.

function decodeDvbString(buf, offset, len) {
  if (len === 0) return '';
  let start = offset;
  const first = buf[start];
  // If first byte is a control character (0x01–0x1F), it's a charset indicator
  if (first >= 0x01 && first <= 0x1F) {
    start++;
    len--;
  }
  return buf.toString('latin1', start, start + len).replace(/[\x00-\x1F]/g, ' ').trim();
}

// ─── PSI section reassembler ──────────────────────────────────────────────────

class SectionReassembler {
  constructor() {
    this._buf = null;
    this._remaining = 0;
  }

  push(tsPayload, payloadStart) {
    const sections = [];
    let i = 0;
    if (payloadStart) {
      // pointer_field tells us where the first new section starts
      const ptr = tsPayload[i++];
      // finish any in-progress section with leftover bytes
      if (this._buf && ptr > 0) {
        const tail = tsPayload.slice(i, i + ptr);
        tail.copy(this._buf, this._buf.length - this._remaining);
        this._remaining -= ptr;
        if (this._remaining <= 0) {
          sections.push(this._buf);
          this._buf = null;
        }
      }
      i += ptr;
    }

    while (i < tsPayload.length) {
      const b = tsPayload[i];
      if (b === 0xFF) break;  // stuffing
      if (i + 2 >= tsPayload.length) break;
      const sectionLength = ((tsPayload[i + 1] & 0x0F) << 8) | tsPayload[i + 2];
      const total = 3 + sectionLength;
      const available = tsPayload.length - i;
      if (available >= total) {
        sections.push(tsPayload.slice(i, i + total));
        i += total;
      } else {
        this._buf = Buffer.alloc(total);
        tsPayload.copy(this._buf, 0, i, i + available);
        this._remaining = total - available;
        break;
      }
    }
    return sections;
  }
}

// ─── EIT section parser ───────────────────────────────────────────────────────

function parseEitSection(sec) {
  if (sec.length < 14) return null;
  const tableId = sec[0];
  if (tableId !== TABLE_EIT_PF) return null;

  const serviceId = (sec[3] << 8) | sec[4];
  // versionNumber = (sec[5] >> 1) & 0x1F
  // sectionNumber = sec[6], lastSectionNumber = sec[7]
  const tsId = (sec[8] << 8) | sec[9];
  const onId = (sec[10] << 8) | sec[11];
  // segLastSectionNumber = sec[12], lastTableId = sec[13]

  const events = [];
  let i = 14;
  const end = sec.length - 4;  // skip 4-byte CRC at end

  while (i + 12 <= end) {
    const eventId = (sec[i] << 8) | sec[i + 1];
    const startTime = parseDvbTime(sec, i + 2);
    const durationSec = parseDvbDuration(sec, i + 7);
    const runningStatus = (sec[i + 10] >> 5) & 0x07;
    const descLoopLen = ((sec[i + 10] & 0x0F) << 8) | sec[i + 11];
    i += 12;

    let name = '';
    let text = '';
    let j = i;
    const descEnd = i + descLoopLen;

    while (j + 2 <= descEnd) {
      const descTag = sec[j];
      const descLen = sec[j + 1];
      j += 2;
      if (descTag === 0x4D && descLen >= 4) {
        // short_event_descriptor
        // 3 bytes ISO 639 language code, then name, then text
        const langEnd = j + 3;
        const nameLen = sec[langEnd];
        name = decodeDvbString(sec, langEnd + 1, nameLen);
        const textOffset = langEnd + 1 + nameLen;
        if (textOffset < j + descLen) {
          const textLen = sec[textOffset];
          text = decodeDvbString(sec, textOffset + 1, textLen);
        }
      }
      j += descLen;
    }

    events.push({ eventId, startTime, durationSec, runningStatus, name, text });
    i = descEnd;
  }

  return { serviceId, tsId, onId, events };
}

// ─── TS stream reader ─────────────────────────────────────────────────────────

function readEitFromStream(streamUrl) {
  return new Promise((resolve, reject) => {
    const url = new URL(streamUrl);
    const options = { host: url.hostname, port: url.port || 5004, path: url.pathname + url.search };

    const req = http.get(options, (res) => {
      let leftover = Buffer.alloc(0);
      const reassembler = new SectionReassembler();
      const results = new Map();  // serviceId → { now, next }
      let done = false;

      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          req.destroy();
          resolve(results);
        }
      }, TIMEOUT_MS);

      res.on('data', (chunk) => {
        if (done) return;
        const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
        const fullPackets = Math.floor(buf.length / TS_PACKET_SIZE);
        leftover = buf.slice(fullPackets * TS_PACKET_SIZE);

        for (let p = 0; p < fullPackets; p++) {
          const off = p * TS_PACKET_SIZE;
          if (buf[off] !== SYNC_BYTE) continue;

          const b1 = buf[off + 1];
          const b2 = buf[off + 2];
          const pid = ((b1 & 0x1F) << 8) | b2;
          if (pid !== EIT_PID) continue;

          const payloadStart = (b1 & 0x40) !== 0;
          const adaptationFieldControl = (buf[off + 3] >> 4) & 0x03;
          // adaptationFieldControl: 1=payload only, 3=adaptation+payload, 2=adaptation only
          if (adaptationFieldControl === 2) continue;

          let payloadOffset = off + 4;
          if (adaptationFieldControl === 3) {
            payloadOffset += 1 + buf[off + 4];  // skip adaptation field
          }

          const payload = buf.slice(payloadOffset, off + TS_PACKET_SIZE);
          const sections = reassembler.push(payload, payloadStart);

          for (const sec of sections) {
            const parsed = parseEitSection(sec);
            if (!parsed) continue;
            const entry = results.get(parsed.serviceId) ?? { serviceId: parsed.serviceId, tsId: parsed.tsId, onId: parsed.onId, now: null, next: null };
            for (let ei = 0; ei < parsed.events.length; ei++) {
              if (ei === 0) entry.now = parsed.events[0];
              if (ei === 1) entry.next = parsed.events[1];
            }
            results.set(parsed.serviceId, entry);
          }

          // Stop early once we have at least one result with both now and next
          if ([...results.values()].some(r => r.now && r.next)) {
            done = true;
            clearTimeout(timer);
            req.destroy();
            resolve(results);
            return;
          }
        }
      });

      res.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
      res.on('end',   ()  => { if (!done) { done = true; clearTimeout(timer); resolve(results); } });
    });

    req.on('error', reject);
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function fmt(date) {
  if (!date) return 'N/A';
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
}

function fmtDur(secs) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

(async () => {
  console.log(`Fetching lineup from http://${HDHR_HOST}/lineup.json …`);
  let lineup;
  try {
    lineup = await fetchLineup();
  } catch (e) {
    console.error('Failed to fetch lineup:', e.message);
    process.exit(1);
  }
  console.log(`Found ${lineup.length} channels.`);

  let channel;
  if (TARGET_CHANNEL) {
    channel = lineup.find(c => String(c.GuideNumber) === TARGET_CHANNEL);
    if (!channel) {
      console.error(`Channel ${TARGET_CHANNEL} not found.`);
      process.exit(1);
    }
  } else {
    // Pick the first non-radio TV channel
    channel = lineup.find(c => c.VideoCodec) ?? lineup[0];
  }

  console.log(`\nTuning: ${channel.GuideNumber} – ${channel.GuideName}`);
  console.log(`Stream URL: ${channel.URL}`);
  console.log(`Listening for EIT p/f (now/next) on PID 0x0012 … (timeout ${TIMEOUT_MS / 1000}s)\n`);

  let results;
  try {
    results = await readEitFromStream(channel.URL);
  } catch (e) {
    console.error('Stream error:', e.message);
    process.exit(1);
  }

  if (results.size === 0) {
    console.log('No EIT data received within the timeout period.');
    console.log('This could mean: no DVB EIT in stream, wrong PID, or tuner not sending SI tables.');
    process.exit(0);
  }

  console.log(`Received EIT data for ${results.size} service(s) on this mux:\n`);
  for (const [sid, entry] of results) {
    console.log(`  Service ID: 0x${sid.toString(16).padStart(4,'0')} (${sid})  TS: ${entry.tsId}  ONid: ${entry.onId}`);
    if (entry.now) {
      const e = entry.now;
      console.log(`    NOW:  ${fmt(e.startTime)}  [${fmtDur(e.durationSec)}]  ${e.name || '(no name)'}${e.text ? ' – ' + e.text : ''}`);
    } else {
      console.log(`    NOW:  (none)`);
    }
    if (entry.next) {
      const e = entry.next;
      console.log(`    NEXT: ${fmt(e.startTime)}  [${fmtDur(e.durationSec)}]  ${e.name || '(no name)'}${e.text ? ' – ' + e.text : ''}`);
    } else {
      console.log(`    NEXT: (none)`);
    }
  }
})();
