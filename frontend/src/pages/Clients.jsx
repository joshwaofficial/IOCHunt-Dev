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
      uptimePercent: elapsedMinutes > 0 ? Number(((onlineMinutes / elapsedMinutes) * 100).toFixed(1)) : 0,
      hours
    };
  };

  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10); 
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [uptimeDate, setUptimeDate] = useState(() => getIstDateStr(0));
  const [uptimeData, setUptimeData] = useState(null);
  const [uptimeLoading, setUptimeLoading] = useState(false);
  const [uptimeError, setUptimeError] = useState(null);
  const [selectedHour, setSelectedHour] = useState(null);

  useEffect(() => {
    if (!selectedEvent?.id) {
      setUptimeData(null);
      setUptimeError(null);
      return;
    }
    let cancelled = false;
    setUptimeLoading(true);
    setUptimeError(null);
    const prevDate = getPrevDateStr(uptimeDate);
    const encodedId = encodeURIComponent(selectedEvent.id);
    Promise.all([
      axios.get(`/api/machines/${encodedId}/uptime`, { params: { date: prevDate } }),
      axios.get(`/api/machines/${encodedId}/uptime`, { params: { date: uptimeDate } })
    ])
      .then(([prevRes, curRes]) => {
        if (!cancelled) setUptimeData(buildIstUptime(uptimeDate, prevRes.data, curRes.data));
      })
      .catch(err => {
        if (!cancelled) setUptimeError(err.response?.data?.error || err.message);
      })
      .finally(() => {
        if (!cancelled) setUptimeLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedEvent, uptimeDate]);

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
      {/* Event Details Modal */}
      {selectedEvent && (
        <div onClick={() => setSelectedEvent(null)} style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--surface)', borderRadius: '12px', width: '90%', maxWidth: '800px', maxHeight: '90vh', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 40px rgba(0,0,0,0.2)', overflow: 'hidden' }}>
            <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(37,99,235,0.03)', flexShrink: 0 }}>
              <h3 style={{ margin: 0, fontSize: '14px', fontWeight: 800, letterSpacing: '1px', color: 'var(--text)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Client Details</h3>
              <button onClick={() => setSelectedEvent(null)} style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '4px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
              </button>
            </div>
            <div style={{ padding: '24px', overflowY: 'auto', flex: 1 }}>
              <div style={{ display: 'grid', gap: '20px' }}>
                {Object.entries(selectedEvent).map(([key, val]) => {
                  if(typeof val === 'object' && val !== null) return null;
                  return (
                    <div key={key} style={{ display: 'flex', gap: '24px', borderBottom: '1px solid var(--border)', paddingBottom: '16px' }}>
                      <div style={{ flex: '0 0 160px', fontSize: '11px', fontWeight: 800, color: '#3b82f6', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)' }}>
                        {key}
                      </div>
                      <div style={{ flex: 1, fontSize: '13px', color: 'var(--text)', fontFamily: 'var(--sans)', wordBreak: 'break-word', fontWeight: 500 }}>
                        {val !== null && val !== undefined ? esc(val) : '-'}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Daily Online / Offline Uptime Timeline */}
              <div style={{ marginTop: '24px', paddingTop: '20px', borderTop: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '14px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="material-symbols-outlined" style={{ fontSize: '18px', color: '#22c55e' }}>schedule</span>
                    <h4 style={{ margin: 0, fontSize: '12px', fontWeight: 800, letterSpacing: '0.8px', color: 'var(--text)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>
                      Daily Uptime Timeline (IST)
                    </h4>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <button
                      onClick={() => { setUptimeDate(getIstDateStr(0)); setSelectedHour(null); }}
                      style={{
                        background: uptimeDate === getIstDateStr(0) ? 'rgba(34,197,94,0.14)' : 'var(--surface2)',
                        border: uptimeDate === getIstDateStr(0) ? '1px solid rgba(34,197,94,0.4)' : '1px solid var(--border)',
                        color: uptimeDate === getIstDateStr(0) ? '#22c55e' : 'var(--text)',
                        fontSize: '10px', fontWeight: 700, padding: '5px 9px', borderRadius: '6px', cursor: 'pointer', fontFamily: 'var(--mono)'
                      }}
                    >Today</button>
                    <button
                      onClick={() => { setUptimeDate(getIstDateStr(-1)); setSelectedHour(null); }}
                      style={{
                        background: uptimeDate === getIstDateStr(-1) ? 'rgba(34,197,94,0.14)' : 'var(--surface2)',
                        border: uptimeDate === getIstDateStr(-1) ? '1px solid rgba(34,197,94,0.4)' : '1px solid var(--border)',
                        color: uptimeDate === getIstDateStr(-1) ? '#22c55e' : 'var(--text)',
                        fontSize: '10px', fontWeight: 700, padding: '5px 9px', borderRadius: '6px', cursor: 'pointer', fontFamily: 'var(--mono)'
                      }}
                    >Yesterday</button>
                    <input
                      type="date"
                      value={uptimeDate}
                      onChange={(e) => { setUptimeDate(e.target.value); setSelectedHour(null); }}
                      style={{ background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text)', fontSize: '11px', padding: '4px 8px', borderRadius: '6px', fontFamily: 'var(--mono)' }}
                    />
                  </div>
                </div>

                {uptimeLoading ? (
                  <div style={{ fontSize: '12px', color: 'var(--muted)', padding: '12px 0' }}>Loading uptime timeline...</div>
                ) : uptimeError ? (
                  <div style={{ fontSize: '12px', color: '#ef4444', padding: '12px 0' }}>Failed to load uptime: {uptimeError}</div>
                ) : uptimeData ? (() => {
                  const activeHourObj = selectedHour !== null
                    ? (uptimeData.hours || []).find(h => h.hour === selectedHour)
                    : (uptimeData.hours || []).find(h => h.isCurrentHour) || (uptimeData.hours || []).find(h => h.status === 'partial') || (uptimeData.hours || []).find(h => h.status === 'online') || null;
                  const statusStyleMap = {
                    online:  { bg: 'rgba(34,197,94,0.85)',  border: 'rgba(34,197,94,1)',    text: '#052e16', label: 'Online' },
                    partial: { bg: 'rgba(245,158,11,0.85)', border: 'rgba(245,158,11,1)',   text: '#451a03', label: 'Partial' },
                    offline: { bg: 'rgba(239,68,68,0.75)',  border: 'rgba(239,68,68,0.95)', text: '#ffffff', label: 'Offline' },
                    future:  { bg: 'var(--surface2)',       border: 'var(--border)',        text: 'var(--muted)', label: 'Upcoming' }
                  };
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      {/* Summary pills (elapsed-accurate!) */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                        <span style={{ background: 'rgba(34,197,94,0.12)', color: '#22c55e', border: '1px solid rgba(34,197,94,0.28)', padding: '4px 10px', borderRadius: '6px', fontSize: '11px', fontWeight: 700, fontFamily: 'var(--mono)' }}>
                          Uptime: {uptimeData.uptimePercent}%
                        </span>
                        <span style={{ background: 'rgba(34,197,94,0.08)', color: 'var(--text)', border: '1px solid var(--border)', padding: '4px 10px', borderRadius: '6px', fontSize: '11px', fontWeight: 600, fontFamily: 'var(--mono)' }}>
                          Online: {formatDuration(uptimeData.onlineMinutes)}
                        </span>
                        <span style={{ background: uptimeData.offlineMinutes > 0 ? 'rgba(239,68,68,0.1)' : 'var(--surface2)', color: uptimeData.offlineMinutes > 0 ? '#ef4444' : 'var(--muted)', border: uptimeData.offlineMinutes > 0 ? '1px solid rgba(239,68,68,0.28)' : '1px solid var(--border)', padding: '4px 10px', borderRadius: '6px', fontSize: '11px', fontWeight: 600, fontFamily: 'var(--mono)' }}>
                          Offline: {formatDuration(uptimeData.offlineMinutes)}
                        </span>
                        {uptimeData.isToday && (
                          <span style={{ fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)', marginLeft: 'auto' }}>
                            Elapsed: {formatDuration(uptimeData.elapsedMinutes)} · 3m gap smoothing
                          </span>
                        )}
                      </div>

                      {/* Option B: 24-Block Hourly Grid (12 x 2 aligned cleanly) */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(12, minmax(0, 1fr))', gap: '6px' }}>
                        {(uptimeData.hours || []).map((h) => {
                          const st = statusStyleMap[h.status] || statusStyleMap.future;
                          const isSelected = activeHourObj && activeHourObj.hour === h.hour;
                          return (
                            <button
                              key={h.hour}
                              type="button"
                              onClick={() => setSelectedHour(h.hour)}
                              onMouseEnter={() => setSelectedHour(h.hour)}
                              title={`${h.rangeLabel} · ${st.label} (Online: ${h.onlineMinutes}m, Offline: ${h.offlineMinutes}m)`}
                              style={{
                                height: '36px',
                                borderRadius: '6px',
                                background: st.bg,
                                border: isSelected ? '2px solid var(--text)' : `1px solid ${st.border}`,
                                color: st.text,
                                fontSize: '11px',
                                fontWeight: 800,
                                fontFamily: 'var(--mono)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                cursor: 'pointer',
                                padding: 0,
                                transition: 'transform 0.12s ease, box-shadow 0.12s ease',
                                boxShadow: isSelected ? '0 0 0 2px rgba(255,255,255,0.12)' : 'none',
                                transform: isSelected ? 'translateY(-1px)' : 'none',
                                opacity: h.status === 'future' ? 0.6 : 1
                              }}
                            >
                              {h.label}
                            </button>
                          );
                        })}
                      </div>

                      {/* Compact Legend */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '14px', fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)', alignItems: 'center' }}>
                        {[
                          { color: 'rgba(34,197,94,0.85)', label: 'Online (100%)' },
                          { color: 'rgba(245,158,11,0.85)', label: 'Partial' },
                          { color: 'rgba(239,68,68,0.75)', label: 'Offline' },
                          { color: 'var(--surface2)', border: '1px solid var(--border)', label: 'Upcoming' }
                        ].map((leg) => (
                          <span key={leg.label} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                            <span style={{ width: '9px', height: '9px', borderRadius: '2px', background: leg.color, border: leg.border || 'none', display: 'inline-block' }} />
                            {leg.label}
                          </span>
                        ))}
                        <span style={{ marginLeft: 'auto', opacity: 0.75 }}>Hover or click any hour</span>
                      </div>

                      {/* Selected / Active Hour Exact Detail Strip */}
                      {activeHourObj && (
                        <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '8px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '11px', fontFamily: 'var(--mono)' }}>
                            <span style={{ color: 'var(--text)', fontWeight: 700 }}>{activeHourObj.rangeLabel}</span>
                            <span style={{ color: 'var(--muted)' }}>
                              {activeHourObj.status === 'future'
                                ? 'Not reached yet'
                                : `Online ${activeHourObj.onlineMinutes}m · Offline ${activeHourObj.offlineMinutes}m`}
                            </span>
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                            {activeHourObj.subSegments.map((seg, sIdx) => {
                              const pillColor = seg.status === 'online'
                                ? { bg: 'rgba(34,197,94,0.14)', color: '#22c55e', border: 'rgba(34,197,94,0.3)' }
                                : seg.status === 'offline'
                                  ? { bg: 'rgba(239,68,68,0.14)', color: '#ef4444', border: 'rgba(239,68,68,0.3)' }
                                  : { bg: 'rgba(100,116,139,0.12)', color: 'var(--muted)', border: 'var(--border)' };
                              return (
                                <span
                                  key={sIdx}
                                  style={{
                                    background: pillColor.bg,
                                    color: pillColor.color,
                                    border: `1px solid ${pillColor.border}`,
                                    borderRadius: '5px',
                                    padding: '3px 8px',
                                    fontSize: '10px',
                                    fontWeight: 700,
                                    fontFamily: 'var(--mono)'
                                  }}
                                >
                                  {seg.status.toUpperCase()} {seg.startTime}–{seg.endTime} ({formatDuration(seg.durationMinutes)})
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })() : null}
              </div>
            </div>
          </div>
        </div>
      )}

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
