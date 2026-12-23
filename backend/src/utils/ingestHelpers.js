const { DateTime } = require('luxon');

const SENSITIVE_TOOLS = new Set([
  'mimikatz.exe', 'wce.exe', 'fgdump.exe', 'pwdump.exe', 'pwdump7.exe',
  'procdump.exe', 'procdump64.exe', 'maldump.exe', 'ntdsutil.exe', 'esentutl.exe',
  'diskshadow.exe', 'secretsdump.exe', 'lazagne.exe', 'crackmapexec.exe',
  'bloodhound.exe', 'sharphound.exe', 'adrecon.exe', 'kerbrute.exe', 'rubeus.exe',
  'seatbelt.exe', 'certify.exe', 'spoolsample.exe', 'printspoofer.exe',
  'juicypotato.exe', 'rottenpotato.exe',
]);

const HIGH_RISK_CHILDREN = new Set([
  'cmd.exe', 'powershell.exe', 'conhost.exe', 'wscript.exe', 'cscript.exe',
  'mshta.exe', 'msiexec.exe', 'regsvr32.exe', 'rundll32.exe',
  'sc.exe', 'net.exe', 'tasklist.exe', 'taskkill.exe', 'wmic.exe',
]);

const ENUM_TOOLS = new Set([
  'nltest.exe', 'dsquery.exe', 'dsget.exe', 'dsmod.exe', 'dnscmd.exe',
  'klist.exe', 'adfind.exe', 'ldifde.exe', 'csvde.exe', 'pktmon.exe',
]);

function detectNoise(tag, message, severity) {
  const tu = (tag || '').toUpperCase();
  const mu = (message || '').toUpperCase();

  const AD_ATTACK_TAGS = [
    'DCSYNC', 'DCSHADOW', 'KERBEROAST', 'ASREP', 'RBCD',
    'CERTIPY', 'LDAP-ENUM', 'SKELETON-KEY', 'GOLDEN-CERT',
    'SHADOW-CRED', 'FORGED-PAC', 'PASS-THE-HASH', 'OVERPASS-HASH',
    'NTLM-BRUTE', 'SPRAY', 'ESC1', 'ESC2', 'ESC3', 'ESC6',
    'PKINIT', 'EXPLICIT-CRED', 'ASREP-ROAST', 'KERBEROAST-RC4',
    'KERB-POLICY', 'COMPUTER-ACCT', 'NEW-COMPUTER',
  ];
  if (AD_ATTACK_TAGS.some(t => tu.includes(t))) {
    if (
      mu.includes('MONITOR ACTIVE') ||
      mu.includes('MONITORING ACTIVE') ||
      mu.includes('WATCHER ACTIVE') ||
      mu.includes('HEARTBEAT') ||
      mu.includes('INTEGRATION ACTIVE')
    ) {
      return 1;
    }
    return 0;
  }

  if (mu.includes('IOCHUNTWATCHDOG.EXE') || tu.includes('IOCHUNTWATCHDOG')) {
    return 1;
  }

  if (tu.includes('[CMD-EXEC]')) {
    if (mu.includes('PARENT:IOCHUNT')) {
      if (mu.includes('SCHTASKS.EXE') && mu.includes('/QUERY')) return 1;
      if (mu.includes('AUDITPOL.EXE')) return 1;
      if (mu.includes('POWERSHELL.EXE') && mu.includes('GET-AUTHENTICODE')) return 1;
      if (mu.includes('NETSH.EXE') && mu.includes('ADVFIREWALL')) return 1;
      if (mu.includes('WMIC.EXE') && mu.includes('WIN32_')) return 1;
      if (mu.includes('NET.EXE') && mu.includes('USER') &&
        !mu.includes('/ADD') && !mu.includes('/DELETE')) return 1;
      if (mu.includes('NETSTAT.EXE') && mu.includes('-P TCP')) return 1;
      if (mu.includes('TASKKILL.EXE')) return 1;
      if (mu.includes('LOGOFF.EXE')) return 1;
      if (mu.includes('SC.EXE') &&
        (mu.includes('QUERY') || mu.includes('CONFIG'))) return 1;
      return 0;
    }
  }

  // 1. net1.exe is an internal Windows child execution spawned by net.exe - always duplicate noise
  if (mu.includes('NET1.EXE') || mu.includes('\\NET1 ') || mu.includes('SYSTEM32\\NET1') || /\bnet1(\.exe)?\b/i.test(mu)) {
    return 1;
  }

  // 2. Windows SAM default placeholder group "None" (RID 513) on local user creation is internal noise
  if ((tu.includes('GROUP') || mu.includes('GROUP') || tu.includes('MEMBER') || mu.includes('MEMBER')) &&
    (/\bgroup\s+['"]?none['"]?\b/i.test(mu) || /group\s*name:\s*none\b/i.test(mu) || /\\none\b/i.test(mu) || /group\s*name:\s*-\b/i.test(mu))) {
    return 1;
  }

  // 3. User account / modification events with missing or "-" target account
  if ((tu.includes('USER') || tu.includes('PASSWORD') || tu.includes('ACCOUNT') || tu.includes('GROUP')) &&
    (/target\s+account\s*:\s*-(\s|$)/i.test(mu) || /target\s+account\s+name\s*:\s*-(\s|$)/i.test(mu) || /user\s+account\s*:\s*-(\s|$)/i.test(mu))) {
    return 1;
  }

  if (tu.includes('PERSISTENCE') && tu.includes('SERVICE')) {
    return 1;
  }

  if (severity === 'critical' || severity === 'high') return 0;

  if (tu.includes('DEFENDER')) {
    if (mu.includes('SETTINGS-CHANGE') &&
      !mu.includes('DISABLEREALTIMEMONITORING') &&
      !mu.includes('DISABLEBEHAVIORMONITORING') &&
      !mu.includes('DISABLEONACCESSPROTECTION') &&
      !mu.includes('DISABLEIOAVPROTECTION') &&
      !mu.includes('DISABLESCRIPTSCANNING') &&
      !mu.includes('TAMPERPROTECTION') &&
      !mu.includes('EXCLUSIONPATH') &&
      !mu.includes('EXCLUSIONPROCESS') &&
      !mu.includes('ANTIVIRUSENABLED') &&
      !mu.includes('SPYNETREPORTING'))
      return 1;

    if (mu.includes('INTEGRATION ACTIVE') || mu.includes('WATCHER ACTIVE') ||
      mu.includes('1116/1117/5007')) return 1;
    if (mu.includes('OLDVALUE:') && mu.includes('NEWVALUE:') &&
      !mu.includes('DISABLE') && !mu.includes('TAMPER') &&
      !mu.includes('EXCLUSION')) return 1;
    return 0;
  }

  if (tu.includes('[STARTUP]') || tu.includes('STARTUP')) {
    if (mu.includes('SEEDED') ||
      mu.includes('FSW ACTIVE ON') ||
      mu.includes('POLLER ACTIVE') ||
      mu.includes('CONTINUOUS POLL') ||
      mu.includes('FSW SETUP FAILED')) return 1;
    return 0;
  }

  if (tu.includes('[EMAIL') && !tu.includes('ALERT') && !tu.includes('FAILED')) return 1;
  if (tu.includes('[CENTRAL') && !tu.includes('ERR') && !mu.includes('FAILED')) return 1;

  if (tu.includes('[BASELINE-DIFF]')) {
    if (mu.includes('UNSIGNED') && !mu.includes('C:\\WINDOWS') &&
      !mu.includes('SYSTEM32')) return 0;
    return 1;
  }
  if (tu.includes('[BASELINE') && !tu.includes('SUSPICIOUS') &&
    !tu.includes('-ACTION') && !tu.includes('-WARN')) return 1;

  if (tu.includes('[LEARNING') && !tu.includes('BLOCKED') &&
    !tu.includes('ACTIVATED')) return 1;

  if (tu.includes('[INFO]')) return 1;
  if (tu.includes('[SVC-SKIP')) return 1;
  if (tu.includes('[LOGON-DEBUG') || tu.includes('[LOGON-POLL') || mu.startsWith('[LOGON] USER:') || mu.startsWith('[LOGON]')) return 1;

  if (tu.includes('[CONFIG]') &&
    (mu.includes('SAVED.') || mu.includes('LOADED.'))) return 1;

  if ((tu.includes('[WHITELIST]') || tu.includes('[BLOCKLIST]')) &&
    (mu.includes(' LOADED') || mu.includes(' SAVED'))) return 1;

  if (tu.includes('[AFTER-HOURS-ALERTED]')) return 1;
  if (tu.includes('[MONITOR]') && severity === 'info') return 1;
  if (tu.includes('[AUDIT]') && mu.includes('ENABLED:')) return 1;
  if (tu.includes('[FIREWALL]') && severity === 'info' &&
    !mu.includes(' OFF') && !mu.includes('WARN')) return 1;
  if ((tu.includes('[DOMAIN]') || tu.includes('[ADCS]') ||
    tu.includes('[CMDMON]')) && severity === 'info') return 1;

  if (tu.includes('[CMD-EXEC]') &&
    (mu.includes('PARENT:IOCHUNT') || mu.includes('PARENT:IOCHUNT.EXE'))) return 1;

  if (tu.includes('[USB]') || tu.includes('[USB-REMOVED]')) {
    if (mu.includes('SEEDED') || mu.includes('EXISTING REMOVABLE') ||
      mu.includes('HISTORY')) return 1;
    if (mu.includes('REMOVED') && !mu.includes('SUSPICIOUS')) return 1;
    return 0;
  }

  if ((tu.includes('[CENTRAL-ERR]') || tu.includes('[POLICY-POLL-ERR]')) &&
    severity === 'info') return 1;

  if (tu.includes('[POLICY]') && severity === 'info') return 1;
  if ((tu.includes('[WEBCAM]') || tu.includes('[MIC]')) && severity === 'info') return 1;
  if (tu.includes('[EVTX]') && severity === 'info') return 1;

  return 0;
}

function classifySeverity(tag, message) {
  const t = (tag || '').toUpperCase();
  const m = (message || '').toUpperCase();

  if (t.includes('IOCHUNT-BLOCK') || m.includes('IOCHUNT-BLOCK') ||
    t.includes('IOCHUNT-ALLOW') || m.includes('IOCHUNT-ALLOW'))
    return 'info';

  if (m.includes('SCHTASKS.EXE')) {
    return 'medium';
  }

  if (t.includes('[DEFENDER]') || t.includes('DEFENDER')) {
    if (m.includes('[RTP-DISABLED]') || m.includes('RTP-DISABLED') ||
      (m.includes('RTP') && m.includes('DISABLED')) ||
      (m.includes('REAL-TIME') && m.includes('DISABLED')))
      return 'critical';

    if (m.includes('[TAMPER]'))
      return 'critical';

    if (m.includes('[SCAN-DISABLED]') || m.includes('SCAN-DISABLED'))
      return 'critical';

    if ((m.includes('[DETECTED]') || t.includes('[DETECTED]') || t.includes('DETECTED')) &&
      (m.includes("THREAT:'") || m.includes('THREAT:') || m.includes('VIRUS') || m.includes('MALWARE')))
      return 'critical';

    if (m.includes('[REMEDIATION-FAILED]') || m.includes('REMEDIATION-FAILED'))
      return 'critical';

    if (m.includes('[ACTION]') && !m.includes('FAILED'))
      return 'high';

    if (m.includes('[SETTINGS-CHANGE]') || m.includes('SETTINGS-CHANGE') ||
      m.includes('OLDVALUE:') || m.includes('NEWVALUE:'))
      return 'medium';

    if (m.includes('[CLEAN]') || m.includes('REMEDIATION SUCCEEDED') ||
      m.includes('CLEAN'))
      return 'low';

    return 'medium';
  }

  if (t.includes('BEHAVIORAL-IOC') || m.includes('BEHAVIORAL-IOC') ||
    t.includes('BEHAVIORAL') || t.includes('BEHAVIOR')) {
    return 'medium';
  }

  if (t.includes('SENSITIVE') ||
    t.includes('SUSPICIOUS-TOOL') || t.includes('HIGH-RISK-PARENT') ||
    t.includes('MALWARE') || t.includes('AUTO-BLOCKED'))
    return 'critical';

  for (const tool of SENSITIVE_TOOLS) {
    const toolUpper = tool.toUpperCase();
    if (t.includes(toolUpper) || m.includes(toolUpper)) return 'critical';
  }

  if (m.includes('MIMIKATZ') || m.includes('BLOODHOUND') ||
    m.includes('SEKURLSA') || m.includes('LSADUMP'))
    return 'critical';

  if (t.includes('[CMD-EXEC][SENSITIVE]') ||
    t.includes('[CMD-EXEC][HIGH-RISK-PARENT]'))
    return 'critical';

  if (t.includes('BLOCKED') || t.includes('DETECTED') || t.includes('AUTO-BLOCKED')) {
    for (const child of HIGH_RISK_CHILDREN) {
      if (m.includes(child.toUpperCase())) return 'critical';
    }
  }

  if (t.includes('LOG-CLEARED') || m.includes('LOG-CLEARED') ||
    m.includes('SECURITY EVENT LOG CLEARED'))
    return 'critical';

  if (t.includes('DCSYNC') || t.includes('DCSHADOW') ||
    t.includes('GOLDEN-CERT') || t.includes('SHADOW-CRED') ||
    t.includes('SKELETON-KEY') || t.includes('FORGED-PAC') ||
    t.includes('KERB-POLICY'))
    return 'critical';

  if (t.includes('ESC1') || t.includes('ESC2') ||
    t.includes('ESC3') || t.includes('ESC6'))
    return 'critical';

  if (t.includes('KERBEROASTING') && !t.includes('RC4'))
    return 'critical';

  if (t.includes('CONN-KILLED') || t.includes('NET-BLOCKED'))
    return 'critical';

  if (t.includes('UNSIGNED') || t.includes('UNSIGNED-UNSAFE-PATH'))
    return 'high';

  if (t.includes('PERSISTENCE'))
    return 'high';

  if (t.includes('SERVICE-DETECTED') || t.includes('TASK-DETECTED') ||
    t.includes('STARTUP-DETECTED') || t.includes('REGISTRY-DETECTED'))
    return 'high';

  if (t.includes('USER-CREATED') || t.includes('USER-DELETED') ||
    t.includes('USER-ENABLED') || t.includes('USER-DISABLED') ||
    t.includes('GROUP-MEMBER') || t.includes('GROUP-CHANGED') ||
    t.includes('COMPUTER-ACCT') || t.includes('NEW-COMPUTER') ||
    t.includes('PASSWORD-RESET') || t.includes('PASSWORD-CHANGE') ||
    m.includes('USER ACCOUNT WAS CREATED') || m.includes('USER ACCOUNT WAS DELETED') ||
    m.includes('PASSWORD WAS RESET') || m.includes('RESET AN ACCOUNT\'S PASSWORD') ||
    m.includes('MEMBER WAS ADDED TO A SECURITY-ENABLED') || m.includes('MEMBER WAS REMOVED FROM A SECURITY-ENABLED'))
    return 'high';

  if (t.includes('CONFIG-CHANGE') && (
    m.includes('USER') || m.includes('GROUP') || m.includes('PRIVILEGE') ||
    m.includes('ADMIN') || m.includes('PASSWORD') || m.includes('CREATED') ||
    m.includes('DELETED') || m.includes('ENABLED') || m.includes('DISABLED')))
    return 'high';

  if (t.includes('FAILED-LOGON') || t.includes('BRUTE') ||
    t.includes('SPRAY') || t.includes('NTLM-BRUTE'))
    return 'high';

  if (t.includes('EXPLICIT-CRED') || t.includes('PKINIT') ||
    t.includes('OVERPASS-HASH') || t.includes('PASS-THE-HASH') ||
    t.includes('ASREP-ROAST') || t.includes('RBCD') ||
    t.includes('KERBEROAST-RC4') || t.includes('CERTIPY-ENUM') ||
    t.includes('LDAP-ENUM') || t.includes('USER-ENUM'))
    return 'high';

  if (t.includes('NET-ADMIN-SHARE'))
    return 'high';

  if (t.includes('AFTER-HOURS'))
    return 'high';

  if (t.includes('USB') && (m.includes('THREAT') || m.includes('AUTORUN') ||
    m.includes('AUTORUN!') || m.includes('SUSPICIOUS') || m.includes('ATTACK')))
    return 'high';

  if (t.includes('[DEFENDER][ACTION]') && m.includes('FAILED'))
    return 'high';

  if (t.includes('CERT-') || t.includes('CERT-REQUEST') ||
    t.includes('CERTIPY') || t.includes('GOLDEN-CERT'))
    return 'high';

  if (t.includes('NETWORK') || t.includes('NET-') ||
    t.includes('INBOUND') || t.includes('OUTBOUND') ||
    t.includes('OUTBOUND-LATERAL') || t.includes('CONN') ||
    t.includes('[DETECTED][NETWORK]'))
    return 'medium';

  if (t.includes('SHARE') && !t.includes('NET-ADMIN-SHARE'))
    return 'medium';

  if (t.includes('ENUM') || t.includes('[CMD-EXEC]')) {
    if (m.includes('USER CREATED') || m.includes('/ADD') ||
      m.includes('USER /ADD') || m.includes('LOCALGROUP') ||
      m.includes('NET USER') && m.includes('ADD'))
      return 'high';
    return 'medium';
  }

  for (const tool of ENUM_TOOLS) {
    if (m.includes(tool.toUpperCase())) return 'medium';
  }

  if (t.includes('DOMAIN') || t.includes('ADCS') ||
    t.includes('TGS-REQUEST') || t.includes('TGT-REQUEST') ||
    t.includes('NTLM-AUTH') || t.includes('KERBEROS') ||
    t.includes('REPLICATION') || t.includes('DS-OBJECT'))
    return 'medium';

  if (t.includes('CONFIG-CHANGE') || t.includes('AUDIT-POLICY') ||
    t.includes('REGISTRY') || t.includes('SERVICE') ||
    t.includes('TASK') || t.includes('STARTUP'))
    return 'medium';

  if ((t.includes('WEBCAM') || t.includes('MIC')) && !t.includes('INFO'))
    return 'medium';

  if (t.includes('[CMD-EXEC]') || t.includes('CMD-EXEC')) {
    const mu = m.toUpperCase();
    if (mu.includes('[SENSITIVE]') || mu.includes('SENSITIVE')) return 'critical';
    if (mu.includes('[HIGH-RISK-PARENT]') || mu.includes('HIGH-RISK')) return 'critical';
    if (mu.includes('[ENUM-BURST]') || mu.includes('ENUM-BURST')) return 'high';
    if (mu.includes('[DETECTED]') || mu.includes('[POWERSHELL]')) return 'medium';
    if (mu.includes('[ENUM]') || mu.includes('ENUM')) return 'medium';
    return 'medium';
  }

  if (t.includes('ALLOWED') || t.includes('WHITELISTED') ||
    t.includes('NET-ALLOWED') || t.includes('OUTBOUND-ALLOWED'))
    return 'low';

  if (t.includes('USB'))
    return 'low';

  if (t.includes('WEBCAM') || t.includes('MIC'))
    return 'low';

  if (t.includes('MONITOR'))
    return 'low';

  return 'info';
}

function parseCategory(tag, message) {
  const t = (tag || '').toUpperCase();
  const m = (message || '').toUpperCase();

  if (t.includes('[CMD-EXEC]') || t.includes('CMD-EXEC')) {
    if (m.includes('[SENSITIVE]') || m.includes('SENSITIVE')) return 'SENSITIVE';
    if (m.includes('[HIGH-RISK-PARENT]') || m.includes('HIGH-RISK')) return 'CHILD-PROCESS';
    if (m.includes('[DETECTED]')) return 'CHILD-PROCESS';
    if (m.includes('[ENUM]') || m.includes('ENUM')) return 'ENUM';
    if (m.includes('[POWERSHELL]')) return 'PROCESSES';
    return 'PROCESSES';
  }

  if (t.includes('CMD-EXEC') || t.includes('[CMD-EXEC]')) {
    return 'PROCESSES';
  }
  if (t.includes('PROCESS') || t.includes('BEHAVIORAL') ||
    t.includes('HIGH-RISK-PARENT'))
    return 'PROCESSES';

  if (t.includes('REGISTRY')) return 'REGISTRY';
  if (t.includes('STARTUP')) return 'STARTUP';
  if (t.includes('SERVICE')) return 'SERVICES';
  if (t.includes('TASK')) return 'TASKS';

  if (t.includes('NET') || t.includes('SHARE') || t.includes('CONN') ||
    t.includes('INBOUND') || t.includes('OUTBOUND') || t.includes('LATERAL'))
    return 'NETWORK';

  if (t.includes('CONFIG')) return 'CONFIG';
  if (t.includes('SENSITIVE')) return 'SENSITIVE';
  if (t.includes('ENUM')) return 'ENUM';

  if (t.includes('LOGON') || t.includes('AFTER-HOURS') ||
    t.includes('FAILED-LOGON') || t.includes('BRUTE'))
    return 'LOGON';

  if (t.includes('USB')) return 'USB';
  if (t.includes('WEBCAM') || t.includes('MIC')) return 'WEBCAM';

  if (t.includes('DEFENDER') || t.includes('[DEFENDER]')) return 'DEFENDER';

  if (t.includes('DCSYNC') || t.includes('DCSHADOW') ||
    t.includes('KERBEROAST') || t.includes('RBCD') ||
    t.includes('SPRAY') || t.includes('NTLM-BRUTE') ||
    t.includes('COMPUTER-ACCT') || t.includes('EXPLICIT-CRED') ||
    t.includes('DOMAIN') || t.includes('PASS-THE-HASH') ||
    t.includes('OVERPASS-HASH') || t.includes('ASREP') ||
    t.includes('SKELETON-KEY') || t.includes('FORGED-PAC') ||
    t.includes('KERB-POLICY') || t.includes('GOLDEN-CERT') ||
    t.includes('SHADOW-CRED'))
    return 'DOMAIN';

  if (t.includes('ESC') || t.includes('SHADOW-CRED') ||
    t.includes('PKINIT') || t.includes('CERTIPY') ||
    t.includes('LDAP-ENUM') || t.includes('CA-CONFIG') ||
    t.includes('CERT-') || t.includes('ADCS') ||
    t.includes('GOLDEN-CERT'))
    return 'ADCS';

  return 'OTHER';
}

function normalizeToUTC(raw, sourceTZ = 'local') {
  if (!raw) return raw;

  const trimmed = raw.trim();

  function finalizeUTC(dt) {
    if (!dt || !dt.isValid) return null;
    let utc = dt.toUTC();
    const now = DateTime.utc();
    if (utc > now.plus({ minutes: 2 })) {
      const diffMins = utc.diff(now, 'minutes').minutes;
      if (diffMins >= 270 && diffMins <= 360) {
        utc = utc.minus({ minutes: 330 });
      } else {
        utc = now;
      }
    }
    return utc.toFormat('yyyy-MM-dd HH:mm:ss');
  }

  const withOffset = trimmed.replace(
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+([+-]\d{2}:\d{2})\s*$/,
    '$1T$2$3'
  );
  let dt = DateTime.fromISO(withOffset, { setZone: true });
  if (dt.isValid) return finalizeUTC(dt);

  if (trimmed.includes('T') && (trimmed.includes('+') || trimmed.endsWith('Z') || trimmed.endsWith('z'))) {
    dt = DateTime.fromISO(trimmed, { setZone: true });
    if (dt.isValid) return finalizeUTC(dt);
  }

  const fwMatch = trimmed.match(/date=(\d{4}-\d{2}-\d{2})\s+time=(\d{2}:\d{2}:\d{2})\s+tz="?([+-]\d{4}|UTC)"?/);
  if (fwMatch) {
    const [, date, time, tz] = fwMatch;
    const offset = tz === 'UTC' ? '+00:00' : `${tz.slice(0, 3)}:${tz.slice(3)}`;
    dt = DateTime.fromISO(`${date}T${time}${offset}`);
    if (dt.isValid) return finalizeUTC(dt);
  }

  const paCSV = trimmed.match(/^[\w-]+,(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}),/);
  if (paCSV) {
    dt = DateTime.fromFormat(paCSV[1], 'yyyy/MM/dd HH:mm:ss', { zone: sourceTZ });
    if (dt.isValid) return finalizeUTC(dt);
  }

  const paTs = trimmed.match(/^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})$/);
  if (paTs) {
    dt = DateTime.fromFormat(paTs[1], 'yyyy/MM/dd HH:mm:ss', { zone: sourceTZ });
    if (dt.isValid) return finalizeUTC(dt);
  }

  const tzOption = sourceTZ === 'local' ? { zone: 'system' } : { zone: sourceTZ };
  dt = DateTime.fromSQL(trimmed, tzOption);
  if (dt.isValid) return finalizeUTC(dt);

  return raw;
}

const STRUCTURED_EVENT_COLUMNS = [
  'pid', 'ppid', 'user_name', 'process_name', 'parent_name',
  'exe_path', 'cmdline', 'sha256', 'signer',
  'src_ip', 'src_port', 'dst_ip', 'dst_port',
  'protocol', 'domain', 'file_path', 'action_taken', 'os_name'
];

function _optStr(val, maxLen) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return maxLen ? s.slice(0, maxLen) : s;
}

function _optInt(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 2147483647) return null;
  return Math.trunc(n);
}

function _optSha256(val) {
  if (!val) return null;
  const s = String(val).trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

function _optDomain(val) {
  if (!val) return null;
  let s = String(val).trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith('http://') || s.startsWith('https://')) {
    try { s = new URL(s).hostname.toLowerCase(); } catch (_) {}
  }
  return s.slice(0, 255) || null;
}

/**
 * Normalize optional structured telemetry fields on an endpoint event.
 * Empty values become null so Postgres stores them at ~1 bit each.
 * cmdline is capped at 500 chars to prevent storage bloat.
 */
function normalizeStructuredFields(e) {
  if (!e || typeof e !== 'object') {
    return Object.fromEntries(STRUCTURED_EVENT_COLUMNS.map(c => [c, null]));
  }
  return {
    pid: _optInt(e.pid),
    ppid: _optInt(e.ppid),
    user_name: _optStr(e.user_name ?? e.user, 128),
    process_name: _optStr(e.process_name, 255),
    parent_name: _optStr(e.parent_name, 255),
    exe_path: _optStr(e.exe_path, 512),
    cmdline: _optStr(e.cmdline, 500),
    sha256: _optSha256(e.sha256 ?? e.file_hash),
    signer: _optStr(e.signer, 255),
    src_ip: _optStr(e.src_ip, 64),
    src_port: _optInt(e.src_port),
    dst_ip: _optStr(e.dst_ip, 64),
    dst_port: _optInt(e.dst_port),
    protocol: _optStr(e.protocol, 16),
    domain: _optDomain(e.domain),
    file_path: _optStr(e.file_path, 512),
    action_taken: _optStr(e.action_taken, 64),
    os_name: _optStr(e.os_name ?? e.os, 32),
  };
}

module.exports = {
  SENSITIVE_TOOLS, HIGH_RISK_CHILDREN, ENUM_TOOLS,
  STRUCTURED_EVENT_COLUMNS, normalizeStructuredFields,
  detectNoise, classifySeverity, parseCategory, normalizeToUTC
};
