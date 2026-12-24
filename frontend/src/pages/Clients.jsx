import React, { useState, useEffect } from 'react';
import axios from 'axios';
import { getTodayStartAndEnd } from '../utils/dateUtils';
import PremiumCard from '../components/PremiumCard';
import { useFilter, usePageFilters } from '../context/FilterContext';

const esc = (s) => (s || '').toString().replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'");

export default function Clients() {
  const {
    aggregator,
    setAggregator,
    machine,
    range,
    setRange,
    globalAggregator,
    globalMachine,
    globalRange
  } = usePageFilters('clients');
  const aggregatorFilter = aggregator || 'all';
  const setAggregatorFilter = (val) => setAggregator(val === 'all' ? '' : val);

  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  function formatTime(isoStr) {
    if (!isoStr) return '';
    return isoStr.replace('T', ' ').slice(0, 19);
  }
  
  const IST_OFFSET_MIN = 330; // +05:30
  const getIstDateStr = (offsetDays = 0) => {
    const d = new Date(Date.now() + IST_OFFSET_MIN * 60000 + offsetDays * 86400000);
    return d.toISOString().slice(0, 10);
  };
  const getPrevDateStr = (dateStr) => {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  };
  const fmtHHMM = (mins) => {
    const clamped = Math.max(0, Math.min(1440, mins));
    const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
    const mm = String(clamped % 60).padStart(2, '0');
    return `${hh}:${mm}`;
  };
  const buildIstUptime = (istDate, prevUtcData, curUtcData) => {
    const rawOnline = new Array(1440).fill(false);
    const applySegments = (segs, shift) => {
      for (const seg of segs || []) {
        if (seg.status !== 'online') continue;
        const start = Math.max(0, seg.startMinute + shift);
        const end = Math.min(1440, seg.endMinute + shift);
        for (let m = start; m < end; m++) rawOnline[m] = true;
      }
    };
    // Previous UTC day 18:30-24:00 maps to IST 00:00-05:30 (shift = -1110)
    applySegments(prevUtcData?.segments, IST_OFFSET_MIN - 1440);
    // Current UTC day 00:00-18:30 maps to IST 05:30-24:00 (shift = +330)
    applySegments(curUtcData?.segments, IST_OFFSET_MIN);

    // Determine how many minutes of this IST day have actually elapsed
    const todayIst = getIstDateStr(0);
    let elapsedMinutes = 1440;
    if (istDate === todayIst) {
      const nowIst = new Date(Date.now() + IST_OFFSET_MIN * 60000);
      elapsedMinutes = Math.min(1440, Math.max(1, nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes() + 1));
    } else if (istDate > todayIst) {
      elapsedMinutes = 0;
    }

    // Bridge tiny 1-2 minute heartbeat jitter gaps (60s +/- 5s timer drift) between two online minutes
    const GRACE_GAP_MIN = 2;
    const onlineFlags = rawOnline.slice();
    let i = 0;
    while (i < elapsedMinutes) {
      if (!onlineFlags[i]) {
        const gapStart = i;
        while (i < elapsedMinutes && !onlineFlags[i]) i++;
        const gapEnd = i;
        const gapLen = gapEnd - gapStart;
        const hasOnlineBefore = gapStart > 0 && onlineFlags[gapStart - 1];
        const hasOnlineAfter = gapEnd < elapsedMinutes && onlineFlags[gapEnd];
        if (hasOnlineBefore && hasOnlineAfter && gapLen <= GRACE_GAP_MIN) {
          for (let m = gapStart; m < gapEnd; m++) onlineFlags[m] = true;
        }
      } else {
        i++;
      }
    }

    let onlineMinutes = 0;
    for (let m = 0; m < elapsedMinutes; m++) {
      if (onlineFlags[m]) onlineMinutes++;
    }
    const offlineMinutes = Math.max(0, elapsedMinutes - onlineMinutes);
    const futureMinutes = Math.max(0, 1440 - elapsedMinutes);

    // Count distinct downtime runs: brief dip (< 5m) vs major outage (>= 5m)
    let briefDips = 0;
    let majorOutages = 0;
    let runIdx = 0;
    while (runIdx < elapsedMinutes) {
      if (!onlineFlags[runIdx]) {
        const rs = runIdx;
        while (runIdx < elapsedMinutes && !onlineFlags[runIdx]) runIdx++;
        const len = runIdx - rs;
        if (len >= 5) majorOutages++;
        else briefDips++;
      } else {
        runIdx++;
      }
    }

    // Build 24 hourly blocks (00..23) with exact minute-level sub-segments
    const hours = [];
    for (let h = 0; h < 24; h++) {
      const hStart = h * 60;
      const hEnd = hStart + 60;
      const elapsedInHour = Math.max(0, Math.min(60, elapsedMinutes - hStart));
      let onInHour = 0;
      const subSegments = [];

      let curStatus = null;
      let segStart = hStart;
      for (let m = hStart; m < hEnd; m++) {
        const st = m >= elapsedMinutes ? 'future' : (onlineFlags[m] ? 'online' : 'offline');
        if (st === 'online') onInHour++;
        if (curStatus === null) {
          curStatus = st;
          segStart = m;
        } else if (st !== curStatus) {
          subSegments.push({
            status: curStatus,
            startTime: fmtHHMM(segStart),
            endTime: fmtHHMM(m),
            durationMinutes: m - segStart
          });
          curStatus = st;
          segStart = m;
        }
      }
      if (curStatus !== null) {
        subSegments.push({
          status: curStatus,
          startTime: fmtHHMM(segStart),
          endTime: fmtHHMM(hEnd),
          durationMinutes: hEnd - segStart
        });
      }

      const offInHour = Math.max(0, elapsedInHour - onInHour);
      let status = 'future';
      if (elapsedInHour > 0) {
        if (onInHour === elapsedInHour) status = 'online';
        else if (onInHour === 0) status = 'offline';
        else status = 'partial';
      }

      hours.push({
        hour: h,
        label: String(h).padStart(2, '0'),
        rangeLabel: `${String(h).padStart(2, '0')}:00 – ${String(h).padStart(2, '0')}:59 IST`,
        status,
        onlineMinutes: onInHour,
        offlineMinutes: offInHour,
        elapsedMinutes: elapsedInHour,
        isCurrentHour: istDate === todayIst && elapsedMinutes > hStart && elapsedMinutes <= hEnd,
        subSegments
      });
    }

    return {
      date: istDate,
      timezone: 'IST',
      isToday: istDate === todayIst,
      elapsedMinutes,
      totalMinutes: 1440,
      onlineMinutes,
      offlineMinutes,
      futureMinutes,
      briefDips,
      majorOutages,
      uptimePercent: elapsedMinutes > 0 ? Number(((onlineMinutes / elapsedMinutes) * 100).toFixed(1)) : 0,
      hours
    };
  };

  const formatShortDate = (dateStr) => {
    try {
      const d = new Date(`${dateStr}T00:00:00Z`);
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    } catch (_) {
      return dateStr;
    }
  };

  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10); 
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [heatmapRange, setHeatmapRange] = useState(7); // default 7D
  const [heatmapDays, setHeatmapDays] = useState([]);
  const [heatmapLoading, setHeatmapLoading] = useState(false);
  const [heatmapError, setHeatmapError] = useState(null);
  const [selectedCell, setSelectedCell] = useState(null); // { date, hour }

  // Fetch Days x 24 Hours uptime matrix when client modal opens or range changes
  useEffect(() => {
    if (!selectedEvent?.id) {
      setHeatmapDays([]);
      setHeatmapError(null);
      setSelectedCell(null);
      return;
    }
    let cancelled = false;
    setHeatmapLoading(true);
    setHeatmapError(null);
    const encodedId = encodeURIComponent(selectedEvent.id);
    const istDates = [];
    for (let offset = -(heatmapRange - 1); offset <= 0; offset++) {
      istDates.push(getIstDateStr(offset));
    }
    const utcDates = [getPrevDateStr(istDates[0]), ...istDates];
    Promise.all(
      utcDates.map(d =>
        axios.get(`/api/machines/${encodedId}/uptime`, { params: { date: d } })
          .then(res => [d, res.data])
          .catch(() => [d, null])
      )
    )
      .then(entries => {
        if (cancelled) return;
        const byUtc = Object.fromEntries(entries);
        // Newest day first (top row)
        const computed = istDates.slice().reverse().map(d => {
          const prev = byUtc[getPrevDateStr(d)] || null;
          const cur = byUtc[d] || null;
          const summary = buildIstUptime(d, prev, cur);
          return {
            ...summary,
            shortLabel: formatShortDate(d)
          };
        });
        setHeatmapDays(computed);
        // Default selected cell: current hour on today (or first active hour)
        const todayRow = computed[0];
        if (todayRow) {
          const curH = todayRow.hours.find(h => h.isCurrentHour)
            || todayRow.hours.find(h => h.status === 'partial')
            || todayRow.hours.find(h => h.status === 'online')
            || todayRow.hours[0];
          setSelectedCell(curH ? { date: todayRow.date, hour: curH.hour } : null);
        }
      })
      .catch(err => {
        if (!cancelled) setHeatmapError(err.response?.data?.error || err.message);
      })
      .finally(() => {
        if (!cancelled) setHeatmapLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedEvent?.id, heatmapRange]);

  function formatDuration(mins) {
    const m = Math.max(0, Math.round(mins || 0));
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h > 0 && rem > 0) return `${h}h ${rem}m`;
    if (h > 0) return `${h}h`;
    return `${rem}m`;
  }

  useEffect(() => {
    setPage(1);
  }, [globalRange, globalMachine, globalAggregator]);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [riskFilter, setRiskFilter] = useState('all');
  const [aggregators, setAggregators] = useState([]);
  const [groups, setGroups] = useState([]);

  const [customFrom, setCustomFrom] = useState(() => {
    return localStorage.getItem('iochunt_clients_custom_from') || (() => {
      const d = new Date();
      d.setHours(d.getHours() - 24);
      return formatTime(d.toISOString());
    })();
  });
  const [customTo, setCustomTo] = useState(() => {
    return localStorage.getItem('iochunt_clients_custom_to') || formatTime(new Date().toISOString());
  });

  useEffect(() => {
    localStorage.setItem('iochunt_clients_range', range);
  }, [range]);

  useEffect(() => {
    if (customFrom) localStorage.setItem('iochunt_clients_custom_from', customFrom);
  }, [customFrom]);

  useEffect(() => {
    if (customTo) localStorage.setItem('iochunt_clients_custom_to', customTo);
  }, [customTo]);

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true);
      setError(null);
      try {
        const params = {};
        if (range === 'custom') {
          params.from = customFrom;
          params.to = customTo;
        } else if (range === 'today') {
          const { from, to } = getTodayStartAndEnd();
          params.from = from;
          params.to = to;
          params.hours = 'today';
        } else {
          params.hours = range;
        }
        const [res, groupsRes, aggRes] = await Promise.all([
          axios.get('/api/machines/clients', { params }),
          axios.get('/api/groups').catch(() => ({ data: [] })),
          axios.get('/api/aggregators').catch(() => ({ data: { data: [] } }))
        ]);
        setData(res.data.clients || []);
        setGroups(groupsRes.data || []);
        setAggregators(aggRes.data.data || aggRes.data || []);
      } catch (e) {
        console.error(e);
        setError(e.response?.data?.error || e.message);
      } finally {
        setLoading(false);
      }
    };
    
    fetchData();
  }, [range, customFrom, customTo]);

  const handleGroupChange = async (machineId, groupId) => {
    try {
      for (const g of groups) {
        if (g.machines?.includes(machineId)) {
          await axios.delete(`/api/groups/${g.id}/machines/${encodeURIComponent(machineId)}`);
        }
      }
      if (groupId) {
        await axios.post(`/api/groups/${groupId}/machines`, { machines: [machineId] });
      }
      
      const newGroupsRes = await axios.get('/api/groups');
      setGroups(newGroupsRes.data || []);
    } catch (err) {
      console.error('Failed to change group:', err);
    }
  };

  const filteredData = data.filter(c => {
    if (machine && c.id !== machine && c.label !== machine) return false;
    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      if (!(c.label || '').toLowerCase().includes(term) && !(c.ip || '').toLowerCase().includes(term)) return false;
    }
    if (statusFilter !== 'all' && (c.status || '').toLowerCase() !== statusFilter) return false;
    if (riskFilter !== 'all' && (c.riskLabel || '').toLowerCase() !== riskFilter) return false;
    if (aggregatorFilter !== 'all' && c.aggregator !== aggregatorFilter) return false;
    return true;
  });

  const total = filteredData.length;
  const online = filteredData.filter(c => c.status === 'Online').length;
  const offline = filteredData.filter(c => c.status === 'Offline').length;
  const critClients = filteredData.filter(c => c.riskLabel === 'Critical').length;
  const highClients = filteredData.filter(c => c.riskLabel === 'High').length;

  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const currentPage = Math.min(page, totalPages);
  
  const startIdx = (currentPage - 1) * perPage;
  const paginatedData = filteredData.slice(startIdx, startIdx + perPage);

  const machineGroupMap = {};
  groups.forEach(g => {
    (g.machines || []).forEach(m => { machineGroupMap[m] = g; });
  });


  return (
    <div style={{ width: '100%', paddingBottom: '40px', position: 'relative' }}>
      {/* Unified Client Details Modal */}
      {selectedEvent && (() => {
        const isClientOnline = String(selectedEvent.status || '').toLowerCase() === 'online';
        const displayName = selectedEvent.label || selectedEvent.id || 'Endpoint';
        const lastSeenRaw = selectedEvent.last_seen_str || selectedEvent.last_seen || '';
        const lastSeenShort = lastSeenRaw ? String(lastSeenRaw).replace('T', ' ').slice(0, 19) + ' UTC' : '—';
        const osVal = selectedEvent.os && String(selectedEvent.os).toLowerCase() !== 'unknown' ? selectedEvent.os : null;
        const metaParts = [selectedEvent.ip || null, osVal, selectedEvent.aggregator || 'direct', `Last seen ${lastSeenShort}`].filter(Boolean);

        const totalElapsed = heatmapDays.reduce((acc, d) => acc + (d.elapsedMinutes || 0), 0);
        const totalOnline = heatmapDays.reduce((acc, d) => acc + (d.onlineMinutes || 0), 0);
        const avgUptime = totalElapsed > 0 ? ((totalOnline / totalElapsed) * 100).toFixed(1) : '0.0';
        const todaySummary = heatmapDays.find(d => d.isToday) || null;

        // Single-color Blue intensity scale for hourly cells (0..60 min online)
        const blueCellColor = (hourObj) => {
          if (!hourObj || hourObj.status === 'future') return 'var(--surface2)';
          const mins = hourObj.onlineMinutes || 0;
          if (mins <= 0) return 'rgba(148,163,184,0.16)';
          if (mins < 15) return '#e0f2fe';
          if (mins < 30) return '#7dd3fc';
          if (mins < 45) return '#38bdf8';
          if (mins < 60) return '#0ea5e9';
          return '#0284c7';
        };

        const activeDayObj = selectedCell
          ? heatmapDays.find(d => d.date === selectedCell.date)
          : heatmapDays[0];
        const activeHourObj = activeDayObj && selectedCell
          ? activeDayObj.hours.find(h => h.hour === selectedCell.hour)
          : null;

        return (
          <div onClick={() => setSelectedEvent(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)', padding: '16px' }}>
            <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '14px', width: '100%', maxWidth: '860px', maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 24px 48px rgba(0,0,0,0.22)', overflow: 'hidden' }}>
              {/* 1. Unified Hero Header */}
              <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', flexShrink: 0 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: 'var(--text)', letterSpacing: '-0.2px' }}>
                      {esc(displayName)}
                    </h3>
                    <span style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '2px 10px',
                      borderRadius: '999px',
                      fontSize: '10px',
                      fontWeight: 700,
                      fontFamily: 'var(--mono)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.4px',
                      background: isClientOnline ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)',
                      color: isClientOnline ? '#16a34a' : '#ef4444',
                      border: `1px solid ${isClientOnline ? 'rgba(34,197,94,0.3)' : 'rgba(239,68,68,0.3)'}`
                    }}>
                      <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: isClientOnline ? '#22c55e' : '#ef4444' }} />
                      {isClientOnline ? 'Online' : 'Offline'}
                    </span>
                  </div>
                  <div style={{ marginTop: '5px', fontSize: '11px', color: 'var(--muted)', fontFamily: 'var(--mono)', display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                    {metaParts.map((part, idx) => (
                      <React.Fragment key={idx}>
                        {idx > 0 && <span style={{ opacity: 0.45 }}>•</span>}
                        <span>{esc(part)}</span>
                      </React.Fragment>
                    ))}
                  </div>
                </div>
                <button onClick={() => setSelectedEvent(null)} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--muted)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', width: '30px', height: '30px', flexShrink: 0 }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
                </button>
              </div>

              <div style={{ padding: '20px 22px', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '18px' }}>
                {/* 2. Full Client Details Grid (all existing fields, clean card format) */}
                <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '14px 16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px', marginBottom: '12px' }}>
                    <span className="material-symbols-outlined" style={{ fontSize: '16px', color: '#0284c7' }}>dns</span>
                    <span style={{ fontSize: '11px', fontWeight: 800, letterSpacing: '0.7px', color: 'var(--text)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>
                      Client Details
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px' }}>
                    {Object.entries(selectedEvent)
                      .filter(([, val]) => !(typeof val === 'object' && val !== null))
                      .map(([key, val]) => {
                        const keyLow = key.toLowerCase();
                        const isBool = typeof val === 'boolean';
                        const rawStr = val === null || val === undefined ? '' : String(val);
                        const isEmpty = !isBool && rawStr.trim() === '';
                        const isWide = rawStr.length > 36 || keyLow === 'file_path' || keyLow === 'path' || keyLow === 'message' || keyLow === 'source_url';
                        const isColorHex = keyLow === 'statuscol' && /^#[0-9a-f]{3,8}$/i.test(rawStr);
                        return (
                          <div
                            key={key}
                            style={{
                              gridColumn: isWide ? '1 / -1' : 'auto',
                              background: 'var(--surface2)',
                              border: '1px solid var(--border)',
                              borderRadius: '8px',
                              padding: '8px 10px',
                              minWidth: 0
                            }}
                          >
                            <div style={{ fontSize: '9px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', letterSpacing: '0.6px', fontFamily: 'var(--mono)', marginBottom: '3px' }}>
                              {key.replace(/_/g, ' ')}
                            </div>
                            <div style={{ fontSize: '12px', color: isEmpty ? 'var(--muted)' : 'var(--text)', fontWeight: 600, wordBreak: 'break-word', display: 'flex', alignItems: 'center', gap: '6px' }}>
                              {isColorHex && (
                                <span style={{ width: '9px', height: '9px', borderRadius: '3px', background: rawStr, display: 'inline-block', flexShrink: 0, border: '1px solid rgba(0,0,0,0.12)' }} />
                              )}
                              <span>{isBool ? (val ? 'true' : 'false') : isEmpty ? '—' : esc(rawStr)}</span>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>

                {/* 3. 2D Days x Hours Uptime Matrix Heatmap (Blue, default 7D) */}
                <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '16px' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '10px', marginBottom: '14px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className="material-symbols-outlined" style={{ fontSize: '17px', color: '#0284c7' }}>grid_view</span>
                      <span style={{ fontSize: '11px', fontWeight: 800, letterSpacing: '0.7px', color: 'var(--text)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>
                        Uptime Heatmap (IST)
                      </span>
                      {!heatmapLoading && (
                        <span style={{ fontSize: '10px', color: '#0284c7', background: 'rgba(2,132,199,0.1)', border: '1px solid rgba(2,132,199,0.22)', padding: '2px 8px', borderRadius: '999px', fontWeight: 700, fontFamily: 'var(--mono)' }}>
                          {todaySummary ? `Today ${todaySummary.uptimePercent}% · ` : ''}{heatmapRange}D Avg {avgUptime}%
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'inline-flex', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '7px', padding: '2px', gap: '2px' }}>
                      {[7, 14].map(days => (
                        <button
                          key={days}
                          type="button"
                          onClick={() => setHeatmapRange(days)}
                          style={{
                            background: heatmapRange === days ? '#0284c7' : 'transparent',
                            color: heatmapRange === days ? '#ffffff' : 'var(--muted)',
                            border: 'none',
                            borderRadius: '5px',
                            padding: '4px 10px',
                            fontSize: '10px',
                            fontWeight: 800,
                            fontFamily: 'var(--mono)',
                            cursor: 'pointer'
                          }}
                        >
                          {days}D
                        </button>
                      ))}
                    </div>
                  </div>

                  {heatmapLoading ? (
                    <div style={{ fontSize: '12px', color: 'var(--muted)', padding: '24px 0', textAlign: 'center', fontFamily: 'var(--mono)' }}>
                      Loading {heatmapRange}-day uptime matrix...
                    </div>
                  ) : heatmapError ? (
                    <div style={{ fontSize: '12px', color: '#ef4444', padding: '16px 0' }}>
                      Failed to load uptime: {heatmapError}
                    </div>
                  ) : (
                    <div style={{ overflowX: 'auto' }}>
                      <div style={{ minWidth: '640px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        {/* Hour column headers 00..23 */}
                        <div style={{ display: 'grid', gridTemplateColumns: '64px repeat(24, minmax(0, 1fr))', gap: '3px', alignItems: 'center', marginBottom: '2px' }}>
                          <span />
                          {Array.from({ length: 24 }, (_, h) => (
                            <span key={h} style={{ fontSize: '9px', color: 'var(--muted)', fontFamily: 'var(--mono)', textAlign: 'center', fontWeight: 600 }}>
                              {String(h).padStart(2, '0')}
                            </span>
                          ))}
                        </div>

                        {/* Day rows */}
                        {heatmapDays.map(day => (
                          <div key={day.date} style={{ display: 'grid', gridTemplateColumns: '64px repeat(24, minmax(0, 1fr))', gap: '3px', alignItems: 'center' }}>
                            <span style={{
                              fontSize: '10px',
                              fontFamily: 'var(--mono)',
                              fontWeight: day.isToday ? 800 : 600,
                              color: day.isToday ? 'var(--text)' : 'var(--muted)',
                              whiteSpace: 'nowrap',
                              paddingRight: '6px'
                            }}>
                              {day.shortLabel}
                            </span>
                            {day.hours.map(h => {
                              const isSelected = selectedCell && selectedCell.date === day.date && selectedCell.hour === h.hour;
                              return (
                                <button
                                  key={h.hour}
                                  type="button"
                                  onClick={() => setSelectedCell({ date: day.date, hour: h.hour })}
                                  onMouseEnter={() => setSelectedCell({ date: day.date, hour: h.hour })}
                                  title={`${day.shortLabel} · ${h.rangeLabel} · ${h.status === 'future' ? 'Upcoming' : `Online ${h.onlineMinutes}m, Offline ${h.offlineMinutes}m`}`}
                                  style={{
                                    width: '100%',
                                    height: heatmapRange === 14 ? '18px' : '24px',
                                    borderRadius: '4px',
                                    background: blueCellColor(h),
                                    border: isSelected ? '2px solid var(--text)' : (h.status === 'future' ? '1px dashed var(--border)' : '1px solid transparent'),
                                    padding: 0,
                                    cursor: 'pointer',
                                    transition: 'transform 0.1s ease',
                                    transform: isSelected ? 'scale(1.06)' : 'none',
                                    boxSizing: 'border-box'
                                  }}
                                />
                              );
                            })}
                          </div>
                        ))}
                      </div>

                      {/* Compact Legend */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '10px', marginTop: '12px', fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)' }}>
                        <span>Hover or click any cell for exact minutes</span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                          <span>Offline</span>
                          {['rgba(148,163,184,0.16)', '#e0f2fe', '#7dd3fc', '#38bdf8', '#0ea5e9', '#0284c7'].map((bg, idx) => (
                            <span key={idx} style={{ width: '11px', height: '11px', borderRadius: '2px', background: bg, display: 'inline-block', border: '1px solid rgba(15,23,42,0.06)' }} />
                          ))}
                          <span>60m Online</span>
                          <span style={{ marginLeft: '8px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <span style={{ width: '11px', height: '11px', borderRadius: '2px', background: 'var(--surface2)', border: '1px dashed var(--border)', display: 'inline-block' }} />
                            Upcoming
                          </span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 4. Selected Cell Minute-Level Inspector */}
                {activeDayObj && activeHourObj && (
                  <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '10px', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '11px', fontFamily: 'var(--mono)' }}>
                      <span style={{ color: 'var(--text)', fontWeight: 800 }}>
                        {activeDayObj.shortLabel} · {activeHourObj.rangeLabel}
                      </span>
                      <span style={{ color: 'var(--muted)' }}>
                        {activeHourObj.status === 'future'
                          ? 'Upcoming — not reached yet'
                          : `Online ${activeHourObj.onlineMinutes}m · Offline ${activeHourObj.offlineMinutes}m`}
                      </span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {activeHourObj.subSegments.map((seg, sIdx) => {
                        const pillColor = seg.status === 'online'
                          ? { bg: 'rgba(2,132,199,0.12)', color: '#0284c7', border: 'rgba(2,132,199,0.28)', dot: '#0284c7' }
                          : seg.status === 'offline'
                            ? { bg: 'rgba(239,68,68,0.1)', color: '#ef4444', border: 'rgba(239,68,68,0.26)', dot: '#ef4444' }
                            : { bg: 'rgba(100,116,139,0.08)', color: 'var(--muted)', border: 'var(--border)', dot: '#94a3b8' };
                        return (
                          <span
                            key={sIdx}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              background: pillColor.bg,
                              color: pillColor.color,
                              border: `1px solid ${pillColor.border}`,
                              borderRadius: '999px',
                              padding: '3px 10px',
                              fontSize: '10px',
                              fontWeight: 700,
                              fontFamily: 'var(--mono)'
                            }}
                          >
                            <span style={{ width: '5px', height: '5px', borderRadius: '50%', background: pillColor.dot }} />
                            {seg.status.toUpperCase()} {seg.startTime}–{seg.endTime} ({formatDuration(seg.durationMinutes)})
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '16px', marginBottom: '24px' }}>
        <div>
          <h2 style={{ fontSize: '26px', fontWeight: 800, letterSpacing: '-0.5px', color: 'var(--text)', margin: 0 }}>Client Inventory</h2>
          <p style={{ fontSize: '11px', color: 'var(--muted)', margin: '6px 0 0', fontFamily: 'var(--mono)' }}>Monitor and review all endpoints across your infrastructure.</p>
        </div>
      </div>

      <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', padding: '14px 20px', display: 'flex', flexWrap: 'nowrap', alignItems: 'center', gap: '12px', marginBottom: '20px', justifyContent: 'space-between', overflowX: 'auto' }}>
        <div className="tb-search-wrap" style={{ flex: 1, minWidth: '160px' }}>
          <span className="material-symbols-outlined tb-search-icon">search</span>
          <input 
            type="text" 
            className="tb-search"
            value={searchTerm}
            onChange={(e) => { setSearchTerm(e.target.value); setPage(1); }}
            placeholder="Search machine, IP..." 
            style={{ width: '100%' }}
          />
        </div>
        
        <div style={{ width: '1px', height: '24px', background: 'var(--border)', flexShrink: 0 }}></div>
        
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <span style={{ fontSize: '10px', color: 'var(--muted)', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '1px', fontFamily: 'var(--mono)' }}>Status:</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button 
              onClick={() => { setStatusFilter('online'); setPage(1); }} 
              style={{ padding: '4px 10px', borderRadius: '4px', background: 'rgba(34,197,94,0.1)', color: '#22c55e', border: '1px solid rgba(34,197,94,0.25)', fontSize: '10px', fontWeight: 700, fontFamily: 'var(--mono)', cursor: 'pointer', transition: 'all .2s', opacity: statusFilter === 'all' || statusFilter === 'online' ? 1 : 0.4 }}
            >ONLINE</button>
            <button 
              onClick={() => { setStatusFilter('offline'); setPage(1); }} 
              style={{ padding: '4px 10px', borderRadius: '4px', background: 'rgba(239,68,68,0.1)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.25)', fontSize: '10px', fontWeight: 700, fontFamily: 'var(--mono)', cursor: 'pointer', transition: 'all .2s', opacity: statusFilter === 'all' || statusFilter === 'offline' ? 1 : 0.4 }}
            >OFFLINE</button>
            <button 
              onClick={() => { setStatusFilter('all'); setPage(1); }} 
              style={{ padding: '4px 10px', borderRadius: '4px', background: statusFilter === 'all' ? '#2563eb' : 'transparent', color: statusFilter === 'all' ? '#fff' : 'var(--text)', border: '1px solid ' + (statusFilter === 'all' ? '#2563eb' : 'var(--border)'), fontSize: '10px', fontWeight: 700, fontFamily: 'var(--mono)', cursor: 'pointer', transition: 'all .2s' }}
            >ALL</button>
          </div>
        </div>

        <div style={{ width: '1px', height: '24px', background: 'var(--border)', flexShrink: 0 }}></div>
        
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <span style={{ fontSize: '10px', color: 'var(--muted)', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '1px', fontFamily: 'var(--mono)' }}>Risk:</span>
          <select 
            value={riskFilter} 
            onChange={(e) => { setRiskFilter(e.target.value); setPage(1); }}
            style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '6px', padding: '6px 10px', fontSize: '11px', color: 'var(--text)', outline: 'none', cursor: 'pointer', fontWeight: 600 }}
          >
            <option value="all">All Risks</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </div>
        
        <div style={{ width: '1px', height: '24px', background: 'var(--border)', flexShrink: 0 }}></div>
        
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <span style={{ fontSize: '10px', color: 'var(--muted)', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '1px', fontFamily: 'var(--mono)' }}>Branch:</span>
          <select 
            value={aggregatorFilter} 
            onChange={(e) => { setAggregatorFilter(e.target.value); setPage(1); }}
            style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '6px', padding: '6px 10px', fontSize: '11px', color: 'var(--text)', outline: 'none', cursor: 'pointer', fontWeight: 600 }}
          >
            <option value="all">All Branches</option>
            {aggregators.map(a => (
              <option key={a.name} value={a.name}>{a.name}</option>
            ))}
          </select>
        </div>
        
        <div style={{ width: '1px', height: '24px', background: 'var(--border)', flexShrink: 0 }}></div>
        
        <select 
          value={range} 
          onChange={(e) => { 
            const val = e.target.value;
            setRange(val); 
            localStorage.setItem('iochunt_clients_range', val);
            setPage(1); 
          }}
          style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '8px', padding: '8px 12px', fontSize: '12px', color: 'var(--text)', outline: 'none', cursor: 'pointer' }}
        >
          <option value="today">Today</option>
          <option value="1">Last 1h</option>
          <option value="24">Last 24h</option>
          <option value="168">Last 7 Days</option>
          <option value="720">Last 30 Days</option>
          <option value="custom">Custom Range</option>
        </select>
          
        {range === 'custom' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <span style={{ fontSize: '10px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>RANGE:</span>
            <input type="datetime-local" value={customFrom.replace(' ', 'T')} onChange={e => { setCustomFrom(formatTime(e.target.value)); setPage(1); }} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)', fontFamily: 'var(--sans)', fontSize: '11px', padding: '6px 10px', borderRadius: '6px' }} />
            <span style={{ fontSize: '10px', color: 'var(--muted)' }}>to</span>
            <input type="datetime-local" value={customTo.replace(' ', 'T')} onChange={e => { setCustomTo(formatTime(e.target.value)); setPage(1); }} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)', fontFamily: 'var(--sans)', fontSize: '11px', padding: '6px 10px', borderRadius: '6px' }} />
          </div>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' }}>
        <PremiumCard value={total} label="Total Clients" color="#3b82f6" icon="devices" subtitle="All endpoints" />
        <PremiumCard value={online} label="Online" color="#22c55e" icon="check_circle" subtitle="Active now" />
        <PremiumCard value={offline} label="Offline" color="#64748b" icon="cancel" subtitle="Disconnected" />
        <PremiumCard value={critClients} label="Critical Risk" color="#ef4444" icon="warning" subtitle="Requires action" />
        <PremiumCard value={highClients} label="High Risk" color="#f97316" icon="error" subtitle="Elevated threat" />
      </div>

      <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden' }}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--muted)' }}>devices</span>
          <h2 style={{ fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--text)', fontFamily: 'var(--mono)', margin: 0 }}>Client Status & Risk</h2>
        </div>
        
        {loading ? (
          <div style={{ padding: '40px', textAlign: 'center', color: 'var(--muted)' }}>Loading...</div>
        ) : error ? (
          <div style={{ padding: '40px', textAlign: 'center', color: '#ef4444' }}>Error: {error}</div>
        ) : total === 0 ? (
          <div style={{ padding: '40px', textAlign: 'center', color: 'var(--muted)' }}>No clients registered yet</div>
        ) : (
          <>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border)', background: 'linear-gradient(90deg, rgba(37,99,235,0.06) 0%, rgba(37,99,235,0) 100%)' }}>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Status</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Branch</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Machine</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>IP</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Last Seen</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Total Events</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Critical</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>High</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>AD Events</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Risk Score</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Risk</th>
                    <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>Group</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedData.map((c, i) => {
                    const riskCol = c.riskLabel === 'Critical' ? '#ef4444' : c.riskLabel === 'High' ? '#f97316' : c.riskLabel === 'Medium' ? '#f5c518' : '#22d47a';
                    const barPct = `${c.risk}%`;

                    return (
                      <tr key={i} className="hover-row" onClick={() => setSelectedEvent(c)} style={{ borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
                        <td style={{ padding: '12px 16px', whiteSpace: 'nowrap' }}>
                          <span style={{ width: '9px', height: '9px', borderRadius: '50%', background: c.statusCol, display: 'inline-block', marginRight: '8px', verticalAlign: 'middle', boxShadow: `0 0 8px ${c.statusCol}88` }}></span>
                          <span style={{ fontSize: '11px' }}>{esc(c.status)}</span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ fontSize: '11px', color: 'var(--muted)' }}>{esc(c.aggregator || 'Unknown')}</div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ fontFamily: 'var(--sans)', fontWeight: 600, fontSize: '12px', color: 'var(--accent)' }}>{esc(c.label)}</div>
                        </td>
                        <td style={{ padding: '12px 16px', color: 'var(--muted)', fontSize: '11px' }}>{esc(c.ip || '-')}</td>
                        <td style={{ padding: '12px 16px', color: 'var(--muted)', fontSize: '11px' }}>{c.last_seen_str ? new Date(c.last_seen_str).toLocaleString('sv-SE').slice(0, 16).replace('T', ' ') : 'Never'}</td>
                        <td style={{ padding: '12px 16px', fontSize: '11px' }}>{c.total_recent}</td>
                        <td style={{ padding: '12px 16px' }}>
                          <span style={{ background: 'rgba(240,79,90,0.15)', color: '#f04f5a', padding: '3px 8px', borderRadius: '4px', fontSize: '10px', fontWeight: 700 }}>{c.critical}</span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <span style={{ background: 'rgba(249,115,22,0.15)', color: '#f97316', padding: '3px 8px', borderRadius: '4px', fontSize: '10px', fontWeight: 700 }}>{c.high}</span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          {c.ad_events > 0 ? (
                            <span style={{ background: 'rgba(168,85,247,0.15)', color: '#a855f7', padding: '3px 8px', borderRadius: '4px', fontSize: '10px', fontWeight: 700 }}>{c.ad_events}</span>
                          ) : (
                            <span style={{ color: 'var(--muted)' }}>-</span>
                          )}
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <div style={{ width: '70px', height: '6px', borderRadius: '3px', background: 'var(--surface2)', overflow: 'hidden' }}>
                              <div style={{ height: '100%', width: barPct, background: riskCol, borderRadius: '3px' }}></div>
                            </div>
                            <span style={{ fontSize: '11px', color: riskCol, fontWeight: 600 }}>{c.risk}</span>
                          </div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <span style={{ background: `${riskCol}22`, color: riskCol, border: `1px solid ${riskCol}55`, padding: '4px 8px', borderRadius: '6px', fontSize: '10px', fontWeight: 700, letterSpacing: '0.5px' }}>
                            {esc(c.riskLabel)}
                          </span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <select 
                            value={machineGroupMap[c.id]?.id || ''}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => handleGroupChange(c.id, e.target.value)}
                            style={{ background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)', fontFamily: 'var(--sans)', fontSize: '11px', padding: '5px 8px', borderRadius: '6px', cursor: 'pointer', outline: 'none' }}
                          >
                            <option value="">No group</option>
                            {groups.map(g => (
                              <option key={g.id} value={g.id}>{g.name}</option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div style={{ padding: '16px 20px', borderTop: '1px solid var(--border)', background: 'rgba(255,255,255,0.02)', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '16px' }}>
              <span style={{ fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '1px' }}>
                Showing {startIdx + 1} to {Math.min(startIdx + perPage, total)} of {total} entries
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {[5, 10, 20, 30, 50].map(size => {
                    const isActive = perPage === size;
                    return (
                      <button 
                        key={size}
                        onClick={() => { setPerPage(size); setPage(1); }}
                        style={{ 
                          background: isActive ? '#2563eb' : 'transparent', 
                          border: isActive ? '1px solid #2563eb' : '1px solid var(--border)', 
                          color: isActive ? '#fff' : 'var(--muted)', 
                          padding: '4px 8px', borderRadius: '4px', fontSize: '11px', fontFamily: 'var(--mono)', cursor: 'pointer', fontWeight: 600
                        }}
                      >
                        {size}
                      </button>
                    );
                  })}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <button 
                    onClick={() => setPage(p => Math.max(1, p - 1))}
                    disabled={currentPage === 1}
                    style={{ 
                      background: 'transparent', 
                      border: '1px solid var(--border)', 
                      color: currentPage === 1 ? 'var(--border)' : 'var(--muted)', 
                      padding: '4px 12px', borderRadius: '4px', fontSize: '11px', fontFamily: 'var(--mono)', 
                      cursor: currentPage === 1 ? 'default' : 'pointer', fontWeight: 600 
                    }}
                  >
                    Prev
                  </button>
                  <span style={{ fontSize: '11px', fontFamily: 'var(--mono)', color: 'var(--text)', fontWeight: 700 }}>
                    {currentPage} / {totalPages}
                  </span>
                  <button 
                    onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                    disabled={currentPage === totalPages}
                    style={{ 
                      background: 'transparent', 
                      border: '1px solid var(--border)', 
                      color: currentPage === totalPages ? 'var(--border)' : 'var(--muted)', 
                      padding: '4px 12px', borderRadius: '4px', fontSize: '11px', fontFamily: 'var(--mono)', 
                      cursor: currentPage === totalPages ? 'default' : 'pointer', fontWeight: 600 
                    }}
                  >
                    Next
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
