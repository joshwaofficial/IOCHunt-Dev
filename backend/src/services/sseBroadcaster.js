class SSEBroadcaster {
  constructor() {
    /** @type {Map<string, Set<import('express').Response>>} */
    this.channels = new Map();
  }

  subscribe = (req, res) => {
    if (!req.session) {
      return res.status(401).json({ error: 'Unauthorized: Valid session required' });
    }

    const tenantId = String(req.session.tenant_id || req.session.user?.tenant_id || 'default');

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    if (!this.channels.has(tenantId)) {
      this.channels.set(tenantId, new Set());
    }
    const channelClients = this.channels.get(tenantId);
    channelClients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(`event: heartbeat\ndata: {}\n\n`);
      } catch (_) {}
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      channelClients.delete(res);
      if (channelClients.size === 0) {
        this.channels.delete(tenantId);
      }
    });
  }

  broadcast = (type, data, tenantId) => {
    const targetTenant = tenantId || data?.tenant_id;
    if (!targetTenant) {
      // Fail closed: never broadcast across tenants when tenant scope is missing
      return;
    }

    const channelClients = this.channels.get(String(targetTenant));
    if (!channelClients || channelClients.size === 0) {
      return;
    }

    const payload = JSON.stringify(data);
    for (const client of channelClients) {
      try {
        client.write(`event: ${type}\ndata: ${payload}\n\n`);
      } catch (_) {}
    }
  }
}

module.exports = new SSEBroadcaster();
