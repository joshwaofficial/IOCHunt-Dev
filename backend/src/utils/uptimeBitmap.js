// ════════════════════════════════════════════════════════════════
// IOC Hunt — Daily Machine Uptime Bitmap Helper
// ════════════════════════════════════════════════════════════════
// 1 day = 1,440 minutes = 180 bytes (1 bit per UTC minute, LSB-first
// to match PostgreSQL's set_bit(bytea, n, 1) / get_bit(bytea, n)).
// ════════════════════════════════════════════════════════════════

const BITMAP_BYTES = 180;
const MINUTES_PER_DAY = 1440;

function getUtcDateAndMinute(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const valid = isNaN(d.getTime()) ? new Date() : d;
  const dayDate = valid.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  const minuteIndex = valid.getUTCHours() * 60 + valid.getUTCMinutes();
  return { dayDate, minuteIndex };
}

function emptyBitmap() {
  return Buffer.alloc(BITMAP_BYTES, 0);
}

function setMinuteBit(bitmapBuf, minuteIndex) {
  const out = Buffer.alloc(BITMAP_BYTES, 0);
  if (Buffer.isBuffer(bitmapBuf)) {
    bitmapBuf.copy(out, 0, 0, Math.min(bitmapBuf.length, BITMAP_BYTES));
  }
  if (Number.isInteger(minuteIndex) && minuteIndex >= 0 && minuteIndex < MINUTES_PER_DAY) {
    const byteIdx = minuteIndex >> 3;
    const bitMask = 1 << (minuteIndex & 7);
    out[byteIdx] |= bitMask;
  }
  return out;
}

function getMinuteBit(bitmapBuf, minuteIndex) {
  if (!Buffer.isBuffer(bitmapBuf) || minuteIndex < 0 || minuteIndex >= MINUTES_PER_DAY) {
    return 0;
  }
  const byteIdx = minuteIndex >> 3;
  if (byteIdx >= bitmapBuf.length) return 0;
  return (bitmapBuf[byteIdx] >> (minuteIndex & 7)) & 1;
}

function formatHHMM(totalMinutes) {
  const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, totalMinutes));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function decodeBitmap(bitmapBuf, dayDate) {
  const buf = Buffer.isBuffer(bitmapBuf) ? bitmapBuf : emptyBitmap();
  let onlineMinutes = 0;
  const segments = [];

  let curStatus = null;
  let segStart = 0;

  for (let m = 0; m < MINUTES_PER_DAY; m++) {
    const isOnline = getMinuteBit(buf, m) === 1;
    if (isOnline) onlineMinutes++;
    const status = isOnline ? 'online' : 'offline';

    if (curStatus === null) {
      curStatus = status;
      segStart = m;
    } else if (status !== curStatus) {
      const endMin = m; // exclusive
      segments.push({
        status: curStatus,
        startMinute: segStart,
        endMinute: endMin,
        startTime: formatHHMM(segStart),
        endTime: formatHHMM(endMin),
        durationMinutes: endMin - segStart
      });
      curStatus = status;
      segStart = m;
    }
  }

  if (curStatus !== null) {
    segments.push({
      status: curStatus,
      startMinute: segStart,
      endMinute: MINUTES_PER_DAY,
      startTime: formatHHMM(segStart),
      endTime: formatHHMM(MINUTES_PER_DAY),
      durationMinutes: MINUTES_PER_DAY - segStart
    });
  }

  return {
    date: dayDate,
    timezone: 'UTC',
    totalMinutes: MINUTES_PER_DAY,
    onlineMinutes,
    offlineMinutes: MINUTES_PER_DAY - onlineMinutes,
    uptimePercent: Number(((onlineMinutes / MINUTES_PER_DAY) * 100).toFixed(2)),
    segments
  };
}

module.exports = {
  BITMAP_BYTES,
  MINUTES_PER_DAY,
  getUtcDateAndMinute,
  emptyBitmap,
  setMinuteBit,
  getMinuteBit,
  decodeBitmap
};
