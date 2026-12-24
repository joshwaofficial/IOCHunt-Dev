import React, { useState, useEffect } from 'react';
import axios from 'axios';
import { useFilter, usePageFilters } from '../context/FilterContext';
import { useInstance } from '../context/InstanceContext';
import { useThreatStore } from '../store/useThreatStore';
import { getTodayStartAndEnd } from '../utils/dateUtils';

const sevColor = {
  critical: '#ef4444',
  high: '#f97316',
  medium: '#eab308',
  low: '#3b82f6',
  info: '#64748b'
};

const esc = (s) => (s || '').toString().replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'");

export default function AllLogs() {
  const {
    range,
    setRange,
    machine,
    setMachine,
    aggregator,
    setAggregator,
    globalRange,
    globalMachine,
    globalAggregator
  } = usePageFilters('all-logs');
  const branchFilter = aggregator;
  const setBranchFilter = setAggregator;

  const [data, setData] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  function formatTime(isoStr) {
    if (!isoStr) return '';
    return isoStr.replace('T', ' ').slice(0, 19);
  }
  
  const [severityFilter, setSeverityFilter] = useState(() => localStorage.getItem('iochunt-logs-severity') || '');
  const [categoryFilter, setCategoryFilter] = useState(() => localStorage.getItem('iochunt-logs-category') || '');
  const [searchTerm, setSearchTerm] = useState('');
  const [showNoise, setShowNoise] = useState(false);

  const [customFrom, setCustomFrom] = useState(() => {
    return localStorage.getItem('iochunt-logs-from') || (() => {
      const d = new Date();
      d.setHours(d.getHours() - 24);
      return formatTime(d.toISOString());
    })();
  });
  const [customTo, setCustomTo] = useState(() => {
    return localStorage.getItem('iochunt-logs-to') || formatTime(new Date().toISOString());
  });

  useEffect(() => {
    if (customFrom) localStorage.setItem('iochunt-logs-from', customFrom);
  }, [customFrom]);

  useEffect(() => {
    if (customTo) localStorage.setItem('iochunt-logs-to', customTo);
  }, [customTo]);
  
  const { isCentral } = useInstance();
  const [aggregators, setAggregators] = useState([]);
  const [availableMachines, setAvailableMachines] = useState([]);
  
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10); 
  const [selectedEvent, setSelectedEvent] = useState(null);

  // Live SSE real-time stream integration
  const { events: liveEvents, connectSSE, disconnectSSE } = useThreatStore();

  useEffect(() => {
    setPage(1);
  }, [globalRange, globalMachine, globalAggregator]);

  useEffect(() => {
    connectSSE(machine, range, aggregator);
    return () => disconnectSSE();
  }, [connectSSE, disconnectSSE, machine, range, aggregator]);

  // Re-fetch on incoming live events if on first page
  useEffect(() => {
    if (liveEvents && liveEvents.length > 0 && page === 1) {
      fetchData();
    }
  }, [liveEvents]);

  useEffect(() => {
    const fetchAggregators = async () => {
      if (!isCentral()) return;
      try {
        const aggRes = await axios.get('/api/aggregators');
        const list = aggRes.data.data || aggRes.data || [];
        if (Array.isArray(list)) {
          setAggregators(list);
        }
      } catch (err) {
        console.error('Failed to load aggregators', err);
      }
    };
    fetchAggregators();
  }, [isCentral]);

  // Fetch machines for dropdown
  useEffect(() => {
    const fetchMachines = async () => {
      try {
        const res = await axios.get('/api/machines');
        const machinesData = res.data.data || res.data;
        if (Array.isArray(machinesData)) {
          setAvailableMachines(machinesData.map(m => ({ name: m.name, label: m.label || m.name, aggregator: m.aggregator_name })));
        }
      } catch (err) {
        console.error('Failed to load machines', err);
      }
    };
    fetchMachines();
  }, []);

  const filteredMachines = availableMachines.filter(m => !branchFilter || m.aggregator === branchFilter);

  const fetchData = async () => {
    setLoading(true);
    setError(null);
    try {
      localStorage.setItem('iochunt-logs-range', range);
      localStorage.setItem('iochunt-logs-machine', machine);
      localStorage.setItem('iochunt-logs-severity', severityFilter);
      localStorage.setItem('iochunt-logs-category', categoryFilter);
      localStorage.setItem('iochunt-logs-branch', branchFilter);
      if (customFrom) localStorage.setItem('iochunt-logs-from', customFrom);
      if (customTo) localStorage.setItem('iochunt-logs-to', customTo);

      const offset = (page - 1) * perPage;
      const params = {
        machine: machine || undefined,
        aggregator: branchFilter || undefined,
        severity: severityFilter || undefined,
        category: categoryFilter || undefined,
        search: searchTerm.trim() || undefined,
        show_noise: showNoise ? '1' : '0',
        limit: perPage,
        offset: offset,
        include_total: 'true'
      };
      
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

      const res = await axios.get('/api/events', { params });
      setData(res.data.events || []);
      setTotal(res.data.total || 0);
    } catch (e) {
      console.error(e);
      setError(e.response?.data?.error || e.message);
      setData([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
    // eslint-disable-next-line
  }, [range, machine, severityFilter, categoryFilter, searchTerm, showNoise, page, perPage, customFrom, customTo, branchFilter]);

  const resetFilters = () => {
    setRange('168');
    setMachine('');
    setBranchFilter('');
    setSeverityFilter('');
    setCategoryFilter('');
    setSearchTerm('');
    setShowNoise(false);
    setPage(1);
    localStorage.removeItem('iochunt-logs-from');
    localStorage.removeItem('iochunt-logs-to');
  };

  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const startIdx = (page - 1) * perPage;

  return (
    <div style={{ width: '100%', paddingBottom: '40px', position: 'relative' }}>
      {/* Event Details Modal */}
      {selectedEvent && (() => {
        const FULL_WIDTH_KEYS = new Set(['message', 'file_path', 'path', 'source_url', 'sha256', 'cmdline', 'raw', 'detail', 'logdesc']);
        const MONO_KEYS = new Set(['id', 'ts', 'received', 'created_at', 'file_path', 'path', 'source_url', 'sha256', 'domain', 'cmdline', 'tag']);
        const entries = Object.entries(selectedEvent).filter(([, val]) => !(typeof val === 'object' && val !== null));
        const sev = String(selectedEvent.severity || '').toLowerCase();
        const sevStyle = sev === 'critical'
          ? { bg: 'rgba(239,68,68,0.12)', color: '#ef4444', border: 'rgba(239,68,68,0.3)' }
          : sev === 'high'
            ? { bg: 'rgba(245,158,11,0.12)', color: '#d97706', border: 'rgba(245,158,11,0.3)' }
            : sev === 'medium'
              ? { bg: 'rgba(2,132,199,0.12)', color: '#0284c7', border: 'rgba(2,132,199,0.28)' }
              : { bg: 'var(--surface2)', color: 'var(--muted)', border: 'var(--border)' };
        return (
          <div onClick={() => setSelectedEvent(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)', padding: '16px' }}>
            <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '14px', width: '100%', maxWidth: '860px', maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 24px 48px rgba(0,0,0,0.22)', overflow: 'hidden' }}>
              <div style={{ padding: '16px 22px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexShrink: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0 }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px', color: '#0284c7' }}>receipt_long</span>
                  <h3 style={{ margin: 0, fontSize: '13px', fontWeight: 800, letterSpacing: '0.8px', color: 'var(--text)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>
                    Event Details
                  </h3>
                  {selectedEvent.severity && (
                    <span style={{ background: sevStyle.bg, color: sevStyle.color, border: `1px solid ${sevStyle.border}`, borderRadius: '999px', padding: '2px 9px', fontSize: '10px', fontWeight: 700, fontFamily: 'var(--mono)', textTransform: 'uppercase' }}>
                      {esc(selectedEvent.severity)}
                    </span>
                  )}
                </div>
                <button onClick={() => setSelectedEvent(null)} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--muted)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', width: '30px', height: '30px', flexShrink: 0 }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
                </button>
              </div>
              <div style={{ padding: '18px 22px', overflowY: 'auto', flex: 1 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px' }}>
                  {entries.map(([key, val]) => {
                    const keyLow = key.toLowerCase();
                    const isBool = typeof val === 'boolean';
                    const rawStr = val === null || val === undefined ? '' : String(val);
                    const isEmpty = !isBool && rawStr.trim() === '';
                    const isWide = FULL_WIDTH_KEYS.has(keyLow) || rawStr.length > 36;
                    const useMono = MONO_KEYS.has(keyLow);
                    return (
                      <div
                        key={key}
                        style={{
                          gridColumn: isWide ? '1 / -1' : 'auto',
                          background: 'var(--surface2)',
                          border: '1px solid var(--border)',
                          borderRadius: '8px',
                          padding: '9px 11px',
                          minWidth: 0
                        }}
                      >
                        <div style={{ fontSize: '9px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', letterSpacing: '0.6px', fontFamily: 'var(--mono)', marginBottom: '4px' }}>
                          {key.replace(/_/g, ' ')}
                        </div>
                        <div style={{
                          fontSize: '12px',
                          color: isEmpty ? 'var(--muted)' : 'var(--text)',
                          fontWeight: isWide ? 500 : 600,
                          fontFamily: useMono ? 'var(--mono)' : 'var(--sans)',
                          wordBreak: 'break-word',
                          whiteSpace: isWide ? 'pre-wrap' : 'normal',
                          lineHeight: 1.45
                        }}>
                          {isBool ? (
                            <span style={{
                              display: 'inline-block',
                              padding: '1px 8px',
                              borderRadius: '999px',
                              fontSize: '10px',
                              fontWeight: 700,
                              fontFamily: 'var(--mono)',
                              background: val ? 'rgba(2,132,199,0.12)' : 'rgba(100,116,139,0.1)',
                              color: val ? '#0284c7' : 'var(--muted)',
                              border: `1px solid ${val ? 'rgba(2,132,199,0.28)' : 'var(--border)'}`
                            }}>
                              {val ? 'true' : 'false'}
                            </span>
                          ) : isEmpty ? '—' : esc(rawStr)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Page Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '16px', marginBottom: '24px' }}>
        <div>
          <h2 style={{ fontSize: '26px', fontWeight: 800, letterSpacing: '-0.5px', color: 'var(--text)', margin: 0 }}>All Logs</h2>
          <p style={{ fontSize: '11px', color: 'var(--muted)', margin: '6px 0 0', fontFamily: 'var(--mono)' }}>Search, filter, and analyze all raw system logs and security events.</p>
        </div>
      </div>

      <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden', marginBottom: '24px' }}>
        
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--muted)' }}>list_alt</span>
            <h2 style={{ fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--muted)', fontFamily: 'var(--mono)', margin: 0 }}>All Logs Explorer</h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px', fontSize: '12px' }}>
             <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: 'var(--accent)', background: 'rgba(37,99,235,0.1)', padding: '4px 10px', borderRadius: '6px', border: '1px solid rgba(37,99,235,0.2)' }}>
               {total.toLocaleString()} events
             </span>
          </div>
        </div>

        <div style={{ padding: '16px', background: 'rgba(255,255,255,0.02)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px' }}>
            
            <select value={range} onChange={(e) => { setRange(e.target.value); setPage(1); }} style={{ background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '8px', padding: '6px 12px', fontSize: '12px', fontFamily: 'var(--sans)', cursor: 'pointer', outline: 'none', transition: 'border 0.2s' }}>
               <option value="today">Today</option>
               <option value="1">Last 1h</option>
               <option value="24">Last 24h</option>
               <option value="168">Last 7d</option>
               <option value="720">Last 30d</option>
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
            
            {isCentral() && aggregators.length > 0 && (
              <select value={branchFilter} onChange={(e) => { setBranchFilter(e.target.value); setPage(1); setMachine(''); }} style={{ background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '8px', padding: '6px 12px', fontSize: '12px', fontFamily: 'var(--sans)', cursor: 'pointer', outline: 'none', transition: 'border 0.2s' }}>
                 <option value="">All Branches</option>
                 {aggregators.map(a => (
                   <option key={a.name || a.id} value={a.name}>{a.display_name || a.name}</option>
                 ))}
              </select>
            )}
            
            <select value={machine} onChange={(e) => { setMachine(e.target.value); setPage(1); }} style={{ background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '8px', padding: '6px 12px', fontSize: '12px', fontFamily: 'var(--sans)', cursor: 'pointer', outline: 'none', transition: 'border 0.2s' }}>
               <option value="">All Machines</option>
               {filteredMachines.map(m => (
                 <option key={m.name} value={m.name}>{m.label}</option>
               ))}
            </select>

            <select value={severityFilter} onChange={(e) => { setSeverityFilter(e.target.value); setPage(1); }} style={{ background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '8px', padding: '6px 12px', fontSize: '12px', fontFamily: 'var(--sans)', cursor: 'pointer', outline: 'none', transition: 'border 0.2s' }}>
               <option value="">All Severities</option>
               <option value="critical">Critical</option>
               <option value="high">High</option>
               <option value="medium">Medium</option>
               <option value="low">Low</option>
               <option value="info">Info</option>
            </select>

            <select value={categoryFilter} onChange={(e) => { setCategoryFilter(e.target.value); setPage(1); }} style={{ background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: '8px', padding: '6px 12px', fontSize: '12px', fontFamily: 'var(--sans)', cursor: 'pointer', outline: 'none', transition: 'border 0.2s' }}>
               <option value="">All Categories</option>
               <option value="Active Directory">Active Directory</option>
               <option value="Credential Access">Credential Access</option>
               <option value="Execution">Execution</option>
               <option value="Persistence">Persistence</option>
               <option value="Defense Evasion">Defense Evasion</option>
               <option value="Command & Control">Command & Control</option>
               <option value="Antivirus">Antivirus</option>
               <option value="Hardware / USB">Hardware / USB</option>
               <option value="Account Management">Account Management</option>
               <option value="Privilege Escalation">Privilege Escalation</option>
               <option value="Processes">Processes</option>
               <option value="Network">Network</option>
               <option value="Logon">Logon</option>
               <option value="Defender">Defender</option>
            </select>
            
            <div style={{ flex: '1 1 200px', minWidth: '160px', maxWidth: '320px', position: 'relative', display: 'flex', alignItems: 'center', height: '34px' }}>
                <span className="material-symbols-outlined" style={{ position: 'absolute', left: '10px', fontSize: '16px', color: 'var(--muted)', pointerEvents: 'none', zIndex: 2 }}>search</span>
                <input 
                  type="text" 
                  className="search-input-inner"
                  value={searchTerm}
                  onChange={(e) => { setSearchTerm(e.target.value); setPage(1); }} 
                  placeholder="Search logs..." 
                  style={{ width: '100%', height: '34px', lineHeight: '34px', boxSizing: 'border-box', padding: '0 10px 0 32px', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '6px', color: 'var(--text)', fontSize: '12px', fontFamily: 'var(--sans)', outline: 'none' }}
                />
            </div>
            
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingLeft: '8px' }}>
                <span style={{ fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)' }}>Noise</span>
                <label className="tog-switch" style={{ position: 'relative', display: 'inline-block', width: '36px', height: '20px' }}>
                  <input type="checkbox" checked={showNoise} onChange={(e) => { setShowNoise(e.target.checked); setPage(1); }} style={{ opacity: 0, width: 0, height: 0 }} />
                  <span className="tog-slider" style={{ position: 'absolute', cursor: 'pointer', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: showNoise ? '#2563eb' : 'var(--surface2)', transition: '.4s', borderRadius: '34px', border: '1px solid var(--border)' }}>
                    <span style={{ position: 'absolute', content: '""', height: '14px', width: '14px', left: showNoise ? '18px' : '2px', bottom: '2px', backgroundColor: '#fff', transition: '.4s', borderRadius: '50%' }}></span>
                  </span>
                </label>
            </div>
            
            <button onClick={fetchData} style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 16px', borderRadius: '8px', background: 'var(--accent)', color: '#fff', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', border: 'none', cursor: 'pointer', marginLeft: 'auto', boxShadow: '0 4px 12px rgba(37,99,235,0.3)', transition: 'background 0.2s' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>refresh</span> Refresh
            </button>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', textAlign: 'left', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border)', background: 'linear-gradient(90deg, rgba(37,99,235,0.06) 0%, rgba(37,99,235,0) 100%)' }}>
                <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap', width: '110px' }}>Time</th>
                <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap', width: '140px' }}>Machine</th>
                <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap', width: '100px' }}>Severity</th>
                <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap', width: '120px' }}>Category</th>
                <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap', width: '180px' }}>Tag</th>
                <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)' }}>Message</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan="6" style={{ textAlign: 'center', padding: '48px', color: 'var(--muted)', fontSize: '14px' }}>Loading...</td></tr>
              ) : error ? (
                <tr><td colSpan="6" style={{ textAlign: 'center', padding: '48px', color: '#ef4444', fontSize: '14px' }}>{error}</td></tr>
              ) : data.length === 0 ? (
                <tr>
                  <td colSpan="6" style={{ textAlign: 'center', padding: '48px', color: 'var(--muted)', fontSize: '14px' }}>
                    <div style={{ marginBottom: '8px' }}><span className="material-symbols-outlined" style={{ fontSize: '32px', opacity: 0.5 }}>search_off</span></div>
                    <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: '8px' }}>No logs match the current filters</div>
                    <button 
                      onClick={resetFilters} 
                      style={{ padding: '6px 14px', borderRadius: '6px', background: 'var(--surface2)', border: '1px solid var(--border)', color: '#3b82f6', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                    >
                      Reset Filters
                    </button>
                  </td>
                </tr>
              ) : (
                data.map((e, idx) => {
                  const sev = (e.severity || 'info').toLowerCase();
                  const col = sevColor[sev] || sevColor['info'];
                  const opac = e.is_noise ? { opacity: 0.5 } : {};
                  let tsDate = '';
                  let tsTime = '';
                  if (e.ts) {
                    const str = String(e.ts).trim();
                    const utc = (str.endsWith('Z') || str.endsWith('z') || str.includes('+'))
                      ? str
                      : (str.includes('T') ? `${str}Z` : `${str.replace(' ', 'T')}Z`);
                    const d = new Date(utc);
                    if (!isNaN(d.getTime())) {
                      const pad = n => n.toString().padStart(2, '0');
                      tsDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
                      tsTime = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
                    } else {
                      tsDate = str.slice(0, 10);
                      tsTime = str.slice(11, 16);
                    }
                  }

                  return (
                    <tr 
                      key={idx} 
                      onClick={() => setSelectedEvent(e)}
                      className="hover:bg-[rgba(37,99,235,0.06)] transition-colors cursor-pointer"
                      style={{ borderBottom: '1px solid var(--border)', ...opac }}
                    >
                      <td style={{ padding: '12px 16px', whiteSpace: 'nowrap' }}>
                        <div style={{ fontFamily: 'var(--mono)', fontWeight: 700, fontSize: '11px', color: 'var(--text)' }}>{esc(tsDate)}</div>
                        <div style={{ fontFamily: 'var(--mono)', fontSize: '10px', color: 'var(--muted)', marginTop: '2px' }}>{esc(tsTime)}</div>
                      </td>
                      <td style={{ padding: '12px 16px' }}>
                        <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, fontSize: '11px', color: '#60a5fa' }}>{esc(e.machine)}</span>
                      </td>
                      <td style={{ padding: '12px 16px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', padding: '2px 8px', borderRadius: '4px', fontSize: '9px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', fontFamily: 'var(--mono)', background: `${col}1a`, color: col, border: `1px solid ${col}33` }}>
                          {esc(e.severity || 'info')}
                        </span>
                      </td>
                      <td style={{ padding: '12px 16px', fontFamily: 'var(--mono)', fontSize: '10px', color: 'var(--muted)' }}>{esc(e.category || '')}</td>
                      <td style={{ padding: '12px 16px', fontFamily: 'var(--mono)', fontSize: '10px', maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={esc(e.tag)}>
                        {esc(e.tag || '')}
                      </td>
                      <td style={{ padding: '12px 16px', fontSize: '12px', color: 'var(--text)', lineHeight: 1.5 }} title={esc(e.message)}>
                        {esc(e.message || '')}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div style={{ padding: '16px 20px', borderTop: '1px solid var(--border)', background: 'rgba(255,255,255,0.02)', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '16px' }}>
          <span style={{ fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '1px' }}>
            Showing {data.length > 0 ? startIdx + 1 : 0} to {Math.min(startIdx + perPage, total)} of {total} entries
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {[10, 20, 50, 100].map(size => (
                <button 
                  key={size}
                  onClick={() => { setPerPage(size); setPage(1); }}
                  style={{
                    padding: '4px 10px', borderRadius: '6px', fontSize: '10px', fontFamily: 'var(--mono)', border: '1px solid', cursor: 'pointer', transition: 'all 0.2s',
                    ...(perPage === size 
                      ? { background: 'var(--accent)', color: '#fff', borderColor: 'var(--accent)', boxShadow: '0 4px 12px rgba(37,99,235,0.2)' } 
                      : { background: 'var(--surface)', color: 'var(--muted)', borderColor: 'var(--border)' }
                    )
                  }}
                >
                  {size}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <button 
                onClick={() => { if(page > 1) setPage(page - 1); }}
                disabled={page <= 1}
                style={{ padding: '6px 12px', borderRadius: '8px', fontSize: '12px', fontWeight: 700, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)', cursor: page <= 1 ? 'not-allowed' : 'pointer', opacity: page <= 1 ? 0.4 : 1, transition: 'background 0.2s' }}
              >Prev</button>
              <span style={{ fontSize: '12px', fontWeight: 700, fontFamily: 'var(--mono)', color: 'var(--text)' }}>
                {page} / {totalPages}
              </span>
              <button 
                onClick={() => { if(page < totalPages) setPage(page + 1); }}
                disabled={page >= totalPages}
                style={{ padding: '6px 12px', borderRadius: '8px', fontSize: '12px', fontWeight: 700, background: 'var(--accent)', border: '1px solid var(--accent)', color: '#fff', boxShadow: '0 4px 12px rgba(37,99,235,0.2)', cursor: page >= totalPages ? 'not-allowed' : 'pointer', opacity: page >= totalPages ? 0.4 : 1, transition: 'background 0.2s' }}
              >Next</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
