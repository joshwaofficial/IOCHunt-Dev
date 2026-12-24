import React from 'react';
import ReactDOM from 'react-dom';

const FULL_WIDTH_KEYS = new Set([
  'message', 'file_path', 'path', 'source_url', 'sha256',
  'cmdline', 'raw', 'detail', 'logdesc', 'command'
]);

const MONO_KEYS = new Set([
  'id', 'ts', 'received', 'created_at', 'file_path', 'path',
  'source_url', 'sha256', 'domain', 'cmdline', 'tag', 'pid',
  'ppid', 'incident_id', 'command'
]);

function formatValue(key, rawVal) {
  if (rawVal === null || rawVal === undefined) return { text: '', isBool: false, isEmpty: true };
  if (typeof rawVal === 'boolean') return { text: rawVal ? 'true' : 'false', boolVal: rawVal, isBool: true, isEmpty: false };
  if (typeof rawVal === 'object') {
    const s = JSON.stringify(rawVal);
    return { text: s, isBool: false, isEmpty: !s || s === '{}' || s === '[]' };
  }
  const keyLow = key.toLowerCase();
  if (keyLow === 'ts' && rawVal) {
    const d = new Date(rawVal);
    if (!isNaN(d.getTime())) return { text: d.toLocaleString(), isBool: false, isEmpty: false };
  }
  if (keyLow === 'received' && rawVal && !isNaN(Number(rawVal)) && String(rawVal).length <= 12) {
    const d = new Date(Number(rawVal) * 1000);
    if (!isNaN(d.getTime())) return { text: d.toLocaleString(), isBool: false, isEmpty: false };
  }
  const str = String(rawVal);
  return { text: str, isBool: false, isEmpty: str.trim() === '' };
}

export default function EventDetailModal({ event, onClose }) {
  if (!event) return null;

  const sev = String(event.severity || '').toLowerCase();
  const sevStyle = sev === 'critical'
    ? { bg: 'rgba(239,68,68,0.12)', color: '#ef4444', border: 'rgba(239,68,68,0.3)' }
    : sev === 'high'
      ? { bg: 'rgba(245,158,11,0.12)', color: '#d97706', border: 'rgba(245,158,11,0.3)' }
      : sev === 'medium'
        ? { bg: 'rgba(2,132,199,0.12)', color: '#0284c7', border: 'rgba(2,132,199,0.28)' }
        : { bg: 'var(--surface2)', color: 'var(--muted)', border: 'var(--border)' };

  const entries = Object.entries(event).filter(([, val]) => !(typeof val === 'object' && val !== null));

  const modalContent = (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15,23,42,0.45)',
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backdropFilter: 'blur(4px)',
        padding: '16px'
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: '860px',
          maxHeight: '92vh',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: '14px',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 48px rgba(0,0,0,0.22)'
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '16px 22px',
            borderBottom: '1px solid var(--border)',
            flexShrink: 0
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0 }}>
            <span className="material-symbols-outlined" style={{ fontSize: '18px', color: '#0284c7' }}>receipt_long</span>
            <h3 style={{ margin: 0, fontFamily: 'var(--mono)', fontSize: '13px', fontWeight: 800, color: 'var(--text)', letterSpacing: '0.8px', textTransform: 'uppercase' }}>
              Event Details
            </h3>
            {event.severity && (
              <span
                style={{
                  background: sevStyle.bg,
                  color: sevStyle.color,
                  border: `1px solid ${sevStyle.border}`,
                  borderRadius: '999px',
                  padding: '2px 9px',
                  fontSize: '10px',
                  fontWeight: 700,
                  fontFamily: 'var(--mono)',
                  textTransform: 'uppercase'
                }}
              >
                {String(event.severity)}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: 'var(--surface2)',
              border: '1px solid var(--border)',
              borderRadius: '8px',
              color: 'var(--muted)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '30px',
              height: '30px',
              flexShrink: 0
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
          </button>
        </div>

        <div style={{ overflowY: 'auto', flex: 1, padding: '18px 22px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px' }}>
            {entries.map(([key, rawVal]) => {
              const keyLow = key.toLowerCase();
              const { text, boolVal, isBool, isEmpty } = formatValue(key, rawVal);
              const isWide = FULL_WIDTH_KEYS.has(keyLow) || text.length > 36;
              const useMono = MONO_KEYS.has(keyLow);
              const isSevField = keyLow === 'severity' && !isEmpty;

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
                  <div
                    style={{
                      fontSize: '12px',
                      color: isEmpty ? 'var(--muted)' : isSevField ? sevStyle.color : 'var(--text)',
                      fontWeight: isSevField ? 800 : isWide ? 500 : 600,
                      fontFamily: useMono ? 'var(--mono)' : 'var(--sans)',
                      textTransform: isSevField ? 'uppercase' : 'none',
                      wordBreak: 'break-word',
                      whiteSpace: isWide ? 'pre-wrap' : 'normal',
                      lineHeight: 1.45
                    }}
                  >
                    {isBool ? (
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '1px 8px',
                          borderRadius: '999px',
                          fontSize: '10px',
                          fontWeight: 700,
                          fontFamily: 'var(--mono)',
                          background: boolVal ? 'rgba(2,132,199,0.12)' : 'rgba(100,116,139,0.1)',
                          color: boolVal ? '#0284c7' : 'var(--muted)',
                          border: `1px solid ${boolVal ? 'rgba(2,132,199,0.28)' : 'var(--border)'}`
                        }}
                      >
                        {text}
                      </span>
                    ) : isEmpty ? '—' : text}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );

  return ReactDOM.createPortal(modalContent, document.body);
}
