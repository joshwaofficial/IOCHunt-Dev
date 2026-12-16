import React, { useState, useEffect } from 'react';
import axios from 'axios';
import { toast } from 'react-hot-toast';
import { useAuth } from '../context/AuthContext';

const formatLocalTime = (val) => {
  if (!val) return '—';
  const num = Number(val);
  const d = !isNaN(num) && num > 0
    ? new Date(num > 1e11 ? num : num * 1000)
    : new Date(val);
  if (isNaN(d.getTime())) return '—';
  const pad = (n) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export default function AgentKeys() {
  const { user } = useAuth();
  const isAdmin = user?.role?.toLowerCase().includes('admin') || user?.role?.toLowerCase().includes('superadmin');

  // Keys & Stats
  const [keys, setKeys] = useState([]);
  const [stats, setStats] = useState({ total: 0, active: 0, pending: 0, revoked: 0 });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  // Pagination (matching Clients.jsx)
  const [currentPage, setCurrentPage] = useState(1);
  const [perPage, setPerPage] = useState(10);

  // Multi-Selection State
  const [selectedIds, setSelectedIds] = useState(new Set());

  // Modals
  const [showGenerateModal, setShowGenerateModal] = useState(false);
  const [generateCount, setGenerateCount] = useState(10);
  const [generateLabel, setGenerateLabel] = useState('');
  const [generating, setGenerating] = useState(false);

  // One-time reveal modal
  const [newlyCreatedKeys, setNewlyCreatedKeys] = useState([]);
  const [showRevealModal, setShowRevealModal] = useState(false);
  const [hasDownloaded, setHasDownloaded] = useState(false);
  const [hasEmailed, setHasEmailed] = useState(false);
  const [confirmSaved, setConfirmSaved] = useState(false);
  const [emailRecipients, setEmailRecipients] = useState('');
  const [sendingEmail, setSendingEmail] = useState(false);

  // Confirm modal for Revoke / Reset / Delete / Rotate
  const [actionTarget, setActionTarget] = useState(null); // { type: 'revoke'|'reset'|'delete'|'rotate'|'cancel-rotation', key: item }
  const [actionLoading, setActionLoading] = useState(false);

  // Step-Up MFA ("Sudo Mode") state
  const [mfaEnabled, setMfaEnabled] = useState(true);
  const [stepUpSeconds, setStepUpSeconds] = useState(0);
  const [generateMfaCode, setGenerateMfaCode] = useState('');
  const [bulkMfaCode, setBulkMfaCode] = useState('');
  const [stepUpPrompt, setStepUpPrompt] = useState(null); // { pendingAction: () => Promise<void>, mfaEnabled: boolean }
  const [stepUpInput, setStepUpInput] = useState('');
  const [stepUpVerifying, setStepUpVerifying] = useState(false);

  const fetchStepUpStatus = async () => {
    if (!isAdmin) return;
    try {
      const res = await axios.get('/api/agent-keys/step-up/status');
      setMfaEnabled(Boolean(res.data.mfaEnabled));
      setStepUpSeconds(Number(res.data.remainingSeconds) || 0);
    } catch (_) {}
  };

  useEffect(() => {
    fetchStepUpStatus();
  }, [isAdmin]);

  useEffect(() => {
    if (stepUpSeconds <= 0) return undefined;
    const timer = setInterval(() => {
      setStepUpSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [stepUpSeconds > 0]);

  const fetchKeys = async () => {
    try {
      setLoading(true);
      const res = await axios.get('/api/agent-keys', {
        params: {
          status: statusFilter,
          search: search,
          limit: 500
        }
      });
      setKeys(res.data.keys || []);
      if (res.data.stats) {
        setStats(res.data.stats);
      }
    } catch (err) {
      console.error('Failed to fetch agent keys:', err);
      toast.error(err.response?.data?.error || 'Failed to load agent keys');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchKeys();
    setCurrentPage(1);
  }, [statusFilter]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    fetchKeys();
    setCurrentPage(1);
  };

  // Bulk Generation (always requires fresh MFA)
  const handleGenerate = async () => {
    const count = parseInt(generateCount, 10);
    if (!count || count < 1 || count > 1000) {
      toast.error('Please enter a count between 1 and 1000');
      return;
    }
    if (!mfaEnabled) {
      toast.error('Please enable Two-Factor Authentication (MFA) first');
      return;
    }
    if (!generateMfaCode.trim()) {
      toast.error('Please enter your 6-digit MFA code');
      return;
    }

    try {
      setGenerating(true);
      const res = await axios.post('/api/agent-keys/generate', {
        count,
        label: generateLabel,
        mfaCode: generateMfaCode.trim()
      });

      setShowGenerateModal(false);
      setGenerateMfaCode('');
      setNewlyCreatedKeys(res.data.keys || []);
      setHasDownloaded(false);
      setHasEmailed(false);
      setConfirmSaved(false);
      setEmailRecipients('');
      setShowRevealModal(true);
      setGenerateLabel('');
      toast.success(`Generated ${res.data.count} keys in milliseconds!`);
      fetchKeys();
    } catch (err) {
      console.error('Key generation failed:', err);
      toast.error(err.response?.data?.error || 'Generation failed');
    } finally {
      setGenerating(false);
    }
  };

  // Copy Plaintext Keys to Clipboard
  const handleCopyAll = () => {
    const text = newlyCreatedKeys.map(k => k.key).join('\n');
    navigator.clipboard.writeText(text);
    toast.success(`Copied ${newlyCreatedKeys.length} keys to clipboard!`);
  };

  // Download CSV of Plaintext Keys with Directory/Folder Path Selector
  const handleDownloadCsv = async () => {
    const headers = 'Agent_API_Key,Status,Label,CreatedAt\n';
    const rows = newlyCreatedKeys.map(k =>
      `"${k.key}","${k.status}","${k.label || generateLabel || ''}","${formatLocalTime(k.createdAt)}"`
    ).join('\n');
    const csvContent = headers + rows;
    const filename = `iochunt_agent_keys_${new Date().toISOString().slice(0, 10)}.csv`;

    try {
      // Modern Browser File System Access API - Opens native OS Save File dialog for directory & file path selection
      if ('showSaveFilePicker' in window) {
        const opts = {
          suggestedName: filename,
          types: [{
            description: 'Agent Keys CSV Keyfile (*.csv)',
            accept: { 'text/csv': ['.csv'] },
          }],
        };
        const handle = await window.showSaveFilePicker(opts);
        const writable = await handle.createWritable();
        await writable.write(csvContent);
        await writable.close();
        setHasDownloaded(true);
        toast.success('Agent keys CSV saved to chosen directory!');
        return;
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        toast('Save cancelled');
        return;
      }
      console.warn('showSaveFilePicker error, falling back to direct download:', err);
    }

    // Standard fallback download for browsers without File System Access API
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setHasDownloaded(true);
    toast.success('Agent keys CSV downloaded successfully!');
  };

  // Dispatch CSV Keyfile via SMTP Email
  const handleSendEmail = async () => {
    if (!emailRecipients || !emailRecipients.trim()) {
      toast.error('Please enter at least one recipient email address');
      return;
    }

    try {
      setSendingEmail(true);
      const res = await axios.post('/api/agent-keys/email-keys', {
        recipients: emailRecipients,
        keys: newlyCreatedKeys,
        label: generateLabel
      });

      setHasEmailed(true);
      toast.success(res.data.message || 'Keyfile successfully dispatched via email!');
    } catch (err) {
      console.error('Email sending failed:', err);
      toast.error(err.response?.data?.error || 'Failed to dispatch email. Verify SMTP settings.');
    } finally {
      setSendingEmail(false);
    }
  };

  // Close Guard for Reveal Modal
  const handleCloseRevealModal = () => {
    if (!hasDownloaded && !hasEmailed && !confirmSaved) {
      toast.error('Please save your keys (Download or Email) before closing this window!');
      return;
    }
    setShowRevealModal(false);
    setNewlyCreatedKeys([]);
    setHasDownloaded(false);
    setHasEmailed(false);
    setConfirmSaved(false);
    setEmailRecipients('');
  };

  // Export Current Filtered Fleet Table (Machines & Status)
  const handleExportTableCsv = () => {
    const headers = 'Bound_Machine,Status,Label,CreatedAt,ActivatedAt\n';
    const rows = keys.map(k =>
      `"${k.bound_machine || 'Unassigned'}","${k.status}","${k.label || ''}","${formatLocalTime(k.created_at)}","${formatLocalTime(k.activated_at)}"`
    ).join('\n');

    const blob = new Blob([headers + rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `iochunt_fleet_machines_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success('Exported fleet directory to CSV');
  };

  // Multi-select helpers
  const toggleSelect = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectPage = (pageKeys) => {
    const pageIds = pageKeys.map(k => k.id);
    const allSelected = pageIds.length > 0 && pageIds.every(id => selectedIds.has(id));
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        pageIds.forEach(id => next.delete(id));
      } else {
        pageIds.forEach(id => next.add(id));
      }
      return next;
    });
  };

  const selectAllFiltered = (allFilteredKeys) => {
    setSelectedIds(new Set(allFilteredKeys.map(k => k.id)));
    toast.success(`Selected all ${allFilteredKeys.length} matching keys`);
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
  };

  const openBulkConfirm = (action) => {
    if (selectedIds.size === 0) {
      toast.error('Please select at least one key');
      return;
    }
    setBulkMfaCode('');
    setActionTarget({
      type: action,
      isBulk: true,
      ids: Array.from(selectedIds),
      count: selectedIds.size
    });
  };

  // Confirm Action (Single or Bulk)
  const executeAction = async () => {
    if (!actionTarget) return;
    const { type, key, isBulk, ids, count } = actionTarget;

    if (isBulk && !mfaEnabled) {
      toast.error('Please enable Two-Factor Authentication (MFA) first');
      return;
    }
    if (isBulk && !bulkMfaCode.trim()) {
      toast.error('Please enter your 6-digit MFA code');
      return;
    }

    const runSingleAction = async () => {
      const machineName = key.bound_machine || key.label || `Key #${key.id}`;
      if (type === 'rotate') {
        const res = await axios.post(`/api/agent-keys/${key.id}/rotate`);
        setActionTarget(null);
        setNewlyCreatedKeys([{
          id: res.data.id,
          key: res.data.key,
          keyPrefix: res.data.keyPrefix,
          label: res.data.label || machineName,
          status: 'rotation_pending',
          createdAt: Math.floor(Date.now() / 1000)
        }]);
        setHasDownloaded(false);
        setHasEmailed(false);
        setConfirmSaved(false);
        setEmailRecipients('');
        setShowRevealModal(true);
        toast.success(`New token generated for ${machineName} (24h grace window)`);
        fetchKeys();
        fetchStepUpStatus();
        return;
      } else if (type === 'cancel-rotation') {
        await axios.post(`/api/agent-keys/${key.id}/cancel-rotation`);
        toast.success(`Pending rotation cancelled for ${machineName}`);
      } else if (type === 'revoke') {
        await axios.post(`/api/agent-keys/${key.id}/revoke`);
        toast.success(`Key for ${machineName} revoked immediately`);
      } else if (type === 'reset') {
        await axios.post(`/api/agent-keys/${key.id}/reset`);
        toast.success(`Key for ${machineName} reset to pending`);
      } else if (type === 'delete') {
        await axios.delete(`/api/agent-keys/${key.id}`);
        toast.success(`Key for ${machineName} permanently deleted`);
      }
      setActionTarget(null);
      fetchKeys();
      fetchStepUpStatus();
    };

    try {
      setActionLoading(true);
      if (isBulk) {
        const res = await axios.post('/api/agent-keys/bulk-action', {
          action: type,
          keyIds: ids,
          mfaCode: bulkMfaCode.trim()
        });
        toast.success(res.data.message || `Bulk ${type} completed for ${count} keys`);
        setSelectedIds(new Set());
        setBulkMfaCode('');
        setActionTarget(null);
        fetchKeys();
      } else {
        await runSingleAction();
      }
    } catch (err) {
      const errData = err.response?.data;
      if (!isBulk && err.response?.status === 403 && (errData?.code === 'STEP_UP_MFA_REQUIRED' || errData?.code === 'MFA_NOT_ENABLED')) {
        setMfaEnabled(Boolean(errData.mfaEnabled));
        setStepUpInput('');
        setStepUpPrompt({
          mfaEnabled: Boolean(errData.mfaEnabled),
          retryFn: runSingleAction
        });
        return;
      }
      toast.error(errData?.error || `Failed to ${type} key(s)`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleVerifyStepUpPrompt = async (e) => {
    e?.preventDefault();
    if (!stepUpInput.trim() || !stepUpPrompt) return;
    try {
      setStepUpVerifying(true);
      const res = await axios.post('/api/agent-keys/step-up/verify', {
        mfaCode: stepUpInput.trim()
      });
      setStepUpSeconds(Number(res.data.remainingSeconds) || 600);
      const retryFn = stepUpPrompt.retryFn;
      setStepUpPrompt(null);
      setStepUpInput('');
      toast.success('Step-Up MFA verified (10-minute Sudo Mode active)');
      if (retryFn) {
        await retryFn();
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'Verification failed');
    } finally {
      setStepUpVerifying(false);
    }
  };

  // Premium Metric Card Component (matching Clients.jsx)
  const MetricCard = ({ value, label, color, icon, subtitle }) => {
    return (
      <div 
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: '12px',
          padding: '18px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
          position: 'relative',
          overflow: 'hidden',
          cursor: 'default'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div style={{ 
            width: '32px', height: '32px', 
            borderRadius: '8px', 
            background: `${color}1A`, 
            display: 'flex', alignItems: 'center', justifyContent: 'center', 
            color: color
          }}>
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>{icon}</span>
          </div>
          <span style={{ fontSize: '10px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', marginTop: '4px' }}>{label}</span>
        </div>
        
        <div style={{ fontSize: '30px', fontWeight: 900, color: 'var(--text)', lineHeight: 1, letterSpacing: '-0.5px' }}>{value}</div>
        
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: 'auto' }}>
          <span style={{ 
            width: '6px', height: '6px', 
            borderRadius: '50%', 
            background: color
          }}></span>
          <span style={{ fontSize: '11px', color: 'var(--muted)', fontWeight: 600, letterSpacing: '0.2px' }}>{subtitle}</span>
        </div>
      </div>
    );
  };

  return (
    <div style={{ width: '100%', paddingBottom: '40px', position: 'relative' }}>
      {/* ── Page Header ── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '16px', marginBottom: '24px' }}>
        <div>
          <h2 style={{ fontSize: '26px', fontWeight: 800, letterSpacing: '-0.5px', color: 'var(--text)', margin: 0 }}>
            Agent Key Management
          </h2>
          <p style={{ fontSize: '11px', color: 'var(--muted)', margin: '6px 0 0', fontFamily: 'var(--mono)' }}>
            Provision unique machine-bound credentials. Enforces Zero-Trust identity on agent endpoints.
          </p>
        </div>

        {isAdmin && (
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            {stepUpSeconds > 0 && (
              <div
                title="Step-Up MFA Sudo Mode is active for single-key actions"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '6px 12px',
                  borderRadius: '8px',
                  background: 'rgba(34, 197, 94, 0.12)',
                  border: '1px solid rgba(34, 197, 94, 0.3)',
                  color: '#22c55e',
                  fontSize: '11px',
                  fontWeight: 700,
                  fontFamily: 'var(--mono)'
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>verified_user</span>
                SUDO {Math.floor(stepUpSeconds / 60)}:{String(stepUpSeconds % 60).padStart(2, '0')}
              </div>
            )}
            <button
              onClick={handleExportTableCsv}
              disabled={keys.length === 0}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '8px 14px',
                borderRadius: '8px',
                background: 'var(--surface)',
                color: 'var(--text)',
                border: '1px solid var(--border)',
                cursor: 'pointer',
                fontWeight: 600,
                fontSize: '12px',
                transition: 'all 0.2s ease'
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>download</span>
              Export Fleet CSV
            </button>

            <button
              onClick={() => setShowGenerateModal(true)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '8px 18px',
                borderRadius: '8px',
                background: '#2563eb',
                color: '#fff',
                border: 'none',
                fontWeight: 700,
                fontSize: '12px',
                cursor: 'pointer',
                boxShadow: '0 4px 12px rgba(37, 99, 235, 0.35)',
                transition: 'all 0.2s ease'
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_circle</span>
              Generate Keys
            </button>
          </div>
        )}
      </div>

      {/* ── MFA Not Enabled Warning Banner ── */}
      {isAdmin && !mfaEnabled && (
        <div style={{
          background: 'rgba(245, 158, 11, 0.1)',
          border: '1px solid rgba(245, 158, 11, 0.35)',
          borderRadius: '10px',
          padding: '12px 16px',
          marginBottom: '20px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '20px', color: '#f59e0b' }}>gpp_maybe</span>
            <div>
              <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text)' }}>
                Two-Factor Authentication (MFA) Required
              </div>
              <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                Enable Authenticator App MFA on your account to generate, rotate, revoke, reset, or delete agent keys.
              </div>
            </div>
          </div>
          <a
            href="/mfa-setup"
            style={{
              padding: '7px 14px',
              borderRadius: '6px',
              background: '#f59e0b',
              color: '#fff',
              fontWeight: 700,
              fontSize: '11px',
              textDecoration: 'none',
              whiteSpace: 'nowrap'
            }}
          >
            Enable MFA Now →
          </a>
        </div>
      )}

      {/* ── Metric Cards (Exact match to Clients.jsx) ── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' }}>
        <MetricCard value={stats.total} label="Total Keys" color="#3b82f6" icon="vpn_key" subtitle="Allocated fleet quota" />
        <MetricCard value={stats.active} label="Active & Bound" color="#22c55e" icon="check_circle" subtitle="Locked to endpoint" />
        <MetricCard value={stats.pending} label="Pending Enrollment" color="#f59e0b" icon="pending" subtitle="Ready for installation" />
        <MetricCard value={stats.revoked} label="Revoked" color="#ef4444" icon="block" subtitle="Access deactivated" />
      </div>

      {/* ── Filter & Search Toolbar (Exact match to Clients.jsx) ── */}
      <div style={{ 
        background: 'var(--surface)', 
        border: '1px solid var(--border)', 
        borderRadius: '8px', 
        padding: '14px 20px', 
        display: 'flex', 
        flexWrap: 'nowrap', 
        alignItems: 'center', 
        gap: '12px', 
        marginBottom: '20px', 
        justifyContent: 'space-between', 
        overflowX: 'auto' 
      }}>
        <div className="tb-search-wrap" style={{ flex: 1, minWidth: '160px' }}>
          <span className="material-symbols-outlined tb-search-icon">search</span>
          <input 
            type="text" 
            className="tb-search"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setCurrentPage(1); }}
            placeholder="Search machine name, label, status..." 
            style={{ width: '100%' }}
          />
        </div>

        <div style={{ width: '1px', height: '24px', background: 'var(--border)', flexShrink: 0 }}></div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <span style={{ fontSize: '10px', color: 'var(--muted)', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '1px', fontFamily: 'var(--mono)' }}>Status:</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button 
              onClick={() => setStatusFilter('active')} 
              style={{ 
                padding: '4px 10px', 
                borderRadius: '4px', 
                background: 'rgba(34,197,94,0.1)', 
                color: '#22c55e', 
                border: '1px solid rgba(34,197,94,0.25)', 
                fontSize: '10px', 
                fontWeight: 700, 
                fontFamily: 'var(--mono)', 
                cursor: 'pointer', 
                transition: 'all .2s', 
                opacity: statusFilter === 'all' || statusFilter === 'active' ? 1 : 0.4 
              }}
            >
              ACTIVE
            </button>
            <button 
              onClick={() => setStatusFilter('pending')} 
              style={{ 
                padding: '4px 10px', 
                borderRadius: '4px', 
                background: 'rgba(245,158,11,0.1)', 
                color: '#f59e0b', 
                border: '1px solid rgba(245,158,11,0.25)', 
                fontSize: '10px', 
                fontWeight: 700, 
                fontFamily: 'var(--mono)', 
                cursor: 'pointer', 
                transition: 'all .2s', 
                opacity: statusFilter === 'all' || statusFilter === 'pending' ? 1 : 0.4 
              }}
            >
              PENDING
            </button>
            <button 
              onClick={() => setStatusFilter('revoked')} 
              style={{ 
                padding: '4px 10px', 
                borderRadius: '4px', 
                background: 'rgba(239,68,68,0.1)', 
                color: '#ef4444', 
                border: '1px solid rgba(239,68,68,0.25)', 
                fontSize: '10px', 
                fontWeight: 700, 
                fontFamily: 'var(--mono)', 
                cursor: 'pointer', 
                transition: 'all .2s', 
                opacity: statusFilter === 'all' || statusFilter === 'revoked' ? 1 : 0.4 
              }}
            >
              REVOKED
            </button>
            <button 
              onClick={() => setStatusFilter('all')} 
              style={{ 
                padding: '4px 10px', 
                borderRadius: '4px', 
                background: statusFilter === 'all' ? '#2563eb' : 'transparent', 
                color: statusFilter === 'all' ? '#fff' : 'var(--text)', 
                border: '1px solid ' + (statusFilter === 'all' ? '#2563eb' : 'var(--border)'), 
                fontSize: '10px', 
                fontWeight: 700, 
                fontFamily: 'var(--mono)', 
                cursor: 'pointer', 
                transition: 'all .2s' 
              }}
            >
              ALL
            </button>
          </div>
        </div>

        <div style={{ width: '1px', height: '24px', background: 'var(--border)', flexShrink: 0 }}></div>

        <button
          onClick={fetchKeys}
          title="Refresh"
          style={{
            background: 'var(--surface2)',
            border: '1px solid var(--border)',
            borderRadius: '6px',
            padding: '6px 10px',
            color: 'var(--text)',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>refresh</span>
        </button>
      </div>

      {/* ── Security Architecture Banner ── */}
      <div style={{ 
        background: 'rgba(37, 99, 235, 0.05)', 
        border: '1px solid rgba(37, 99, 235, 0.15)', 
        borderRadius: '8px', 
        padding: '12px 18px', 
        marginBottom: '16px', 
        display: 'flex', 
        alignItems: 'center', 
        gap: '12px' 
      }}>
        <span className="material-symbols-outlined" style={{ color: '#2563eb', fontSize: '22px', flexShrink: 0 }}>
          verified_user
        </span>
        <div style={{ fontSize: '12px', color: 'var(--text)', lineHeight: 1.5 }}>
          <strong>Zero-Trust Credential Security:</strong> Plaintext secret keys are revealed <em>only once</em> during generation and never stored on the server—only cryptographic SHA-256 hashes. To eliminate screen-capture and shoulder-surfing hazards, secret keys are never exposed in the dashboard table. Endpoint agents automatically bind their machine identity upon enrollment.
        </div>
      </div>

      {/* ── Table Container (Exact match to Clients.jsx) ── */}
      {(() => {
        const filteredKeys = keys.filter(k => {
          if (!search) return true;
          const term = search.toLowerCase();
          return (
            (k.bound_machine && k.bound_machine.toLowerCase().includes(term)) ||
            (k.label && k.label.toLowerCase().includes(term)) ||
            (k.status && k.status.toLowerCase().includes(term)) ||
            (k.key_prefix && k.key_prefix.toLowerCase().includes(term))
          );
        });

        const total = filteredKeys.length;
        const totalPages = Math.max(1, Math.ceil(total / perPage));
        const startIdx = (currentPage - 1) * perPage;
        const paginatedKeys = filteredKeys.slice(startIdx, startIdx + perPage);

        const pageIds = paginatedKeys.map(k => k.id);
        const isPageAllSelected = pageIds.length > 0 && pageIds.every(id => selectedIds.has(id));
        const isSomePageSelected = pageIds.some(id => selectedIds.has(id)) && !isPageAllSelected;

        return (
          <>
            {/* ── Bulk Actions Toolbar ── */}
            {isAdmin && selectedIds.size > 0 && (
              <div style={{
                background: 'rgba(37,99,235,0.08)',
                border: '1px solid rgba(37,99,235,0.3)',
                borderRadius: '8px',
                padding: '12px 18px',
                marginBottom: '16px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
                boxShadow: '0 4px 14px rgba(0,0,0,0.06)'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <span style={{ 
                    background: '#2563eb', 
                    color: '#fff', 
                    fontSize: '11px', 
                    fontWeight: 800, 
                    padding: '4px 9px', 
                    borderRadius: '4px', 
                    fontFamily: 'var(--mono)',
                    letterSpacing: '0.5px'
                  }}>
                    {selectedIds.size} SELECTED
                  </span>
                  <span style={{ fontSize: '12px', color: 'var(--text)', fontWeight: 600 }}>
                    {selectedIds.size === total 
                      ? `All ${total} matching keys selected` 
                      : `${selectedIds.size} of ${total} keys selected`}
                  </span>
                  {selectedIds.size < total && (
                    <button
                      type="button"
                      onClick={() => selectAllFiltered(filteredKeys)}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: '#2563eb',
                        fontSize: '11px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        textDecoration: 'underline',
                        padding: 0
                      }}
                    >
                      Select all {total} keys
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={clearSelection}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--muted)',
                      fontSize: '11px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: 0
                    }}
                  >
                    Clear selection
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => openBulkConfirm('revoke')}
                    style={{
                      background: 'rgba(239, 68, 68, 0.1)',
                      border: '1px solid rgba(239, 68, 68, 0.3)',
                      color: '#ef4444',
                      padding: '6px 14px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      fontWeight: 700,
                      fontFamily: 'var(--mono)',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>block</span>
                    REVOKE ALL ({selectedIds.size})
                  </button>

                  <button
                    type="button"
                    onClick={() => openBulkConfirm('reset')}
                    style={{
                      background: 'rgba(245, 158, 11, 0.1)',
                      border: '1px solid rgba(245, 158, 11, 0.3)',
                      color: '#f59e0b',
                      padding: '6px 14px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      fontWeight: 700,
                      fontFamily: 'var(--mono)',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>restart_alt</span>
                    RESET ALL ({selectedIds.size})
                  </button>

                  <button
                    type="button"
                    onClick={() => openBulkConfirm('delete')}
                    style={{
                      background: '#ef4444',
                      border: '1px solid #dc2626',
                      color: '#ffffff',
                      padding: '6px 14px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      fontWeight: 700,
                      fontFamily: 'var(--mono)',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      boxShadow: '0 2px 4px rgba(239,68,68,0.2)'
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>delete_forever</span>
                    DELETE ALL ({selectedIds.size})
                  </button>
                </div>
              </div>
            )}

            <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden' }}>
              <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--muted)' }}>vpn_key</span>
                  <h2 style={{ fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--text)', fontFamily: 'var(--mono)', margin: 0 }}>
                    Agent Keys Directory
                  </h2>
                </div>
                <span style={{ fontSize: '11px', color: 'var(--muted)', fontFamily: 'var(--mono)' }}>
                  Showing {total} keys
                </span>
              </div>

              {loading ? (
                <div style={{ padding: '40px', textAlign: 'center', color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: '12px' }}>
                  Loading agent keys...
                </div>
              ) : total === 0 ? (
                <div style={{ padding: '48px 20px', textAlign: 'center', color: 'var(--muted)' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '36px', color: 'var(--muted)', marginBottom: '8px' }}>
                    vpn_key_off
                  </span>
                  <p style={{ margin: 0, fontWeight: 600, color: 'var(--text)', fontSize: '13px' }}>No agent keys registered</p>
                  <p style={{ margin: '4px 0 0', fontSize: '11px', color: 'var(--muted)', fontFamily: 'var(--mono)' }}>
                    {search ? 'Try adjusting your search query or status filter.' : 'Click "Generate Keys" above to provision a batch for your endpoints.'}
                  </p>
                </div>
              ) : (
                <>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
                      <thead style={{ background: 'rgba(37,99,235,0.03)' }}>
                        <tr style={{ borderBottom: '1px solid var(--border)' }}>
                          {isAdmin && (
                            <th style={{ width: '44px', padding: '12px 14px', textAlign: 'center' }}>
                              <input 
                                type="checkbox"
                                checked={isPageAllSelected}
                                ref={el => { if (el) el.indeterminate = isSomePageSelected; }}
                                onChange={() => toggleSelectPage(paginatedKeys)}
                                title={isPageAllSelected ? "Deselect all on this page" : "Select all on this page"}
                                style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: '#2563eb', verticalAlign: 'middle' }}
                              />
                            </th>
                          )}
                          <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>BOUND MACHINE</th>
                          <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>STATUS</th>
                          <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>LABEL / NOTES</th>
                          <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>PROVISIONED</th>
                          <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>ACTIVATED</th>
                          {isAdmin && <th style={{ padding: '12px 16px', fontSize: '10px', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', whiteSpace: 'nowrap', textAlign: 'right' }}>ACTIONS</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {paginatedKeys.map((k) => {
                          const isSelected = selectedIds.has(k.id);
                          const isActive = k.status === 'active';
                          const isPending = k.status === 'pending';
                          const isRevoked = k.status === 'revoked';

                          const statusCol = isActive ? '#22c55e' : isPending ? '#f59e0b' : '#ef4444';

                          return (
                            <tr 
                              key={k.id} 
                              className="hover-row" 
                              style={{ 
                                borderBottom: '1px solid var(--border)',
                                background: isSelected ? 'rgba(37, 99, 235, 0.05)' : 'transparent'
                              }}
                            >
                              {isAdmin && (
                                <td style={{ width: '44px', padding: '12px 14px', textAlign: 'center' }}>
                                  <input 
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={() => toggleSelect(k.id)}
                                    style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: '#2563eb', verticalAlign: 'middle' }}
                                  />
                                </td>
                              )}
                              {/* Bound Machine */}
                              <td style={{ padding: '12px 16px' }}>
                                {k.bound_machine ? (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span className="material-symbols-outlined" style={{ fontSize: '16px', color: '#2563eb' }}>
                                      computer
                                    </span>
                                    <span style={{ fontFamily: 'var(--sans)', fontWeight: 700, fontSize: '12px', color: 'var(--text)' }}>
                                      {k.bound_machine}
                                    </span>
                                  </div>
                                ) : (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                    <span className="material-symbols-outlined" style={{ fontSize: '14px', color: 'var(--muted)' }}>
                                      hourglass_top
                                    </span>
                                    <span style={{ fontSize: '11px', color: 'var(--muted)', fontStyle: 'italic', fontFamily: 'var(--mono)' }}>
                                      Pending Machine Binding
                                    </span>
                                  </div>
                                )}
                              </td>

                              {/* Status */}
                              <td style={{ padding: '12px 16px', whiteSpace: 'nowrap' }}>
                                <span style={{ 
                                  width: '8px', 
                                  height: '8px', 
                                  borderRadius: '50%', 
                                  background: statusCol, 
                                  display: 'inline-block', 
                                  marginRight: '8px', 
                                  verticalAlign: 'middle', 
                                  boxShadow: `0 0 6px ${statusCol}88` 
                                }}></span>
                                <span style={{ 
                                  fontSize: '10px', 
                                  fontWeight: 700, 
                                  color: statusCol, 
                                  fontFamily: 'var(--mono)', 
                                  textTransform: 'uppercase' 
                                }}>
                                  {k.status}
                                </span>
                                {k.pending_key_prefix && k.pending_key_expires_at && (
                                  <div style={{ fontSize: '9px', color: '#3b82f6', fontFamily: 'var(--mono)', marginTop: '3px', fontWeight: 700 }}>
                                    ROTATION PENDING ({Math.max(1, Math.ceil((k.pending_key_expires_at - Math.floor(Date.now() / 1000)) / 3600))}h left)
                                  </div>
                                )}
                              </td>

                            {/* Label / Notes */}
                            <td style={{ padding: '12px 16px', color: 'var(--text)', fontSize: '12px' }}>
                              {k.label || <span style={{ color: 'var(--muted)' }}>—</span>}
                            </td>

                            {/* Created At */}
                            <td style={{ padding: '12px 16px', color: 'var(--muted)', fontSize: '11px', fontFamily: 'var(--mono)' }}>
                              {formatLocalTime(k.created_at)}
                            </td>

                            {/* Activated At */}
                            <td style={{ padding: '12px 16px', color: 'var(--muted)', fontSize: '11px', fontFamily: 'var(--mono)' }}>
                              {formatLocalTime(k.activated_at)}
                            </td>

                            {/* Actions */}
                            {isAdmin && (
                              <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                                <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                                  {isActive && (
                                    <button
                                      onClick={() => setActionTarget({ type: 'rotate', key: k })}
                                      style={{
                                        background: 'rgba(59, 130, 246, 0.1)',
                                        border: '1px solid rgba(59, 130, 246, 0.25)',
                                        color: '#3b82f6',
                                        padding: '3px 8px',
                                        borderRadius: '4px',
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        fontFamily: 'var(--mono)',
                                        cursor: 'pointer'
                                      }}
                                    >
                                      NEW TOKEN
                                    </button>
                                  )}

                                  {isActive && k.pending_key_prefix && (
                                    <button
                                      onClick={() => setActionTarget({ type: 'cancel-rotation', key: k })}
                                      style={{
                                        background: 'var(--surface2)',
                                        border: '1px solid var(--border)',
                                        color: 'var(--muted)',
                                        padding: '3px 8px',
                                        borderRadius: '4px',
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        fontFamily: 'var(--mono)',
                                        cursor: 'pointer'
                                      }}
                                    >
                                      CANCEL ROTATION
                                    </button>
                                  )}

                                  {isActive && (
                                    <button
                                      onClick={() => setActionTarget({ type: 'revoke', key: k })}
                                      style={{
                                        background: 'rgba(239, 68, 68, 0.1)',
                                        border: '1px solid rgba(239, 68, 68, 0.25)',
                                        color: '#ef4444',
                                        padding: '3px 8px',
                                        borderRadius: '4px',
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        fontFamily: 'var(--mono)',
                                        cursor: 'pointer'
                                      }}
                                    >
                                      REVOKE
                                    </button>
                                  )}

                                  {isActive && (
                                    <button
                                      onClick={() => setActionTarget({ type: 'reset', key: k })}
                                      style={{
                                        background: 'rgba(245, 158, 11, 0.1)',
                                        border: '1px solid rgba(245, 158, 11, 0.25)',
                                        color: '#f59e0b',
                                        padding: '3px 8px',
                                        borderRadius: '4px',
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        fontFamily: 'var(--mono)',
                                        cursor: 'pointer'
                                      }}
                                    >
                                      RESET
                                    </button>
                                  )}

                                  {(isRevoked || isPending) && (
                                    <button
                                      onClick={() => setActionTarget({ type: 'delete', key: k })}
                                      style={{
                                        background: 'var(--surface2)',
                                        border: '1px solid var(--border)',
                                        color: 'var(--muted)',
                                        padding: '3px 8px',
                                        borderRadius: '4px',
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        fontFamily: 'var(--mono)',
                                        cursor: 'pointer'
                                      }}
                                    >
                                      DELETE
                                    </button>
                                  )}
                                </div>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Pagination Controls matching Clients.jsx */}
                <div style={{ padding: '16px 20px', borderTop: '1px solid var(--border)', background: 'rgba(255,255,255,0.02)', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '16px' }}>
                  <span style={{ fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '1px' }}>
                    Showing {startIdx + 1} to {Math.min(startIdx + perPage, total)} of {total} entries
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      {[5, 10, 25, 50, 100].map(size => {
                        const isCurrent = perPage === size;
                        return (
                          <button 
                            key={size}
                            onClick={() => { setPerPage(size); setCurrentPage(1); }}
                            style={{ 
                              background: isCurrent ? '#2563eb' : 'transparent', 
                              border: isCurrent ? '1px solid #2563eb' : '1px solid var(--border)', 
                              color: isCurrent ? '#fff' : 'var(--muted)', 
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
                        onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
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
                        onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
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
        </>
      );
    })()}

      {/* ── Modal 1: Generate Keys ── */}
      {showGenerateModal && (
        <div onClick={() => setShowGenerateModal(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', width: '90%', maxWidth: '480px', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 40px rgba(0,0,0,0.2)', overflow: 'hidden' }}>
            <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(37,99,235,0.03)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="material-symbols-outlined" style={{ color: '#3b82f6', fontSize: '20px' }}>vpn_key</span>
                <h3 style={{ margin: 0, fontSize: '13px', fontWeight: 800, letterSpacing: '1px', color: 'var(--text)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>
                  Generate Agent Keys
                </h3>
              </div>
              <button onClick={() => setShowGenerateModal(false)} style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', display: 'flex' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
              </button>
            </div>

            <div style={{ padding: '24px' }}>
              <p style={{ fontSize: '12px', color: 'var(--muted)', marginBottom: '20px', lineHeight: 1.5 }}>
                Provision unique cryptographic credentials for endpoint machines. When the agent first contacts the server, it will permanently bind to that machine name.
              </p>

              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '10px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', marginBottom: '8px' }}>
                  Quick Preset Count:
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: '8px' }}>
                  {[10, 25, 50, 100, 200].map((num) => (
                    <button
                      key={num}
                      type="button"
                      onClick={() => setGenerateCount(num)}
                      style={{
                        padding: '6px 0',
                        borderRadius: '6px',
                        fontSize: '11px',
                        fontWeight: 700,
                        fontFamily: 'var(--mono)',
                        cursor: 'pointer',
                        border: '1px solid',
                        borderColor: generateCount === num ? '#2563eb' : 'var(--border)',
                        background: generateCount === num ? '#2563eb' : 'var(--surface2)',
                        color: generateCount === num ? '#fff' : 'var(--text)'
                      }}
                    >
                      {num}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '10px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', marginBottom: '6px' }}>
                  Custom Count (Max 1000):
                </label>
                <input
                  type="number"
                  min="1"
                  max="1000"
                  value={generateCount}
                  onChange={(e) => setGenerateCount(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: '6px',
                    background: 'var(--surface2)',
                    border: '1px solid var(--border)',
                    color: 'var(--text)',
                    fontSize: '12px'
                  }}
                />
              </div>

              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '10px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', marginBottom: '6px' }}>
                  Label / Department (Optional):
                </label>
                <input
                  type="text"
                  placeholder="e.g. Finance Department, HQ Laptops"
                  value={generateLabel}
                  onChange={(e) => setGenerateLabel(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: '6px',
                    background: 'var(--surface2)',
                    border: '1px solid var(--border)',
                    color: 'var(--text)',
                    fontSize: '12px'
                  }}
                />
              </div>

              <div style={{ marginBottom: '24px' }}>
                <label style={{ display: 'block', fontSize: '10px', fontWeight: 800, color: mfaEnabled ? '#3b82f6' : '#f59e0b', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', marginBottom: '6px' }}>
                  Authenticator MFA Code (Required):
                </label>
                {mfaEnabled ? (
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="Enter 6-digit authenticator code"
                    value={generateMfaCode}
                    onChange={(e) => setGenerateMfaCode(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      background: 'var(--surface2)',
                      border: '1px solid rgba(59, 130, 246, 0.35)',
                      color: 'var(--text)',
                      fontSize: '12px',
                      fontFamily: 'var(--mono)'
                    }}
                  />
                ) : (
                  <div style={{ padding: '10px 12px', borderRadius: '6px', background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.3)', fontSize: '11px', color: 'var(--text)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                    <span>MFA is not enabled on your account.</span>
                    <a href="/mfa-setup" style={{ color: '#f59e0b', fontWeight: 700, textDecoration: 'none', whiteSpace: 'nowrap' }}>Enable MFA →</a>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                <button
                  type="button"
                  onClick={() => setShowGenerateModal(false)}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '6px',
                    background: 'var(--surface2)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                    cursor: 'pointer',
                    fontSize: '12px'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={generating || !mfaEnabled}
                  onClick={handleGenerate}
                  style={{
                    padding: '8px 20px',
                    borderRadius: '6px',
                    background: mfaEnabled ? '#2563eb' : 'var(--surface2)',
                    color: mfaEnabled ? '#fff' : 'var(--muted)',
                    border: mfaEnabled ? 'none' : '1px solid var(--border)',
                    fontWeight: 700,
                    fontSize: '12px',
                    cursor: (generating || !mfaEnabled) ? 'not-allowed' : 'pointer'
                  }}
                >
                  {generating ? 'Generating...' : `Generate ${generateCount} Keys`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Modal 2: One-Time Key Reveal & Secure Export Modal ── */}
      {showRevealModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.65)', backdropFilter: 'blur(6px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1050, padding: '20px' }}>
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '16px', width: '100%', maxWidth: '640px', maxHeight: '90vh', display: 'flex', flexDirection: 'column', boxShadow: '0 25px 60px rgba(0,0,0,0.3)', overflow: 'hidden' }}>
            
            {/* Modal Header */}
            <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(37,99,235,0.03)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span className="material-symbols-outlined" style={{ color: '#22c55e', fontSize: '28px' }}>
                  check_circle
                </span>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: 'var(--text)' }}>
                    {newlyCreatedKeys.length} Agent API Keys Generated
                  </h3>
                  <span style={{ fontSize: '11px', color: 'var(--muted)', fontFamily: 'var(--mono)' }}>
                    Zero-Trust One-Time Credential Reveal
                  </span>
                </div>
              </div>

              {(hasDownloaded || hasEmailed || confirmSaved) && (
                <button 
                  onClick={handleCloseRevealModal} 
                  style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', display: 'flex', padding: '4px' }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
                </button>
              )}
            </div>

            {/* Scrollable Body */}
            <div style={{ padding: '20px 24px', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '16px' }}>
              
              {/* Critical Security Warning */}
              <div style={{ background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.25)', borderRadius: '10px', padding: '14px 16px', display: 'flex', gap: '12px' }}>
                <span className="material-symbols-outlined" style={{ color: '#ef4444', fontSize: '22px', flexShrink: 0 }}>
                  warning
                </span>
                <div style={{ fontSize: '12px', color: 'var(--text)', lineHeight: 1.5 }}>
                  <strong>One-Time Display Protocol:</strong> The Central Server stores only one-way cryptographic SHA-256 hashes. These raw keys will <em>never</em> be displayed in the dashboard table or retrieved again. You must download the CSV or email it before closing this window.
                </div>
              </div>

              {/* Export Actions (Folder Selector & Copy All) */}
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={handleDownloadCsv}
                  style={{
                    flex: '1 1 200px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    padding: '10px 16px',
                    borderRadius: '8px',
                    background: hasDownloaded ? '#15803d' : '#2563eb',
                    color: '#fff',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 700,
                    boxShadow: hasDownloaded ? '0 2px 8px rgba(21,128,61,0.3)' : '0 2px 8px rgba(37,99,235,0.3)',
                    transition: 'all 0.2s ease'
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                    {hasDownloaded ? 'task_alt' : 'folder_open'}
                  </span>
                  {hasDownloaded ? 'Saved to Directory ✓' : 'Save Keyfile to Folder (CSV)'}
                </button>

                <button
                  type="button"
                  onClick={handleCopyAll}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '10px 16px',
                    borderRadius: '8px',
                    background: 'var(--surface2)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 600,
                    transition: 'all 0.2s ease'
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>content_copy</span>
                  Copy All
                </button>
              </div>

              {/* Enterprise SMTP Delivery Card */}
              <div style={{
                background: 'var(--surface2)',
                border: '1px solid var(--border)',
                borderRadius: '10px',
                padding: '16px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: '12px'
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="material-symbols-outlined" style={{ color: '#2563eb', fontSize: '18px' }}>
                      mail
                    </span>
                    <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--text)', letterSpacing: '0.5px' }}>
                      Dispatch Keyfile via SMTP
                    </span>
                  </div>
                  {hasEmailed && (
                    <span style={{
                      fontSize: '10px',
                      fontWeight: 700,
                      color: '#22c55e',
                      background: 'rgba(34,197,94,0.1)',
                      border: '1px solid rgba(34,197,94,0.25)',
                      padding: '2px 8px',
                      borderRadius: '4px',
                      fontFamily: 'var(--mono)'
                    }}>
                      EMAILED ✓
                    </span>
                  )}
                </div>

                <p style={{ margin: 0, fontSize: '11px', color: 'var(--muted)', lineHeight: 1.4 }}>
                  Send the generated keys as an encrypted CSV attachment to authorized security administrators or endpoint technicians.
                </p>

                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    value={emailRecipients}
                    onChange={(e) => setEmailRecipients(e.target.value)}
                    placeholder="Enter email(s), e.g. secops@company.com, admin@corp.io"
                    style={{
                      flex: 1,
                      minWidth: '220px',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      background: 'var(--surface)',
                      border: '1px solid var(--border)',
                      color: 'var(--text)',
                      fontSize: '12px'
                    }}
                  />
                  <button
                    type="button"
                    disabled={sendingEmail}
                    onClick={handleSendEmail}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '8px 16px',
                      borderRadius: '6px',
                      background: hasEmailed ? '#16a34a' : '#2563eb',
                      color: '#fff',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: 700,
                      cursor: sendingEmail ? 'not-allowed' : 'pointer',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>
                      {sendingEmail ? 'hourglass_top' : 'send'}
                    </span>
                    {sendingEmail ? 'Sending...' : hasEmailed ? 'Sent Again' : 'Send to Email(s)'}
                  </button>
                </div>
              </div>

              {/* Scrollable Keys Preview */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <label style={{ fontSize: '10px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)' }}>
                    Generated Agent API Keys ({newlyCreatedKeys.length}):
                  </label>
                  <span style={{ fontSize: '10px', color: 'var(--muted)', fontFamily: 'var(--mono)' }}>
                    Single Key Column
                  </span>
                </div>

                <div style={{ maxHeight: '180px', overflowY: 'auto', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: '8px', padding: '8px 12px' }}>
                  {newlyCreatedKeys.map((k, idx) => (
                    <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: idx < newlyCreatedKeys.length - 1 ? '1px solid var(--border)' : 'none', fontFamily: 'var(--mono)', fontSize: '12px', color: 'var(--text)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{ color: 'var(--muted)', fontSize: '10px', width: '20px' }}>#{idx + 1}</span>
                        <span style={{ fontWeight: 600 }}>{k.key}</span>
                      </div>
                      <button
                        onClick={() => {
                          navigator.clipboard.writeText(k.key);
                          toast.success(`Copied key #${idx + 1}!`);
                        }}
                        title="Copy key"
                        style={{ background: 'none', border: 'none', color: '#2563eb', cursor: 'pointer', padding: '2px 4px' }}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>content_copy</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Enforced Confirmation Guard */}
              <div style={{
                background: 'rgba(37,99,235,0.04)',
                border: '1px dashed var(--border)',
                borderRadius: '8px',
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '10px'
              }}>
                <input
                  type="checkbox"
                  id="confirmSavedKeysCheck"
                  checked={confirmSaved || hasDownloaded || hasEmailed}
                  onChange={(e) => setConfirmSaved(e.target.checked)}
                  style={{ width: '16px', height: '16px', marginTop: '2px', cursor: 'pointer', accentColor: '#2563eb' }}
                />
                <label htmlFor="confirmSavedKeysCheck" style={{ fontSize: '11px', color: 'var(--text)', lineHeight: 1.4, cursor: 'pointer' }}>
                  <strong>Safeguard Acknowledgment:</strong> I confirm I have safely downloaded the CSV or dispatched the keys via email. I acknowledge that these keys cannot be retrieved once this window is closed.
                </label>
              </div>

            </div>

            {/* Modal Footer */}
            <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', background: 'rgba(255,255,255,0.01)' }}>
              <button
                type="button"
                onClick={handleCloseRevealModal}
                disabled={!hasDownloaded && !hasEmailed && !confirmSaved}
                style={{
                  padding: '9px 24px',
                  borderRadius: '8px',
                  background: (hasDownloaded || hasEmailed || confirmSaved) ? '#2563eb' : 'var(--surface2)',
                  color: (hasDownloaded || hasEmailed || confirmSaved) ? '#fff' : 'var(--muted)',
                  border: (hasDownloaded || hasEmailed || confirmSaved) ? 'none' : '1px solid var(--border)',
                  fontWeight: 700,
                  fontSize: '12px',
                  cursor: (hasDownloaded || hasEmailed || confirmSaved) ? 'pointer' : 'not-allowed',
                  boxShadow: (hasDownloaded || hasEmailed || confirmSaved) ? '0 4px 12px rgba(37,99,235,0.3)' : 'none',
                  transition: 'all 0.2s ease'
                }}
              >
                I Have Saved These Keys
              </button>
            </div>

          </div>
        </div>
      )}

      {/* ── Modal 3: Action Confirm Modal (Revoke / Reset / Delete - Single or Bulk) ── */}
      {actionTarget && (
        <div onClick={() => setActionTarget(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', width: '90%', maxWidth: '440px', padding: '24px' }}>
            <h3 style={{ fontSize: '15px', fontWeight: 800, color: 'var(--text)', margin: '0 0 12px' }}>
              {actionTarget.isBulk ? (
                <>
                  {actionTarget.type === 'revoke' && `Revoke ${actionTarget.count} Selected Keys?`}
                  {actionTarget.type === 'reset' && `Reset ${actionTarget.count} Machine Bindings?`}
                  {actionTarget.type === 'delete' && `Delete ${actionTarget.count} Agent Keys?`}
                </>
              ) : (
                <>
                  {actionTarget.type === 'rotate' && 'Generate New Token (Dual-Key Rotation)?'}
                  {actionTarget.type === 'cancel-rotation' && 'Cancel Pending Key Rotation?'}
                  {actionTarget.type === 'revoke' && 'Revoke Agent Key?'}
                  {actionTarget.type === 'reset' && 'Reset Machine Binding?'}
                  {actionTarget.type === 'delete' && 'Delete Agent Key?'}
                </>
              )}
            </h3>

            <p style={{ fontSize: '12px', color: 'var(--muted)', lineHeight: 1.5, marginBottom: '20px' }}>
              {actionTarget.isBulk ? (
                <>
                  {actionTarget.type === 'revoke' && (
                    <>
                      You are about to revoke <strong>{actionTarget.count} agent keys</strong> at once. Any connected machines using these keys will immediately lose access and be blocked from sending logs.
                    </>
                  )}
                  {actionTarget.type === 'reset' && (
                    <>
                      You are about to reset <strong>{actionTarget.count} agent keys</strong>. Their machine bindings will be cleared and they will return to <code>pending</code> status so new endpoints can bind to them.
                    </>
                  )}
                  {actionTarget.type === 'delete' && (
                    <>
                      You are about to permanently delete <strong>{actionTarget.count} agent keys</strong> from the database. This action cannot be undone.
                    </>
                  )}
                </>
              ) : (
                <>
                  {actionTarget.type === 'rotate' && (
                    <>
                      Generate a new API token for <strong>{actionTarget.key.bound_machine || actionTarget.key.label || `Key #${actionTarget.key.id}`}</strong>? The old key stays active for up to <strong>24 hours</strong> so logs are not interrupted. Once this machine uses the new token, the old key is deleted automatically.
                    </>
                  )}
                  {actionTarget.type === 'cancel-rotation' && (
                    <>
                      Cancel the pending key rotation for <strong>{actionTarget.key.bound_machine || actionTarget.key.label || `Key #${actionTarget.key.id}`}</strong>? Only the current active key will remain valid.
                    </>
                  )}
                  {actionTarget.type === 'revoke' && (
                    <>
                      Are you sure you want to revoke credentials for endpoint machine <strong>{actionTarget.key.bound_machine || actionTarget.key.label || `Key #${actionTarget.key.id}`}</strong>? The machine will be blocked immediately from sending logs.
                    </>
                  )}
                  {actionTarget.type === 'reset' && (
                    <>
                      Resetting credentials for machine <strong>{actionTarget.key.bound_machine || actionTarget.key.label || `Key #${actionTarget.key.id}`}</strong> will unbind the machine and return the key to <code>pending</code> enrollment status.
                    </>
                  )}
                  {actionTarget.type === 'delete' && (
                    <>
                      Are you sure you want to permanently delete credentials for machine <strong>{actionTarget.key.bound_machine || actionTarget.key.label || `Key #${actionTarget.key.id}`}</strong>? This action cannot be undone.
                    </>
                  )}
                </>
              )}
            </p>

            {actionTarget.isBulk && (
              <div style={{ marginBottom: '18px' }}>
                <label style={{ display: 'block', fontSize: '10px', fontWeight: 800, color: mfaEnabled ? '#3b82f6' : '#f59e0b', textTransform: 'uppercase', letterSpacing: '1px', fontFamily: 'var(--mono)', marginBottom: '6px' }}>
                  Authenticator MFA Code (Required for Bulk):
                </label>
                {mfaEnabled ? (
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="Enter 6-digit authenticator code"
                    value={bulkMfaCode}
                    onChange={(e) => setBulkMfaCode(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      background: 'var(--surface2)',
                      border: '1px solid rgba(59, 130, 246, 0.35)',
                      color: 'var(--text)',
                      fontSize: '12px',
                      fontFamily: 'var(--mono)'
                    }}
                  />
                ) : (
                  <div style={{ padding: '10px 12px', borderRadius: '6px', background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.3)', fontSize: '11px', color: 'var(--text)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                    <span>MFA is not enabled on your account.</span>
                    <a href="/mfa-setup" style={{ color: '#f59e0b', fontWeight: 700, textDecoration: 'none', whiteSpace: 'nowrap' }}>Enable MFA →</a>
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                type="button"
                onClick={() => setActionTarget(null)}
                style={{ padding: '8px 14px', borderRadius: '6px', background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)', cursor: 'pointer', fontSize: '12px' }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={actionLoading}
                onClick={executeAction}
                style={{
                  padding: '8px 16px',
                  borderRadius: '6px',
                  background: actionTarget.type === 'revoke' || actionTarget.type === 'delete'
                    ? '#ef4444'
                    : actionTarget.type === 'rotate'
                      ? '#3b82f6'
                      : '#f59e0b',
                  color: '#fff',
                  border: 'none',
                  fontWeight: 700,
                  fontSize: '12px',
                  cursor: actionLoading ? 'not-allowed' : 'pointer'
                }}
              >
                {actionLoading ? 'Processing...' : actionTarget.isBulk ? `Confirm (${actionTarget.count})` : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Modal 4: Step-Up MFA ("Sudo Mode") Prompt ── */}
      {stepUpPrompt && (
        <div onClick={() => setStepUpPrompt(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)' }}>
          <form onSubmit={handleVerifyStepUpPrompt} onClick={(e) => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', width: '90%', maxWidth: '400px', padding: '24px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
              <span className="material-symbols-outlined" style={{ fontSize: '22px', color: '#3b82f6' }}>verified_user</span>
              <h3 style={{ fontSize: '15px', fontWeight: 800, color: 'var(--text)', margin: 0 }}>
                Step-Up Verification Required
              </h3>
            </div>
            <p style={{ fontSize: '12px', color: 'var(--muted)', lineHeight: 1.5, marginBottom: '16px' }}>
              {stepUpPrompt.mfaEnabled
                ? 'Enter your 6-digit Authenticator MFA code to unlock Sudo Mode for 10 minutes.'
                : 'Two-Factor Authentication (MFA) is not enabled on your account. Please enable MFA in your authenticator app before performing Agent Key actions.'}
            </p>
            {stepUpPrompt.mfaEnabled ? (
              <input
                type="text"
                inputMode="numeric"
                autoFocus
                placeholder="000000"
                value={stepUpInput}
                onChange={(e) => setStepUpInput(e.target.value)}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'var(--surface2)',
                  border: '1px solid rgba(59, 130, 246, 0.4)',
                  color: 'var(--text)',
                  fontSize: '14px',
                  fontFamily: 'var(--mono)',
                  letterSpacing: '3px',
                  marginBottom: '18px'
                }}
              />
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                type="button"
                onClick={() => setStepUpPrompt(null)}
                style={{ padding: '8px 14px', borderRadius: '6px', background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)', cursor: 'pointer', fontSize: '12px' }}
              >
                Cancel
              </button>
              {stepUpPrompt.mfaEnabled ? (
                <button
                  type="submit"
                  disabled={stepUpVerifying || !stepUpInput.trim()}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '6px',
                    background: '#2563eb',
                    color: '#fff',
                    border: 'none',
                    fontWeight: 700,
                    fontSize: '12px',
                    cursor: stepUpVerifying ? 'not-allowed' : 'pointer'
                  }}
                >
                  {stepUpVerifying ? 'Verifying...' : 'Verify & Continue'}
                </button>
              ) : (
                <a
                  href="/mfa-setup"
                  style={{
                    padding: '8px 16px',
                    borderRadius: '6px',
                    background: '#f59e0b',
                    color: '#fff',
                    fontWeight: 700,
                    fontSize: '12px',
                    textDecoration: 'none'
                  }}
                >
                  Enable MFA Now →
                </a>
              )}
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
