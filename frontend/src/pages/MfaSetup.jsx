import React, { useState, useEffect } from 'react';
import axios from 'axios';
import { useNavigate } from 'react-router-dom';

export default function MfaSetup() {
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [totp, setTotp] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('light');
    root.classList.add('dark');
    root.style.colorScheme = 'dark';
    return () => {
      const savedTheme = localStorage.getItem('iochunt-theme');
      if (savedTheme === 'light') {
        root.classList.add('light');
        root.classList.remove('dark');
        root.style.colorScheme = 'light';
      } else {
        root.classList.add('dark');
        root.classList.remove('light');
        root.style.colorScheme = 'dark';
      }
    };
  }, []);

  useEffect(() => {
    async function fetchMfaData() {
      try {
        const res = await axios.get('/api/users/mfa/generate');
        setQrDataUrl(res.data.qrDataUrl);
        setSecret(res.data.secret);
      } catch (err) {
        setError(err.response?.data?.error || 'Failed to generate MFA secret');
      } finally {
        setLoading(false);
      }
    }
    fetchMfaData();
  }, []);

  const handleCopySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (_) {}
  };

  const handleCodeChange = (e) => {
    const val = e.target.value.replace(/[^0-9]/g, '');
    if (val.length <= 6) {
      setTotp(val);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!totp || totp.length !== 6) {
      setError('Please enter the 6-digit verification code from your authenticator app.');
      return;
    }

    setSubmitting(true);
    try {
      await axios.post('/api/users/mfa/verify', { totp });
      navigate('/users');
    } catch (err) {
      setError(err.response?.data?.error || 'Invalid verification code. Please try again.');
      setTotp('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mfa-setup-wrapper">
      <style>{`
        .mfa-setup-wrapper {
          --bg: #07091a;
          --surface: rgba(11, 17, 35, 0.88);
          --border: rgba(255, 255, 255, 0.08);
          --text: #e2e8f8;
          --muted: #64748b;
          --accent: #2563eb;
          --critical: #ef4444;
          --mono: 'Space Mono', monospace;
          --sans: 'Inter', -apple-system, sans-serif;

          font-family: var(--sans);
          background: radial-gradient(ellipse at 50% 15%, #172554 0%, #07091a 80%);
          color: var(--text);
          min-height: 100vh;
          width: 100vw;
          display: flex;
          align-items: center;
          justify-content: center;
          position: fixed;
          top: 0;
          left: 0;
          overflow-y: auto;
          padding: 24px 16px;
          z-index: 9999;
          box-sizing: border-box;
        }

        .mfa-setup-wrapper * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
        }

        .mfa-setup-wrapper .orb {
          position: fixed;
          border-radius: 50%;
          filter: blur(90px);
          pointer-events: none;
          z-index: 0;
        }
        .mfa-setup-wrapper .orb1 {
          width: 450px;
          height: 450px;
          background: rgba(37, 99, 235, 0.15);
          top: -120px;
          right: -100px;
        }
        .mfa-setup-wrapper .orb2 {
          width: 350px;
          height: 350px;
          background: rgba(139, 92, 246, 0.1);
          bottom: -100px;
          left: -80px;
        }

        .mfa-setup-wrapper .card {
          position: relative;
          z-index: 1;
          background: rgba(11, 17, 35, 0.88);
          border: 1px solid var(--border);
          border-radius: 24px;
          padding: 36px 40px;
          width: 100%;
          max-width: 460px;
          box-shadow: 0 30px 90px rgba(0, 0, 0, 0.7), inset 0 1px 1px rgba(255, 255, 255, 0.08);
          backdrop-filter: blur(24px);
          -webkit-backdrop-filter: blur(24px);
          animation: mfaSlideUp 0.4s cubic-bezier(0.16, 1, 0.3, 1) both;
        }

        @keyframes mfaSlideUp {
          from { opacity: 0; transform: translateY(24px); }
          to { opacity: 1; transform: translateY(0); }
        }

        .mfa-setup-wrapper .logo-area {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 14px;
          margin-bottom: 24px;
        }

        .mfa-setup-wrapper .logo-left {
          display: flex;
          align-items: center;
          gap: 14px;
        }

        .mfa-setup-wrapper .logo-icon {
          width: 44px;
          height: 44px;
          border-radius: 12px;
          background: linear-gradient(135deg, #1d4ed8, #2563eb);
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 8px 24px rgba(37, 99, 235, 0.4);
          flex-shrink: 0;
        }
        .mfa-setup-wrapper .logo-icon .material-symbols-outlined {
          font-size: 24px;
          color: #fff;
        }
        .mfa-setup-wrapper .logo-name {
          font-size: 17px;
          font-weight: 800;
          letter-spacing: 0.5px;
          color: #fff;
        }
        .mfa-setup-wrapper .logo-sub {
          font-size: 11px;
          color: var(--muted);
          text-transform: uppercase;
          letter-spacing: 1px;
          margin-top: 2px;
        }

        .mfa-setup-wrapper .back-btn {
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.1);
          color: #94a3b8;
          border-radius: 10px;
          padding: 7px 12px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 5px;
          transition: all 0.2s;
        }
        .mfa-setup-wrapper .back-btn:hover {
          background: rgba(255, 255, 255, 0.08);
          color: #fff;
          border-color: rgba(255, 255, 255, 0.2);
        }

        .mfa-setup-wrapper .title {
          font-size: 21px;
          font-weight: 800;
          letter-spacing: -0.4px;
          color: #fff;
          margin-bottom: 6px;
        }

        .mfa-setup-wrapper .subtitle {
          font-size: 13px;
          color: #94a3b8;
          line-height: 1.5;
          margin-bottom: 22px;
        }

        .mfa-setup-wrapper .error-box {
          background: rgba(239, 68, 68, 0.1);
          border: 1px solid rgba(239, 68, 68, 0.3);
          border-radius: 10px;
          padding: 11px 14px;
          margin-bottom: 18px;
          display: flex;
          align-items: center;
          gap: 10px;
          font-size: 12.5px;
          color: #fca5a5;
        }

        .mfa-setup-wrapper .qr-wrap {
          display: flex;
          flex-direction: column;
          align-items: center;
          background: rgba(255, 255, 255, 0.03);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 16px;
          padding: 20px;
          margin-bottom: 18px;
        }

        .mfa-setup-wrapper .qr-frame {
          background: #ffffff;
          padding: 12px;
          border-radius: 12px;
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
          margin-bottom: 14px;
        }

        .mfa-setup-wrapper .secret-row {
          width: 100%;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          background: rgba(7, 9, 26, 0.75);
          border: 1px solid rgba(255, 255, 255, 0.09);
          border-radius: 10px;
          padding: 10px 12px;
        }

        .mfa-setup-wrapper .secret-text {
          font-family: var(--mono);
          font-size: 12.5px;
          letter-spacing: 1.5px;
          color: #60a5fa;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .mfa-setup-wrapper .copy-btn {
          background: rgba(37, 99, 235, 0.15);
          border: 1px solid rgba(37, 99, 235, 0.35);
          color: #93c5fd;
          border-radius: 7px;
          padding: 5px 10px;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 4px;
          flex-shrink: 0;
          transition: all 0.2s;
        }
        .mfa-setup-wrapper .copy-btn:hover {
          background: rgba(37, 99, 235, 0.28);
          color: #fff;
        }

        .mfa-setup-wrapper .field-label {
          display: block;
          font-size: 11px;
          font-weight: 700;
          color: #94a3b8;
          text-transform: uppercase;
          letter-spacing: 0.8px;
          margin-bottom: 8px;
        }

        .mfa-setup-wrapper .code-input {
          width: 100%;
          padding: 13px 16px;
          background: rgba(7, 9, 26, 0.75);
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 12px;
          color: #fff;
          font-family: var(--mono);
          font-size: 20px;
          font-weight: 700;
          letter-spacing: 8px;
          text-align: center;
          outline: none;
          transition: all 0.2s;
          margin-bottom: 18px;
        }
        .mfa-setup-wrapper .code-input:focus {
          border-color: #2563eb;
          box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.25);
        }
        .mfa-setup-wrapper .code-input::placeholder {
          color: #475569;
          letter-spacing: 8px;
        }

        .mfa-setup-wrapper .submit-btn {
          width: 100%;
          padding: 14px;
          background: linear-gradient(135deg, #2563eb, #1d4ed8);
          border: none;
          border-radius: 12px;
          color: #fff;
          font-family: var(--sans);
          font-size: 14px;
          font-weight: 700;
          cursor: pointer;
          letter-spacing: 0.2px;
          box-shadow: 0 8px 24px rgba(37, 99, 235, 0.35);
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          transition: all 0.2s;
        }
        .mfa-setup-wrapper .submit-btn:hover:not(:disabled) {
          transform: translateY(-1px);
          box-shadow: 0 12px 28px rgba(37, 99, 235, 0.45);
        }
        .mfa-setup-wrapper .submit-btn:disabled {
          opacity: 0.65;
          cursor: not-allowed;
        }
      `}</style>

      <div className="orb orb1" />
      <div className="orb orb2" />

      <div className="card">
        <div className="logo-area">
          <div className="logo-left">
            <div className="logo-icon">
              <span className="material-symbols-outlined">shield_person</span>
            </div>
            <div>
              <div className="logo-name">IOC HUNT</div>
              <div className="logo-sub">Two-Factor Enrollment</div>
            </div>
          </div>
          <button type="button" className="back-btn" onClick={() => navigate('/users')}>
            <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>arrow_back</span>
            Back
          </button>
        </div>

        <h1 className="title">Enable Multi-Factor Auth</h1>
        <p className="subtitle">
          Scan the QR code below with Google Authenticator, Microsoft Authenticator, or Authy, then enter the 6-digit code.
        </p>

        {error && (
          <div className="error-box">
            <span className="material-symbols-outlined" style={{ fontSize: '18px', color: '#ef4444' }}>error</span>
            <span>{error}</span>
          </div>
        )}

        {loading ? (
          <div style={{ padding: '48px 0', textAlign: 'center', color: '#94a3b8', fontSize: '13px' }}>
            Generating cryptographic TOTP key...
          </div>
        ) : (
          <>
            {qrDataUrl && (
              <div className="qr-wrap">
                <div className="qr-frame">
                  <img src={qrDataUrl} alt="MFA QR Code" style={{ display: 'block', width: '180px', height: '180px' }} />
                </div>
                {secret && (
                  <div className="secret-row">
                    <span className="secret-text" title={secret}>{secret}</span>
                    <button type="button" className="copy-btn" onClick={handleCopySecret}>
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>
                        {copied ? 'check' : 'content_copy'}
                      </span>
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                )}
              </div>
            )}

            <form onSubmit={handleSubmit}>
              <label className="field-label" htmlFor="mfa-setup-code">Verification Code</label>
              <input
                id="mfa-setup-code"
                type="text"
                className="code-input"
                value={totp}
                onChange={handleCodeChange}
                placeholder="000000"
                maxLength={6}
                autoComplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                required
                autoFocus
              />

              <button type="submit" className="submit-btn" disabled={submitting || totp.length !== 6}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified_user</span>
                {submitting ? 'Verifying...' : 'Enable Multi-Factor Auth'}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
